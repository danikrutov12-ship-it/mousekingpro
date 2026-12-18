// Готовые фото и видео лаборатории — сами в галерею (вкладка «ComfyUI»): с сетевого диска через S3, видеокарта не нужна.
// Здесь же очистка результатов на диске RunPod. Что уже забрали — в <APP_DIR>/comfy-sync.json: убранное из галереи
// не возвращается, а файл с тем же именем, но новым содержимым (после очистки ComfyUI нумерует заново) — это новое фото.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { APP_DIR } from './config'
import * as gallery from './gallery'
import * as s3 from './s3'
import { freePath } from './store'
import * as vault from './vault'

const PREFIX = 'comfylab/output/'
const MEDIA = /\.(png|jpe?g|webp|mp4|webm)$/i
/** Пробы и временное сами не забираем (скачать можно вручную на странице «ComfyUI»). */
const SKIP = /^(test_carousel|temp|tmp)\//i
/** Моложе этого файл ComfyUI может ещё дописывать. */
const FRESH = 20_000
const FILE = join(APP_DIR, 'comfy-sync.json')

interface Taken { sig: string; path: string }
let taken: Record<string, Taken> | null = null
const load = () => {
  if (taken) return taken
  taken = vault.readJson<Record<string, Taken>>(FILE) || {}
  return taken
}
const persist = () => {
  mkdirSync(APP_DIR, { recursive: true })
  vault.write(FILE, JSON.stringify(load()))
}
const sigOf = (o: s3.S3Object) => `${o.size}:${o.modified}`
const nameOf = (key: string) => key.slice(PREFIX.length)

const outputs = async (cfg: s3.S3Cfg) => (await s3.list(cfg, PREFIX)).filter((o) => o.key.startsWith(PREFIX) && !o.key.includes('..') && MEDIA.test(o.key) && o.size > 0)

