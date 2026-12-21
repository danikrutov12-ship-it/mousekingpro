// Синхронизация между компьютерами через сервер аккаунтов. На сервер уходит только зашифрованное ключом K
// (synckeys.ts), под случайными номерами: сервер не видит ни имён файлов, ни содержимого.
// Что переносится: чаты, проекты, галерея, память, личные настройки и фото с видео из скрытой папки.
// Пути внутри чатов и галереи передаются обезличенно («@media/…», «@default»), у каждого компьютера свои.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { Chat, GalleryItem, MemoryItem, SyncStatus } from '@shared/types'
import { derive, mine } from './account'
import { APP_DIR, loadSettings, PRIVATE_FIELDS, privateFields, saveSettings } from './config'
import * as gallery from './gallery'
import * as memory from './memory'
import * as store from './store'
import { keyPair, lockPriv, openSealed, sealTo, unlockPriv, type KeyPair } from './synckeys'
import * as vault from './vault'

const FILE = join(APP_DIR, 'sync.json')
const BASE = join(APP_DIR, 'projects')
const MAX = 95 * 1024 * 1024
const EVERY = 30_000

interface Entry { id: string; ver: number; sig: string }
interface State {
  who: string                       // сервер и логин: данные этого компьютера не уйдут в чужой аккаунт
  k?: string                        // ключ данных; нет — ждём, пока владелец вернёт доступ
  pub: string
  priv: string
  since: number
  items: Record<string, Entry>      // ключ файла → номер на сервере и версия
  base: Record<string, unknown>     // галерея, память, настройки: как были при последней синхронизации (для слияния)
  later: string[]                   // не применилось (чат был занят) — повторить
}

export interface Hooks {
  busy(chatId: string): boolean
  changed(what: { chats: boolean; gallery: boolean; projects: boolean }): void
  status(s: SyncStatus): void
}

let st: State | null | undefined
let hooks: Hooks | null = null
let timer: NodeJS.Timeout | undefined
let kick: NodeJS.Timeout | undefined
let running: Promise<void> | null = null
let applying = false
let status: SyncStatus = { on: false }

const load = (): State | null => (st !== undefined ? st : (st = vault.opened() && existsSync(FILE) ? vault.readJson<State>(FILE) : null))
const save = () => st && vault.write(FILE, JSON.stringify(st))
const who = () => {
  const s = loadSettings()
  return s.account ? `${s.account.server}#${s.account.login}` : ''
}
const K = () => Buffer.from(load()!.k!, 'base64')
const kp = (): KeyPair => ({ pub: load()!.pub, priv: load()!.priv })
const idOf = (key: string) => createHmac('sha256', K()).update(key).digest('hex').slice(0, 32)
const report = (patch: Partial<SyncStatus>) => {
  status = { ...status, ...patch }
  hooks?.status(status)
}
export const getStatus = (): SyncStatus => {
  const s = load()
  const mismatch = !!s && s.who !== who()
  return { ...status, on: !!s && !mismatch, waiting: !!s && !s.k, otherAccount: mismatch || undefined }
}

// ---------------------------------------------------------------- сеть

/** Сбой в пути (VPN, мобильный интернет, перезапуск сервера): такой запрос стоит просто повторить. */
export class Flaky extends Error {}
const FLAKY = new Set([408, 429, 500, 502, 503, 504])
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const retry = { waits: [2000, 6000] } // в тестах — короче

