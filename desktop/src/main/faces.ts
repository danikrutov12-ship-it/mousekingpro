// Сравнение лиц на компьютере пользователя — бесплатно, фото никуда не уходят.
// Модели insightface buffalo_l (копия Immich на Hugging Face, ревизия зафиксирована, sha256 проверяется):
//   SCRFD-10G — находит лица и 5 точек (глаза, нос, уголки рта); ArcFace R50 — «отпечаток» лица из 512 чисел.
// Сходство = косинус отпечатков. Движок — onnxruntime-web (WebAssembly): одинаково на Windows и Linux, без нативных модулей.
// Модели (~190 МБ) скачиваются один раз при первом использовании в <APP_DIR>/models/faces.
// Лицензия моделей insightface — только некоммерческое использование (см. docs/STATUS.md).
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { nativeImage } from 'electron'
import { APP_DIR } from './config'

const DIR = join(APP_DIR, 'models', 'faces')
const REV = 'd09715916a0778919a770c343533641e250b8699'
const MODELS = {
  det: { url: `https://huggingface.co/immich-app/buffalo_l/resolve/${REV}/detection/model.onnx`, size: 16923827,
    sha: '5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91' },
  rec: { url: `https://huggingface.co/immich-app/buffalo_l/resolve/${REV}/recognition/model.onnx`, size: 174383860,
    sha: '4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43' },
}
export const MODELS_MB = Math.round((MODELS.det.size + MODELS.rec.size) / 1e6)

export interface Face {
  /** рамка лица в пикселях исходного файла */
  box: [number, number, number, number]
  score: number
  /** глаза, нос, уголки рта — в пикселях исходного файла */
  kps: number[]
  /** нормированный отпечаток (512) */
  emb: Float32Array
}

const path = (k: keyof typeof MODELS) => join(DIR, k + '.onnx')
export const ready = () => (Object.keys(MODELS) as (keyof typeof MODELS)[]).every((k) => existsSync(path(k)) && statSync(path(k)).size === MODELS[k].size)

// ---------------------------------------------------------------- модели

let downloading: Promise<void> | null = null

/** Скачать модели (если ещё нет). progress — проценты для интерфейса. */
export function ensureModels(progress?: (pct: number) => void): Promise<void> {
  if (ready()) return Promise.resolve()
  downloading ??= (async () => {
    mkdirSync(DIR, { recursive: true })
    const total = MODELS.det.size + MODELS.rec.size
    let done = 0
    for (const k of ['det', 'rec'] as const) {
      const m = MODELS[k]
      if (existsSync(path(k)) && statSync(path(k)).size === m.size) { done += m.size; continue }
      const part = path(k) + '.part'
      const res = await fetch(m.url, { headers: { 'User-Agent': 'mouse-king-pro' } })
      if (!res.ok || !res.body) throw new Error(`Не скачать модель лиц: HTTP ${res.status}`)
      const hash = createHash('sha256')
      const out = createWriteStream(part)
      let last = 0
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        hash.update(chunk)
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r))
        done += chunk.length
        const pct = Math.floor((done / total) * 100)
        if (pct !== last) progress?.((last = pct))
      }
      await new Promise<void>((r, j) => out.end((e?: Error) => (e ? j(e) : r())))
      if (hash.digest('hex') !== m.sha) {
        rmSync(part, { force: true })
        throw new Error('Модель лиц скачалась с ошибкой (не совпала контрольная сумма) — попробуйте ещё раз')
      }
      renameSync(part, path(k))
    }
  })().finally(() => (downloading = null))
  return downloading
}

// ---------------------------------------------------------------- движок

type Ort = typeof import('onnxruntime-web')
let ortP: Promise<Ort> | null = null
let sessions: Promise<{ ort: Ort; det: any; rec: any }> | null = null

function loadOrt(): Promise<Ort> {
  ortP ??= (async () => {
    const ort: Ort = require('onnxruntime-web')
    // в собранной программе файлы движка лежат распакованными рядом с app.asar (asarUnpack)
    const dist = dirname(require.resolve('onnxruntime-web')).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    // file:// — иначе на Windows путь «C:\…» не загрузится как модуль
    ort.env.wasm.wasmPaths = require('node:url').pathToFileURL(dist).href + '/'
    ort.env.wasm.numThreads = Math.max(1, Math.min(4, (require('node:os').availableParallelism?.() || 2) - 1))
    ort.env.logLevel = 'error'
    return ort
  })()
  return ortP
}

function engine() {
  sessions ??= (async () => {
    if (!ready()) throw new Error('Модели лиц не скачаны')
    const ort = await loadOrt()
    const det = await ort.InferenceSession.create(readFileSync(path('det')))
    const rec = await ort.InferenceSession.create(readFileSync(path('rec')))
    return { ort, det, rec }
  })().catch((e) => {
    sessions = null
    throw e
  })
  return sessions
}

