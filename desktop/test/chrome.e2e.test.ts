// Расширение для Chrome в настоящем браузере (Chrome for Testing): CHROME_BIN=…/chrome npx vitest run --config test/e2e.config.ts
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'

vi.mock('electron', () => ({ nativeImage: {}, safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() } }))

const home = mkdtempSync(join(tmpdir(), 'mkp-chrome-'))
process.env.XDG_DATA_HOME = process.env.APPDATA = home
const ff = await import('../src/main/firefox')
let page: Server
let chrome: ChildProcess
let url = ''
const until = async (fn: () => boolean | Promise<boolean>, ms = 30_000) => {
  const t = Date.now()
  while (!(await fn())) {
    if (Date.now() - t > ms) throw new Error('не дождались')
    await new Promise((r) => setTimeout(r, 200))
  }
}

beforeAll(async () => {
  page = createServer((q, r) => {
    r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (q.url === '/two') return r.end('<title>Вторая</title><h1>Вторая страница</h1>')
    r.end(`<title>Проба</title><h1>Магазин котов</h1><form onsubmit="event.preventDefault();document.getElementById('out').textContent='Найдено: '+this.q.value">
      <input name="q" placeholder="Поиск"><button type="button" onclick="document.getElementById('out').textContent='Нажата кнопка'">Купить</button></form>
      <p id="out">пусто</p><a href="/two">Дальше</a>`)
  })
  await new Promise<void>((ok) => page.listen(0, '127.0.0.1', () => ok()))
  url = `http://127.0.0.1:${(page.address() as any).port}/`
  ff.start(() => {})
  await until(() => ff.status().listening)
  ff.pair()
  chrome = spawn(process.env.CHROME_BIN!, ['--headless=new', `--user-data-dir=${join(home, 'profile')}`, `--load-extension=${resolve('chrome-extension')}`,
    ...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []), '--no-first-run', '--no-default-browser-check', '--window-size=1200,800', url], { stdio: 'ignore' })
  await until(() => ff.connected(), 40_000)
}, 60_000)
afterAll(async () => {
  chrome?.kill()
  ff.stop()
  page?.close()
  // Windows не даёт удалить папку, пока Chrome не закрылся до конца
  await new Promise((r) => setTimeout(r, 2000))
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // временная папка — уберёт система
  }
})

describe.skipIf(!process.env.CHROME_BIN)('расширение для Chrome', () => {
  it('подключилось как Chrome, токен сохранён', () => {
    expect(ff.status()).toMatchObject({ connected: true, paired: 1 })
    expect(ff.status().browser).toMatch(/^(Chrome|Chromium) [\d.]+ · расширение 1\.0\.0$/)
  })
  it('вкладки и чтение страницы', async () => {
    expect(await ff.tabs()).toContain('Проба')
    const r = await ff.read()
    expect(r).toContain('Магазин котов')
    expect(r).toContain('[1] input "Поиск"')
  })
  it('ввод текста с Enter и клик меняют страницу', async () => {
    await ff.read()
    expect(await ff.type(undefined, 1, 'рыжий кот', true)).toContain('[1] input "рыжий кот"')
    expect(await ff.read()).toContain('Найдено: рыжий кот')
    await ff.click(undefined, 2)
    expect(await ff.read()).toContain('Нажата кнопка')
  })
  it('снимок экрана', async () => {
    const file = await ff.screenshot()
    expect(existsSync(file)).toBe(true)
  })
  it('новая вкладка, назад, закрытие', async () => {
    const r = await ff.open(url + 'two', true)
    expect(r).toContain('Вторая страница')
    const id = Number(/Вкладка (\d+)/.exec(r)![1])
    expect(await ff.close(id)).toContain('закрыта')
    await ff.read()
    expect(await ff.click(undefined, 3)).toContain('Вкладка')
    expect(await ff.read()).toContain('Вторая страница')
    expect(await ff.back()).toContain('Магазин котов')
  })
  it('чужое расширение и сайт не подключаются', async () => {
    for (const origin of ['chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh', 'http://evil.example']) {
      const ws = new WebSocket(`ws://127.0.0.1:${ff.PORT}`, { origin })
      const code = await new Promise((ok) => {
        ws.on('error', () => ok('отказ'))
        ws.on('open', () => ok('открыто'))
      })
      expect(code).toBe('отказ')
    }
  })
  it('связь живёт дольше 30 с без команд (Chrome не усыпляет расширение)', async () => {
    await new Promise((r) => setTimeout(r, 45_000))
    expect(ff.connected()).toBe(true)
    expect(await ff.tabs()).toContain('Проба')
  }, 60_000)
  it('после перезапуска Chrome подключается сам, без нового сопряжения', async () => {
    chrome.kill()
    await until(() => !ff.connected())
    chrome = spawn(process.env.CHROME_BIN!, ['--headless=new', `--user-data-dir=${join(home, 'profile')}`, `--load-extension=${resolve('chrome-extension')}`,
      ...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []), '--no-first-run', '--no-default-browser-check', url], { stdio: 'ignore' })
    await until(() => ff.connected(), 40_000)
    expect(ff.status().paired).toBe(1)
  }, 60_000)
})
