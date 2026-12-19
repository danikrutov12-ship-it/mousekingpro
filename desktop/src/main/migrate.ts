// Включение и выключение шифрования для уже существующих файлов. Исходные файлы не удаляются: каждый переезжает в
// <APP_DIR>/before-encryption, а на его месте появляется проверенная зашифрованная копия. План записан на диск,
// поэтому после сбоя или выключения компьютера работа продолжается с того же файла.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Settings } from '@shared/types'
import { APP_DIR, loadSettings, saveSettings } from './config'
import * as store from './store'
import * as vault from './vault'

const OLD = join(APP_DIR, 'before-encryption')
const PLAN = join(OLD, 'plan.json')
const SETTINGS = join(APP_DIR, 'settings.json') // у нового пользователя его ещё нет
interface Entry { src: string; dst: string; old: string }
type Progress = (done: number, total: number) => void
const tick = () => new Promise((r) => setImmediate(r))

/** Что будет зашифровано: число файлов и объём. */
export function preview() {
  vault.setRoot(store.expand(store.defaultProject().folder))
  const files = [...vault.appFiles(), ...vault.mediaFiles(), ...vault.looseMedia()]
  return { files: files.length, size: files.reduce((n, f) => n + statSync(f).size, 0) }
}

export function checkSpace() {
  const { size } = preview()
  // и зашифрованные файлы, и прежние копии лежат в папке данных; если фото на другом диске, место нужно под то и другое
  const other = statSync(APP_DIR).dev !== statSync(store.expand(store.defaultProject().folder)).dev
  const need = size * (other ? 2.2 : 1.2) + 300e6
  const fs = statfsSync(APP_DIR)
  if (fs.bavail * fs.bsize < need) throw new Error(`Мало места на диске: нужно около ${Math.ceil(need / 1e9)} ГБ свободных`)
}

/** До первого изменения: список всех файлов и новых имён. */
export function plan() {
  if (existsSync(OLD)) throw new Error('Сначала удалите незашифрованные копии прошлого раза')
  mkdirSync(OLD, { recursive: true, mode: 0o700 })
  try {
    const entry = (src: string, dst: string, i: number): Entry => ({ src, dst, old: join(OLD, 'files', `${String(i).padStart(5, '0')}-${basename(src)}`) })
    const media = [...vault.mediaFiles(), ...vault.looseMedia()].map((p) => [p, vault.hiddenPath(p)])
    const list = [...media, ...vault.appFiles().map((p) => [p, p])].map(([s, d], i) => entry(s, d, i))
    writeFileSync(PLAN, JSON.stringify(list), { mode: 0o600, flush: true })
    // в настройках лежат промпты и инструкции — их тоже сохраняем как было
    if (existsSync(SETTINGS)) copyFileSync(SETTINGS, join(OLD, 'settings.json'))
  } catch (e) {
    rmSync(OLD, { recursive: true, force: true }) // здесь только список: ни один файл ещё не тронут
    throw e
  }
}

/** Пути к переименованным фото внутри чатов, галереи и настроек. */
function repath(v: unknown, map: Map<string, string>): unknown {
  if (typeof v === 'string') return v.length < 2000 ? map.get(v) ?? v : v
  if (Array.isArray(v)) return v.map((x) => repath(x, map))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, repath(x, map)]))
  return v
}

function moveAway(src: string, to: string) {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  try {
    renameSync(src, to)
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e
    // фото на другом диске: копируем, сверяем и только потом убираем исходный
    copyFileSync(src, to + '.copy')
    if (!readFileSync(to + '.copy').equals(readFileSync(src))) throw new Error('Копия не совпала')
    renameSync(to + '.copy', to)
    rmSync(src)
  }
}

function one(e: Entry, map: Map<string, string>) {
  const saved = existsSync(e.old)
  if (saved && vault.sealedFile(e.dst)) return // уже сделано
  if (!saved && (!existsSync(e.src) || vault.sealedFile(e.src))) return // удалён раньше или уже зашифрован
  const from = saved ? e.old : e.src
  const raw = readFileSync(from)
  let data: Buffer = raw
  if (/\.json$/i.test(e.dst) && vault.isAppData(e.dst)) {
    try {
      data = Buffer.from(JSON.stringify(repath(JSON.parse(raw.toString('utf-8')), map)), 'utf-8')
    } catch {
      data = raw // не JSON — как есть
    }
  }
  const { atime, mtime } = statSync(from)
  const ready = e.dst + '.sealed'
  mkdirSync(dirname(e.dst), { recursive: true, mode: 0o700 })
  vault.replace(ready, vault.encrypt(data), data)
  utimesSync(ready, atime, mtime)
  if (!saved) moveAway(e.src, e.old)
  renameSync(ready, e.dst)
}

