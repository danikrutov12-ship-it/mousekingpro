// «Картинка Pro»: генерация на своём RunPod Serverless (worker-comfyui) — воркфлоу ComfyUI в формате API.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeImage } from 'electron'
import { canFaceFix, proModel, type ProModel, type ProParams } from '@shared/runpod'
import type { RunpodSpendInfo } from '@shared/types'
import { keepOriginal } from './blend'
import { buildWorkflow, upscaleWorkflow } from './workflows'

// ---------------------------------------------------------------- клиент RunPod

export interface RunpodCfg { key: string; endpoint: string }

const API = 'https://api.runpod.ai/v2'

export async function call(cfg: RunpodCfg, path: string, body?: unknown) {
  const r = await fetch(`${API}/${cfg.endpoint}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  })
  const text = await r.text()
  if (!r.ok) {
    const hint = r.status === 401 ? 'Ключ RunPod не подошёл — проверьте его в настройках.'
      : r.status === 404 ? 'Эндпоинт RunPod не найден — проверьте его ID в настройках.' : ''
    throw new Error(`RunPod ${r.status}: ${hint || text.slice(0, 300)}`)
  }
  return text ? JSON.parse(text) : {}
}

/** Состояние эндпоинта: сколько рабочих готово, просыпается, в очереди. */
export const health = (cfg: RunpodCfg) => call(cfg, '/health')

/** Найти эндпоинт по имени в аккаунте (для «Макс. качества» — отдельный, с видеокартами 48 ГБ+). */
const found = new Map<string, string>()
export async function endpointByName(key: string, name: string): Promise<string | null> {
  if (found.has(name)) return found.get(name)!
  const id = (await account(key)).endpoints.find((e) => e.name === name)?.id ?? null
  if (id) found.set(name, id)
  return id
}

export interface RunpodAccount {
  endpoints: { id: string; name: string; networkVolumeId: string | null }[]
  networkVolumes: { id: string; name: string; dataCenterId: string }[]
}

/** Эндпоинты и сетевые диски аккаунта — через GraphQL: он надёжнее REST (rest.runpod.io бывал недоступен целиком). */
export async function account(key: string): Promise<RunpodAccount> {
  const r = await fetch('https://api.runpod.io/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query { myself { endpoints { id name networkVolumeId } networkVolumes { id name dataCenterId } } }' }),
    signal: AbortSignal.timeout(20_000),
  })
  const d = await r.json().catch(() => null)
  const me = d?.data?.myself
  if (!r.ok || !me) throw new Error(r.status === 401 ? 'Ключ RunPod не подошёл' : `RunPod не ответил (${r.status})`)
  return { endpoints: me.endpoints || [], networkVolumes: me.networkVolumes || [] }
}

/** Баланс аккаунта RunPod (GraphQL). */
export async function balance(key: string): Promise<number | null> {
  const r = await fetch('https://api.runpod.io/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query { myself { clientBalance } }' }), signal: AbortSignal.timeout(20_000),
  })
  const d = await r.json().catch(() => null)
  return d?.data?.myself?.clientBalance ?? null
}

/** Расходы без подсчёта картинок (его добавляет index.ts по галерее). */
export type RunpodSpend = Omit<RunpodSpendInfo, 'images'>

async function rest(key: string, path: string) {
  const r = await fetch(`https://rest.runpod.io/v1/${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(`RunPod ${r.status}`)
  return r.json()
}

/** Расходы RunPod: видеокарты (по типам), диск, текущая ставка и баланс. */
export async function spend(key: string): Promise<RunpodSpend> {
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
  const today = now.toISOString().slice(0, 10)
  const q = `bucketSize=day&startTime=${start}&endTime=${now.toISOString()}`
  const [gpu, disk, me] = await Promise.all([
    rest(key, `billing/endpoints?${q}&grouping=gpuTypeId`) as Promise<{ amount: number; timeBilledMs: number; gpuTypeId: string; time: string }[]>,
    (rest(key, `billing/networkvolumes?${q}`) as Promise<{ amount: number }[]>).catch(() => []),
    fetch('https://api.runpod.io/graphql', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'query { myself { clientBalance currentSpendPerHr } }' }), signal: AbortSignal.timeout(20_000),
    }).then((r) => r.json()).then((d) => d?.data?.myself).catch(() => null),
  ])
  const by = new Map<string, { usd: number; sec: number }>()
  let month = 0, todaySum = 0
  for (const b of gpu) {
    month += b.amount
    if (String(b.time).startsWith(today)) todaySum += b.amount
    const name = String(b.gpuTypeId || '—').replace(/^NVIDIA (GeForce )?/, '')
    const g = by.get(name) || { usd: 0, sec: 0 }
    g.usd += b.amount
    g.sec += (b.timeBilledMs || 0) / 1000
    by.set(name, g)
  }
  return {
    today: todaySum, month, disk: disk.reduce((s, b) => s + (b.amount || 0), 0),
    perHour: me?.currentSpendPerHr ?? null, balance: me?.clientBalance ?? null,
    gpus: [...by].map(([name, g]) => ({ name, ...g })).sort((a, b) => b.usd - a.usd),
  }
}

