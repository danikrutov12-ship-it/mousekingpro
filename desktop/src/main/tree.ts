// Что изменила команда: снимок папки проекта до запуска и сравнение после — чтобы откат возвращал и эти файлы.
// Копии лежат в <APP_DIR>/trees/<папка>: по одной на каждое содержимое, повторно копируются только изменившиеся файлы.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, resolve } from 'node:path'
import type { FileChange } from '@shared/types'
import { APP_DIR } from './config'
import * as vault from './vault'

const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.idea', '.tox', '.cache',
  'dist', 'build', 'out', 'target', '.next', '.gradle', 'coverage'])
const MAX_FILES = 20_000
const MAX_FILE = 10 * 1024 * 1024
const MAX_TOTAL = 400 * 1024 * 1024
const MAX_CHANGES = 1000

interface Entry { s: number; m: number; b: string | null } // размер, время, имя копии (null — файл слишком большой)
type Files = Record<string, Entry>

export const sha1 = (data: Buffer | string) => createHash('sha1').update(data).digest('hex')
const storeOf = (root: string) => join(APP_DIR, 'trees', sha1(resolve(root)).slice(0, 16))

/** Папки, которые целиком не копируем никогда: корень диска и домашняя. */
const tooWide = (root: string) => {
  const r = resolve(root)
  return r === parse(r).root || r === resolve(homedir()) || resolve(homedir()).startsWith(r + '/')
}

