// node --test server/test — с поддельным Venice: без сети и денег
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pjoin } from 'node:path'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { createApp, createUser, openDb } from '../server.mjs'

const KEY = 'owner-venice-key'
const pass = (s) => createHash('sha256').update(s).digest('hex')
let db, base, app, fake, seen = [], closed = 0
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)))

before(async () => {
  fake = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    seen.push({ url: req.url, auth: req.headers.authorization, body })
    const j = (d, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)) }
    if (req.url.startsWith('/models')) return j({ data: [
      { id: 'txt', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 2 } } } },
      { id: 'img', model_spec: { pricing: { generation: { usd: 0.1 }, resolutions: { '2K': { usd: 0.3 } } } } }] })
    if (req.url === '/video/quote') return j({ quote: 0.5 })
    if (req.url === '/video/queue') return j({ queue_id: 'q1' })
    if (req.url === '/video/retrieve') return j({ status: 'PROCESSING' })
    if (req.url === '/image/generate') return setTimeout(() => j({ images: ['AA'] }), 50)
    if (req.url === '/chat/completions') {
      const b = JSON.parse(body)
      if (b.model === 'broke') return j({ error: 'x' }, 402)
      if (!b.stream) return j({ choices: [{ message: { content: 'секретный ответ' } }], cost: { usd: 0.01 }, usage: { prompt_tokens: 5, completion_tokens: 7 } })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.on('close', () => closed++)
      res.write('data: {"choices":[{"delta":{"content":"при"}}]}\n\ndata: {"usage":{"prompt_tok')
      if (b.model === 'slow') return
      return setTimeout(() => res.end('ens":3,"completion_tokens":4},"cost":{"usd":0.02}}\n\ndata: [DONE]\n\n'), 30)
    }
    j({}, 404)
  })
  db = openDb(':memory:')
  app = createApp({ db, veniceKey: KEY, veniceBase: await listen(fake), log: () => {}, dataDir: mkdtempSync(pjoin(tmpdir(), 'mkp-srv-')) })
  base = await listen(app)
})
after(() => { app.closeAllConnections(); app.close(); fake.closeAllConnections(); fake.close() })

const call = async (method, path, { token, body, ip, signal } = {}) => {
  const r = await fetch(base + path, { method, signal, headers: { ...(token && { Authorization: `Bearer ${token}` }), 'x-forwarded-for': ip || '1.1.1.1' }, body: body && JSON.stringify(body) })
  const text = await r.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  return { status: r.status, text, data }
}
const join = async (login, opts = {}) => {
  const u = createUser(db, { login, ...opts })
  const r = await call('POST', '/api/join', { body: { login, code: u.invite, auth: pass(login), device: 'тест' } })
  return { ...u, token: r.data.token }
}
const last = (id) => db.prepare('SELECT * FROM usage WHERE user_id = ? ORDER BY id DESC').get(id)
const chat = (model = 'txt', stream = false) => ({ model, stream, messages: [{ role: 'user', content: 'тайный вопрос' }] })

test('приглашение одноразовое, вход по паролю, выход гасит токен', async () => {
  const u = createUser(db, { login: 'anna' })
  const body = { login: 'anna', code: u.invite, auth: pass('p') }
  const both = await Promise.all([call('POST', '/api/join', { body }), call('POST', '/api/join', { body })])
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 401])
  assert.equal((await call('POST', '/api/login', { body: { login: 'anna', auth: pass('нет') } })).status, 401)
  const t = (await call('POST', '/api/login', { body: { login: 'Anna ', auth: pass('p') } })).data.token
  assert.equal((await call('GET', '/api/me', { token: t })).data.login, 'anna')
  assert.equal((await call('POST', '/api/logout', { token: t })).status, 200)
  assert.equal((await call('GET', '/api/me', { token: t })).status, 401)
})

test('подбор пароля останавливается', async () => {
  await join('petya')
  for (let i = 0; i < 10; i++) await call('POST', '/api/login', { ip: '2.2.2.' + i, body: { login: 'petya', auth: pass('x' + i) } })
  assert.equal((await call('POST', '/api/login', { ip: '3.3.3.3', body: { login: 'petya', auth: pass('petya') } })).status, 429)
})

test('без входа и чужими путями к Venice не попасть', async () => {
  const u = await join('path')
  assert.equal((await call('POST', '/v1/chat/completions', { body: chat() })).status, 401)
  for (const p of ['/v1/api_keys', '/v1/billing/usage', '/v1/../v1/api_keys', '/v1/characters']) assert.equal((await call('GET', p, { token: u.token })).status, 404, p)
  assert.equal((await call('GET', '/api/constructor', { token: u.token })).status, 404)
  assert.equal((await call('GET', '/api/admin/users', { token: u.token })).status, 403)
  assert.equal((await call('POST', '/api/admin/users', { token: u.token, body: { login: 'hack' } })).status, 403)
})

