// Код-пароль программы: при запуске, по кнопке, после простоя и когда компьютер засыпает.
// Закрывает интерфейс (index.ts не отвечает окну, пока код не введён). Сами файлы на диске он НЕ шифрует.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import type { UnlockResult } from '@shared/types'
import { APP_DIR } from './config'
import * as vault from './vault'

const FILE = join(APP_DIR, 'lock.json')
const CODE = /^\d{4,8}$/
const WAITS = [30, 60, 300, 900, 3600] // после 5-й ошибки подряд и дальше, секунд

interface Data { salt: string; hash: string; length: number; idleMin: number; fails: number; until: number }

let data: Data | null | undefined
let unreadable = false // файл есть, но хранилище ключей его не открыло: не перезаписываем
let isLocked = false
let lastTouch = Date.now()
let notify: (locked: boolean) => void = () => {}

function load(): Data | null {
  if (data !== undefined) return data
  let raw: Buffer
  try {
    raw = readFileSync(FILE)
  } catch {
    // файл кода удалили, но данные зашифрованы — без кода всё равно не открыть
    return (data = vault.enabled() ? { salt: '', hash: '', length: vault.pinLength() || 6, idleMin: 15, fails: 0, until: 0 } : null)
  }
  try {
    data = JSON.parse(raw[0] === 0x7b ? raw.toString('utf-8') : safeStorage.decryptString(raw)) as Data
  } catch {
    // файл есть, но не читается: открывать программу без кода нельзя; подойдёт пароль от аккаунта
    unreadable = true
    data = { salt: '', hash: '', length: vault.pinLength() || 4, idleMin: 15, fails: 0, until: 0 }
  }
  return data
}

function persist() {
  if (unreadable && data) return
  unreadable = false
  if (!data) return rmSync(FILE, { force: true })
  mkdirSync(APP_DIR, { recursive: true })
  const text = JSON.stringify(data)
  writeFileSync(FILE + '.tmp', safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : text, { mode: 0o600 })
  renameSync(FILE + '.tmp', FILE)
}

const digest = (code: string, salt: string) => scryptSync(code, salt, 32)
const wait = () => Math.max(0, Math.ceil(((load()?.until || 0) - Date.now()) / 1000))

function check(code: string): UnlockResult {
  const d = load()
  if (!d) return { ok: true, wait: 0 }
  if (wait()) return { ok: false, wait: wait(), error: 'Слишком много попыток' }
  // при шифровании код проверяется самой расшифровкой ключа, отдельный отпечаток кода на диске не хранится
  const right = vault.enabled() ? vault.openPin(String(code ?? '')) : !!d.hash && timingSafeEqual(digest(String(code ?? ''), d.salt), Buffer.from(d.hash, 'hex'))
  if (right) {
    if (d.fails) {
      d.fails = 0
      d.until = 0
      persist()
    }
    return { ok: true, wait: 0 }
  }
  // счётчик хранится в файле: перезапуск программы его не сбрасывает
  d.fails++
  if (d.fails >= 5) d.until = Date.now() + WAITS[Math.min(d.fails - 5, WAITS.length - 1)] * 1000
  persist()
  return { ok: false, wait: wait(), error: 'Неверный код' }
}

const change = (v: boolean) => {
  if (isLocked === v) return
  isLocked = v
  lastTouch = Date.now()
  notify(v)
}

export const locked = () => isLocked
export const state = () => ({ enabled: !!load(), locked: isLocked, length: load()?.length || 4, idleMin: load()?.idleMin ?? 15, wait: wait(), vault: vault.enabled() })

/** Проверить код, не открывая и не закрывая экран. */
export const confirm = (code: string) => check(code)

export function unlock(code: string): UnlockResult {
  const r = check(code)
  if (r.ok) change(false)
  return r
}

export function lock() {
  if (load()) change(true)
}

export function set(code: string, current?: string): UnlockResult {
  if (!CODE.test(code)) return { ok: false, wait: 0, error: 'Код — от 4 до 8 цифр' }
  const r = check(current || '')
  if (!r.ok) return r
  if (vault.enabled() && code.length < 6) return { ok: false, wait: 0, error: 'При включённом шифровании нужен код от 6 цифр' }
  put(code)
  return r
}

function put(code: string) {
  const idleMin = load()?.idleMin ?? 15
  const salt = randomBytes(16).toString('hex')
  unreadable = false
  if (vault.enabled()) vault.setPin(code)
  data = { salt, hash: vault.enabled() ? '' : digest(code, salt).toString('hex'), length: code.length, idleMin, fails: 0, until: 0 }
  persist()
}

/** Шифрование включили: отпечаток кода больше не нужен. Выключили — нужен снова. */
export const rehash = put

/** Забыт код при включённом шифровании: поможет только код восстановления. */
export function recover(code: string, next: string): UnlockResult {
  if (!/^\d{6,8}$/.test(next)) return { ok: false, wait: 0, error: 'Новый код — от 6 до 8 цифр' }
  if (!vault.openCode(code)) return { ok: false, wait: 0, error: 'Код восстановления не подошёл' }
  put(next)
  change(false)
  return { ok: true, wait: 0 }
}

export function remove(current: string): UnlockResult {
  if (vault.enabled()) return { ok: false, wait: 0, error: 'Сначала выключите шифрование' }
  const r = check(current)
  if (r.ok) forget()
  return r
}

/** Снять код (его подтвердили паролем от аккаунта). */
export function forget() {
  if (vault.enabled()) return
  data = null
  persist()
  change(false)
}

export function setIdle(minutes: number) {
  const d = load()
  if (!d) return
  d.idleMin = Math.max(0, Math.min(1440, Number(minutes) || 0))
  persist()
}

export const touch = () => {
  lastTouch = Date.now()
}

export function start(cb: (locked: boolean) => void) {
  isLocked = !!load()
  notify = cb
  setInterval(() => {
    const d = load()
    if (d?.idleMin && !isLocked && Date.now() - lastTouch > d.idleMin * 60_000) lock()
  }, 5000).unref?.()
}