async function raw(method: string, path: string, body?: Buffer): Promise<Response> {
  const s = loadSettings()
  if (!s.account) throw new Error('Вы не вошли в аккаунт')
  for (let i = 0; ; i++) {
    let r: Response | null = null
    try {
      r = await fetch(s.account.server + path, {
        method, body: body ? new Uint8Array(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(900_000),
        headers: { Authorization: `Bearer ${s.api_key}`, ...(body ? { 'Content-Type': 'application/octet-stream' } : {}) },
      })
    } catch {
      r = null
    }
    if (r && !FLAKY.has(r.status)) return r
    if (i >= retry.waits.length) {
      if (!r) throw new Flaky('Нет связи с сервером')
      return r
    }
    await r?.arrayBuffer().catch(() => {})
    await sleep(retry.waits[i])
  }
}
async function fail(r: Response): Promise<Error> {
  if (FLAKY.has(r.status)) return new Flaky(`Сбой связи с сервером (код ${r.status})`)
  return new Error((await r.json().catch(() => null))?.error || `Сервер ответил ${r.status}`)
}

interface Remote {
  keys: { pub: string | null; priv: string | null; k_user: string | null; k_restore: string | null; escrow: number } | null
  escrow_pub: string | null; used: number; limit: number; on: boolean
}
const remote = () => mine<Remote>('GET', '/api/sync/state')

// ---------------------------------------------------------------- что синхронизируется

const defaultId = () => store.defaultProject().id
const posix = (p: string) => p.split(sep).join('/')

/** Ключ → файл на этом компьютере. g — галерея, m — память, s — личные настройки (не файл), p/c — проекты и чаты, f — фото и видео. */
function files(): Map<string, string> {
  const out = new Map<string, string>()
  const def = defaultId()
  for (const [k, f] of [['g', 'gallery.json'], ['m', 'memory.json']]) if (existsSync(join(APP_DIR, f))) out.set(k, join(APP_DIR, f))
  out.set('s', '')
  for (const pid of existsSync(BASE) ? readdirSync(BASE) : []) {
    const dir = join(BASE, pid)
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'project.json'))) continue
    if (pid !== def) out.set(`p/${pid}`, join(dir, 'project.json'))
    const chats = join(dir, 'chats')
    for (const f of existsSync(chats) ? readdirSync(chats) : []) if (/^[\w-]+\.json$/.test(f)) out.set(`c/${pid === def ? '@default' : pid}/${f.slice(0, -5)}`, join(chats, f))
  }
  for (const f of vault.walk(vault.HIDDEN)) out.set('f/' + posix(relative(vault.HIDDEN, f)), f)
  return out
}

function pathOf(key: string): string {
  const [kind, a, b] = key.split('/')
  if (kind === 'g') return join(APP_DIR, 'gallery.json')
  if (kind === 'm') return join(APP_DIR, 'memory.json')
  if (kind === 'p') return join(BASE, a, 'project.json')
  if (kind === 'c') return join(BASE, a === '@default' ? defaultId() : a, 'chats', `${b}.json`)
  if (kind === 'f') {
    const p = join(vault.HIDDEN, ...key.slice(2).split('/'))
    if (!p.startsWith(vault.HIDDEN + sep) || key.includes('..')) throw new Error('Неверный путь')
    return p
  }
  return ''
}

const privateText = () => JSON.stringify(toWire(privateFields()))
const sigOf = (key: string, path: string) => {
  if (key === 's') return createHash('sha1').update(privateText()).digest('hex')
  try {
    const s = statSync(path)
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- пути внутри данных

function prefixes(): [string, string][] {
  const root = store.expand(store.defaultProject().folder)
  return ([[vault.HIDDEN, '@media/'], [APP_DIR, '@app/'], [root, '@root/'], [store.PROJECTS_ROOT, '@projects/']] as [string, string][])
    .map(([p, t]) => [p + sep, t] as [string, string]).sort((a, b) => b[0].length - a[0].length)
}
function mapStrings(v: unknown, fn: (s: string) => string): unknown {
  if (typeof v === 'string') return v.length < 4000 ? fn(v) : v
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, fn)]))
  return v
}
export function toWire<T>(v: T): T {
  const pre = prefixes()
  const def = defaultId()
  return mapStrings(v, (s) => {
    if (s === def) return '@default'
    const p = pre.find(([l]) => s.startsWith(l))
    return p ? p[1] + posix(s.slice(p[0].length)) : s
  }) as T
}
export function fromWire<T>(v: T): T {
  const pre = prefixes()
  const def = defaultId()
  return mapStrings(v, (s) => {
    if (s === '@default') return def
    const p = pre.find(([, t]) => s.startsWith(t))
    return p ? p[0] + s.slice(p[1].length).split('/').join(sep) : s
  }) as T
}

// ---------------------------------------------------------------- упаковка