test('учёт: ответ, поток, без текстов в базе и без ключа у клиента', async () => {
  const u = await join('cost')
  const r = await call('POST', '/v1/chat/completions', { token: u.token, body: chat() })
  assert.equal(r.status, 200)
  assert.equal(last(u.id).cost, 0.01)
  const s = await call('POST', '/v1/chat/completions', { token: u.token, body: chat('txt', true) })
  assert.match(s.text, /\[DONE\]/)
  assert.equal(last(u.id).cost, 0.02)
  assert.equal(last(u.id).tokens_out, 4)
  assert.equal(seen.at(-1).auth, `Bearer ${KEY}`)
  assert.equal(JSON.parse(seen.at(-1).body).stream_options.include_usage, true)
  assert.ok(!(r.text + s.text).includes(KEY))
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM usage').all()).match(/тайный|секретный/))
})

test('обрыв ответа всё равно учитывается, запрос к Venice прекращается', async () => {
  const u = await join('abort')
  const c = new AbortController()
  const was = closed
  const p = call('POST', '/v1/chat/completions', { token: u.token, body: chat('slow', true), signal: c.signal }).catch(() => {})
  setTimeout(() => c.abort(), 200)
  await p
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(last(u.id).approx, 1)
  assert.ok(last(u.id).cost > 0)
  assert.equal(closed, was + 1)
})

test('лимит: параллельные картинки его не обходят', async () => {
  const u = await join('limit', { limit_day: 0.25 })
  const rs = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/v1/image/generate', { token: u.token, body: { model: 'img', prompt: 'x' } })))
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 402, 402])
  assert.ok(Math.abs((await call('GET', '/v1/api_keys/rate_limits', { token: u.token })).data.data.balances.USD - 0.05) < 1e-9)
  assert.equal((await call('POST', '/v1/image/generate', { token: u.token, body: { model: 'img', resolution: '2K' } })).status, 402)
})

test('видео: цена по запросу Venice, чужое не забрать', async () => {
  const a = await join('vid1')
  const b = await join('vid2', { limit_month: 0.4 })
  assert.equal((await call('POST', '/v1/video/queue', { token: b.token, body: { model: 'v' } })).status, 402)
  assert.equal((await call('POST', '/v1/video/queue', { token: a.token, body: { model: 'v' } })).status, 200)
  assert.equal(last(a.id).cost, 0.5)
  assert.equal((await call('POST', '/v1/video/retrieve', { token: a.token, body: { queue_id: 'q1' } })).status, 200)
  assert.equal((await call('POST', '/v1/video/retrieve', { token: b.token, body: { queue_id: 'q1' } })).status, 404)
})

test('владелец: создать, отключить, новый код, расходы', async () => {
  const o = await join('owner', { admin: true })
  const n = (await call('POST', '/api/admin/users', { token: o.token, body: { login: 'friend', limit_month: 5 } })).data
  const f = (await call('POST', '/api/join', { body: { login: 'friend', code: n.invite, auth: pass('f') } })).data.token
  await call('POST', '/v1/chat/completions', { token: f, body: chat() })
  const list = (await call('GET', '/api/admin/users', { token: o.token })).data
  const row = list.find((x) => x.login === 'friend')
  assert.equal(row.spent.month, 0.01)
  assert.ok(!JSON.stringify(list).match(/hash|salt/))
  assert.equal((await call('GET', `/api/admin/users/${n.id}/usage`, { token: o.token })).data.last[0].model, 'txt')
  await call('PATCH', `/api/admin/users/${n.id}`, { token: o.token, body: { blocked: true } })
  assert.equal((await call('POST', '/v1/chat/completions', { token: f, body: chat() })).status, 403)
  assert.equal((await call('PATCH', `/api/admin/users/${o.id}`, { token: o.token, body: { blocked: true } })).status, 400)
  assert.equal((await call('PATCH', `/api/admin/users/${n.id}`, { token: o.token, body: { limit_day: -1 } })).status, 400)
  assert.equal((await call('DELETE', `/api/admin/users/${n.id}`, { token: o.token })).status, 200)
  assert.equal((await call('GET', '/api/me', { token: f })).status, 401)
})

test('нет денег у владельца — понятный ответ, а не «смените ключ»', async () => {
  const u = await join('broke')
  const r = await call('POST', '/v1/chat/completions', { token: u.token, body: chat('broke') })
  assert.equal(r.status, 402)
  assert.match(r.data.error, /Сообщите владельцу/)
})

const put = (token, id, base, body) => fetch(`${base_()}/api/sync/blob/${id}?base=${base}`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body })
const base_ = () => base
const ID = (n) => String(n).padStart(32, 'a')

