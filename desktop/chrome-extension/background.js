// Mouse King Pro — Браузер (расширение для Chrome, Edge, Brave, Яндекс Браузера): связь с приложением на этом компьютере
// (ws://127.0.0.1:47613). Те же команды, что у расширения для Firefox (desktop/firefox-extension), но на Manifest V3:
// фоновая часть — service worker, Chrome усыпляет его без работы, поэтому раз в 20 с шлём приложению «я тут».
'use strict'

const URL_WS = 'ws://127.0.0.1:47613'
let ws = null
let token = null
let state = 'offline' // offline | unpaired | connected
let ready = null

function setState(s) {
  state = s
  chrome.action.setBadgeText({ text: s === 'connected' ? '' : s === 'unpaired' ? '?' : '!' })
  chrome.action.setBadgeBackgroundColor({ color: s === 'unpaired' ? '#d97706' : '#9ca3af' })
  chrome.runtime.sendMessage({ type: 'state', state: s }).catch(() => {})
}

/** Какой это браузер: у Edge, Brave и Яндекса своя метка. */
async function browserName() {
  const brands = navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand) : []
  const ua = navigator.userAgent
  const ver = (/Chrome\/([\d.]+)/.exec(ua) || [])[1] || ''
  if (/Edg\//.test(ua) || brands.includes('Microsoft Edge')) return 'Edge ' + ((/Edg\/([\d.]+)/.exec(ua) || [])[1] || ver)
  if (/YaBrowser\//.test(ua)) return 'Яндекс Браузер ' + ((/YaBrowser\/([\d.]+)/.exec(ua) || [])[1] || ver)
  if (navigator.brave || brands.includes('Brave')) return 'Brave ' + ver
  if (brands.includes('Google Chrome')) return 'Chrome ' + ver
  return 'Chromium ' + ver
}

let retry = null
function connect() {
  if (ws && ws.readyState <= 1) return
  clearTimeout(retry)
  try {
    ws = new WebSocket(URL_WS)
  } catch {
    retry = setTimeout(connect, 3000)
    return
  }
  ws.onopen = async () => {
    ws.send(JSON.stringify({ type: 'hello', token, version: chrome.runtime.getManifest().version, browser: await browserName(), kind: 'chrome' }))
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
      await chrome.storage.local.set({ token })
      setState('connected')
    } else if (m.type === 'ok') setState('connected')
    else if (m.type === 'unpaired') {
      token = null
      await chrome.storage.local.remove('token')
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
    retry = setTimeout(connect, 3000)
  }
}

// открытая связь с обменом раз в 20 с не даёт Chrome усыпить фоновую часть; будильник поднимет её, если всё же уснула
setInterval(() => ws && ws.readyState === 1 && ws.send(JSON.stringify({ type: 'ping' })), 20000)
chrome.alarms.create('wake', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(() => ready.then(connect))
chrome.runtime.onStartup.addListener(() => ready.then(connect))
chrome.runtime.onInstalled.addListener(() => ready.then(connect))

function friendly(err) {
  const t = String((err && err.message) || err)
  if (/cannot access|chrome:\/\/|edge:\/\/|chrome-extension|webstore|extensions gallery|Cannot be scripted|Missing host permission/i.test(t))
    return 'Браузер не даёт расширениям доступ к этой странице (служебные страницы chrome://, магазин расширений, PDF). ' + t
  return t
}

// ---------------------------------------------------------------- вкладки

async function tabOf(tabId) {
  if (tabId != null) return chrome.tabs.get(Number(tabId))
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!tab) throw new Error('Нет активной вкладки')
  return tab
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Дождаться загрузки вкладки (до 15 с) и ещё немного — на скрипты страницы. */
async function settle(tabId, extra = 800) {
  await sleep(300)
  const until = Date.now() + 15000
  while (Date.now() < until) {
    const t = await chrome.tabs.get(tabId).catch(() => null)
    if (!t || t.status === 'complete') break
    await sleep(200)
  }
  await sleep(extra)
}

async function run(tabId, func, args = []) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args })
  if (r && r.error) throw new Error(String(r.error.message || r.error))
  return r ? r.result : undefined
}

// Функции ниже выполняются внутри страницы — им доступно только то, что передано в args.