function pack(key: string, data: Buffer): Buffer {
  const k = Buffer.from(key, 'utf-8')
  const len = Buffer.alloc(2)
  len.writeUInt16BE(k.length)
  return vault.encrypt(Buffer.concat([len, k, data]), K())
}
function unpack(b: Buffer): { key: string; data: Buffer } {
  const p = vault.decrypt(b, K())
  const n = p.readUInt16BE(0)
  return { key: p.toString('utf-8', 2, 2 + n), data: p.subarray(2 + n) }
}

/** Содержимое для отправки: JSON — с обезличенными путями, у проекта без папки (она у каждого своя). */
function content(key: string, path: string): Buffer {
  if (key === 's') return Buffer.from(privateText(), 'utf-8')
  const b = vault.read(path)
  if (key[0] === 'f') return b
  const v = JSON.parse(b.toString('utf-8'))
  if (key[0] === 'p') {
    v.folder_wire = toWire(v.folder)
    delete v.folder
    return Buffer.from(JSON.stringify(v), 'utf-8')
  }
  return Buffer.from(JSON.stringify(toWire(v)), 'utf-8')
}

// ---------------------------------------------------------------- слияние

/** Сравнение по смыслу: порядок полей в объектах не важен. */
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined).map((k) => [k, canon((v as any)[k])])) : v)
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b))
/** Три версии списка: как было, здесь, там. Удалённое на одной стороне удаляется, изменённое побеждает неизменённое, при споре — здешнее. */
export function merge3<T>(base: T[], here: T[], there: T[], id: (x: T) => string): T[] {
  const B = new Map(base.map((x) => [id(x), x]))
  const H = new Map(here.map((x) => [id(x), x]))
  const R = new Map(there.map((x) => [id(x), x]))
  const out: T[] = []
  for (const k of new Set([...R.keys(), ...H.keys()])) {
    const b = B.get(k)
    const h = H.get(k)
    const r = R.get(k)
    if (!r) {
      if (!b || !same(h, b)) out.push(h!)
    } else if (!h) {
      if (!b || !same(r, b)) out.push(r)
    } else out.push(same(h, b) ? r : h)
  }
  return out
}

type GalleryDoc = gallery.GalleryDoc
function mergeDoc(key: 'g' | 'm' | 's', remoteText: string): boolean {
  const there = fromWire(JSON.parse(remoteText))
  const base = fromWire((load()!.base[key] ?? null) as any)
  let merged: unknown
  if (key === 'g') {
    const here = gallery.snapshot()
    const r = there as GalleryDoc
    const doc: GalleryDoc = { ...here, imported: here.imported || r.imported, deduped: here.deduped || r.deduped, videos: here.videos || r.videos,
      items: merge3<GalleryItem>((base as GalleryDoc)?.items || [], here.items, r.items || [], (i) => i.id) }
    gallery.replace(doc)
    merged = doc
  } else if (key === 'm') {
    const items = merge3<MemoryItem>((base as MemoryItem[]) || [], memory.list(), there as MemoryItem[], (i) => i.id)
    memory.replace(items)
    merged = items
  } else {
    const here = privateFields()
    const patch: Record<string, unknown> = {}
    const empty = (v: unknown) => v === undefined || v === '' || (Array.isArray(v) && !v.length)
    for (const f of PRIVATE_FIELDS) {
      const b = (base as any)?.[f]
      const h = here[f]
      const r = (there as any)[f]
      if (r === undefined || same(h, r)) continue
      // списки (промпты, наборы, расписание, серверы) — по элементам; текст — целиком
      if (Array.isArray(r) && Array.isArray(h) && [...r, ...h].every((x) => x && typeof x === 'object' && 'id' in x)) patch[f] = merge3(Array.isArray(b) ? b : [], h, r, (x: any) => String(x.id))
      else if (b === undefined ? empty(h) : same(h, b)) patch[f] = r
    }
    if (Object.keys(patch).length) saveSettings(patch as any)
    merged = privateFields()
  }
  load()!.base[key] = JSON.parse(remoteText)
  return same(toWire(merged), JSON.parse(remoteText)) // совпало с сервером — отправлять нечего
}

// ---------------------------------------------------------------- применение пришедшего

