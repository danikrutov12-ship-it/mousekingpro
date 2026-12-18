// Шифрование данных на диске: фото, видео, чаты, галерея, память. Ключ данных случайный; он лежит в vault.json
// завёрнутым дважды — кодом-паролем (и поверх системным хранилищем) и кодом восстановления.
// Чтение само понимает, зашифрован ли файл, поэтому обычные файлы (код, документы) работают как раньше.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { nativeImage, safeStorage, type NativeImage } from 'electron'
import { APP_DIR, privacy } from './config'

const FILE = join(APP_DIR, 'vault.json')
const MOVED = join(APP_DIR, 'vault-names.json')
const MAGIC = Buffer.from('MKPVAULT')
const HEAD = 32 // метка 8, версия 1, запас 3, соль 16, запас 4
const CHUNK = 64 * 1024
const TAG = 16
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
export const MEDIA = /\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov|mkv)$/i

interface Meta { v: 1; salt: string; pin: string; recovery: string; length: number; migrating?: boolean; os: boolean; roots?: string[] }
let meta: Meta | null | undefined
let key: Buffer | null = null

/** Данные зашифрованы, а ключа нет: такую ошибку нельзя принимать за «файла нет» и писать поверх. */
export class VaultError extends Error {}

const load = (): Meta | null => {
  if (meta !== undefined) return meta
  if (!existsSync(FILE)) return (meta = null)
  try {
    return (meta = JSON.parse(readFileSync(FILE, 'utf-8')) as Meta)
  } catch {
    throw new VaultError('Файл ключей vault.json повреждён')
  }
}
export const enabled = () => !!load()
export const opened = () => !!key
export const migrating = () => !!load()?.migrating
export const pinLength = () => load()?.length

// ---------------------------------------------------------------- формат файла

const fileKey = (salt: Buffer) => {
  if (!key) throw new VaultError('Данные зашифрованы: сначала введите код')
  return Buffer.from(hkdfSync('sha256', key, salt, 'mkp-file', 32))
}
const nonce = (i: number, last: boolean) => {
  const n = Buffer.alloc(12)
  n[0] = last ? 1 : 0 // последний кусок помечен: обрезанный файл не расшифруется
  n.writeUInt32BE(i, 8)
  return n
}
export const isSealed = (b: Uint8Array) => b.length >= HEAD + TAG && MAGIC.equals(b.subarray(0, 8))

function gcm(k: Buffer, n: Buffer, aad: Buffer, data: Uint8Array): Buffer {
  const c = createCipheriv('aes-256-gcm', k, n)
  c.setAAD(aad)
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()])
}
function ungcm(k: Buffer, n: Buffer, aad: Buffer, data: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', k, n, { authTagLength: TAG })
  d.setAAD(aad)
  d.setAuthTag(data.subarray(data.length - TAG))
  try {
    return Buffer.concat([d.update(data.subarray(0, data.length - TAG)), d.final()])
  } catch {
    throw new VaultError('Файл повреждён или зашифрован другим ключом')
  }
}

export function encrypt(data: Uint8Array): Buffer {
  const head = Buffer.alloc(HEAD)
  MAGIC.copy(head)
  head[8] = 1
  randomBytes(16).copy(head, 12)
  const k = fileKey(head.subarray(12, 28))
  const n = Math.max(1, Math.ceil(data.length / CHUNK))
  const out: Buffer[] = [head]
  for (let i = 0; i < n; i++) out.push(gcm(k, nonce(i, i === n - 1), head, data.subarray(i * CHUNK, (i + 1) * CHUNK)))
  return Buffer.concat(out)
}

const chunks = (total: number) => Math.ceil((total - HEAD) / (CHUNK + TAG))

