// Сервер Mouse King Pro: аккаунты, лимиты и учёт расходов. Стоит между программой и Venice,
// поэтому ключ Venice есть только здесь. Тексты запросов, ответы и картинки НЕ записываются —
// только время, вид запроса, модель, число токенов и стоимость.
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb)
const sha = (s) => createHash('sha256').update(s).digest('hex')
const token = (n = 32) => randomBytes(n).toString('base64url')
const now = () => Math.floor(Date.now() / 1000)

const JSON_LIMIT = 64 * 1024            // обычные запросы к /api
const PROXY_LIMIT = 80 * 1024 * 1024    // фото уходят в base64 внутри запроса
const BUFFERED_LIMIT = 300 * 1024 * 1024 // сколько тел запросов держим в памяти одновременно
const PER_USER = 8                      // одновременных запросов к Venice от одного человека
const INVITE_TTL = 7 * 86400
const SESSION_TTL = 90 * 86400          // без использования
const UNKNOWN_PRICE = 0.2               // картинка или правка без цены в прайсе: считаем с запасом

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function openDb(file) {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', admin INTEGER NOT NULL DEFAULT 0,
      salt TEXT, hash TEXT, invite TEXT, invite_exp INTEGER, blocked INTEGER NOT NULL DEFAULT 0,
      limit_day REAL NOT NULL DEFAULT 0, limit_month REAL NOT NULL DEFAULT 0, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT UNIQUE NOT NULL, device TEXT NOT NULL, created INTEGER NOT NULL, last INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, ts INTEGER NOT NULL,
      kind TEXT NOT NULL, model TEXT NOT NULL, cost REAL NOT NULL, approx INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER, tokens_out INTEGER, status INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS usage_user ON usage(user_id, ts);
    CREATE TABLE IF NOT EXISTS keys (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      pub TEXT, priv TEXT, k_user TEXT, k_escrow TEXT, k_restore TEXT, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS items (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, ver INTEGER NOT NULL, seq INTEGER NOT NULL,
      size INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, PRIMARY KEY (user_id, id));
    CREATE INDEX IF NOT EXISTS items_seq ON items(user_id, seq);
    CREATE TABLE IF NOT EXISTS videos (queue_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, ts INTEGER NOT NULL);
  `)
  // место для синхронизации, ГБ (столбец появился в 2.5)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'storage'").get()) db.exec('ALTER TABLE users ADD COLUMN storage REAL NOT NULL DEFAULT 20')
  return db
}

export const LOGIN_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/

export function createUser(db, { login, name = '', admin = false, limit_day = 0, limit_month = 0 }) {
  login = String(login || '').trim().toLowerCase()
  if (!LOGIN_RE.test(login)) throw new HttpError(400, 'Логин: от 3 до 32 знаков, латиница, цифры, точка, дефис и _')
  if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(login)) throw new HttpError(409, 'Такой логин уже есть')
  const { lastInsertRowid } = db.prepare('INSERT INTO users (login, name, admin, limit_day, limit_month, created) VALUES (?,?,?,?,?,?)')
    .run(login, String(name).trim().slice(0, 60), admin ? 1 : 0, money(limit_day), money(limit_month), now())
  return { id: Number(lastInsertRowid), login, invite: newInvite(db, Number(lastInsertRowid)) }
}

/** Одноразовый код: человек сам придумывает пароль, владелец сервера его не знает. */
export function newInvite(db, id) {
  const code = token(18)
  db.prepare('UPDATE users SET invite = ?, invite_exp = ? WHERE id = ?').run(sha(code), now() + INVITE_TTL, id)
  return code
}

const money = (v) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new HttpError(400, 'Лимит — число от 0')
  return n
}

const hashAuth = async (auth, salt) => (await scrypt(auth, salt, 32)).toString('hex')
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const usd = (p) => (p && typeof p === 'object' && p.usd != null && Number.isFinite(Number(p.usd)) ? Number(p.usd) : null)

const ROUTES = {
  'POST /chat/completions': 'chat', 'POST /embeddings': 'embed', 'POST /image/generate': 'image', 'POST /image/upscale': 'upscale',
  'POST /image/background-remove': 'background', 'POST /image/edit': 'edit', 'POST /image/multi-edit': 'edit',
  'POST /video/queue': 'video', 'POST /video/retrieve': 'video-get', 'POST /video/quote': 'quote',
  'POST /audio/speech': 'speech', 'POST /audio/transcriptions': 'transcribe', 'GET /models': 'models',
}

export function createApp({ db, veniceKey, veniceBase = 'https://api.venice.ai/api/v1', trustProxy = true, log = console.log, dataDir = process.env.MKP_DATA || '/var/lib/mkp' }) {
  const BLOBS = join(dataDir, 'blobs')
  const pending = new Map() // кто сколько ещё не досчитал: защита от превышения лимита параллельными запросами
  const running = new Map()
  let buffered = 0

  // ------------------------------------------------------------ подбор пароля

  const fails = new Map()
  const failKey = (req, login) => [`l:${login}`, `i:${ip(req)}`]
  const ip = (req) => (trustProxy && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress || ''
  const checkFails = (keys) => {
    for (const k of keys) {
      const f = fails.get(k)
      if (f && f.until > Date.now()) throw new HttpError(429, 'Слишком много попыток входа. Подождите 15 минут.')
    }
  }
  const addFail = (keys) => {
    if (fails.size > 10_000) fails.clear()
    for (const k of keys) {
      let f = fails.get(k)
      if (!f || Date.now() - f.at > 15 * 60_000) f = { n: 0, at: Date.now(), until: 0 }
      f.n++
      if (f.n >= (k.startsWith('i:') ? 30 : 10)) f.until = Date.now() + 15 * 60_000
      fails.set(k, f)
    }
  }

  // ------------------------------------------------------------ расходы

  const dayStart = () => new Date().setHours(0, 0, 0, 0) / 1000
  const monthStart = () => new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime() / 1000
  const sumStmt = db.prepare('SELECT COALESCE(SUM(cost), 0) AS s FROM usage WHERE user_id = ? AND ts >= ?')
  const spent = (id) => ({ day: sumStmt.get(id, dayStart()).s, month: sumStmt.get(id, monthStart()).s })
  const addUsage = db.prepare('INSERT INTO usage (user_id, ts, kind, model, cost, approx, tokens_in, tokens_out, status) VALUES (?,?,?,?,?,?,?,?,?)')

  /** Сколько человеку ещё можно потратить, null — без лимита. */
  function left(u) {
    const s = spent(u.id)
    const wait = pending.get(u.id) || 0
    const all = [u.limit_day > 0 ? u.limit_day - s.day - wait : null, u.limit_month > 0 ? u.limit_month - s.month - wait : null].filter((x) => x != null)
    return all.length ? Math.min(...all) : null
  }

  const me = (u) => ({ id: u.id, login: u.login, name: u.name, admin: !!u.admin, limit_day: u.limit_day, limit_month: u.limit_month, spent: spent(u.id) })

  // ------------------------------------------------------------ прайс Venice

  let models = { at: 0, map: new Map() }
  async function model(id) {
    if (Date.now() - models.at > 30 * 60_000 || (!models.map.has(id) && Date.now() - models.at > 60_000)) {
      const map = new Map()
      await Promise.all(['text', 'image', 'video', 'inpaint', 'embedding', 'tts', 'asr', 'upscale'].map(async (t) => {
        try {
          const r = await fetch(`${veniceBase}/models?type=${t}`, { headers: { Authorization: `Bearer ${veniceKey}` }, signal: AbortSignal.timeout(20_000) })
          for (const m of (await r.json()).data || []) map.set(m.id, m.model_spec || {})
        } catch {
          // прайс не загрузился — сработает оценка с запасом
        }
      }))
      models = { at: Date.now(), map: map.size ? map : models.map }
    }
    return models.map.get(id)
  }

  /** Ожидаемая цена запроса: { cost, approx }. Для текста — нижняя граница, точную пришлёт Venice. */
  async function estimate(kind, body, size) {
    const p = (await model(body?.model || body?.modelId || ''))?.pricing || {}
    if (kind === 'chat' || kind === 'embed') {
      // картинки внутри запроса не считаем как текст
      const chars = JSON.stringify(kind === 'chat' ? [body.messages, body.tools] : body.input, (k, v) => (k === 'image_url' ? '' : v))?.length || 0
      const tin = Math.ceil(chars / 3)
      return { cost: (tin * (usd(p.input) ?? 5)) / 1e6, approx: true, tin, out: (usd(p.output) ?? 15) / 1e6 }
    }
    if (kind === 'image') {
      const n = Math.max(1, Math.min(8, Number(body.variants) || 1))
      const one = (body.resolution && body.quality && usd(p.quality?.[body.resolution]?.[body.quality])) ?? usd(p.resolutions?.[body.resolution]) ?? usd(p.generation)
      return { cost: (one || UNKNOWN_PRICE) * n, approx: !one }
    }
    if (kind === 'upscale') return { cost: Number(body.scale) >= 4 ? 0.08 : 0.02, approx: false }
    if (kind === 'background') return { cost: usd((await model('bria-bg-remover'))?.pricing?.inpaint) ?? 0.02, approx: true }
    if (kind === 'edit') return { cost: usd(p.inpaint) ?? UNKNOWN_PRICE, approx: usd(p.inpaint) == null }
    if (kind === 'speech') return { cost: (String(body.input || '').length * (usd(p.input) ?? 30)) / 1e6, approx: true }
    if (kind === 'transcribe') return { cost: Math.max(0.0005, (size / 16_000) * (usd(p.per_audio_second) ?? 0.0002)), approx: true }
    if (kind === 'video') {
      const q = {}
      for (const k of ['model', 'duration', 'resolution', 'aspect_ratio', 'audio']) if (k in body) q[k] = body[k]
      const r = await venice('/video/quote', { method: 'POST', body: JSON.stringify(q), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000) })
      const quote = Number((await r.json().catch(() => ({}))).quote)
      // без цены видео не запускаем: это самый дорогой вид запросов
      if (!r.ok || !Number.isFinite(quote)) throw new HttpError(502, 'Venice не назвал цену этого видео. Измените настройки или попробуйте позже.')
      return { cost: quote, approx: false }
    }
    return { cost: 0, approx: false }
  }

  const venice = (path, init = {}) => fetch(veniceBase + path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${veniceKey}` } })

  // ------------------------------------------------------------ запросы к Venice

  async function proxy(req, res, u, path, query) {
    if (req.method === 'GET' && path === '/api_keys/rate_limits') {
      // баланс для программы — остаток лимита человека, а не счёт владельца
      const l = left(u)
      return json(res, 200, { data: { balances: l == null ? {} : { USD: Math.max(0, l) } } })
    }
    const kind = ROUTES[`${req.method} ${path}`]
    if (!kind) throw new HttpError(404, 'Этот запрос через сервер недоступен')
    if (kind === 'models') {
      const r = await venice(`/models?type=${encodeURIComponent(query.get('type') || 'text')}`, { signal: AbortSignal.timeout(30_000) })
      return send(res, r.status, r.headers.get('content-type'), Buffer.from(await r.arrayBuffer()))
    }
    if ((running.get(u.id) || 0) >= PER_USER) throw new HttpError(429, 'Слишком много одновременных запросов')
    running.set(u.id, (running.get(u.id) || 0) + 1)
    let held = 0
    let reserved = 0
    const abort = new AbortController()
    const onClose = () => !res.writableFinished && abort.abort()
    res.on('close', onClose)
    try {
      const raw = await readBody(req, PROXY_LIMIT, (n) => {
        if (buffered + n > BUFFERED_LIMIT) throw new HttpError(503, 'Сервер занят, повторите через минуту')
        buffered += n
        held += n
      })
      const form = kind === 'transcribe'
      let body = {}
      if (form) body.model = /name="model"\r\n\r\n([^\r\n]{1,100})/.exec(raw.toString('latin1'))?.[1] || ''
      else {
        try {
          body = JSON.parse(raw.toString('utf-8'))
        } catch {
          body = null
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Неверный запрос')
      }
      if (kind === 'video-get' && db.prepare('SELECT user_id FROM videos WHERE queue_id = ?').get(String(body.queue_id || ''))?.user_id !== u.id) throw new HttpError(404, 'Видео не найдено')
      // без этого Venice не пришлёт стоимость в конце потока
      if (kind === 'chat' && body.stream) body.stream_options = { ...body.stream_options, include_usage: true }

      const free = kind === 'video-get' || kind === 'quote'
      const est = free ? { cost: 0, approx: false } : await estimate(kind, body, raw.length)
      if (!free) {
        const l = left(u)
        if (l != null && (l <= 0 || est.cost > l)) {
          throw new HttpError(402, l <= 0 ? 'Ваш лимит расходов исчерпан. Увеличить его может владелец сервера.'
            : `Не хватает лимита: запрос стоит около $${est.cost.toFixed(3)}, осталось $${l.toFixed(3)}.`)
        }
        reserved = est.cost
        pending.set(u.id, (pending.get(u.id) || 0) + reserved)
      }
      const r = await venice(path, {
        method: 'POST', body: form ? raw : JSON.stringify(body), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(900_000)]),
        headers: { 'Content-Type': form ? req.headers['content-type'] : 'application/json' },
      })
      const book = (cost, approx, tin = null, tout = null) =>
        addUsage.run(u.id, now(), kind, String(body.model || body.modelId || '').slice(0, 100), Math.max(0, cost), approx ? 1 : 0, tin, tout, r.status)
      const type = r.headers.get('content-type') || 'application/octet-stream'
      if (!r.ok) {
        let text = Buffer.from(await r.arrayBuffer())
        if (!free) book(0, false)
        // это ключ и счёт владельца, а не друга: его программа не должна просить сменить ключ
        if (r.status === 401 || r.status === 402) {
          log(`Venice ответил ${r.status}: проверьте ключ и баланс`)
          throw new HttpError(r.status === 402 ? 402 : 403, r.status === 402 ? 'На счету Venice закончились деньги. Сообщите владельцу сервера.' : 'Сервер не может войти в Venice. Сообщите владельцу сервера.')
        }
        return send(res, r.status, type, text)
      }
      if (kind === 'chat' || kind === 'embed') return await relayText(res, r, type, est, book)
      if (!free) book(est.cost, est.approx)
      if (kind === 'video') {
        const data = await r.json()
        if (data.queue_id) db.prepare('INSERT OR REPLACE INTO videos VALUES (?,?,?)').run(String(data.queue_id), u.id, now())
        return json(res, 200, data)
      }
      res.writeHead(r.status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      for await (const chunk of r.body) await write(res, chunk)
      res.end()
    } finally {
      res.off('close', onClose)
      buffered -= held
      running.set(u.id, running.get(u.id) - 1)
      if (reserved) pending.set(u.id, Math.max(0, pending.get(u.id) - reserved))
    }
  }

  /** Ответ модели — сразу в программу; стоимость берём из самого ответа, при обрыве оцениваем по длине. */
  async function relayText(res, r, type, est, book) {
    const sse = type.includes('event-stream')
    const decoder = new TextDecoder()
    let tail = ''
    let size = 0
    let cost = null
    let tokens = null
    const look = (text) => {
      try {
        const d = JSON.parse(text)
        cost = usd(d.cost) ?? usd(d.usage?.cost) ?? cost
        tokens = d.usage || tokens
      } catch {
        // не JSON («[DONE]») — пропускаем
      }
    }
    try {
      res.writeHead(r.status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      for await (const chunk of r.body) {
        size += chunk.length
        tail += decoder.decode(chunk, { stream: true })
        if (sse) {
          const lines = tail.split('\n')
          tail = lines.pop()
          for (const l of lines) if (l.startsWith('data:') && /"(cost|usage)"/.test(l)) look(l.slice(5))
        }
        await write(res, chunk)
      }
      if (sse) tail.startsWith('data:') && look(tail.slice(5))
      else look(tail)
      res.end()
    } finally {
      // в потоке около 200 байт служебной обёртки на каждый токен
      const out = tokens?.completion_tokens ?? Math.ceil(size / (sse ? 200 : 4))
      const tin = tokens?.prompt_tokens ?? est.tin
      const p = est.tin ? est.cost / est.tin : 0
      book(cost ?? tin * p + out * est.out, cost == null, tin, out)
    }
  }

  // ------------------------------------------------------------ вход и управление

  function auth(req) {
    const t = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1]
    const row = t && db.prepare('SELECT s.id AS sid, s.last, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(sha(t))
    if (!row || now() - row.last > SESSION_TTL) throw new HttpError(401, 'Вход устарел или отключён. Войдите в аккаунт заново.')
    if (row.blocked) throw new HttpError(403, 'Доступ приостановлен владельцем сервера.')
    if (now() - row.last > 60) db.prepare('UPDATE sessions SET last = ? WHERE id = ?').run(now(), row.sid)
    return row
  }

  function session(id, device) {
    const t = token()
    db.prepare('INSERT INTO sessions (user_id, token, device, created, last) VALUES (?,?,?,?,?)').run(id, sha(t), String(device || 'компьютер').slice(0, 80), now(), now())
    return { token: t, user: me(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) }
  }

  const goodAuth = (a) => {
    if (typeof a !== 'string' || !/^[0-9a-f]{64}$/.test(a)) throw new HttpError(400, 'Неверный запрос')
    return a
  }
  const setPassword = async (id, a) => {
    const salt = token(16)
    const hash = await hashAuth(goodAuth(a), salt)
    db.prepare('UPDATE users SET salt = ?, hash = ?, invite = NULL, invite_exp = NULL WHERE id = ?').run(salt, hash, id)
  }

  const api = {
    'GET /api/health': () => ({ ok: true }),
    'POST /api/login': async (req, b) => {
      const login = String(b.login || '').trim().toLowerCase()
      const keys = failKey(req, login)
      checkFails(keys)
      const u = db.prepare('SELECT * FROM users WHERE login = ?').get(login)
      const hash = await hashAuth(goodAuth(b.auth), u?.salt || 'нет такого')
      if (!u?.hash || !same(hash, u.hash)) {
        addFail(keys)
        throw new HttpError(401, 'Неверный логин или пароль')
      }
      if (u.blocked) throw new HttpError(403, 'Доступ приостановлен владельцем сервера.')
      fails.delete(keys[0])
      return session(u.id, b.device)
    },
    'POST /api/join': async (req, b) => {
      const login = String(b.login || '').trim().toLowerCase()
      const keys = failKey(req, login)
      checkFails(keys)
      goodAuth(b.auth)
      const code = sha(String(b.code || ''))
      // код гасим сразу, одним запросом: две одновременные регистрации по нему не пройдут
      const u = db.prepare('UPDATE users SET invite = NULL WHERE login = ? AND invite = ? AND invite_exp > ? AND blocked = 0 RETURNING id').get(login, code, now())
      if (!u) {
        addFail(keys)
        throw new HttpError(401, 'Приглашение не подошло: оно уже использовано или устарело')
      }
      await setPassword(u.id, b.auth)
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id)
      // новый пароль — прежние ключи им не открыть; остаётся только копия у владельца (k_escrow)
      db.prepare('UPDATE keys SET pub = NULL, priv = NULL, k_user = NULL, k_restore = NULL, updated = ? WHERE user_id = ?').run(now(), u.id)
      return session(u.id, b.device)
    },
    'GET /api/me': (_req, _b, u) => me(u),
    'POST /api/logout': (_req, _b, u) => {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(u.sid)
      return { ok: true }
    },
    'POST /api/verify': async (req, b, u) => {
      const keys = [`l:${u.login}`]
      checkFails(keys)
      if (same(await hashAuth(goodAuth(b.auth), u.salt), u.hash)) return { ok: true }
      addFail(keys)
      throw new HttpError(403, 'Неверный пароль')
    },
    'POST /api/password': async (req, b, u) => {
      await api['POST /api/verify'](req, b, u)
      await setPassword(u.id, b.next)
      // закрытый ключ, перезапертый новым паролем, — вместе со сменой пароля
      if (b.priv !== undefined) db.prepare('UPDATE keys SET priv = ?, updated = ? WHERE user_id = ?').run(wrapped(b.priv), now(), u.id)
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(u.id, u.sid)
      return { ok: true }
    },
    'GET /api/admin/users': () => db.prepare('SELECT * FROM users ORDER BY admin DESC, login').all().map((u) => ({
      ...me(u), blocked: !!u.blocked, joined: !!u.hash, invited: !!u.invite && u.invite_exp > now(),
      requests: db.prepare('SELECT COUNT(*) AS n FROM usage WHERE user_id = ? AND ts >= ?').get(u.id, monthStart()).n,
      devices: db.prepare('SELECT id, device, created, last FROM sessions WHERE user_id = ? ORDER BY last DESC').all(u.id),
      sync: syncInfo(u),
    })),
    'GET /api/admin/server': () => {
      mkdirSync(BLOBS, { recursive: true })
      const fs = statfsSync(BLOBS)
      return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize }
    },
    'POST /api/admin/users': (_req, b) => createUser(db, { login: b.login, name: b.name || '', limit_day: b.limit_day || 0, limit_month: b.limit_month || 0 }),
  }

  const adminUser = {
    'GET escrow': (_u, _b, id) => {
      const k = db.prepare('SELECT pub, k_escrow FROM keys WHERE user_id = ?').get(id)
      if (!k?.k_escrow) throw new HttpError(404, 'У этого человека нет копии ключа: синхронизацию он не включал')
      if (!k.pub) throw new HttpError(409, 'Пусть он сначала войдёт по новому приглашению и откроет «Синхронизацию»')
      return k
    },
    'POST restore': (_u, b, id) => {
      db.prepare('UPDATE keys SET k_restore = ?, updated = ? WHERE user_id = ?').run(wrapped(b.k_restore), now(), id)
      return { ok: true }
    },
    'PATCH': (u, b, id) => {
      if ('storage' in b) {
        const gb = Number(b.storage)
        if (!Number.isFinite(gb) || gb < 0 || gb > 10_000) throw new HttpError(400, 'Место — число гигабайт от 0')
        db.prepare('UPDATE users SET storage = ? WHERE id = ?').run(gb, id)
      }
      if (b.blocked && id === u.id) throw new HttpError(400, 'Себя отключить нельзя')
      for (const k of ['limit_day', 'limit_month']) if (k in b) db.prepare(`UPDATE users SET ${k} = ? WHERE id = ?`).run(money(b[k]), id)
      if ('name' in b) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(String(b.name).trim().slice(0, 60), id)
      if ('blocked' in b) db.prepare('UPDATE users SET blocked = ? WHERE id = ?').run(b.blocked ? 1 : 0, id)
      return { ok: true }
    },
    'DELETE': (u, _b, id) => {
      if (id === u.id) throw new HttpError(400, 'Себя удалить нельзя')
      db.prepare('DELETE FROM users WHERE id = ?').run(id)
      rmSync(join(BLOBS, String(id)), { recursive: true, force: true })
      return { ok: true }
    },
    'POST invite': (_u, _b, id) => ({ login: db.prepare('SELECT login FROM users WHERE id = ?').get(id).login, invite: newInvite(db, id) }),
    'POST signout': (_u, _b, id) => {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
      return { ok: true }
    },
    'GET usage': (_u, _b, id) => ({
      last: db.prepare('SELECT ts, kind, model, cost, approx, tokens_in, tokens_out, status FROM usage WHERE user_id = ? ORDER BY id DESC LIMIT 200').all(id),
      models: db.prepare('SELECT kind, model, COUNT(*) AS n, SUM(cost) AS cost FROM usage WHERE user_id = ? AND ts >= ? GROUP BY kind, model ORDER BY cost DESC LIMIT 20').all(id, monthStart()),
    }),
  }

  // ------------------------------------------------------------ синхронизация: сервер хранит только зашифрованное

  const GB = 1024 ** 3
  const BLOB_MAX = 95 * 1024 * 1024
  const usedOf = (id) => db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM items WHERE user_id = ? AND deleted = 0').get(id).s
  const syncInfo = (u) => {
    const k = db.prepare('SELECT pub, k_user, k_escrow FROM keys WHERE user_id = ?').get(u.id)
    return { used: usedOf(u.id), limit: u.storage * GB, on: !!k?.k_user || !!k?.k_escrow, waiting: !!k?.k_escrow && !!k?.pub && !k?.k_user }
  }
  /** Ключи — запертые программой строки; сервер их не открывает, только проверяет вид. */
  const wrapped = (v) => {
    if (v === null) return null
    if (typeof v !== 'string' || v.length > 4096 || !/^[A-Za-z0-9+/=_.:-]+$/.test(v)) throw new HttpError(400, 'Неверный ключ')
    return v
  }
  const itemId = (v) => {
    if (!/^[0-9a-f]{32}$/.test(v || '')) throw new HttpError(400, 'Неверный id')
    return v
  }
  const blobPath = (u, id) => join(BLOBS, String(u.id), id)
  const nextSeq = (u) => db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM items WHERE user_id = ?').get(u.id).n
  const escrowPub = (u) => (u.admin ? null : db.prepare('SELECT k.pub FROM users x JOIN keys k ON k.user_id = x.id WHERE x.admin = 1 AND x.blocked = 0 AND k.pub IS NOT NULL ORDER BY x.id LIMIT 1').get()?.pub || null)

  Object.assign(api, {
    'GET /api/sync/state': (_req, _b, u) => ({
      keys: db.prepare('SELECT pub, priv, k_user, k_restore, k_escrow IS NOT NULL AS escrow FROM keys WHERE user_id = ?').get(u.id) || null,
      escrow_pub: escrowPub(u), ...syncInfo(u),
    }),
    'PUT /api/sync/keys': (_req, b, u) => {
      const cur = db.prepare('SELECT * FROM keys WHERE user_id = ?').get(u.id) || {}
      const next = { ...cur }
      for (const f of ['pub', 'priv', 'k_user', 'k_escrow', 'k_restore']) if (f in b) next[f] = wrapped(b[f])
      db.prepare('INSERT OR REPLACE INTO keys (user_id, pub, priv, k_user, k_escrow, k_restore, updated) VALUES (?,?,?,?,?,?,?)')
        .run(u.id, next.pub ?? null, next.priv ?? null, next.k_user ?? null, next.k_escrow ?? null, next.k_restore ?? null, now())
      return { ok: true }
    },
    'GET /api/sync/changes': (req, _b, u) => {
      const since = Math.max(0, Number(new URL(req.url, 'http://x').searchParams.get('since')) || 0)
      const items = db.prepare('SELECT id, ver, seq, size, deleted FROM items WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT 2000').all(u.id, since)
      return { items, more: items.length === 2000 }
    },
    /** Выключить синхронизацию насовсем: всё зашифрованное и ключи стираются. */
    'POST /api/sync/forget': (_req, _b, u) => {
      db.prepare('DELETE FROM items WHERE user_id = ?').run(u.id)
      db.prepare('DELETE FROM keys WHERE user_id = ?').run(u.id)
      rmSync(join(BLOBS, String(u.id)), { recursive: true, force: true })
      return { ok: true }
    },
  })

  async function blob(req, res, u, id, url) {
    const cur = db.prepare('SELECT * FROM items WHERE user_id = ? AND id = ?').get(u.id, id)
    if (req.method === 'GET') {
      if (!cur || cur.deleted) throw new HttpError(404, 'Нет такого файла')
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': cur.size, 'X-Ver': cur.ver, 'Cache-Control': 'no-store' })
      return pipeline(createReadStream(blobPath(u, id)), res)
    }
    const base = Number(url.searchParams.get('base'))
    const conflict = () => json(res, 409, { error: 'Файл изменили на другом компьютере', ver: cur?.ver ?? 0 })
    if ((cur?.ver ?? 0) !== base) return conflict()
    if (req.method === 'DELETE') {
      db.prepare('UPDATE items SET ver = ver + 1, seq = ?, size = 0, deleted = 1, updated = ? WHERE user_id = ? AND id = ?').run(nextSeq(u), now(), u.id, id)
      rmSync(blobPath(u, id), { force: true })
      return json(res, 200, { ver: base + 1 })
    }
    if (req.method !== 'PUT') throw new HttpError(404, 'Не найдено')
    const len = Number(req.headers['content-length'])
    if (!Number.isInteger(len) || len < 0) throw new HttpError(411, 'Нужен размер файла')
    if (len > BLOB_MAX) throw new HttpError(413, 'Файл больше 95 МБ — такие не синхронизируются')
    if (usedOf(u.id) - (cur && !cur.deleted ? cur.size : 0) + len > u.storage * GB) throw new HttpError(507, 'Место для синхронизации закончилось')
    mkdirSync(join(BLOBS, String(u.id)), { recursive: true, mode: 0o700 })
    const fs = statfsSync(BLOBS)
    if (fs.bavail * fs.bsize < len + GB) throw new HttpError(507, 'На сервере заканчивается место. Сообщите владельцу.')
    const tmp = blobPath(u, id) + '.' + token(6)
    try {
      let got = 0
      await pipeline(req, async function* (src) {
        for await (const c of src) {
          got += c.length
          if (got > len) throw new HttpError(400, 'Размер не совпал')
          yield c
        }
      }, createWriteStream(tmp, { mode: 0o600 }))
      if (got !== len) throw new HttpError(400, 'Файл пришёл не целиком')
      // пока файл шёл, его мог обновить другой компьютер
      const now2 = db.prepare('SELECT ver FROM items WHERE user_id = ? AND id = ?').get(u.id, id)
      if ((now2?.ver ?? 0) !== base) return conflict()
      renameSync(tmp, blobPath(u, id))
      db.prepare('INSERT OR REPLACE INTO items (user_id, id, ver, seq, size, deleted, updated) VALUES (?,?,?,?,?,0,?)').run(u.id, id, base + 1, nextSeq(u), len, now())
      return json(res, 200, { ver: base + 1 })
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  const OPEN = new Set(['GET /api/health', 'POST /api/login', 'POST /api/join'])

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x')
    if (url.pathname.startsWith('/v1/')) return proxy(req, res, auth(req), url.pathname.slice(3), url.searchParams)
    const b = /^\/api\/sync\/blob\/([^/]+)$/.exec(url.pathname)
    if (b) return blob(req, res, auth(req), itemId(b[1]), url)
    const key = `${req.method} ${url.pathname}`
    const one = /^\/api\/admin\/users\/(\d+)(?:\/([a-z]+))?$/.exec(url.pathname)
    const fn = Object.hasOwn(api, key) ? api[key] : null
    const u = OPEN.has(key) ? null : auth(req)
    if (url.pathname.startsWith('/api/admin/') && !u.admin) throw new HttpError(403, 'Только для владельца')
    const act = one && adminUser[one[2] ? `${req.method} ${one[2]}` : req.method]
    if (!fn && !act) throw new HttpError(404, 'Не найдено')
    let body = {}
    if (req.method !== 'GET') {
      const raw = (await readBody(req, JSON_LIMIT)).toString('utf-8')
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        throw new HttpError(400, 'Неверный запрос')
      }
      if (!body || typeof body !== 'object') throw new HttpError(400, 'Неверный запрос')
    }
    if (act) {
      const id = Number(one[1])
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) throw new HttpError(404, 'Нет такого пользователя')
      return json(res, 200, act(u, body, id))
    }
    json(res, 200, await fn(req, body, u))
  }

  const server = createServer((req, res) => {
    res.on('error', () => {})
    handle(req, res).catch((e) => {
      if (!(e instanceof HttpError) && e?.name !== 'AbortError') log(`ошибка ${req.method} ${req.url.split('?')[0]}: ${e?.message || e}`)
      if (res.headersSent || res.destroyed) return res.destroy()
      const known = e instanceof HttpError
      json(res, known ? e.status : 502, { error: known ? e.message : 'Нет связи с Venice, попробуйте ещё раз' }, { Connection: 'close' })
    })
  })
  server.requestTimeout = 900_000 // большие фото при синхронизации
  server.headersTimeout = 20_000
  return server
}