// ---------------------------------------------------------------- картинка

interface Bitmap { px: Buffer; w: number; h: number; scale: number }

/** Поворот из EXIF (JPEG с телефона): nativeImage его не применяет, а лицо «на боку» не находится. */
function exifOrientation(file: string): number {
  try {
    const b = readFileSync(file).subarray(0, 128 * 1024)
    if (b[0] !== 0xff || b[1] !== 0xd8) return 1
    let i = 2
    while (i + 4 < b.length) {
      if (b[i] !== 0xff) return 1
      const marker = b[i + 1]
      const len = b.readUInt16BE(i + 2)
      if (marker === 0xe1 && b.toString('latin1', i + 4, i + 8) === 'Exif') {
        const t = i + 10
        const le = b.toString('latin1', t, t + 2) === 'II'
        const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o))
        const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o))
        const ifd = t + u32(t + 4)
        const n = u16(ifd)
        for (let k = 0; k < n; k++) {
          const e = ifd + 2 + k * 12
          if (u16(e) === 0x0112) return u16(e + 8)
        }
        return 1
      }
      i += 2 + len
    }
  } catch { /* не JPEG или битый файл */ }
  return 1
}

/** BGRA-растр (повёрнутый по EXIF, не больше max px по длинной стороне) и масштаб к исходным координатам. */
function load(file: string, max = 1600): Bitmap {
  let img = nativeImage.createFromPath(file)
  if (img.isEmpty()) throw new Error(`Не открыть картинку: ${file}`)
  const { width, height } = img.getSize()
  const k = Math.min(1, max / Math.max(width, height))
  if (k < 1) img = img.resize({ width: Math.round(width * k), height: Math.round(height * k), quality: 'good' })
  let { width: w, height: h } = img.getSize()
  let px = img.toBitmap()
  const o = exifOrientation(file)
  if (o === 3 || o === 6 || o === 8) {
    const out = Buffer.alloc(px.length)
    const nw = o === 3 ? w : h
    const nh = o === 3 ? h : w
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [nx, ny] = o === 3 ? [w - 1 - x, h - 1 - y] : o === 6 ? [h - 1 - y, x] : [y, w - 1 - x]
        px.copy(out, (ny * nw + nx) * 4, (y * w + x) * 4, (y * w + x) * 4 + 4)
      }
    }
    px = out
    w = nw
    h = nh
  }
  return { px, w, h, scale: k }
}

/** Билинейная выборка канала c (0=B,1=G,2=R) в точке (x, y). */
function sample(b: Bitmap, x: number, y: number, c: number): number {
  if (x < 0 || y < 0 || x > b.w - 1 || y > b.h - 1) return 0
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, b.w - 1)
  const y1 = Math.min(y0 + 1, b.h - 1)
  const fx = x - x0
  const fy = y - y0
  const p = (xx: number, yy: number) => b.px[(yy * b.w + xx) * 4 + c]
  return (p(x0, y0) * (1 - fx) + p(x1, y0) * fx) * (1 - fy) + (p(x0, y1) * (1 - fx) + p(x1, y1) * fx) * fy
}

// ---------------------------------------------------------------- поиск лиц (SCRFD)

const DET = 640