export function decrypt(b: Buffer): Buffer {
  const head = b.subarray(0, HEAD)
  const k = fileKey(head.subarray(12, 28))
  const n = chunks(b.length)
  const out: Buffer[] = []
  for (let i = 0; i < n; i++) out.push(ungcm(k, nonce(i, i === n - 1), head, b.subarray(HEAD + i * (CHUNK + TAG), HEAD + (i + 1) * (CHUNK + TAG))))
  return Buffer.concat(out)
}

// ---------------------------------------------------------------- что шифруется

let root = '' // папка проекта «Общий»: папки с кодом остаются обычными
export const setRoot = (dir: string) => {
  root = resolve(dir)
  // папку меняли — в прежней остались зашифрованные файлы, при выключении их нужно найти
  const m = key && load()
  if (m && !m.roots?.includes(root)) persist({ ...m, roots: [...(m.roots || []), root] })
}
const under = (dir: string, p: string) => p.startsWith(dir + sep)
const APP_DIRS = ['projects', 'masks', 'tts', 'browser', 'backups'].map((d) => join(APP_DIR, d))
const APP_FILES = ['gallery.json', 'memory.json', 'comfy-sync.json', 'vault-names.json'].map((f) => join(APP_DIR, f))

export const isAppData = (p: string) => APP_FILES.includes(p) || APP_DIRS.some((d) => under(d, p))
/** Фото и видео в generated/ (с подпапками) и прямо в uploads/; распакованные архивы не трогаем — там может быть код. */
export function isPrivateMedia(p: string): boolean {
  if (!root || !MEDIA.test(p) || !under(root, p)) return false
  const parts = relative(root, p).split(sep)
  return parts[0] === 'generated' || (parts[0] === 'uploads' && (parts.length === 2 || (parts.length === 3 && parts[1] === 'telegram')))
}
export const covers = (path: string) => {
  const p = resolve(path)
  return isAppData(p) || isPrivateMedia(p)
}

// ---------------------------------------------------------------- чтение и запись

/** Фото переименованы при включении шифрования (в именах было описание): старый путь → новый. */
let moved: Record<string, string> | null = null
const names = () => (moved ||= readJson<Record<string, string>>(MOVED) || {})
export const saveMoved = (m: Record<string, string>) => {
  // шифрование включают не первый раз: самое старое имя должно вести сразу к последнему
  moved = { ...Object.fromEntries(Object.entries(names()).map(([k, v]) => [k, m[v] ?? v])), ...m }
  write(MOVED, JSON.stringify(moved))
}
export const movedPaths = () => Object.values(names())
export function find(path: string): string {
  if (existsSync(path) || (enabled() && !key)) return path
  return names()[path] || path
}

export function read(path: string): Buffer {
  const b = readFileSync(find(path))
  return isSealed(b) ? decrypt(b) : b
}