export async function run(progress: Progress): Promise<string[]> {
  // без плана продолжать нечего: сбой случился до первого файла
  const list: Entry[] = existsSync(PLAN) ? JSON.parse(readFileSync(PLAN, 'utf-8')) : []
  vault.saveMoved(Object.fromEntries(list.filter((e) => e.src !== e.dst).map((e) => [e.src, e.dst])))
  const map = vault.allMoves()
  const errors: string[] = []
  for (const [i, e] of list.entries()) {
    try {
      one(e, map)
    } catch (err) {
      // файл остаётся обычным и читается дальше; повторится при следующем запуске (vault.sweep)
      errors.push(`${basename(e.src)}: ${(err as Error).message}`)
    }
    if (i % 3 === 0 || i === list.length - 1) progress(i + 1, list.length)
    await tick()
  }
  const s = existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, 'utf-8')) : {}
  saveSettings(s.private ? {} : { ref_sets: repath(s.ref_sets || [], map) as any }) // сохранение само прячет личные поля
  // снимки папки для отката команд: могли попасть незашифрованные фото, создаются заново
  if (existsSync(join(APP_DIR, 'trees')) && !existsSync(join(OLD, 'trees'))) moveAway(join(APP_DIR, 'trees'), join(OLD, 'trees'))
  rmSync(join(APP_DIR, 'artifacts'), { recursive: true, force: true })
  store.defaultProject() // папка проектов
  for (const d of new Set(list.filter((e) => e.src !== e.dst).map((e) => dirname(e.src)))) vault.prune(d)
  vault.finish(list.some((e) => e.dst.startsWith(vault.HIDDEN) && !/^(generated|uploads)[\\/]/.test(vault.shown('', e.dst))))
  return errors
}

// ---------------------------------------------------------------- незашифрованные копии

export function oldCopies(): { files: number; size: number } | null {
  if (!existsSync(OLD)) return null
  const files = vault.walk(OLD)
  return { files: files.length, size: files.reduce((n, f) => n + statSync(f).size, 0) }
}

/** Проверка перед удалением: каждый зашифрованный файл читается, а фото побайтно совпадают с исходными. */
export async function verify(progress: Progress): Promise<{ ok: number; missing: number; bad: string[] }> {
  const list: Entry[] = existsSync(PLAN) ? JSON.parse(readFileSync(PLAN, 'utf-8')) : []
  const r = { ok: 0, missing: 0, bad: [] as string[] }
  for (const [i, e] of list.entries()) {
    if (!existsSync(e.old)) r.ok++
    else if (!existsSync(vault.find(e.dst))) r.missing++ // удалили уже после включения шифрования
    else try {
      const now = vault.read(e.dst)
      if (vault.enabled() && !vault.sealedFile(vault.find(e.dst))) throw new Error('не зашифрован')
      if (vault.MEDIA.test(e.dst) && !now.equals(readFileSync(e.old))) throw new Error('отличается от исходного')
      r.ok++
    } catch (err) {
      r.bad.push(`${basename(e.dst)}: ${(err as Error).message}`)
    }
    if (i % 5 === 0) progress(i + 1, list.length)
    await tick()
  }
  return r
}

export async function removeOld(progress: Progress) {
  const r = await verify(progress)
  if (r.bad.length) throw new Error(`Копии не удалены: ${r.bad.length} файлов не прошли проверку. Первый: ${r.bad[0]}`)
  // миниатюры этих же фото, которые сделал файловый менеджер Linux
  if (process.platform === 'linux' && existsSync(PLAN)) {
    const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'thumbnails')
    for (const e of JSON.parse(readFileSync(PLAN, 'utf-8')) as Entry[]) {
      const id = createHash('md5').update(pathToFileURL(e.src).href).digest('hex') + '.png'
      for (const d of ['normal', 'large', 'x-large', 'xx-large']) rmSync(join(cache, d, id), { force: true })
    }
  }
  rmSync(OLD, { recursive: true, force: true })
  return r
}

// ---------------------------------------------------------------- выключение

export async function disable(extra: string[], progress: Progress) {
  const root = store.expand(store.defaultProject().folder)
  const media = [...new Set([...vault.sealedMedia(), ...vault.movedPaths(), ...extra])].filter((p) => vault.sealedFile(p))
  const app = vault.appFiles().filter((p) => vault.sealedFile(p))
  const total = media.length + app.length
  const bytes = media.reduce((n, p) => n + statSync(p).size, 0)
  mkdirSync(root, { recursive: true })
  const fs = statfsSync(root)
  if (fs.bavail * fs.bsize < bytes + 300e6) throw new Error('Мало места на диске, чтобы расшифровать файлы')
  let done = 0
  const step = async () => {
    if (++done % 3 === 0 || done === total) progress(done, total)
    await tick()
  }
  // 1. обычные копии фото — обратно в папку проектов; зашифрованные пока остаются
  const map = new Map<string, string>()
  for (const p of media) {
    const { atime, mtime } = statSync(p)
    const data = vault.read(p) // ошибка здесь остановит всё: ключи останутся, данные целы
    let to = p
    if (p.startsWith(vault.HIDDEN)) {
      to = join(root, vault.shown(root, p))
      mkdirSync(dirname(to), { recursive: true })
      // такой файл уже есть: либо наш, от прерванной попытки, либо чужой — его не трогаем
      if (existsSync(to) && !readFileSync(to).equals(data)) to = store.freePath(dirname(to), basename(to))
      map.set(p, to)
    }
    vault.replace(to, data, data)
    utimesSync(to, atime, mtime)
    await step()
  }
  // 2. чаты и галерея — уже с новыми путями
  vault.saveMoved(Object.fromEntries(map))
  const moves = vault.allMoves()
  for (const p of app) {
    let data = vault.read(p)
    if (/\.json$/i.test(p)) {
      try {
        data = Buffer.from(JSON.stringify(repath(JSON.parse(data.toString('utf-8')), moves)), 'utf-8')
      } catch {
        // не JSON — как есть
      }
    }
    vault.replace(p, data, data)
    await step()
  }
  const sets = repath(loadSettings().ref_sets || [], moves) as Settings['ref_sets']
  vault.drop()
  saveSettings({ ref_sets: sets })
  // 3. всё переведено — зашифрованные копии больше не нужны
  for (const p of map.keys()) rmSync(p, { force: true })
  vault.prune(vault.HIDDEN)
}