/** Файлы проекта: в git-репозитории — без игнорируемых, иначе обход с пропуском служебных папок. null — слишком много. */
async function list(root: string): Promise<string[] | null> {
  const fromGit = await new Promise<string[] | null>((done) => {
    execFile('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: root, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 30_000 },
      (e, out) => done(e ? null : [...new Set(String(out).split('\0').filter(Boolean))]))
  })
  if (fromGit) return fromGit.length > MAX_FILES ? null : fromGit
  const files: string[] = []
  const walk = async (dir: string): Promise<boolean> => {
    let items
    try {
      items = await readdir(join(root, dir), { withFileTypes: true })
    } catch {
      return true
    }
    for (const e of items) {
      const rel = dir ? `${dir}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !(await walk(rel))) return false
      } else if (e.isFile()) {
        files.push(rel)
        if (files.length > MAX_FILES) return false
      }
    }
    return true
  }
  return (await walk('')) ? files : null
}

async function each<T>(items: T[], fn: (x: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: 24 }, async () => {
    while (i < items.length) await fn(items[i++])
  }))
}

async function stats(root: string): Promise<Map<string, { s: number; m: number }> | null> {
  const files = await list(root)
  if (!files) return null
  const out = new Map<string, { s: number; m: number }>()
  await each(files, async (f) => {
    try {
      const st = await stat(join(root, f))
      if (st.isFile()) out.set(f, { s: st.size, m: st.mtimeMs })
    } catch {
      // файл удалён
    }
  })
  return out
}

const memory = new Map<string, Files>()
async function load(root: string): Promise<Files> {
  const dir = storeOf(root)
  const known = memory.get(dir)
  if (known) return known
  try {
    return JSON.parse(await readFile(join(dir, 'index.json'), 'utf-8'))
  } catch {
    return {}
  }
}

// снимки одной папки — строго по очереди (помощники запускают команды параллельно)
const queues = new Map<string, Promise<unknown>>()
function locked<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = storeOf(root)
  const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(fn)
  queues.set(key, next)
  return next
}

/** Обновить снимок до текущего состояния. false — папка слишком большая, откат команд недоступен. */
export const snapshot = (root: string): Promise<boolean> => locked(root, async () => {
  if (tooWide(root) || !existsSync(root)) return false
  const now = await stats(root)
  if (!now) return false
  await sync(root, await load(root), now)
  return true
})

async function sync(root: string, prev: Files, now: Map<string, { s: number; m: number }>) {
  const dir = storeOf(root)
  await mkdir(join(dir, 'blobs'), { recursive: true, mode: 0o700 })
  const next: Files = {}
  let total = 0
  for (const { s } of now.values()) if (s <= MAX_FILE) total += s
  const fits = total <= MAX_TOTAL
  let dirty = Object.keys(prev).length !== now.size
  await each([...now], async ([f, st]) => {
    const old = prev[f]
    if (old && old.s === st.s && old.m === st.m && (old.b || st.s > MAX_FILE || !fits)) {
      next[f] = old
      return
    }
    dirty = true
    if (st.s > MAX_FILE || !fits) {
      next[f] = { ...st, b: null }
      return
    }
    try {
      const data = await readFile(join(root, f))
      const b = sha1(data)
      const to = join(dir, 'blobs', b)
      if (!existsSync(to)) await writeFile(to, data, { mode: 0o600 })
      next[f] = { ...st, b }
    } catch {
      next[f] = { ...st, b: null }
    }
  })
  memory.set(dir, next)
  if (!dirty) return
  await writeFile(join(dir, 'index.json'), JSON.stringify(next), { mode: 0o600 })
  // копии, на которые больше никто не ссылается
  const used = new Set(Object.values(next).map((e) => e.b))
  for (const b of await readdir(join(dir, 'blobs'))) if (!used.has(b)) await rm(join(dir, 'blobs', b), { force: true })
}

/** Что изменилось после последнего снимка; прежние версии складываются в копии чата. Снимок обновляется. */
export const changes = (root: string, chatId: string): Promise<{ list: FileChange[]; note: string }> => locked(root, async () => {
  const prev = await load(root)
  const now = await stats(root)
  if (!now) return { list: [], note: '' }
  const found: FileChange[] = []
  const lost: string[] = []
  const dir = storeOf(root)
  const keep = join(APP_DIR, 'backups', chatId)
  const backup = async (f: string, b: string) => {
    await mkdir(keep, { recursive: true })
    const to = join(keep, `${Date.now()}-${randomBytes(3).toString('hex')}-${basename(f)}`)
    vault.write(to, await readFile(join(dir, 'blobs', b)))
    const mode = await stat(join(root, f)).then((s) => s.mode, () => null)
    if (mode != null) await chmod(to, mode).catch(() => {})
    return to
  }
  await each([...now], async ([f, st]) => {
    const old = prev[f]
    if (old && old.s === st.s && old.m === st.m) return
    const path = join(root, f)
    const after = st.s <= MAX_FILE ? await readFile(path).then(sha1, () => undefined) : undefined
    if (!old) found.push({ path, backup: null, after })
    else if (old.b && old.b === after) return // поменялось только время
    else if (old.b) found.push({ path, backup: await backup(f, old.b), after })
    else lost.push(f)
  })
  for (const [f, old] of Object.entries(prev)) {
    if (now.has(f) || existsSync(join(root, f))) continue // файл есть, но теперь игнорируется git
    if (old.b) found.push({ path: join(root, f), backup: await backup(f, old.b), after: '' })
    else lost.push(f)
  }
  await sync(root, prev, now)
  found.sort((a, b) => a.path.localeCompare(b.path))
  const note = [
    found.length > MAX_CHANGES ? `Команда изменила ${found.length} файлов — это больше предела, откатить их кнопкой нельзя.` : '',
    lost.length ? `Не откатить (файлы больше 10 МБ): ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? ` и ещё ${lost.length - 5}` : ''}.` : '',
  ].filter(Boolean).join(' ')
  return { list: found.length > MAX_CHANGES ? [] : found, note }
})

/** Файл сейчас такой, каким его оставил агент? Если нет — его потом правили, молча перезаписывать нельзя. */
export async function untouched(c: FileChange): Promise<boolean> {
  if (c.after === undefined) return true // старые чаты: отметки нет
  const now = await readFile(c.path).then(sha1, () => '')
  return now === c.after
}

/** Вернуть файл как был. */
export async function restore(c: FileChange) {
  if (!c.backup) return rm(c.path, { force: true })
  await mkdir(dirname(c.path), { recursive: true })
  vault.write(c.path, vault.read(c.backup))
  await chmod(c.path, (await stat(c.backup)).mode).catch(() => {})
}
