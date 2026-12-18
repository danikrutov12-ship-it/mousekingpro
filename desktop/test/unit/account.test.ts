import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// системное хранилище ключей: «шифрование» — переворот байтов, его можно выключить
const vault = vi.hoisted(() => ({ on: true, broken: false }))
vi.mock('electron', () => ({ safeStorage: {
  isEncryptionAvailable: () => vault.on,
  encryptString: (s: string) => Buffer.from(s, 'utf-8').map((b) => b ^ 0xff),
  decryptString: (b: Buffer) => {
    if (vault.broken) throw new Error('нет ключа')
    return Buffer.from(b.map((x) => x ^ 0xff)).toString('utf-8')
  },
} }))

const load = async () => {
  vi.resetModules()
  return { config: await import('../../src/main/config'), lock: await import('../../src/main/lock'), account: await import('../../src/main/account') }
}
const { config: { APP_DIR } } = await load()
const file = () => readFileSync(join(APP_DIR, 'settings.json'), 'utf-8')

beforeEach(() => {
  vault.on = true
  vault.broken = false
  vi.useRealTimers()
})

describe('ключ в настройках', () => {
  it('открытый ключ прежней версии шифруется при первом чтении', async () => {
    mkdirSync(APP_DIR, { recursive: true })
    writeFileSync(join(APP_DIR, 'settings.json'), JSON.stringify({ api_key: 'venice-123', theme: 'dark', чужое: 1 }))
    expect((await load()).config.loadSettings().api_key).toBe('venice-123')
    expect(file()).not.toContain('venice-123')
    expect(JSON.parse(file())).toMatchObject({ theme: 'dark', чужое: 1 })
    const { config } = await load()
    config.saveSettings({ theme: 'light' })
    expect((await load()).config.loadSettings()).toMatchObject({ api_key: 'venice-123', theme: 'light' })
  })
  it('если хранилище временно недоступно, сохранение настроек не теряет ключ', async () => {
    vault.broken = true
    const { config } = await load()
    expect(config.loadSettings().api_key).toBe('')
    config.saveSettings({ theme: 'dark' })
    vault.broken = false
    expect((await load()).config.loadSettings().api_key).toBe('venice-123')
  })
  it('без хранилища работает как раньше', async () => {
    const a = await load()
    a.config.saveSettings({ api_key: 'k1' })
    vault.on = false
    const { config } = await load()
    config.saveSettings({ api_key: 'k2' })
    expect((await load()).config.loadSettings().api_key).toBe('k2')
    config.saveSettings({ api_key: '' })
  })
})

describe('код-пароль', () => {
  it('закрывает при запуске, пауза после ошибок переживает перезапуск', async () => {
    let { lock } = await load()
    expect(lock.set('12', '').ok).toBe(false)
    expect(lock.set('2580').ok).toBe(true)
    expect(lock.set('1111', '0000').ok).toBe(false)
    expect(readFileSync(join(APP_DIR, 'lock.json'), 'utf-8')).not.toContain('2580')
    ;({ lock } = await load())
    lock.start(() => {})
    expect(lock.locked()).toBe(true)
    for (let i = 0; i < 4; i++) lock.unlock('9999')
    expect(lock.state().wait).toBeGreaterThan(25)
    ;({ lock } = await load())
    lock.start(() => {})
    expect(lock.unlock('2580').ok).toBe(false) // верный код во время паузы тоже не подходит
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] })
    expect(lock.unlock('2580').ok).toBe(true)
    expect(lock.locked()).toBe(false)
  })
  it('нечитаемый файл кода не открывает программу', async () => {
    vault.broken = true
    const { lock } = await load()
    lock.start(() => {})
    expect(lock.locked()).toBe(true)
    expect(lock.unlock('').ok).toBe(false)
    vault.broken = false
  })
  it('снимается только верным кодом', async () => {
    const { lock } = await load()
    expect(lock.remove('1').ok).toBe(false)
    expect(lock.remove('2580').ok).toBe(true)
    expect((await load()).lock.state().enabled).toBe(false)
  })
})

describe('аккаунт', () => {
  it('приглашение читается из сообщения, http не принимается', async () => {
    const { account } = await load()
    const i = account.makeInvite('https://203.0.113.5', 'anna', 'code')
    expect(account.parseInvite(`Привет! Вот: ${i} — жду`)).toEqual({ server: 'https://203.0.113.5', login: 'anna', code: 'code' })
    expect(account.parseInvite(account.makeInvite('http://evil.example', 'a', 'b'))).toBeNull()
    expect(account.parseInvite('MKP1.мусор')).toBeNull()
  })
  it('регистрация, вход, друзья и выход — с настоящим сервером; свой ключ возвращается', async () => {
    // @ts-expect-error сервер — обычный .mjs без типов
    const { createApp, createUser, openDb } = await import('../../../server/server.mjs')
    const db = openDb(':memory:')
    const owner = createUser(db, { login: 'owner', admin: true })
    const app = createApp({ db, veniceKey: 'secret', log: () => {} })
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()))
    const url = `http://127.0.0.1:${app.address().port}`
    try {
      const { config, account } = await load()
      config.saveSettings({ api_key: 'own-key' })
      await expect(account.join(account.makeInvite(url, 'owner', owner.invite), 'короткий')).rejects.toThrow('10')
      const s = await account.join(account.makeInvite(url, 'owner', owner.invite), 'длинный пароль')
      expect(s).toMatchObject({ base_url: url + '/v1', account: { login: 'owner', admin: true } })
      expect(s.api_key).not.toBe('own-key')
      const invite = await account.create({ login: 'anna', name: 'Анна', limit_day: 1, limit_month: 5 })
      expect(account.parseInvite(invite)?.login).toBe('anna')
      expect((await account.friends()).map((f) => f.login)).toEqual(['owner', 'anna'])
      await account.verify('длинный пароль')
      await expect(account.verify('не тот пароль')).rejects.toThrow('Неверный пароль')
      await account.password('длинный пароль', 'другой пароль 1')
      expect(await account.logout()).toMatchObject({ api_key: 'own-key', base_url: 'https://api.venice.ai/api/v1' })
      expect(config.loadSettings().account).toBeUndefined()
      await expect(account.login(url, 'owner', 'длинный пароль')).rejects.toThrow('Неверный логин')
      expect((await account.login(url, 'Owner', 'другой пароль 1')).account?.login).toBe('owner')
      await account.logout()
    } finally {
      app.closeAllConnections()
      app.close()
    }
  })
})