/** Фото на месте и целое: только тогда его можно удалять с диска RunPod. */
const isSaved = (o: s3.S3Object) => {
  const t = load()[o.key]
  try {
    return !!t && t.sig === sigOf(o) && vault.size(t.path) === o.size && !!gallery.byPath(t.path)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- что внутри картинки

/** Текстовые блоки PNG: ComfyUI кладёт туда граф генерации. */
function pngTexts(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  if (data.toString('latin1', 1, 4) !== 'PNG') return out
  for (let p = 8; p + 12 <= data.length;) {
    const n = data.readUInt32BE(p)
    const type = data.toString('latin1', p + 4, p + 8)
    if (type === 'IDAT' || type === 'IEND') break
    if (type === 'tEXt') {
      const body = data.subarray(p + 8, p + 8 + n)
      const z = body.indexOf(0)
      if (z > 0) out[body.toString('latin1', 0, z)] = body.toString('utf-8', z + 1)
    }
    p += n + 12
  }
  return out
}

type Graph = Record<string, { class_type?: string; inputs?: Record<string, any> }>
const NEGATIVE = /\b(watermark|deformed|extra (fingers|limbs)|bad anatomy|low quality|worst quality)\b/i

/** Промпт, модель и seed из графа ComfyUI: идём от сэмплера назад по связям. */
export function metaOf(data: Buffer): { prompt: string; model?: string; seed?: number } {
  let g: Graph
  try {
    g = JSON.parse((pngTexts(data).prompt || '{}').replace(/(?<=[:[,]\s*)(NaN|-?Infinity)(?=\s*[,}\]])/g, 'null'))
  } catch {
    return { prompt: '' }
  }
  const nodes = Object.values(g).filter((n) => n?.inputs)
  const link = (v: unknown) => (Array.isArray(v) && v.length === 2 && g[String(v[0])]?.inputs ? g[String(v[0])] : null)
  const text = (v: unknown, depth = 0): string => {
    if (typeof v === 'string') return v
    const n = link(v)
    if (!n || depth > 15) return ''
    const i = n.inputs!
    const parts = Object.keys(i).filter((k) => /^(text|string|value|prompt|промт)(_?[a-z\d])?$/i.test(k)).sort().map((k) => text(i[k], depth + 1)).filter(Boolean)
    if (parts.length) return parts.join(' ')
    for (const k of Object.keys(i)) if (/^(positive|conditioning|cond)/i.test(k)) {
      const t = text(i[k], depth + 1)
      if (t) return t
    }
    return ''
  }
  const number = (v: unknown, depth = 0): number | undefined => {
    if (typeof v === 'number') return v
    const n = link(v)
    return n && depth < 8 ? number(n.inputs!.seed ?? n.inputs!.noise_seed ?? n.inputs!.value, depth + 1) : undefined
  }
  const samplers = nodes.filter((n) => n.inputs!.positive && ('seed' in n.inputs! || 'noise_seed' in n.inputs!))
  let prompt = samplers.map((n) => text(n.inputs!.positive).trim()).sort((a, b) => b.length - a.length)[0] || ''
  if (!prompt) {
    prompt = nodes.flatMap((n) => Object.entries(n.inputs!).filter(([k, v]) => /^(text|value|string|prompt|промт)$/i.test(k) && typeof v === 'string' && v.length > 25 && !NEGATIVE.test(v)).map(([, v]) => v as string))
      .sort((a, b) => b.length - a.length)[0] || ''
  }
  const file = nodes.map((n) => n.inputs!.unet_name || n.inputs!.ckpt_name).find((v) => typeof v === 'string')
  const seed = samplers.map((n) => number(n.inputs!.seed ?? n.inputs!.noise_seed)).find((v) => v != null)
  return { prompt: prompt.trim().slice(0, 4000), ...(file ? { model: file.split(/[\\/]/).pop()!.replace(/\.\w+$/, '') } : {}), ...(seed != null ? { seed } : {}) }
}

// ---------------------------------------------------------------- загрузка

export interface SyncState { busy: boolean; done: number; total: number; error?: string }
let state: SyncState = { busy: false, done: 0, total: 0 }
let onState: (s: SyncState, changed: boolean) => void = () => {}
export const setListener = (fn: typeof onState) => (onState = fn)
export const getState = () => state
const report = (patch: Partial<SyncState>, changed = false) => {
  state = { ...state, ...patch }
  onState(state, changed)
}

const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function take(cfg: s3.S3Cfg, o: s3.S3Object, dir: string) {
  const name = nameOf(o.key)
  // имена из чужой системы: на Windows часть знаков запрещена
  const parts = name.split('/').map((p) => p.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || '_')
  const to = join(dir, ...parts)
  mkdirSync(dirname(to), { recursive: true })
  const part = `${to}.${createHash('sha1').update(o.key).digest('hex').slice(0, 8)}.part`
  try {
    await s3.download(cfg, o.key, part)
    const size = statSync(part).size
    if (size !== o.size) throw new Error(`${name}: файл ещё пишется (${size} из ${o.size} байт)`)
    const path = freePath(dirname(to), parts[parts.length - 1])
    const meta = /\.png$/i.test(name) ? metaOf(readFileSync(part)) : { prompt: '' }
    renameSync(part, path)
    vault.seal(path)
    // серия — своя папка с номером (Carousel/006); дата отличает её от новой серии с тем же номером после очистки
    const series = /^(.*\/\d+)\/[^/]+$/.exec(name)
    gallery.add({ path, source: 'comfy', ...meta, created: o.modified / 1000, ...(series ? { group: `${series[1]}@${day(o.modified)}` } : {}) })
    load()[o.key] = { sig: sigOf(o), path }
  } finally {
    rmSync(part, { force: true })
  }
}

// загрузка, ручной выбор и очистка — строго по очереди
let queue: Promise<unknown> = Promise.resolve()
const locked = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = queue.catch(() => {}).then(fn)
  queue = next
  return next
}

async function takeAll(cfg: s3.S3Cfg, list: s3.S3Object[], dir: string) {
  if (!list.length) return
  report({ busy: true, done: 0, total: list.length, error: undefined })
  const errors: string[] = []
  let i = 0
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < list.length) {
      const o = list[i++]
      try {
        await take(cfg, o, dir)
      } catch (e) {
        errors.push((e as Error).message)
      }
      report({ done: state.done + 1 }, state.done % 8 === 7)
    }
  }))
  persist()
  report({ busy: false, error: errors.length ? `Не скачано ${errors.length}: ${errors[0]}` : undefined }, true)
}