test('синхронизация: версии, конфликт, удаление, только свои файлы', async () => {
  const a = await join('synca')
  const b = await join('syncb')
  assert.equal((await put(a.token, ID(1), 0, Buffer.from('один'))).status, 200)
  assert.equal((await put(a.token, ID(1), 0, Buffer.from('другой компьютер'))).status, 409)
  const r = await put(a.token, ID(1), 1, Buffer.from('два'))
  assert.deepEqual(await r.json(), { ver: 2 })
  const g = await fetch(`${base}/api/sync/blob/${ID(1)}`, { headers: { Authorization: `Bearer ${a.token}` } })
  assert.equal(await g.text(), 'два')
  assert.equal(g.headers.get('x-ver'), '2')
  assert.equal((await fetch(`${base}/api/sync/blob/${ID(1)}`, { headers: { Authorization: `Bearer ${b.token}` } })).status, 404)
  assert.equal((await put(b.token, ID(1) + 'z', 0, 'x')).status, 400)
  const ch = (await call('GET', '/api/sync/changes?since=0', { token: a.token })).data.items
  assert.deepEqual(ch.map((x) => [x.id, x.ver, x.deleted]), [[ID(1), 2, 0]])
  const d = await fetch(`${base}/api/sync/blob/${ID(1)}?base=2`, { method: 'DELETE', headers: { Authorization: `Bearer ${a.token}` } })
  assert.equal(d.status, 200)
  const after = (await call('GET', `/api/sync/changes?since=${ch[0].seq}`, { token: a.token })).data.items
  assert.deepEqual(after.map((x) => [x.ver, x.deleted]), [[3, 1]])
  assert.equal((await call('GET', '/api/sync/state', { token: a.token })).data.used, 0)
})

test('синхронизация: лимит места и оборванная загрузка', async () => {
  const u = await join('quota')
  db.prepare('UPDATE users SET storage = ? WHERE id = ?').run(10 / 1024 ** 3, u.id) // 10 байт
  assert.equal((await put(u.token, ID(2), 0, Buffer.alloc(8))).status, 200)
  assert.equal((await put(u.token, ID(3), 0, Buffer.alloc(8))).status, 507)
  assert.equal((await put(u.token, ID(2), 1, Buffer.alloc(10))).status, 200) // замена считается вместо старого
  // клиент обещал 1000 байт и оборвал связь — версия не меняется, место не занято
  const net = await import('node:net')
  const port = new URL(base).port
  await new Promise((ok) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`PUT /api/sync/blob/${ID(4)}?base=0 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${u.token}\r\nContent-Length: 1000\r\n\r\n12345`)
      setTimeout(() => (s.destroy(), ok()), 100)
    })
  })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal((await call('GET', '/api/sync/changes?since=0', { token: u.token })).data.items.length, 1)
})

test('ключи: смена пароля, сброс приглашением, возврат доступа владельцем', async () => {
  const o = await join('owner2', { admin: true })
  await call('PUT', '/api/sync/keys', { token: o.token, body: { pub: 'OWNERPUB', priv: 'OWNERPRIV', k_user: 'OK' } })
  const f = await join('friend2')
  const st = (await call('GET', '/api/sync/state', { token: f.token })).data
  assert.equal(st.escrow_pub, 'OWNERPUB')
  assert.equal((await call('GET', '/api/sync/state', { token: o.token })).data.escrow_pub, null)
  assert.equal((await call('PUT', '/api/sync/keys', { token: f.token, body: { pub: 'нельзя пробелы' } })).status, 400)
  await call('PUT', '/api/sync/keys', { token: f.token, body: { pub: 'P1', priv: 'V1', k_user: 'K1', k_escrow: 'E1' } })
  await call('POST', '/api/password', { token: f.token, body: { auth: pass('friend2'), next: pass('новый'), priv: 'V2' } })
  const t2 = (await call('POST', '/api/login', { body: { login: 'friend2', auth: pass('новый') } })).data.token
  assert.equal((await call('GET', '/api/sync/state', { token: t2 })).data.keys.priv, 'V2')
  // забыл пароль: новое приглашение
  const inv = (await call('POST', `/api/admin/users/${f.id}/invite`, { token: o.token })).data.invite
  const t3 = (await call('POST', '/api/join', { body: { login: 'friend2', code: inv, auth: pass('третий') } })).data.token
  const k3 = (await call('GET', '/api/sync/state', { token: t3 })).data.keys
  assert.deepEqual([k3.pub, k3.priv, k3.k_user, k3.escrow], [null, null, null, 1])
  assert.equal((await call('GET', `/api/admin/users/${f.id}/escrow`, { token: o.token })).status, 409)
  await call('PUT', '/api/sync/keys', { token: t3, body: { pub: 'P3', priv: 'V3' } })
  assert.equal((await call('GET', '/api/admin/users', { token: o.token })).data.find((x) => x.login === 'friend2').sync.waiting, true)
  assert.deepEqual((await call('GET', `/api/admin/users/${f.id}/escrow`, { token: o.token })).data, { pub: 'P3', k_escrow: 'E1' })
  assert.equal((await call('GET', `/api/admin/users/${f.id}/escrow`, { token: t3 })).status, 403)
  await call('POST', `/api/admin/users/${f.id}/restore`, { token: o.token, body: { k_restore: 'R3' } })
  assert.equal((await call('GET', '/api/sync/state', { token: t3 })).data.keys.k_restore, 'R3')
  await call('PATCH', `/api/admin/users/${f.id}`, { token: o.token, body: { storage: 5 } })
  assert.equal((await call('GET', '/api/sync/state', { token: t3 })).data.limit, 5 * 1024 ** 3)
  assert.equal((await call('PATCH', `/api/admin/users/${f.id}`, { token: o.token, body: { storage: -1 } })).status, 400)
})
