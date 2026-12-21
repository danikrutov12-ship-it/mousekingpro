// Синхронизация: несколько «компьютеров» (у каждого своя папка данных и домашняя папка) и настоящий сервер из server/.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ nativeImage: {}, safeStorage: {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s, 'utf-8').map((b) => b ^ 0xff),
  decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0xff)).toString('utf-8'),
} }))

const PIN = '258013'
const top = mkdtempSync(join(tmpdir(), 'mkp-sync-'))
let url = ''
let server: any
let db: any

/** Переключиться на компьютер name: модули с чистого листа, свои папки. */
async function pc(name: string) {
  const home = join(top, name)
  process.env.HOME = process.env.USERPROFILE = home
  process.env.XDG_DATA_HOME = process.env.APPDATA = join(home, 'data')
  vi.resetModules()
  const m = (n: string) => import(`../../src/main/${n}.ts`)
  const a = { home, vault: await m('vault'), migrate: await m('migrate'), store: await m('store'), gallery: await m('gallery'), lock: await m('lock'),
    config: await m('config'), memory: await m('memory'), account: await m('account'), sync: await m('sync') }
  if (a.vault.enabled()) {
    a.vault.openPin(PIN)
    a.config.reloadSettings()
  }
  a.store.defaultProject()
  return a
}
type PC = Awaited<ReturnType<typeof pc>>

/** Новый компьютер с включённым шифрованием. */
async function fresh(name: string): Promise<PC> {
  let a = await pc(name)
  a.lock.set(PIN)
  const code = a.vault.prepare()
  a.migrate.plan()
  a.vault.begin(PIN, code.slice(-4))
  await a.migrate.run(() => {})
  a = await pc(name)
  return a
}
const run = async (a: PC) => {
  a.sync.start({ busy: () => false, changed: () => {}, status: () => {} })
  await a.sync.now()
  a.sync.stop()
  const s = a.sync.getStatus()
  if (s.error) throw new Error(s.error)
}
const chatsOf = (a: PC) => a.store.chats(a.store.defaultProject().id).map((c: any) => c.title).sort()
const photo = randomBytes(150_000)

beforeAll(async () => {
  // @ts-expect-error сервер — обычный .mjs без типов
  const srv = await import('../../../server/server.mjs')
  db = srv.openDb(':memory:')
  server = srv.createApp({ db, veniceKey: 'x', log: () => {}, dataDir: join(top, 'server') })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  url = `http://127.0.0.1:${server.address().port}`
  ;(globalThis as any).srv = srv
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
  rmSync(top, { recursive: true, force: true })
})

const invite = (login: string, admin = false) => {
  const srv = (globalThis as any).srv
  const u = db.prepare('SELECT id FROM users WHERE login = ?').get(login)
  const code = u ? srv.newInvite(db, u.id) : srv.createUser(db, { login, admin }).invite
  return 'MKP1.' + Buffer.from(JSON.stringify([url, login, code])).toString('base64url')
}