async function detect(b: Bitmap): Promise<{ box: number[]; score: number; kps: number[] }[]> {
  const { ort, det } = await engine()
  // вписываем в 640×640 (остаток — чёрное поле, как в insightface)
  const s = DET / Math.max(b.w, b.h)
  const small = nativeImage.createFromBitmap(b.px, { width: b.w, height: b.h })
    .resize({ width: Math.max(1, Math.round(b.w * s)), height: Math.max(1, Math.round(b.h * s)), quality: 'good' })
  const { width: sw, height: sh } = small.getSize()
  const px = small.toBitmap()
  const plane = DET * DET
  const data = new Float32Array(3 * plane).fill(-127.5 / 128)
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4
      const o = y * DET + x
      data[o] = (px[i + 2] - 127.5) / 128
      data[plane + o] = (px[i + 1] - 127.5) / 128
      data[2 * plane + o] = (px[i] - 127.5) / 128
    }
  }
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, DET, DET]) })
  // выходы: по шагу сетки 8/16/32 — оценки (…,1), рамки (…,4), точки (…,10)
  const by: Record<number, { s?: Float32Array; b?: Float32Array; k?: Float32Array }> = {}
  for (const t of Object.values(out) as any[]) {
    const [n, d] = t.dims
    const stride = Math.round(Math.sqrt((DET * DET * 2) / n))
    const g = (by[stride] ??= {})
    if (d === 1) g.s = t.data
    else if (d === 4) g.b = t.data
    else if (d === 10) g.k = t.data
  }
  const found: { box: number[]; score: number; kps: number[] }[] = []
  for (const [st, g] of Object.entries(by)) {
    const stride = Number(st)
    const cells = DET / stride
    if (!g.s || !g.b || !g.k) continue
    for (let a = 0; a < g.s.length; a++) {
      const score = g.s[a]
      if (score < 0.5) continue
      const cell = a >> 1 // два «якоря» на клетку
      const cx = (cell % cells) * stride
      const cy = Math.floor(cell / cells) * stride
      const box = [cx - g.b[a * 4] * stride, cy - g.b[a * 4 + 1] * stride, cx + g.b[a * 4 + 2] * stride, cy + g.b[a * 4 + 3] * stride].map((v) => v / s)
      const kps: number[] = []
      for (let j = 0; j < 5; j++) kps.push((cx + g.k[a * 10 + j * 2] * stride) / s, (cy + g.k[a * 10 + j * 2 + 1] * stride) / s)
      found.push({ box, score, kps })
    }
  }
  // убираем повторы одного лица
  found.sort((p, q) => q.score - p.score)
  const keep: typeof found = []
  const area = (r: number[]) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1])
  for (const f of found) {
    const dup = keep.some((k) => {
      const ix = Math.max(0, Math.min(f.box[2], k.box[2]) - Math.max(f.box[0], k.box[0]))
      const iy = Math.max(0, Math.min(f.box[3], k.box[3]) - Math.max(f.box[1], k.box[1]))
      const inter = ix * iy
      return inter / (area(f.box) + area(k.box) - inter) > 0.4
    })
    if (!dup) keep.push(f)
  }
  return keep
}

// ---------------------------------------------------------------- выравнивание и отпечаток (ArcFace)

const ARC = [38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366, 41.5493, 92.3655, 70.7299, 92.2041]

/** Подобие (поворот+масштаб+сдвиг) src→dst по методу наименьших квадратов: [a, b, tx, ty], x' = a·x − b·y + tx. */
function similarity2d(src: number[], dst: number[]): number[] {
  const n = src.length / 2
  let sx = 0, sy = 0, dx = 0, dy = 0
  for (let i = 0; i < n; i++) { sx += src[2 * i]; sy += src[2 * i + 1]; dx += dst[2 * i]; dy += dst[2 * i + 1] }
  sx /= n; sy /= n; dx /= n; dy /= n
  let num1 = 0, num2 = 0, den = 0
  for (let i = 0; i < n; i++) {
    const x = src[2 * i] - sx, y = src[2 * i + 1] - sy, u = dst[2 * i] - dx, v = dst[2 * i + 1] - dy
    num1 += x * u + y * v
    num2 += x * v - y * u
    den += x * x + y * y
  }
  const a = num1 / den
  const b = num2 / den
  return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)]
}

/** Выровненное лицо size×size (BGRA). Сглаживание: по нескольку выборок на пиксель, если лицо в кадре крупнее. */
function warp(b: Bitmap, kps: number[], size: number, zoomOut = 1): Buffer {
  const dst = ARC.map((v) => ((v - 56) / zoomOut + 56) * size / 112)
  const [a, bb, tx, ty] = similarity2d(kps, dst)
  const det = a * a + bb * bb
  // обратное преобразование dst→src
  const ia = a / det, ib = -bb / det
  const itx = -(ia * tx - ib * ty), ity = -(ib * tx + ia * ty)
  const zoom = 1 / Math.sqrt(det) // пикселей исходника на пиксель результата
  const n = Math.max(1, Math.min(4, Math.ceil(zoom)))
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0]
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const u = x + (sx + 0.5) / n - 0.5, v = y + (sy + 0.5) / n - 0.5
          const X = ia * u - ib * v + itx, Y = ib * u + ia * v + ity
          for (let c = 0; c < 3; c++) acc[c] += sample(b, X, Y, c)
        }
      }
      const o = (y * size + x) * 4
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(acc[c] / (n * n))
      out[o + 3] = 255
    }
  }
  return out
}

async function embed(b: Bitmap, kps: number[]): Promise<Float32Array> {
  const { ort, rec } = await engine()
  const px = warp(b, kps, 112)
  const plane = 112 * 112
  const data = new Float32Array(3 * plane)
  for (let i = 0; i < plane; i++) {
    data[i] = (px[i * 4 + 2] - 127.5) / 127.5
    data[plane + i] = (px[i * 4 + 1] - 127.5) / 127.5
    data[2 * plane + i] = (px[i * 4] - 127.5) / 127.5
  }
  const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, 112, 112]) })
  const v = Float32Array.from((Object.values(out)[0] as any).data as Float32Array)
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < v.length; i++) v[i] /= norm
  return v
}