const send = (res, status, type, buf, extra = {}) => {
  res.writeHead(status, { 'Content-Type': type || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extra })
  res.end(buf)
}
const json = (res, status, data, extra) => send(res, status, 'application/json; charset=utf-8', Buffer.from(JSON.stringify(data)), extra)
const write = (res, chunk) => {
  if (res.destroyed) throw Object.assign(new Error('клиент отключился'), { name: 'AbortError' })
  if (res.write(chunk)) return
  return new Promise((ok) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      ok()
    }
    res.on('drain', done)
    res.on('close', done)
  })
}
async function readBody(req, limit, onChunk) {
  const parts = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new HttpError(413, 'Запрос слишком большой')
    onChunk?.(c.length)
    parts.push(c)
  }
  return Buffer.concat(parts)
}

/** Копия базы раз в сутки, храним 7. */
function backup(db, dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, `mkp-${new Date().toLocaleDateString('sv-SE')}.db`)
  rmSync(file, { force: true })
  db.prepare('VACUUM INTO ?').run(file)
  readdirSync(dir).filter((f) => /^mkp-.*\.db$/.test(f)).sort().slice(0, -7).forEach((f) => rmSync(join(dir, f)))
}

// ------------------------------------------------------------ запуск: server.mjs | server.mjs invite <логин> [admin]

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const data = process.env.MKP_DATA || '/var/lib/mkp'
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const db = openDb(join(data, 'mkp.db'))
  const [cmd, login, role] = process.argv.slice(2)
  if (cmd === 'invite') {
    const u = db.prepare('SELECT id FROM users WHERE login = ?').get(String(login).toLowerCase())
    console.log(u ? newInvite(db, u.id) : createUser(db, { login, admin: role === 'admin' }).invite)
  } else {
    const keyFile = process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, 'venice') : process.env.VENICE_KEY_FILE
    const veniceKey = readFileSync(keyFile, 'utf-8').trim()
    const save = () => {
      try {
        backup(db, join(data, 'backup'))
        db.prepare('DELETE FROM sessions WHERE last < ?').run(now() - SESSION_TTL)
        db.prepare('DELETE FROM videos WHERE ts < ?').run(now() - 7 * 86400)
      } catch (e) {
        console.log('копия базы не сделана: ' + e.message)
      }
    }
    save()
    setInterval(save, 86400_000)
    const app = createApp({ db, veniceKey })
    app.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => console.log('сервер запущен'))
    process.on('SIGTERM', () => {
      app.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 20_000).unref()
    })
  }
}
