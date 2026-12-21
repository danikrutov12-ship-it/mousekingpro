// Mouse King Pro — Браузер (расширение для Firefox): связь с приложением на этом компьютере (ws://127.0.0.1:47613).
// Приложение присылает команды {id, cmd, args}, расширение отвечает {id, ok, result | error}.
// Подключение принимается только с токеном, выданным приложением при сопряжении.
'use strict'

const URL_WS = 'ws://127.0.0.1:47613'
let ws = null
let token = null
let state = 'offline' // offline | unpaired | connected

function setState(s) {
  state = s
  browser.browserAction.setBadgeText({ text: s === 'connected' ? '' : s === 'unpaired' ? '?' : '!' })
  browser.browserAction.setBadgeBackgroundColor({ color: s === 'unpaired' ? '#d97706' : '#9ca3af' })
  browser.runtime.sendMessage({ type: 'state', state: s }).catch(() => {})
}

function connect() {
  try {
    ws = new WebSocket(URL_WS)
  } catch {
    return setTimeout(connect, 3000)
  }
  ws.onopen = async () => {
    const info = await browser.runtime.getBrowserInfo()
    ws.send(JSON.stringify({ type: 'hello', token, version: browser.runtime.getManifest().version, browser: info.version }))
  }
  ws.onmessage = async (e) => {
    let m
    try {
      m = JSON.parse(e.data)
    } catch {
      return
    }
    if (m.type === 'paired') {
      token = m.token
      await browser.storage.local.set({ token })
      setState('connected')
    } else if (m.type === 'ok') setState('connected')
    else if (m.type === 'unpaired') {
      token = null
      await browser.storage.local.remove('token')
      setState('unpaired')
    } else if (m.id) {
      try {
        const result = await handle(m.cmd, m.args || {})
        ws.send(JSON.stringify({ id: m.id, ok: true, result }))
      } catch (err) {
        ws.send(JSON.stringify({ id: m.id, ok: false, error: friendly(err) }))
      }
    }
  }
  ws.onclose = () => {
    ws = null
    if (state !== 'unpaired') setState('offline')
    setTimeout(connect, 3000)
  }
}

function friendly(err) {
  const t = String((err && err.message) || err)
  if (/Missing host permission|cannot access|about:|moz-extension|privileged/i.test(t))
    return 'Firefox не даёт расширениям доступ к этой странице (служебные страницы, about:, магазин дополнений). ' + t
  return t
}

// ---------------------------------------------------------------- вкладки

async function tabOf(tabId) {
  if (tabId != null) return browser.tabs.get(Number(tabId))
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
  if (!tab) throw new Error('Нет активной вкладки')
  return tab
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Дождаться загрузки вкладки (до 15 с) и ещё немного — на скрипты страницы. */
async function settle(tabId, extra = 800, opening = false) {
  await sleep(300)
  const until = Date.now() + 15000
  while (Date.now() < until) {
    const t = await browser.tabs.get(tabId).catch(() => null)
    // новая вкладка сначала «готова» с пустой страницей — ждём, пока начнётся загрузка нужного адреса
    if (!t || (t.status === 'complete' && !(opening && (t.url === 'about:blank' || t.url === '')))) break
    await sleep(200)
  }
  await sleep(extra)
}

/** Команда внутри страницы: сначала page.js (снимок, клик, печать, прокрутка и курсор), затем вызов по имени. */
async function run(tabId, name, args = []) {
  await browser.tabs.executeScript(tabId, { file: 'page.js', runAt: 'document_idle' })
  const [r] = await browser.tabs.executeScript(tabId, { code: `${name}(...${JSON.stringify(args)})`, runAt: 'document_idle' })
  return r
}

async function snapshot(tabId) {
  const s = await run(tabId, 'mkpSnapshot')
  return { ...s, tabId }
}

async function handle(cmd, a) {
  switch (cmd) {
    case 'tabs': {
      const [focused] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
      const list = await browser.tabs.query({})
      list.sort((x, y) => (y.id === focused?.id) - (x.id === focused?.id))
      return list.map((t) => ({ id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url }))
    }
    case 'read':
      return snapshot((await tabOf(a.tabId)).id)
    case 'click': {
      const tab = await tabOf(a.tabId)
      if (!(await run(tab.id, 'mkpClick', [a.index]))) throw new Error(`Элемент [${a.index}] не найден — сначала обнови список чтением страницы`)
      await settle(tab.id, 1000)
      return snapshot(tab.id)
    }
    case 'type': {
      const tab = await tabOf(a.tabId)
      if (!(await run(tab.id, 'mkpType', [a.index, String(a.text), !!a.submit]))) throw new Error(`Поле [${a.index}] не найдено — сначала обнови список чтением страницы`)
      await settle(tab.id, a.submit ? 1200 : 300)
      return snapshot(tab.id)
    }
    case 'scroll': {
      const tab = await tabOf(a.tabId)
      const r = await run(tab.id, 'mkpScroll', [a.direction === 'up', a.index ?? null, !!a.to])
      if (!r.ok) throw new Error(`Элемент [${a.index}] не найден — сначала обнови список чтением страницы`)
      return { ...(await snapshot(tab.id)), moved: r.moved }
    }
    case 'back': {
      const tab = await tabOf(a.tabId)
      await browser.tabs.goBack(tab.id)
      await settle(tab.id)
      return snapshot(tab.id)
    }
    case 'open': {
      const tab = a.newTab ? await browser.tabs.create({ url: a.url, active: true }) : await browser.tabs.update((await tabOf()).id, { url: a.url })
      await settle(tab.id, 800, true)
      return snapshot(tab.id)
    }
    case 'close':
      await browser.tabs.remove(Number(a.tabId))
      return true
    case 'screenshot': {
      const tab = await tabOf(a.tabId)
      if (!tab.active) {
        await browser.tabs.update(tab.id, { active: true })
        await sleep(400)
      }
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 88 })
      return { dataUrl }
    }
    default:
      throw new Error('Неизвестная команда: ' + cmd)
  }
}

browser.runtime.onMessage.addListener((m) => {
  if (m && m.type === 'getState') return Promise.resolve({ state })
})

browser.storage.local.get('token').then((r) => {
  token = r.token || null
  setState('offline')
  connect()
})