/** Забрать новое. Возвращает, сколько файлов было новых. */
export const sync = (cfg: s3.S3Cfg, dir: string): Promise<number> => locked(async () => {
  const now = Date.now()
  const all = await outputs(cfg)
  const list = all.filter((o) => !SKIP.test(nameOf(o.key)) && load()[o.key]?.sig !== sigOf(o) && now - o.modified > FRESH).sort((a, b) => a.modified - b.modified)
  await takeAll(cfg, list, dir)
  if (!list.length && state.error) report({ error: undefined })
  // файлов, исчезнувших с диска, больше не помним
  const alive = new Set(all.map((o) => o.key))
  const gone = Object.keys(load()).filter((k) => !alive.has(k))
  gone.forEach((k) => delete load()[k])
  if (gone.length) persist()
  return list.length
})

/** Забрать выбранное вручную (в том числе то, что само не забирается или убрано из галереи). */
export const pick = (cfg: s3.S3Cfg, dir: string, keys: string[]) => locked(async () => {
  const want = new Set(keys)
  await takeAll(cfg, (await outputs(cfg)).filter((o) => want.has(o.key) && !isSaved(o)), dir)
  if (state.error) throw new Error(state.error)
})

// ---------------------------------------------------------------- очистка диска RunPod

export interface CleanInfo { saved: { count: number; size: number }; other: { count: number; size: number; folders: string[] } }
/** Что пользователь видел в окне: удаляем только это, а не то, что ComfyUI успел сохранить позже. */
let shown = new Map<string, string>()

export const cleanInfo = (cfg: s3.S3Cfg): Promise<CleanInfo> => locked(async () => {
  const all = await outputs(cfg)
  shown = new Map(all.map((o) => [o.key, sigOf(o)]))
  const sum = (l: s3.S3Object[]) => ({ count: l.length, size: l.reduce((n, o) => n + o.size, 0) })
  const other = all.filter((o) => !isSaved(o))
  return { saved: sum(all.filter(isSaved)), other: { ...sum(other), folders: [...new Set(other.map((o) => nameOf(o.key).split('/').slice(0, -1)[0] || ''))].filter(Boolean).slice(0, 5) } }
})

/** Удалить показанные результаты. other — и те, которых нет в галерее. */
export const clean = (cfg: s3.S3Cfg, other: boolean): Promise<{ count: number; size: number; failed: number }> => locked(async () => {
  const list = (await outputs(cfg)).filter((o) => shown.get(o.key) === sigOf(o) && (other || isSaved(o)))
  shown = new Map()
  const r = { count: 0, size: 0, failed: 0 }
  let i = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < list.length) {
      const o = list[i++]
      try {
        await s3.drop(cfg, o.key)
        delete load()[o.key]
        r.count++
        r.size += o.size
      } catch {
        r.failed++
      }
    }
  }))
  persist()
  return r
})

// ---------------------------------------------------------------- расписание

/** Пока лаборатория работает — каждые 15 с; при запуске программы и после выключения лаборатории — ещё два прохода
 *  за последними файлами; потом диск не опрашиваем, только раз в 2 минуты смотрим, не включили ли её. */
export function start(o: { cfg(): Promise<s3.S3Cfg> | null; dir(): string; running(): Promise<boolean> }): () => void {
  let passes = 2
  let timer: NodeJS.Timeout | undefined
  let working = false
  const loop = async () => {
    working = true
    let wait = 60_000
    try {
      const cfg = o.cfg()
      if (cfg) {
        const on = await o.running()
        if (on) passes = 2
        if (passes > 0) {
          await sync(await cfg, o.dir())
          if (!on) passes--
        }
        wait = on ? 15_000 : passes > 0 ? FRESH + 5000 : 120_000
      }
    } catch (e) {
      report({ busy: false, error: (e as Error).message })
    }
    working = false
    timer = setTimeout(loop, wait)
  }
  timer = setTimeout(loop, 3000)
  /** лабораторию включили или выключили из программы — не ждём следующего опроса */
  return () => {
    passes = 2
    if (working) return
    clearTimeout(timer)
    timer = setTimeout(loop, 1000)
  }
}