/** Фото для отправки: длинная сторона до 1536 px, JPEG — чтобы запрос уложился в лимит RunPod (10 МБ). */
function prepImage(path: string): string {
  const img = nativeImage.createFromPath(path)
  if (img.isEmpty()) return readFileSync(path).toString('base64')
  const { width, height } = img.getSize()
  const k = Math.min(1, 1536 / Math.max(width, height))
  const out = k < 1 ? img.resize({ width: Math.round(width * k), height: Math.round(height * k), quality: 'best' }) : img
  return out.toJPEG(94).toString('base64')
}

/** Понятный текст для частых ошибок ComfyUI: нет файла LoRA или модели на диске RunPod. */
function friendlyError(err: string): string | null {
  const m = /(lora_name|unet_name|ckpt_name|clip_name|vae_name|model_name): '([^']+)' not in \[([^\]]*)\]/.exec(err)
  if (!m) return null
  const have = m[3].replace(/'/g, '').split(',').map((s) => s.trim()).filter(Boolean)
  if (m[1] === 'lora_name') {
    const list = have.filter((n) => !/Lightning/i.test(n))
    return `LoRA «${m[2]}» нет на диске RunPod (папка models/loras).` + (list.length ? ` Есть: ${list.join(', ')}` : ' Там пока нет ни одной своей LoRA.')
  }
  return `На диске RunPod нет файла модели «${m[2]}» — модели нужно докачать.`
}

export interface ProResult {
  paths: string[]; seconds: number; cold: boolean
  /** «Сохранять исходник»: доля кадра, взятая из генерации (null — не применялось или изменилось почти всё) */
  kept?: number | null
  /** «Уточнить лицо»: сколько лиц перерисовано (undefined — не включено) */
  faces?: number
}

/** Совместить генерацию с исходным фото и взять из неё только изменённое. Размер — больший из двух. */
export function keepSource(photo: string, png: Buffer): { png: Buffer; changed: number } | null {
  try {
    let orig = nativeImage.createFromPath(photo)
    let gen = nativeImage.createFromBuffer(png)
    if (orig.isEmpty() || gen.isEmpty()) return null
    const o = orig.getSize(), g = gen.getSize()
    const r0 = o.width / o.height, r1 = g.width / g.height
    if (Math.abs(Math.log(r0 / r1)) > 0.05) return null // кадр другой формы — это уже не та же картинка
    if (g.width * g.height > o.width * o.height) orig = orig.resize({ width: g.width, height: g.height, quality: 'best' })
    else gen = gen.resize({ width: o.width, height: o.height, quality: 'best' })
    const { width, height } = orig.getSize()
    const r = keepOriginal({ data: orig.toBitmap(), width, height }, { data: gen.toBitmap(), width, height })
    if (!r) return null
    return { png: nativeImage.createFromBitmap(Buffer.from(r.out.data.buffer), { width, height }).toPNG(), changed: r.changed }
  } catch {
    return null
  }
}

type Status = (s: string) => void

