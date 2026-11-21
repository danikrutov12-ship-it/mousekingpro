// Свои LoRA на диске RunPod (models/loras): список для выбора в «Картинке Pro», загрузка с компьютера, удаление.
// Доступ — через S3 RunPod (main/s3.ts). Для какой модели LoRA — определяем по заголовку safetensors
// (метаданные ss_base_model_version и названия слоёв), а не по имени файла. Результат кэшируется на диске.
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { LoraArch, LoraFile } from '@shared/runpod'
import { APP_DIR } from './config'
import * as lora from './lora'
import * as s3 from './s3'

const DIR = 'models/loras/'
const CACHE = join(APP_DIR, 'lora-arch.json')
/** служебные LoRA, которые программа подключает сама — в списке выбора им не место */
const HIDDEN = /Lightning/i

/** Архитектура по заголовку safetensors: сначала метаданные (AI-Toolkit и kohya их пишут), потом названия слоёв. */
export function archOf(header: Record<string, any>): LoraArch | null {
  const meta = String(header.__metadata__?.ss_base_model_version || header.__metadata__?.modelspec?.architecture || '').toLowerCase()
  if (/krea/.test(meta)) return 'krea2'
  if (/z_?image|lumina/.test(meta)) return 'zimage'
  if (/qwen/.test(meta)) return 'qwen'
  if (/sdxl|sd_xl/.test(meta)) return 'sdxl'
  if (/flux|chroma/.test(meta)) return 'flux'
  const keys = Object.keys(header).join('\n')
  if (/text_fusion|txtmlp|\.attn\.(wk|wq|wv|wo|gate)\./.test(keys)) return 'krea2'
  if (/transformer_blocks\.\d+\.(attn\.add_[kqv]_proj|img_mlp|txt_mlp|txt_mod|img_mod)/.test(keys)) return 'qwen'
  if (/layers\.\d+\.(adaLN_modulation|feed_forward\.w[123]|attention\.)/.test(keys)) return 'zimage'
  if (/double_blocks|single_blocks|single_transformer_blocks/.test(keys)) return 'flux'
  if (/lora_unet_(input|output|middle)_blocks|lora_unet_(down|up|mid)_blocks|lora_te[12]_/.test(keys)) return 'sdxl'
  return null
}

const headerLen = (b: Buffer) => Number(b.readBigUInt64LE(0))
/** заголовок больше этого — не safetensors (или повреждён) */
const MAX_HEADER = 16 * 1024 * 1024

async function remoteArch(cfg: s3.S3Cfg, key: string): Promise<LoraArch | null> {
  const n = headerLen(await s3.range(cfg, key, 0, 7))
  if (!(n > 2 && n < MAX_HEADER)) return null
  return archOf(JSON.parse((await s3.range(cfg, key, 8, 8 + n - 1)).toString('utf-8')))
}

/** Заголовок локального файла (для проверки перед загрузкой). */
export function localArch(file: string): LoraArch | null {
  const fd = openSync(file, 'r')
  try {
    const b = Buffer.alloc(8)
    readSync(fd, b, 0, 8, 0)
    const n = headerLen(b)
    if (!(n > 2 && n < MAX_HEADER)) throw new Error('Это не файл LoRA (.safetensors)')
    const h = Buffer.alloc(n)
    readSync(fd, h, 0, n, 8)
    return archOf(JSON.parse(h.toString('utf-8')))
  } finally {
    closeSync(fd)
  }
}

const readCache = (): Record<string, LoraArch | null> => {
  try {
    return JSON.parse(readFileSync(CACHE, 'utf-8'))
  } catch {
    return {}
  }
}

/** LoRA, обученные в программе: имя файла → слово-триггер и проект. */
function trained(): Map<string, { trigger: string; project: string }> {
  const out = new Map<string, { trigger: string; project: string }>()
  for (const s of lora.list()) {
    try {
      const p = lora.get(s.id)
      for (const t of p.trainings || []) if (t.loraName) out.set(t.loraName, { trigger: p.trigger, project: p.name })
    } catch { /* битый проект не мешает списку */ }
  }
  return out
}

let cached: { at: number; list: LoraFile[] } | null = null

/** Список LoRA на диске (кэш 60 с; force — перечитать). */
export async function list(cfg: s3.S3Cfg, force = false): Promise<LoraFile[]> {
  if (!force && cached && Date.now() - cached.at < 60_000) return cached.list
  const objs = (await s3.list(cfg, DIR)).filter((o) => /\.safetensors$/i.test(o.key) && !o.key.slice(DIR.length).includes('/'))
  const archs = readCache()
  const mine = trained()
  let dirty = false
  const out: LoraFile[] = []
  for (const o of objs) {
    const name = o.key.slice(DIR.length)
    if (HIDDEN.test(name)) continue
    const ck = `${name}|${o.size}|${o.modified}`
    if (!(ck in archs)) {
      archs[ck] = await remoteArch(cfg, o.key).catch(() => null)
      dirty = true
    }
    out.push({ name, size: o.size, modified: o.modified, arch: archs[ck], ...mine.get(name) })
  }
  if (dirty) writeFileSync(CACHE, JSON.stringify(archs))
  out.sort((a, b) => b.modified - a.modified)
  cached = { at: Date.now(), list: out }
  return out
}

/** Загрузить LoRA с компьютера в models/loras. Имя файла — как у исходника (пробелы → «_»). */
export async function upload(cfg: s3.S3Cfg, file: string, progress: (done: number, total: number) => void, stopped: () => boolean) {
  if (!/\.safetensors$/i.test(file)) throw new Error('Нужен файл .safetensors')
  const arch = localArch(file)
  const name = basename(file).replace(/\s+/g, '_')
  if (statSync(file).size > 4 * 1024 ** 3) throw new Error('Файл больше 4 ГБ — это не похоже на LoRA')
  await s3.upload(cfg, DIR + name, file, progress, stopped)
  cached = null
  return { name, arch }
}

export async function remove(cfg: s3.S3Cfg, name: string) {
  if (!name || name.includes('/') || HIDDEN.test(name)) throw new Error('Этот файл удалять нельзя')
  await s3.remove(cfg, DIR + name)
  cached = null
}