let touched = { chats: false, gallery: false, projects: false }

/** false — сейчас нельзя (чат занят агентом), попробуем позже. */
function apply(key: string, ver: number, data: Buffer): boolean {
  const s = load()!
  const e = s.items[key]
  const path = pathOf(key)
  applying = true
  try {
    if (key === 'g' || key === 'm' || key === 's') {
      const clean = mergeDoc(key, data.toString('utf-8'))
      s.items[key] = { id: idOf(key), ver, sig: clean ? sigOf(key, path) : '' }
      if (key === 'g') touched.gallery = true
      return true
    }
    const here = existsSync(path)
    const changedHere = here && (!e || e.sig !== sigOf(key, path))
    if (key[0] === 'c') {
      const cid = key.split('/')[2]
      if (hooks?.busy(cid)) return false
      const chat = fromWire(JSON.parse(data.toString('utf-8'))) as Chat
      if (changedHere) {
        const mine = vault.readJson<Chat>(path)
        if (mine && !same(mine.messages, chat.messages)) {
          // правили на обоих компьютерах: здешний вариант — отдельным чатом, ничего не теряем
          const copy = { ...mine, id: randomBytes(6).toString('hex'), title: `${mine.title} (правки с этого компьютера)` }
          vault.write(join(dirname(path), `${copy.id}.json`), JSON.stringify(copy))
        }
      }
      mkdirSync(dirname(path), { recursive: true })
      vault.write(path, JSON.stringify(chat))
      touched.chats = true
    } else if (key[0] === 'p') {
      const p = JSON.parse(data.toString('utf-8'))
      const mine = here ? vault.readJson<any>(path) : null
      let folder = mine?.folder || fromWire(p.folder_wire)
      if (!folder || /^[A-Za-z]:[\\/]/.test(folder) !== (sep === '\\')) folder = join(store.PROJECTS_ROOT, String(p.name || 'Проект').replace(/[/\\:*?"<>|]/g, ' ').trim() || 'Проект')
      delete p.folder_wire
      mkdirSync(dirname(path), { recursive: true })
      vault.write(path, JSON.stringify({ ...p, folder }, null, 2))
      touched.projects = true
    } else if (key[0] === 'f') {
      if (here && changedHere && !vault.read(path).equals(data)) {
        // то же имя, другое фото: здешнее переносим под новым именем, галерея и чаты найдут его по старому пути
        const to = join(dirname(path), vault.blindName(path))
        renameSync(path, to)
        vault.saveMoved({ [path]: to })
        gallery.ensure(to)
      }
      mkdirSync(dirname(path), { recursive: true })
      vault.write(path, data)
      touched.gallery = true
    }
    s.items[key] = { id: idOf(key), ver, sig: sigOf(key, path) }
    return true
  } finally {
    applying = false
  }
}

function removeLocal(key: string) {
  const path = pathOf(key)
  if (key[0] === 'c') {
    if (hooks?.busy(key.split('/')[2])) return false
    rmSync(path, { force: true })
    touched.chats = true
  } else if (key[0] === 'p') {
    rmSync(path, { force: true })
    touched.projects = true
  } else if (key[0] === 'f') {
    rmSync(path, { force: true })
    touched.gallery = true
  }
  delete load()!.items[key]
  return true
}

// ---------------------------------------------------------------- проход

async function download(id: string): Promise<{ key: string; data: Buffer; ver: number } | null> {
  const r = await raw('GET', `/api/sync/blob/${id}`)
  if (r.status === 404) return null
  if (!r.ok) throw await fail(r)
  const { key, data } = unpack(Buffer.from(await r.arrayBuffer()))
  return { key, data, ver: Number(r.headers.get('x-ver')) }
}

async function pull() {
  const s = load()!
  const byId = new Map(Object.entries(s.items).map(([k, e]) => [e.id, k]))
  // сначала то, что в прошлый раз отложили
  for (const id of [...s.later]) {
    const d = await download(id)
    if (!d || apply(d.key, d.ver, d.data)) s.later = s.later.filter((x) => x !== id)
  }
  for (;;) {
    const r = await mine<{ items: { id: string; ver: number; seq: number; deleted: number }[]; more: boolean }>('GET', `/api/sync/changes?since=${s.since}`)
    report({ phase: 'pull', done: 0, total: r.items.length })
    for (const [i, it] of r.items.entries()) {
      const key = byId.get(it.id)
      const e = key ? s.items[key] : undefined
      if (!(e && e.ver >= it.ver)) {
        if (it.deleted) {
          if (key && e) {
            if (e.sig === sigOf(key, pathOf(key))) removeLocal(key)
            else e.ver = it.ver // здесь его успели изменить — отправим заново как новую версию
          }
        } else {
          const d = await download(it.id)
          if (d && !apply(d.key, d.ver, d.data) && !s.later.includes(it.id)) s.later.push(it.id)
          if (d) byId.set(it.id, d.key)
        }
      }
      s.since = Math.max(s.since, it.seq)
      if (i % 10 === 9) {
        report({ done: i + 1 })
        save()
      }
    }
    save()
    if (!r.more) break
  }
}

async function push() {
  const s = load()!
  const local = files()
  const todo = [...local].filter(([key, path]) => s.items[key]?.sig !== sigOf(key, path))
  const gone = Object.keys(s.items).filter((k) => !local.has(k) && !['g', 'm', 's'].includes(k))
  // защита: если вдруг «пропало» много сразу (например, папку не видно), ничего не удаляем на сервере
  if (gone.length > 20 && gone.length > Object.keys(s.items).length / 3) throw new Error(`Не видно ${gone.length} файлов — удаление на сервере остановлено. Проверьте папку данных.`)
  // сначала мелкое: чаты и фото дойдут, даже если большое видео застрянет в пути
  const size = (k: string, p: string) => Number(sigOf(k, p).split(':')[1]) || 0
  todo.sort((a, b) => size(...a) - size(...b))
  report({ phase: 'push', done: 0, total: todo.length + gone.length })
  let n = 0
  let stuck = 0
  for (const [key, path] of todo) {
    const sig = sigOf(key, path)
    let data: Buffer
    try {
      data = pack(key, content(key, path))
    } catch {
      continue // файл исчез или пишется прямо сейчас — в следующий раз
    }
    if (data.length > MAX) {
      report({ skipped: [...new Set([...(status.skipped || []), key])].slice(-20) })
      continue
    }
    const e = s.items[key]
    let r: Response
    try {
      r = await raw('PUT', `/api/sync/blob/${idOf(key)}?base=${e?.ver ?? 0}`, data)
      if (r.status === 409) continue // изменили на другом компьютере: заберём при следующей загрузке и сольём
      if (!r.ok) throw await fail(r)
    } catch (err) {
      // этот файл не прошёл и после повторов — отправим в следующий раз, а пока остальные
      if (!(err instanceof Flaky)) throw err
      stuck++
      continue
    }
    s.items[key] = { id: idOf(key), ver: (await r.json()).ver, sig }
    if (key === 'g' || key === 'm' || key === 's') s.base[key] = JSON.parse(content(key, path).toString('utf-8'))
    if (++n % 5 === 0) {
      report({ done: n })
      save()
    }
  }
  for (const key of gone) {
    const e = s.items[key]
    const r = await raw('DELETE', `/api/sync/blob/${e.id}?base=${e.ver}`)
    if (r.ok || r.status === 404) delete s.items[key]
    else if (r.status !== 409) throw await fail(r)
    report({ done: ++n })
  }
  save()
  if (stuck) throw new Flaky(`Не отправлено ${stuck} ${stuck === 1 ? 'файл' : stuck < 5 ? 'файла' : 'файлов'}: сбой связи с сервером. Повторю через минуту — остальное уже на сервере.`)
}

/** Ждём, пока владелец вернёт доступ (друг сбросил пароль новым приглашением). */
async function waitRestore() {
  const r = await remote()
  if (!r.keys?.k_restore) return
  const k = openSealed(kp(), r.keys.k_restore)
  await mine('PUT', '/api/sync/keys', { k_user: sealTo(load()!.pub, k), k_restore: null })
  load()!.k = k.toString('base64')
  save()
}

export function now(): Promise<void> {
  if (running) return running
  running = (async () => {
    const s = load()
    if (!s || s.who !== who() || !vault.opened()) return
    try {
      if (!s.k) {
        await waitRestore()
        if (!load()!.k) return report({ phase: 'idle', error: undefined })
      }
      touched = { chats: false, gallery: false, projects: false }
      await pull()
      await push()
      const r = await remote()
      report({ phase: 'idle', done: 0, total: 0, last: Date.now(), error: undefined, used: r.used, limit: r.limit })
    } catch (e) {
      report({ phase: 'idle', error: (e as Error).message })
    } finally {
      if (touched.chats || touched.gallery || touched.projects) hooks?.changed(touched)
    }
  })().finally(() => (running = null))
  return running
}

// ---------------------------------------------------------------- включение и выключение

export function start(h: Hooks) {
  hooks = h
  st = undefined
  clearInterval(timer)
  if (!load()) return
  report(getStatus())
  vault.watchWrites((p) => {
    if (applying || p === FILE || !load()) return
    clearTimeout(kick)
    kick = setTimeout(() => void now(), 4000)
  })
  timer = setInterval(() => void now(), EVERY)
  void now()
}

export function stop() {
  clearInterval(timer)
  clearTimeout(kick)
}

/** Включить на этом компьютере: пароль от аккаунта открывает (или создаёт) ключи. */
export async function enable(password: string): Promise<SyncStatus> {
  if (!vault.opened()) throw new Error('Сначала включите шифрование: «Настройки → Безопасность»')
  const s = loadSettings()
  if (!s.account) throw new Error('Сначала войдите в аккаунт')
  const { auth, enc } = await derive(s.account.login, password)
  await mine('POST', '/api/verify', { auth })
  const r = await remote()
  let pair: KeyPair
  if (r.keys?.pub && r.keys.priv) pair = { pub: r.keys.pub, priv: unlockPriv(enc, r.keys.priv) }
  else {
    pair = keyPair()
    await mine('PUT', '/api/sync/keys', { pub: pair.pub, priv: lockPriv(enc, pair.priv) })
  }
  let k: Buffer | undefined
  if (r.keys?.k_user && r.keys.pub) k = openSealed(pair, r.keys.k_user)
  else if (r.keys?.k_restore && r.keys.pub) {
    k = openSealed(pair, r.keys.k_restore)
    await mine('PUT', '/api/sync/keys', { k_user: sealTo(pair.pub, k), k_restore: null })
  } else if (!r.keys?.escrow) {
    if (!s.account.admin && !r.escrow_pub) throw new Error('Владелец сервера ещё не включил синхронизацию у себя — попросите его сделать это первым')
    k = randomBytes(32)
    await mine('PUT', '/api/sync/keys', { k_user: sealTo(pair.pub, k), k_escrow: s.account.admin ? null : sealTo(r.escrow_pub!, k) })
  }
  // иначе ключ есть только у владельца: ждём, пока он вернёт доступ
  st = { who: who(), k: k?.toString('base64'), pub: pair.pub, priv: pair.priv, since: 0, items: {}, base: {}, later: [] }
  save()
  if (hooks) start(hooks)
  return getStatus()
}

/** forget — стереть и с сервера (на всех компьютерах синхронизация остановится). */
export async function disable(forget: boolean) {
  stop()
  if (forget) await mine('POST', '/api/sync/forget', {})
  st = null
  rmSync(FILE, { force: true })
  status = { on: false }
  hooks?.status(getStatus())
}

/** Владелец: вернуть другу доступ к данным после нового приглашения. */
export async function restore(userId: number) {
  const s = load()
  if (!s?.k) throw new Error('Сначала включите синхронизацию у себя на этом компьютере')
  const e = await mine<{ pub: string; k_escrow: string }>('GET', `/api/admin/users/${Number(userId)}/escrow`)
  const k = openSealed(kp(), e.k_escrow)
  await mine('POST', `/api/admin/users/${Number(userId)}/restore`, { k_restore: sealTo(e.pub, k) })
}

/** Есть ли данные этого аккаунта на сервере (подсказка на втором компьютере). */
export const serverHas = async () => !!loadSettings().account && (await remote()).on