/** Самопроверка движка (CI на Windows и Linux): скачать только модель поиска лиц и прогнать её на картинке. */
export async function selfTest(image: string): Promise<string> {
  const t0 = Date.now()
  const m = MODELS.det
  if (!(existsSync(path('det')) && statSync(path('det')).size === m.size)) {
    mkdirSync(DIR, { recursive: true })
    const res = await fetch(m.url, { headers: { 'User-Agent': 'mouse-king-pro' } })
    const buf = Buffer.from(await res.arrayBuffer())
    if (createHash('sha256').update(buf).digest('hex') !== m.sha) throw new Error('контрольная сумма модели не совпала')
    require('node:fs').writeFileSync(path('det'), buf)
  }
  const ort = await loadOrt()
  const det = await ort.InferenceSession.create(readFileSync(path('det')))
  sessions = Promise.resolve({ ort, det, rec: null })
  const found = await detect(load(image))
  sessions = null
  return `ok: движок лиц работает, потоков ${ort.env.wasm.numThreads}, лиц на тестовой картинке ${found.length}, ${Date.now() - t0} мс`
}

// ---------------------------------------------------------------- снаружи

const cache = new Map<string, Face[]>()
let queue: Promise<unknown> = Promise.resolve()

/** Все лица на картинке (крупные первыми). Вызовы идут по очереди — движок один. */
export function faces(file: string): Promise<Face[]> {
  const st = statSync(file)
  const key = `${file}|${st.size}|${st.mtimeMs}`
  const hit = cache.get(key)
  if (hit) return Promise.resolve(hit)
  const run = queue.then(async () => {
    const b = load(file)
    const found = await detect(b)
    found.sort((p, q) => (q.box[2] - q.box[0]) * (q.box[3] - q.box[1]) - (p.box[2] - p.box[0]) * (p.box[3] - p.box[1]))
    const list: Face[] = []
    // мелкие «лица» (портрет на стене, рисунок на футболке) не считаем
    const big = found.filter((f) => (f.box[2] - f.box[0]) / b.scale >= 24)
    const sure = big.filter((f) => f.score >= 0.6)
    for (const f of (sure.length ? sure : big.slice(0, 1)).slice(0, 8)) {
      list.push({ box: f.box.map((v) => v / b.scale) as Face['box'], score: f.score, kps: f.kps.map((v) => v / b.scale), emb: await embed(b, f.kps) })
    }
    if (cache.size > 500) cache.clear()
    cache.set(key, list)
    return list
  })
  queue = run.catch(() => {})
  return run
}

export const similarity = (a: Float32Array, b: Float32Array) => {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

/** Среднее нескольких отпечатков (нормированное) — «образ» человека по набору фото. */
export function centroid(list: Float32Array[]): Float32Array {
  const c = new Float32Array(512)
  for (const e of list) for (let i = 0; i < 512; i++) c[i] += e[i]
  let n = 0
  for (const x of c) n += x * x
  n = Math.sqrt(n) || 1
  return c.map((x) => x / n)
}

/** Шкала для ArcFace (buffalo_l): у одного человека на разных фото обычно 0.5–0.8, у разных людей — ниже 0.25. */
export function verdict(s: number): string {
  if (s >= 0.6) return 'очень похоже — уверенно один человек'
  if (s >= 0.45) return 'похоже — скорее всего один человек'
  if (s >= 0.3) return 'есть общее, но уверенности нет'
  return 'не похоже — скорее разные люди'
}

/** Выровненные лица в ряд (PNG) — показать пользователю, что именно сравнивалось. */
export function sheet(items: { file: string; face: Face }[], size = 256): Buffer {
  const gap = 8
  const W = items.length * size + (items.length - 1) * gap
  const out = Buffer.alloc(W * size * 4, 255)
  items.forEach(({ file, face }, k) => {
    const b = load(file, 3000)
    const px = warp(b, face.kps.map((v) => v * b.scale), size, 1.5)
    for (let y = 0; y < size; y++) px.copy(out, (y * W + k * (size + gap)) * 4, y * size * 4, (y + 1) * size * 4)
  })
  return nativeImage.createFromBitmap(out, { width: W, height: size }).toPNG()
}

export const toB64 = (e: Float32Array) => Buffer.from(e.buffer, e.byteOffset, e.byteLength).toString('base64')
export const fromB64 = (s: string) => {
  const b = Buffer.from(s, 'base64')
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}
