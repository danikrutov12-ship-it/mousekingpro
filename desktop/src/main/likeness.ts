// Сходство лиц в наборе для LoRA (локально, через faces.ts): на каком фото лица нет, где их несколько,
// какое фото «выбивается» из остальных. «Образ» человека — среднее отпечатков лиц всех фото набора (кроме исключённых).
// Кэш: <проект>/faces.json.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LoraFaceCheck } from '@shared/lora'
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
