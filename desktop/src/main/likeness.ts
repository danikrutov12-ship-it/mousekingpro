// Сходство лиц для «Обучения LoRA» (локально, через faces.ts):
//  • проверка набора: на каком фото лица нет, где их несколько, какое фото «выбивается» из остальных;
//  • оценка обучения: насколько лицо на пробных картинках каждого шага похоже на человека из набора.
// «Образ» человека — среднее отпечатков лиц всех фото набора (кроме исключённых).
// Кэш: <проект>/faces.json (по фото набора) и <обучение>/likeness.json (по пробным картинкам).
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LoraFaceCheck, LoraLikeness } from '@shared/lora'
import * as faces from './faces'
import * as lora from './lora'

interface CachedFace { key: string; faces: number; emb?: string }

const readJson = <T>(f: string, def: T): T => {
  try {
    return JSON.parse(readFileSync(f, 'utf-8'))
  } catch {
    return def
  }
}
const keyOf = (f: string) => {
  const st = statSync(f)
  return `${st.size}|${Math.round(st.mtimeMs)}`
}

/** Самое крупное лицо каждого фото набора (с кэшем на диске). */
async function datasetFaces(pid: string, progress?: (done: number, total: number) => void) {
  const p = lora.get(pid)
  const cacheFile = join(lora.folderOf(pid), 'faces.json')
  const cache = readJson<Record<string, CachedFace>>(cacheFile, {})
  const out: Record<string, { faces: number; emb?: Float32Array; excluded: boolean }> = {}
  let done = 0
  let dirty = false
  for (const it of p.items) {
    const f = lora.itemPath(pid, it)
    if (!existsSync(f)) continue
    const key = keyOf(f)
    let c = cache[it.file]
    if (!c || c.key !== key) {
      const list = await faces.faces(f)
      c = cache[it.file] = { key, faces: list.length, emb: list[0] ? faces.toB64(list[0].emb) : undefined }
      dirty = true
    }
    out[it.id] = { faces: c.faces, emb: c.emb ? faces.fromB64(c.emb) : undefined, excluded: !!it.excluded }
    progress?.(++done, p.items.length)
  }
  if (dirty) writeFileSync(cacheFile, JSON.stringify(cache))
  return out
}

/** Проверка набора: сходство каждого фото с «образом» по остальным фото (без самого себя). */
export async function checkDataset(pid: string, progress?: (done: number, total: number) => void): Promise<LoraFaceCheck> {
  const all = await datasetFaces(pid, progress)
  const ref = Object.values(all).filter((x) => !x.excluded && x.emb)
  const sum = new Float32Array(512)
  for (const x of ref) for (let i = 0; i < 512; i++) sum[i] += x.emb![i]
  const items: LoraFaceCheck['items'] = {}
  for (const [id, x] of Object.entries(all)) {
    let sim: number | null = null
    if (x.emb && ref.length >= 2) {
      // «образ» без этого фото — иначе каждое фото похоже само на себя
      const own = !x.excluded
      const c = faces.centroid([own ? sum.map((v, i) => v - x.emb![i]) : sum])
      sim = Math.round(faces.similarity(x.emb, c) * 100) / 100
    }
    items[id] = { faces: x.faces, sim }
  }
  return { items, ref: ref.length, at: Date.now() }
}

/** Сходство пробных картинок обучения с человеком из набора: по каждой картинке и в среднем по шагу. */
export async function trainingLikeness(pid: string, tid: string, progress?: (done: number, total: number) => void): Promise<LoraLikeness> {
  const t = lora.get(pid).trainings?.find((x) => x.id === tid)
  if (!t) throw new Error('Обучение не найдено')
  const all = await datasetFaces(pid)
  const ref = Object.values(all).filter((x) => !x.excluded && x.emb).map((x) => x.emb!)
  if (ref.length < 2) throw new Error('В наборе меньше двух фото с найденным лицом — сравнивать не с чем')
  const c = faces.centroid(ref)
  const dir = lora.trainingDir(pid, tid)
  const cacheFile = join(dir, 'likeness.json')
  const cache = readJson<Record<string, any>>(cacheFile, {})
  // кэш действителен, пока не изменился набор
  const sig = `${ref.length}|${c.slice(0, 4).join(',')}`
  const cached = cache.__sig === sig
  const samples: Record<string, number | null> = {}
  let done = 0
  for (const s of t.samples) {
    const f = join(dir, 'samples', s.file)
    if (cached && s.file in cache) samples[s.file] = cache[s.file]
    else if (existsSync(f)) {
      const list = await faces.faces(f)
      samples[s.file] = list.length ? Math.round(Math.max(...list.map((x) => faces.similarity(x.emb, c))) * 100) / 100 : null
    }
    progress?.(++done, t.samples.length)
  }
  writeFileSync(cacheFile, JSON.stringify({ __sig: sig, ...samples }))
  const steps: LoraLikeness['steps'] = []
  for (const step of [...new Set(t.samples.map((s) => s.step))].sort((a, b) => a - b)) {
    const vals = t.samples.filter((s) => s.step === step).map((s) => samples[s.file]).filter((v): v is number => typeof v === 'number')
    if (vals.length) steps.push({ step, avg: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100, n: vals.length })
  }
  // лучший шаг — только среди тех, что можно выбрать (сохранения и итог), и не по одной картинке
  const pickable = new Set([...t.ckpts.map((k) => k.step), t.steps])
  const best = steps.filter((s) => pickable.has(s.step) && s.n >= 2).sort((a, b) => b.avg - a.avg)[0]?.step
  return { samples, steps, best }
}