/** Одна задача на RunPod: отправить граф с картинками, дождаться, вернуть PNG. */
async function runJob(cfg: RunpodCfg, workflow: unknown, images: { name: string; image: string }[], status: Status,
  stopped: () => boolean, label: string, cold = false): Promise<{ pngs: Buffer[]; ms: number }> {
  const job = await call(cfg, '/run', { input: { workflow, images } })
  const started = Date.now()
  let netErrors = 0
  for (;;) {
    if (stopped()) {
      await call(cfg, `/cancel/${job.id}`, {}).catch(() => {})
      throw new Error('Остановлено')
    }
    await new Promise((r) => setTimeout(r, 2000))
    // сбой сети при опросе не должен терять уже идущую (и оплаченную) задачу — пробуем ещё, до ~1 минуты подряд
    let s: any
    try {
      s = await call(cfg, `/status/${job.id}`)
      netErrors = 0
    } catch (e) {
      if (++netErrors > 30) throw e
      status(`Нет связи с RunPod, повторяю… (${netErrors})`)
      continue
    }
    const sec = Math.round((Date.now() - started) / 1000)
    if (s.status === 'IN_QUEUE') status(cold ? `Включаю видеокарту… ${sec} с` : `В очереди… ${sec} с`)
    else if (s.status === 'IN_PROGRESS') status(`${label}… ${sec} с`)
    else if (s.status === 'COMPLETED') {
      const imgs: { filename: string; type: string; data: string }[] = s.output?.images || []
      if (!imgs.length) throw new Error('RunPod завершил задачу без картинки: ' + JSON.stringify(s.output).slice(0, 300))
      return { pngs: imgs.map((im) => Buffer.from(im.data, 'base64')), ms: s.executionTime || 0 }
    } else if (['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(s.status)) {
      const err = typeof s.error === 'string' ? s.error : JSON.stringify(s.error || s.output || {})
      throw new Error(friendlyError(err) || `RunPod: ${s.status} — ${err.slice(0, 500)}`)
    }
  }
}

/** Насколько перерисовывать лицо: достаточно, чтобы LoRA прорисовала черты, но поза, свет и цвет остались. */
const FACE_STRENGTH = 0.45
/** Квадрат вокруг лица — во столько раз шире самого лица (лоб, волосы, подбородок и немного фона для стыка). */
const FACE_CONTEXT = 2.2
/** Лица крупнее этого (сторона квадрата, px) не перерисовываем: модель рисует ~1024 px — выигрыша не будет. */
const FACE_MAX_SIDE = 820

/** «Уточнить лицо»: каждое заметное лицо вырезается квадратом, перерисовывается в ~1 МП той же моделью с LoRA
 *  и промптом (img2img), уменьшается обратно и вклеивается с мягким краем. Лица ищутся локально (faces.ts). */
async function fixFaces(cfg: RunpodCfg, p: ProParams, png: Buffer, tmpDir: string, status: Status, stopped: () => boolean): Promise<{ png: Buffer; fixed: number; ms: number }> {
  const faces = await import('./faces')
  if (!faces.ready()) {
    status('Уточнить лицо: модели лиц не скачаны — пропускаю')
    return { png, fixed: 0, ms: 0 }
  }
  mkdirSync(tmpDir, { recursive: true })
  const src = join(tmpDir, `face-src-${Date.now()}.png`)
  writeFileSync(src, png)
  let img = nativeImage.createFromBuffer(png)
  const { width: W, height: H } = img.getSize()
  // только главное лицо (и другие почти такого же размера — двое в кадре на равных): прохожих на фоне не трогаем,
  // иначе LoRA персонажа сделает их всех похожими на него
  const all = (await faces.faces(src)).filter((f) => f.score >= 0.6)
  const width = (f: (typeof all)[0]) => f.box[2] - f.box[0]
  const found = all.filter((f) => width(f) >= width(all[0]) * 0.85).slice(0, 3)
  rmSync(src, { force: true })
  const boxes = found.map((f) => {
    const [x1, y1, x2, y2] = f.box
    const side = Math.round(Math.min(W, H, Math.max(x2 - x1, y2 - y1) * FACE_CONTEXT))
    const cx = (x1 + x2) / 2
    const cy = (y1 + y2) / 2 - (y2 - y1) * 0.05 // чуть выше центра: волосы важнее шеи
    const x = Math.round(Math.max(0, Math.min(W - side, cx - side / 2)))
    const y = Math.round(Math.max(0, Math.min(H - side, cy - side / 2)))
    return { x, y, side }
  }).filter((b) => b.side >= 48 && b.side <= FACE_MAX_SIDE)
  if (!boxes.length) {
    status(found.length ? 'Лица и так крупные — уточнять нечего' : 'Лиц не найдено — уточнять нечего')
    return { png, fixed: 0, ms: 0 }
  }
  const base = img.toBitmap()
  let ms = 0
  for (const [k, b] of boxes.entries()) {
    const crop = img.crop({ x: b.x, y: b.y, width: b.side, height: b.side })
    // «Текстура» — та же, что у всей картинки, иначе лицо будет глаже или резче остального
    const face = { ...p, strength: FACE_STRENGTH, seed: undefined, upscale: false, faceFix: false }
    const r = await runJob(cfg, buildWorkflow(face, ['face.png']), [{ name: 'face.png', image: crop.toPNG().toString('base64') }],
      status, stopped, boxes.length > 1 ? `Уточняю лицо ${k + 1} из ${boxes.length}` : 'Уточняю лицо')
    ms += r.ms
    const redrawn = nativeImage.createFromBuffer(r.pngs[0]).resize({ width: b.side, height: b.side, quality: 'best' }).toBitmap()
    // мягкий край: внутри круга 60% — новое лицо целиком, к краю квадрата плавно переходим в исходник
    for (let y = 0; y < b.side; y++) {
      for (let x = 0; x < b.side; x++) {
        const dx = (x + 0.5) / b.side * 2 - 1
        const dy = (y + 0.5) / b.side * 2 - 1
        const d = Math.sqrt(dx * dx + dy * dy)
        const t = Math.min(1, Math.max(0, (d - 0.6) / 0.38))
        const a = 1 - t * t * (3 - 2 * t)
        if (a <= 0) continue
        const o = ((b.y + y) * W + (b.x + x)) * 4
        const i = (y * b.side + x) * 4
        for (let c = 0; c < 3; c++) base[o + c] = Math.round(redrawn[i + c] * a + base[o + c] * (1 - a))
      }
    }
  }
  img = nativeImage.createFromBitmap(base, { width: W, height: H })
  return { png: img.toPNG(), fixed: boxes.length, ms }
}

/** Запуск: отправить воркфлоу, ждать результат, сохранить картинки. */
export async function generate(
  cfg: RunpodCfg, p: ProParams, photos: string[], outDir: string,
  status: (s: string) => void, stopped: () => boolean,
): Promise<ProResult> {
  const m: ProModel = proModel(p.model)
  if (m.kind === 'edit' && !photos.length) throw new Error(`${m.name} правит фото — прикрепите хотя бы одно`)
  const faceFix = !!p.faceFix && canFaceFix(m)
  // с «Уточнить лицо» увеличение — отдельным шагом в конце: лица перерисовываются в исходном размере
  const main = faceFix && p.upscale ? { ...p, upscale: false } : p
  const names = photos.slice(0, m.maxRefs).map((_, i) => `ref_${i + 1}.jpg`)
  const workflow = buildWorkflow(main, names)
  const images = photos.slice(0, m.maxRefs).map((path, i) => ({ name: names[i], image: prepImage(path) }))
  const h = await health(cfg).catch(() => null)
  const cold = !!h && !(h.workers?.idle > 0) && !(h.workers?.running > 0)
  status(cold ? 'Включаю видеокарту на RunPod (первый запуск после простоя — до 1–2 минут)…' : 'Отправляю на RunPod…')
  const r = await runJob(cfg, workflow, images, status, stopped, 'Генерирую на RunPod', cold)
  let ms = r.ms
  let fixed: number | undefined
  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  let kept: number | null = null
  const paths: string[] = []
  for (const [i, raw] of r.pngs.entries()) {
    const path = join(outDir, `pro-${m.id}-${stamp}${r.pngs.length > 1 ? '-' + (i + 1) : ''}.png`)
    let png: Buffer = raw
    if (m.kind === 'edit' && p.keep && photos[0]) {
      status('Переношу изменения на исходное фото…')
      const k = keepSource(photos[0], png)
      if (k) [png, kept] = [k.png, k.changed]
    }
    if (faceFix) {
      status('Ищу лица…')
      const f = await fixFaces(cfg, p, png, join(outDir, '.tmp'), status, stopped)
      png = f.png
      fixed = (fixed || 0) + f.fixed
      ms += f.ms
      if (p.upscale) {
        const u = await runJob(cfg, upscaleWorkflow('in.png'), [{ name: 'in.png', image: png.toString('base64') }], status, stopped, 'Увеличиваю ×2')
        png = u.pngs[0]
        ms += u.ms
      }
    }
    writeFileSync(path, png)
    paths.push(path)
  }
  return { paths, seconds: Math.round(ms / 1000), cold, kept, faces: fixed }
}