/** null — файла нет или это не JSON. Если файл не расшифровать — ошибка, чтобы его не перезаписали пустым. */
export function readJson<T>(path: string): T | null {
  let b: Buffer
  try {
    b = readFileSync(path)
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null
    throw e
  }
  const text = (isSealed(b) ? decrypt(b) : b).toString('utf-8')
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

export function write(path: string, data: Uint8Array | string) {
  let b = typeof data === 'string' ? Buffer.from(data, 'utf-8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (enabled() && covers(path) && !isSealed(b)) b = encrypt(b)
  if (!isAppData(resolve(path))) return writeFileSync(path, b)
  const tmp = path + '.tmp'
  writeFileSync(tmp, b, { mode: 0o600 })
  renameSync(tmp, path)
}

export function sealedFile(path: string): boolean {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return false
  }
  try {
    const b = Buffer.alloc(HEAD + TAG)
    return readSync(fd, b, 0, b.length, 0) === b.length && isSealed(b)
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}

/** Файл уже записан обычным (загрузка потоком, копирование) — зашифровать на месте. */
export function seal(path: string) {
  if (!enabled() || !covers(path) || !existsSync(path) || sealedFile(path)) return
  replace(path, encrypt(readFileSync(path)))
}

/** Записать рядом, проверить, подменить: при сбое остаётся либо старый файл, либо новый целиком. */
export function replace(path: string, data: Buffer, expect?: Buffer) {
  const st = existsSync(path) ? statSync(path) : null
  const tmp = path + '.mkp-tmp'
  try {
    writeFileSync(tmp, data, { mode: 0o600, flush: true })
    const back = readFileSync(tmp)
    if (!back.equals(data)) throw new Error('Запись на диск не совпала')
    if (expect && !(isSealed(back) ? decrypt(back) : back).equals(expect)) throw new Error('Проверка расшифровкой не прошла')
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
  return st
}

/** Размер содержимого (у зашифрованного файла — исходный). */
export function size(path: string): number {
  path = find(path)
  const total = statSync(path).size
  return sealedFile(path) ? total - HEAD - TAG * chunks(total) : total
}

/** Часть файла для видео: расшифровываются только нужные куски. */
export function readRange(path: string, start: number, end: number): Buffer {
  const fd = openSync(find(path), 'r')
  try {
    const total = fstatSync(fd).size
    const head = Buffer.alloc(HEAD)
    readSync(fd, head, 0, HEAD, 0)
    if (!isSealed(Buffer.concat([head, Buffer.alloc(TAG)]))) {
      const b = Buffer.alloc(end - start)
      return b.subarray(0, readSync(fd, b, 0, b.length, start))
    }
    const k = fileKey(head.subarray(12, 28))
    const n = chunks(total)
    const from = Math.floor(start / CHUNK)
    const out: Buffer[] = []
    for (let i = from; i < n && i * CHUNK < end; i++) {
      const b = Buffer.alloc(Math.min(CHUNK + TAG, total - HEAD - i * (CHUNK + TAG)))
      readSync(fd, b, 0, b.length, HEAD + i * (CHUNK + TAG))
      out.push(ungcm(k, nonce(i, i === n - 1), head, b))
    }
    return Buffer.concat(out).subarray(start - from * CHUNK, end - from * CHUNK)
  } finally {
    closeSync(fd)
  }
}

export function image(path: string): NativeImage {
  path = find(path)
  return sealedFile(path) ? nativeImage.createFromBuffer(read(path)) : nativeImage.createFromPath(path)
}

/** Имя без описания: по нему нельзя понять, что на фото. */
export const blindName = (name: string) => `${/\.(mp4|webm|mov|mkv)$/i.test(name) ? 'video' : 'photo'}-${randomBytes(6).toString('hex')}${extname(name).toLowerCase()}`

// ---------------------------------------------------------------- ключи

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // без I, L, O, U — их путают
const makeCode = () => Array.from(randomBytes(28), (b) => ALPHABET[b & 31]).join('').replace(/(.{4})(?=.)/g, '$1-')
const cleanCode = (t: string) => t.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '')

const pinKey = (pin: string, salt: string) => scryptSync(pin, salt, 32, SCRYPT)
const codeKey = (code: string) => Buffer.from(hkdfSync('sha256', cleanCode(code), '', 'mkp-recovery', 32))
const wrap = (kek: Buffer, what: Buffer) => {
  const n = randomBytes(12)
  return Buffer.concat([n, gcm(kek, n, MAGIC, what)])
}
const unwrap = (kek: Buffer, b: Buffer) => {
  try {
    return ungcm(kek, b.subarray(0, 12), MAGIC, b.subarray(12))
  } catch {
    return null
  }
}

function persist(m: Meta | null) {
  meta = m
  if (!m) return rmSync(FILE, { force: true })
  mkdirSync(APP_DIR, { recursive: true })
  writeFileSync(FILE + '.tmp', JSON.stringify(m, null, 1), { mode: 0o600, flush: true })
  renameSync(FILE + '.tmp', FILE)
}

/** Обёртка кодом: поверх — системное хранилище, чтобы по одному украденному диску короткий код было не подобрать. */
function pinPart(pin: string, dek: Buffer) {
  const salt = randomBytes(16).toString('hex')
  const w = wrap(pinKey(pin, salt), dek)
  const os = safeStorage.isEncryptionAvailable()
  return { salt, os, length: pin.length, pin: (os ? safeStorage.encryptString(w.toString('base64')) : w).toString('base64') }
}

let draft: { key: Buffer; code: string } | null = null
/** Новый ключ и код восстановления. Пока пользователь не подтвердил, что записал код, ничего не меняется. */
export function prepare(): string {
  if (enabled()) throw new Error('Шифрование уже включено')
  draft = { key: randomBytes(32), code: makeCode() }
  return draft.code
}
export function begin(pin: string, typed: string) {
  if (!draft) throw new Error('Начните включение заново')
  if (cleanCode(typed) !== cleanCode(draft.code).slice(-4)) throw new Error('Последние 4 знака не совпадают с кодом восстановления')
  key = draft.key
  persist({ v: 1, ...pinPart(pin, key), recovery: wrap(codeKey(draft.code), key).toString('base64'), migrating: true, roots: root ? [root] : [] })
  draft = null
}
export const finish = () => persist({ ...load()!, migrating: undefined })

export function openPin(pin: string): boolean {
  const m = load()
  if (!m) return false
  let w: Buffer
  try {
    const raw = Buffer.from(m.pin, 'base64')
    w = m.os ? Buffer.from(safeStorage.decryptString(raw), 'base64') : raw
  } catch {
    return false // системное хранилище недоступно или другое — остаётся код восстановления
  }
  const k = unwrap(pinKey(pin, m.salt), w)
  if (!k) return false
  key = k
  return true
}

export function openCode(code: string): boolean {
  const m = load()
  const k = m && unwrap(codeKey(code), Buffer.from(m.recovery, 'base64'))
  if (!k) return false
  key = k
  return true
}

export function setPin(pin: string) {
  if (key) persist({ ...load()!, ...pinPart(pin, key) })
}
export function newCode(): string {
  if (!key) throw new VaultError('Сначала введите код')
  const code = makeCode()
  persist({ ...load()!, recovery: wrap(codeKey(code), key).toString('base64') })
  return code
}

/** Все файлы уже расшифрованы (migrate.ts) — убрать ключи. */
export function drop() {
  persist(null)
  key = null
}

// ---------------------------------------------------------------- перечень файлов

export function walk(dir: string, out: string[] = []): string[] {
  let list
  try {
    list = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of list) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile() && !/\.(tmp|mkp-tmp|part)$/.test(e.name)) out.push(p)
  }
  return out
}
export const appFiles = () => [...APP_DIRS.flatMap((d) => walk(d)), ...APP_FILES.filter((f) => existsSync(f))]
export const mediaFiles = () => (root ? [...walk(join(root, 'generated')), ...walk(join(root, 'uploads'))].filter(isPrivateMedia) : [])
/** Всё зашифрованное во всех папках, которые когда-либо были выбраны. */
export const sealedMedia = () => [...new Set([...(load()?.roots || []), ...(root ? [root] : [])])].flatMap((r) => [...walk(join(r, 'generated')), ...walk(join(r, 'uploads'))]).filter(sealedFile)

/** При запуске: то, что появилось обычным файлом (например, команда агента сохранила картинку). */
export async function sweep() {
  for (const p of [...appFiles(), ...mediaFiles()]) {
    if (!key || !enabled()) return
    try {
      seal(p)
    } catch (e) {
      console.log('не зашифровано:', basename(dirname(p)), (e as Error).message)
    }
    await new Promise((r) => setImmediate(r))
  }
}

privacy.seal = (t) => (enabled() ? (key ? encrypt(Buffer.from(t, 'utf-8')).toString('base64') : null) : undefined)
privacy.open = (t) => (key ? decrypt(Buffer.from(t, 'base64')).toString('utf-8') : null)
