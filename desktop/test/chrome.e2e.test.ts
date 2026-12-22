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

const FIREFOX = !!process.env.FIREFOX_BIN
/** Браузер с нашим расширением и временным профилем. */
function launch(): ChildProcess {
  if (FIREFOX) return spawn(process.execPath, [resolve('node_modules/web-ext/bin/web-ext.js'), 'run', '--source-dir', resolve('firefox-extension'),
    '--firefox', process.env.FIREFOX_BIN!, '--firefox-profile', join(home, 'ff'), '--profile-create-if-missing', '--keep-profile-changes',
    '--no-reload', '--no-input', '--arg=-headless', '--start-url', url], { stdio: 'ignore' })
  return spawn(process.env.CHROME_BIN!, ['--headless=new', `--user-data-dir=${join(home, 'profile')}`, `--load-extension=${resolve('chrome-extension')}`,
    ...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []), '--no-first-run', '--no-default-browser-check', '--window-size=1200,800', url], { stdio: 'ignore' })
}

beforeAll(async () => {
  page = createServer((q, r) => {
    r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (q.url === '/two') return r.end('<title>Вторая</title><h1>Вторая страница</h1>')
    // прокручивается не страница, а блок внутри (как в почте и чатах)
    if (q.url === '/inner') return r.end(`<title>Лента</title><style>html,body{margin:0;height:100%;overflow:hidden}#feed{height:100vh;overflow-y:auto}</style>
      <div id="feed">${Array.from({ length: 60 }, (_, i) => `<p style="height:80px">Пост ${i + 1}</p>`).join('')}<button onclick="this.textContent='Нашёл'">Последняя кнопка</button></div>`)
    r.end(`<title>Проба</title><h1>Магазин котов</h1><form onsubmit="event.preventDefault();document.getElementById('out').textContent='Найдено: '+this.q.value">
      <input name="q" placeholder="Поиск"><button type="button" onclick="document.getElementById('out').textContent='Нажата кнопка'">Купить</button></form>
      <p id="out">пусто</p><a href="/two">Дальше</a>`)
  })
  await new Promise<void>((ok) => page.listen(0, '127.0.0.1', () => ok()))
  url = `http://127.0.0.1:${(page.address() as any).port}/`
  ff.start(() => {})
  await until(() => ff.status().listening)
  ff.pair()
  chrome = launch()
  await until(() => ff.connected(), 40_000)
  // стартовая страница могла ещё не открыться (Firefox на медленной машине сначала показывает about:blank)
  await until(async () => (await ff.tabs()).includes('Проба'), 30_000)
}, 90_000)
afterAll(async () => {
  chrome?.kill(FIREFOX ? 'SIGINT' : 'SIGTERM')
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

describe.skipIf(!process.env.CHROME_BIN && !FIREFOX)(FIREFOX ? 'расширение для Firefox' : 'расширение для Chrome', () => {
  it('подключилось как Chrome, токен сохранён', () => {
    expect(ff.status()).toMatchObject({ connected: true, paired: 1 })
    expect(ff.status().browser).toMatch(FIREFOX ? /^Firefox [\d.]+ · расширение [\d.]+$/ : /^(Chrome|Chromium) [\d.]+ · расширение [\d.]+$/)
  })
  it('вкладки и чтение страницы', async () => {
    expect(await ff.tabs()).toContain('Проба')
    const r = await ff.read()
    expect(r).toContain('Магазин котов')
    expect(r).toContain('[1] input "Поиск"')
  })
  it('ввод текста с Enter и клик меняют страницу', async () => {
    await ff.read()
    if (process.env.SHOT_DIR) {
      // снимок посреди печати: курсор стоит у поля, текст набирается
      const typing = ff.type(undefined, 1, 'очень длинный запрос про рыжего кота', false)
      await new Promise((r) => setTimeout(r, 900))
      require('node:fs').copyFileSync(await ff.screenshot(), join(process.env.SHOT_DIR, (FIREFOX ? 'ff-' : '') + 'cursor-type.jpg'))
      await typing
      await ff.read()
    }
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
  it('прокрутка блока внутри страницы, до конца и до элемента; курсор виден', async () => {
    const r0 = await ff.open(url + 'inner', true)
    expect(r0).toContain('прокручивается блок внутри страницы')
    const id = Number(/Вкладка (\d+)/.exec(r0)![1])
    const pos = (t: string) => Number(/Прокрутка[^:]*: (\d+)/.exec(t)![1])
    const r1 = await ff.scroll(id, 'down')
    expect(pos(r1)).toBeGreaterThan(300)
    let r = r1
    for (let i = 0; i < 20 && !r.includes('некуда'); i++) r = await ff.scroll(id, 'down')
    expect(r).toContain('дальше прокручивать некуда')
    r = await ff.scroll(id, 'up')
    expect(pos(r)).toBeLessThan(pos(r1) * 10)
    await ff.scroll(id, 'up')
    const list = await ff.read(id)
    const n = Number(/\[(\d+)\] button\(?\)? ?"?Последняя кнопка/.exec(list)?.[1] ?? /\[(\d+)\] button.*Последняя кнопка/.exec(list)![1])
    await ff.click(id, n)
    expect(await ff.read(id)).toContain('Нашёл')
    const shot = await ff.screenshot(id)
    if (process.env.SHOT_DIR) require('node:fs').copyFileSync(shot, join(process.env.SHOT_DIR, (FIREFOX ? 'ff-' : '') + 'cursor-click.jpg'))
    // курсор не попадает ни в список элементов, ни в текст страницы
    expect(await ff.read(id)).not.toMatch(/mkp|svg/)
    await ff.close(id)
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
  it('после перезапуска браузер подключается сам, без нового сопряжения', async () => {
    chrome.kill(FIREFOX ? 'SIGINT' : 'SIGTERM')
    await until(() => !ff.connected())
    chrome = launch()
    await until(() => ff.connected(), 40_000)
    expect(ff.status().paired).toBe(1)
  }, 60_000)
})