describe('синхронизация', () => {
  it('друг без владельца включить не может; владелец включает первым', async () => {
    const o = await fresh('owner')
    await o.account.join(invite('owner', true), 'пароль владельца')
    const f = await fresh('friendA')
    await f.account.join(invite('anna'), 'пароль анны 1')
    await expect(f.sync.enable('пароль анны 1')).rejects.toThrow('Владелец')
    await expect(o.sync.enable('не тот пароль')).rejects.toThrow()
    await o.sync.enable('пароль владельца')
    await run(o)
    await f.sync.enable('пароль анны 1')
    expect(f.sync.getStatus()).toMatchObject({ on: true })
  })

  it('второй компьютер получает чаты, галерею, фото, память и промпты; пути — свои', async () => {
    let a = await pc('friendA')
    const def = a.store.defaultProject()
    const media = a.vault.mediaDir(a.store.expand(def.folder), 'generated')
    const file = a.store.mediaPath(media, 'kot.png')
    require('node:fs').mkdirSync(media, { recursive: true })
    a.vault.write(file, photo)
    a.gallery.add({ path: file, prompt: 'кот в шляпе', source: 'generate', projectId: def.id })
    a.store.saveChat(def.id, { ...a.store.newChat(), id: 'chat1', title: 'Про кота', messages: [{ role: 'user', content: 'нарисуй кота' }, { role: 'assistant', content: 'Готово', _media: [file] }] })
    a.memory.add('люблю котов')
    a.config.saveSettings({ prompts: [{ id: 'p1', title: 'кот', text: 'кот в шляпе' }] })
    const proj = a.store.createProject('Сайт', '')
    a.store.saveChat(proj.id, { ...a.store.newChat(), id: 'chat2', title: 'Вёрстка', messages: [] })
    await run(a)
    // сервер не видит ни имён, ни содержимого
    const disk = readdirSync(join(top, 'server'), { recursive: true }).map(String)
    expect(disk.join(' ')).not.toMatch(/kot|chat1|gallery/)
    for (const f of disk) if (/[0-9a-f]{32}$/.test(f)) expect(readFileSync(join(top, 'server', f)).toString('latin1')).not.toMatch(/кот|Про кота|IHDR/)

    const b = await fresh('friendB')
    expect(await b.sync.serverHas()).toBe(false) // ещё не вошёл
    await b.account.login(url, 'anna', 'пароль анны 1')
    expect(await b.sync.serverHas()).toBe(true)
    await b.sync.enable('пароль анны 1')
    await run(b)
    const bd = b.store.defaultProject()
    const chat = b.store.loadChat(bd.id, 'chat1')!
    expect(chat.title).toBe('Про кота')
    const there = chat.messages[1]._media![0]
    expect(there.startsWith(join(b.home, 'data'))).toBe(true) // путь этого компьютера
    expect(b.vault.read(there).equals(photo)).toBe(true)
    expect(b.vault.sealedFile(there)).toBe(true)
    expect(b.gallery.list().find((i: any) => i.path === there)?.prompt).toBe('кот в шляпе')
    expect(b.memory.list().map((m: any) => m.text)).toEqual(['люблю котов'])
    expect(b.config.loadSettings().prompts).toMatchObject([{ text: 'кот в шляпе' }])
    const site = b.store.userProjects().find((p: any) => p.name === 'Сайт')!
    expect(site.folder.startsWith(b.home)).toBe(true)
    expect(b.store.chats(site.id).map((c: any) => c.title)).toEqual(['Вёрстка'])
    // после того как обе стороны сошлись, проходы ничего не гоняют туда-обратно
    await run(b)
    a = await pc('friendA')
    a.gallery.list()
    await run(a)
    await run(b)
    const before = db.prepare('SELECT SUM(ver) AS v FROM items').get().v
    for (const x of [a, b, a, b]) await run(x)
    expect(db.prepare('SELECT SUM(ver) AS v FROM items').get().v).toBe(before)
  })

  it('правка одного чата на двух компьютерах: оба варианта остаются', async () => {
    let a = await pc('friendA')
    const da = a.store.defaultProject().id
    const ca = a.store.loadChat(da, 'chat1')!
    ca.messages.push({ role: 'user', content: 'с ноутбука' })
    a.store.saveChat(da, ca)
    let b = await pc('friendB')
    const db_ = b.store.defaultProject().id
    const cb = b.store.loadChat(db_, 'chat1')!
    cb.messages.push({ role: 'user', content: 'с компьютера' })
    b.store.saveChat(db_, cb)
    await run(a)
    b = await pc('friendB')
    await run(b)
    expect(chatsOf(b)).toEqual(['Про кота', 'Про кота (правки с этого компьютера)'])
    a = await pc('friendA')
    await run(a)
    expect(chatsOf(a)).toEqual(chatsOf(b))
    const all = (x: PC) => x.store.chats(x.store.defaultProject().id).map((c: any) => x.store.loadChat(x.store.defaultProject().id, c.id)!.messages.at(-1)!.content).sort()
    expect(all(a)).toEqual(['с компьютера', 'с ноутбука'])
  })

  it('галерея и память сливаются, удаление доходит до другого компьютера', async () => {
    let a = await pc('friendA')
    const da = a.store.defaultProject()
    const ia = a.gallery.list()[0]
    a.gallery.update(ia.id, { favorite: true })
    a.memory.add('с ноутбука')
    let b = await pc('friendB')
    const ib = b.gallery.list()[0]
    b.gallery.update(ib.id, { prompt: 'кот без шляпы' })
    b.memory.add('с компьютера')
    b.store.deleteChat(b.store.userProjects()[0].id, 'chat2')
    await run(a)
    b = await pc('friendB')
    await run(b)
    a = await pc('friendA')
    await run(a)
    for (const x of [a, await pc('friendB')]) {
      expect(x.memory.list().map((m: any) => m.text).sort()).toEqual(['люблю котов', 'с компьютера', 'с ноутбука'])
    }
    // одну запись изменили на обоих: побеждает последняя изменённая сторона целиком, но ничего не исчезает
    expect(a.gallery.list()).toHaveLength(1)
    expect(a.store.chats(a.store.userProjects()[0].id)).toEqual([])
    expect(existsSync(join(a.store.expand(da.folder)))).toBe(true)
  })

  it('забыл пароль: новое приглашение, владелец возвращает доступ', async () => {
    const c = await fresh('friendC')
    await c.account.join(invite('anna'), 'новый пароль анны')
    await c.sync.enable('новый пароль анны')
    expect(c.sync.getStatus()).toMatchObject({ on: true, waiting: true })
    await run(c)
    expect(chatsOf(c)).toEqual([])
    const o = await pc('owner')
    const friend = (await o.account.friends()).find((u: any) => u.login === 'anna')
    expect(friend.sync.waiting).toBe(true)
    await o.sync.restore(friend.id)
    const c2 = await pc('friendC')
    await run(c2)
    expect(c2.sync.getStatus().waiting).toBeFalsy()
    expect(chatsOf(c2)).toContain('Про кота')
  })

  it('сбой связи: повтор, застрявший файл не останавливает остальные', async () => {
    const real = globalThis.fetch
    let bad = 0
    const a = await pc('friendC') // единственный, кто ещё в аккаунте после нового приглашения
    a.sync.retry.waits = [10, 10]
    const def = a.store.defaultProject()
    for (const n of [1, 2, 3]) a.store.saveChat(def.id, { ...a.store.newChat(), id: `flaky${n}`, title: `Сбой ${n}`, messages: [{ role: 'user', content: 'x'.repeat(n * 1000) }] })
    // самый большой чат всегда получает 504, остальные — по одному разу
    const once = new Set<string>()
    globalThis.fetch = (async (u: any, init: any) => {
      if (init?.method === 'PUT') {
        const size = init.body?.length || 0
        if (size > 2500 || !once.has(String(u))) {
          once.add(String(u))
          bad++
          return new Response('{}', { status: 504 })
        }
      }
      return real(u, init)
    }) as typeof fetch
    try {
      a.sync.start({ busy: () => false, changed: () => {}, status: () => {} })
      await a.sync.now()
      a.sync.stop()
      expect(a.sync.getStatus().error).toMatch(/Не отправлено 1 файл: сбой связи/)
      expect(bad).toBeGreaterThan(3)
    } finally {
      globalThis.fetch = real
    }
    await run(a)
    const b = await fresh('friendE')
    await b.account.login(url, 'anna', 'новый пароль анны')
    await b.sync.enable('новый пароль анны')
    await run(b)
    expect(chatsOf(b)).toEqual(expect.arrayContaining(['Сбой 1', 'Сбой 2', 'Сбой 3']))
  })

  it('смена пароля не ломает ключи; чужой аккаунт на том же компьютере не получает данные', async () => {
    const c = await pc('friendC')
    await c.account.password('новый пароль анны', 'третий пароль анны')
    const d = await fresh('friendD')
    await d.account.login(url, 'anna', 'третий пароль анны')
    await d.sync.enable('третий пароль анны')
    await run(d)
    expect(chatsOf(d)).toContain('Про кота')
    const o = await pc('owner')
    await o.account.join(invite('boris'), 'пароль бориса')
    expect(o.sync.getStatus()).toMatchObject({ on: false, otherAccount: true })
  })
})
