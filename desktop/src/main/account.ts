// Аккаунт на сервере владельца (папка server/). После входа запросы к Venice идут через этот сервер:
// вместо ключа Venice программа хранит только свой токен, который владелец может отключить.
import { hkdfSync, pbkdf2 } from 'node:crypto'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
import type { AccountUser, Friend, FriendPatch, FriendUsage, Settings } from '@shared/types'
import { loadSettings, saveSettings } from './config'
import * as secrets from './secrets'
import { lockPriv, unlockPriv } from './synckeys'

const kdf = promisify(pbkdf2)
const OWN = 'app:own-venice' // свой ключ Venice на время работы через аккаунт

/** Сам пароль на сервер не уходит. Из него две независимые части: auth — для входа (её видит сервер),
 *  enc — запирает ключи синхронизации (остаётся в программе). */
export async function derive(login: string, password: string): Promise<{ auth: string; enc: Buffer }> {
  const master = await kdf(password.normalize('NFKC'), `mouse-king-pro:${login.trim().toLowerCase()}`, 600_000, 32, 'sha256')
  return { auth: Buffer.from(hkdfSync('sha256', master, '', 'auth', 32)).toString('hex'), enc: Buffer.from(hkdfSync('sha256', master, '', 'enc', 32)) }
}
export const authKey = async (login: string, password: string) => (await derive(login, password)).auth

export function cleanServer(text: string): string {
  let t = text.trim().replace(/\/+$/, '')
  if (!/^[a-z]+:\/\//i.test(t)) t = 'https://' + t
  let u: URL
  try {
    u = new URL(t)
  } catch {
    throw new Error('Неверный адрес сервера')
  }
  if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1') throw new Error('Адрес сервера должен начинаться с https://')
  return u.origin
}

export const makeInvite = (server: string, login: string, code: string) => 'MKP1.' + Buffer.from(JSON.stringify([server, login, code])).toString('base64url')

export function parseInvite(text: string): { server: string; login: string; code: string } | null {
  const m = /MKP1\.([A-Za-z0-9_-]+)/.exec(text || '')
  if (!m) return null
  try {
    const [server, login, code] = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf-8'))
    if (typeof login !== 'string' || typeof code !== 'string') return null
    return { server: cleanServer(String(server)), login, code }
  } catch {
    return null
  }
}

export async function call<T>(server: string, method: string, path: string, body?: unknown, token?: string): Promise<T> {
  let r: Response
  try {
    r = await fetch(server + path, {
      method, signal: AbortSignal.timeout(30_000), redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    })
  } catch {
    throw new Error('Нет связи с сервером. Проверьте интернет и адрес сервера.')
  }
  const data = await r.json().catch(() => null)
  if (!r.ok || !data) throw new Error(data?.error || `Сервер ответил ${r.status}`)
  return data as T
}

export const mine = <T>(method: string, path: string, body?: unknown) => {
  const s = loadSettings()
  if (!s.account) throw new Error('Вы не вошли в аккаунт')
  return call<T>(s.account.server, method, path, body, s.api_key)
}

const device = () => `${hostname()} · ${process.platform === 'win32' ? 'Windows' : 'Linux'}`.slice(0, 80)

function enter(server: string, r: { token: string; user: AccountUser }): Settings {
  const s = loadSettings()
  // свой ключ Venice убираем в хранилище: вернётся после выхода
  if (!s.account && s.api_key) secrets.set(OWN, JSON.stringify({ api_key: s.api_key, base_url: s.base_url }))
  return saveSettings({
    api_key: r.token, base_url: server + '/v1',
    account: { server, login: r.user.login, name: r.user.name, admin: r.user.admin },
  })
}

const checkPassword = (p: string) => {
  if (p.length < 10) throw new Error('Пароль — не короче 10 знаков')
}

export async function login(server: string, name: string, password: string): Promise<Settings> {
  server = cleanServer(server)
  return enter(server, await call(server, 'POST', '/api/login', { login: name, auth: await authKey(name, password), device: device() }))
}

export async function join(invite: string, password: string): Promise<Settings> {
  const i = parseInvite(invite)
  if (!i) throw new Error('Это не похоже на приглашение: скопируйте его целиком, оно начинается с MKP1.')
  checkPassword(password)
  return enter(i.server, await call(i.server, 'POST', '/api/join', { login: i.login, code: i.code, auth: await authKey(i.login, password), device: device() }))
}

export async function logout(): Promise<Settings> {
  if (!loadSettings().account) return loadSettings()
  await mine('POST', '/api/logout', {}).catch(() => {}) // нет связи — выходим всё равно
  let own = { api_key: '', base_url: 'https://api.venice.ai/api/v1' }
  try {
    own = { ...own, ...JSON.parse(secrets.get(OWN) || '{}') }
  } catch {
    // своего ключа не было
  }
  const s = saveSettings({ ...own, account: undefined })
  secrets.remove(OWN)
  return s
}

export async function me(): Promise<AccountUser> {
  const u = await mine<AccountUser>('GET', '/api/me')
  const a = loadSettings().account!
  if (u.name !== a.name || u.admin !== a.admin) saveSettings({ account: { ...a, name: u.name, admin: u.admin } })
  return u
}

export async function verify(password: string) {
  const a = loadSettings().account
  if (!a) throw new Error('Вы не вошли в аккаунт')
  await mine('POST', '/api/verify', { auth: await authKey(a.login, password) })
}

export async function password(old: string, next: string) {
  checkPassword(next)
  const l = loadSettings().account?.login || ''
  const [a, b] = await Promise.all([derive(l, old), derive(l, next)])
  await mine('POST', '/api/verify', { auth: a.auth })
  // ключи синхронизации заперты паролем — перезапираем новым вместе со сменой пароля
  const st = await mine<{ keys: { priv: string | null } | null }>('GET', '/api/sync/state')
  const priv = st.keys?.priv ? lockPriv(b.enc, unlockPriv(a.enc, st.keys.priv)) : undefined
  await mine('POST', '/api/password', { auth: a.auth, next: b.auth, ...(priv ? { priv } : {}) })
}

// ---------------------------------------------------------------- для владельца сервера

const inviteOf = (r: { login: string; invite: string }) => makeInvite(loadSettings().account!.server, r.login, r.invite)
const path = (id: number, act = '') => `/api/admin/users/${Number(id)}${act}`

export const friends = () => mine<Friend[]>('GET', '/api/admin/users')
export const create = async (u: { login: string; name: string; limit_day: number; limit_month: number }) => inviteOf(await mine('POST', '/api/admin/users', u))
export const reinvite = async (id: number) => inviteOf(await mine('POST', path(id, '/invite'), {}))
export const update = (id: number, patch: FriendPatch) => mine<void>('PATCH', path(id), patch)
export const signout = (id: number) => mine<void>('POST', path(id, '/signout'), {})
export const remove = (id: number) => mine<void>('DELETE', path(id))
export const usage = (id: number) => mine<FriendUsage>('GET', path(id, '/usage'))