/** Нумеруем видимые интерактивные элементы и собираем текст (как браузер агента в приложении). */
function SNAPSHOT() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el)
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.top < innerHeight * 3 }
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=true],[onclick]'
  document.querySelectorAll('[data-va]').forEach((e) => e.removeAttribute('data-va'))
  const items = []
  let n = 0
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el) || n >= 150) continue
    n++
    el.setAttribute('data-va', n)
    const tag = el.tagName.toLowerCase()
    const type = el.getAttribute('type') || el.getAttribute('role') || ''
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('href') || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    items.push('[' + n + '] ' + tag + (type ? '(' + type + ')' : '') + ' ' + JSON.stringify(label))
  }
  const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 12000)
  return { title: document.title, url: location.href, items, text, scroll: Math.round(scrollY), height: document.body ? document.body.scrollHeight : 0 }
}

function CLICK(i) {
  const el = document.querySelector('[data-va="' + Number(i) + '"]')
  if (!el) return false
  el.scrollIntoView({ block: 'center' })
  el.focus()
  el.click()
  return true
}

function TYPE(i, text, submit) {
  const el = document.querySelector('[data-va="' + Number(i) + '"]')
  if (!el) return false
  el.scrollIntoView({ block: 'center' })
  el.focus()
  if (el.isContentEditable) {
    el.textContent = text
    el.dispatchEvent(new InputEvent('input', { bubbles: true }))
  } else if ('value' in el) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  if (submit) {
    const o = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }
    const go = el.dispatchEvent(new KeyboardEvent('keydown', o))
    el.dispatchEvent(new KeyboardEvent('keypress', o))
    el.dispatchEvent(new KeyboardEvent('keyup', o))
    if (go && el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit()
  }
  return true
}

function SCROLL(up) {
  scrollBy(0, (up ? -1 : 1) * innerHeight * 0.85)
}

async function snapshot(tabId) {
  const s = await run(tabId, SNAPSHOT)
  return { ...s, tabId }
}

async function handle(cmd, a) {
  switch (cmd) {
    case 'tabs': {
      const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
      const list = await chrome.tabs.query({})
      list.sort((x, y) => (y.id === (focused && focused.id)) - (x.id === (focused && focused.id)))
      return list.map((t) => ({ id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url }))
    }
    case 'read':
      return snapshot((await tabOf(a.tabId)).id)
    case 'click': {
      const tab = await tabOf(a.tabId)
      if (!(await run(tab.id, CLICK, [a.index]))) throw new Error(`Элемент [${a.index}] не найден — сначала обнови список чтением страницы`)
      await settle(tab.id, 1000)
      return snapshot(tab.id)
    }
    case 'type': {
      const tab = await tabOf(a.tabId)
      if (!(await run(tab.id, TYPE, [a.index, String(a.text), !!a.submit]))) throw new Error(`Поле [${a.index}] не найдено — сначала обнови список чтением страницы`)
      await settle(tab.id, a.submit ? 1200 : 300)
      return snapshot(tab.id)
    }
    case 'scroll': {
      const tab = await tabOf(a.tabId)
      await run(tab.id, SCROLL, [a.direction === 'up'])
      await sleep(500)
      return snapshot(tab.id)
    }
    case 'back': {
      const tab = await tabOf(a.tabId)
      // переход, сделанный кликом расширения, Chrome считает «без участия человека» и кнопкой «Назад» пропускает —
      // тогда возвращаемся средствами самой страницы
      await chrome.tabs.goBack(tab.id).catch(() => run(tab.id, () => history.back()))
      await settle(tab.id)
      return snapshot(tab.id)
    }
    case 'open': {
      const tab = a.newTab ? await chrome.tabs.create({ url: a.url, active: true }) : await chrome.tabs.update((await tabOf()).id, { url: a.url })
      await settle(tab.id)
      return snapshot(tab.id)
    }
    case 'close':
      await chrome.tabs.remove(Number(a.tabId))
      return true
    case 'screenshot': {
      const tab = await tabOf(a.tabId)
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true })
        await sleep(400)
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 88 })
      return { dataUrl }
    }
    default:
      throw new Error('Неизвестная команда: ' + cmd)
  }
}

chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (m && m.type === 'getState') reply({ state })
})

ready = chrome.storage.local.get('token').then((r) => {
  token = r.token || null
  setState('offline')
  connect()
})
