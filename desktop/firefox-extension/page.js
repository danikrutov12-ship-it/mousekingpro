// Mouse King Pro — Браузер: то, что выполняется ВНУТРИ страницы. Общий файл для Chrome и Firefox
// (копия лежит в firefox-extension/page.js — их сверяет тест). Функции не видят ничего снаружи: только свои аргументы.
// Видимый курсор показывает человеку, куда агент нажимает и что печатает; на саму страницу он не влияет (pointer-events: none).
'use strict'

/** Нумеруем видимые интерактивные элементы и собираем текст. */
function mkpSnapshot() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el)
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.top < innerHeight * 3 }
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[contenteditable=true],[onclick]'
  document.querySelectorAll('[data-va]').forEach((e) => e.removeAttribute('data-va'))
  const items = []
  let n = 0
  for (const el of document.querySelectorAll(sel)) {
    if (el.closest('#__mkp_cursor') || !vis(el) || n >= 150) continue
    n++
    el.setAttribute('data-va', n)
    const tag = el.tagName.toLowerCase()
    const type = el.getAttribute('type') || el.getAttribute('role') || ''
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('href') || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    items.push('[' + n + '] ' + tag + (type ? '(' + type + ')' : '') + ' ' + JSON.stringify(label))
  }
  const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 12000)
  // главная прокручиваемая область: у многих сайтов прокручивается не страница, а блок внутри неё
  const box = mkpScroller(null)
  const page = box === document.scrollingElement || box === document.body || box === document.documentElement
  return { title: document.title, url: location.href, items, text, scroll: Math.round(box.scrollTop), height: box.scrollHeight, view: box.clientHeight, inner: !page }
}

/** Что прокручивать: блок под элементом (или под серединой экрана), у которого есть куда крутить; иначе страницу. */
function mkpScroller(start) {
  const root = document.scrollingElement || document.documentElement
  const can = (el) => {
    if (!el || el === document.body || el === document.documentElement) return false
    const s = getComputedStyle(el)
    return /(auto|scroll|overlay)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 10
  }
  let el = start || document.elementFromPoint(innerWidth / 2, innerHeight / 2)
  while (el && !can(el)) el = el.parentElement
  if (el) return el
  if (root.scrollHeight > root.clientHeight + 10) return root
  // страница не крутится, а середина экрана пустая — самый большой прокручиваемый блок
  let best = null
  for (const e of document.querySelectorAll('body *')) {
    if (!can(e)) continue
    const r = e.getBoundingClientRect()
    if (r.width * r.height > 0 && (!best || r.width * r.height > best.a)) best = { e, a: r.width * r.height }
  }
  return best ? best.e : root
}

/** Курсор агента: создаём один раз, двигаем плавно; через 5 с без дела гаснет. */
async function mkpCursorTo(x, y, mode) {
  const ID = '__mkp_cursor'
  let c = document.getElementById(ID)
  if (!c) {
    c = document.createElement('div')
    c.id = ID
    c.setAttribute('aria-hidden', 'true')
    c.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;transition:transform .45s cubic-bezier(.3,.7,.3,1),opacity .3s;opacity:0;will-change:transform'
    c.innerHTML = '<svg width="26" height="30" viewBox="0 0 26 30" style="filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))"><path d="M2 2 L2 24 L8 18.5 L12.5 28 L16.5 26.2 L12 17 L20 17 Z" fill="#c8613c" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>'
    c.style.transform = `translate(${innerWidth / 2}px, ${innerHeight / 2}px)`
    ;(document.body || document.documentElement).appendChild(c)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  }
  clearTimeout(window.__mkpHide)
  c.style.opacity = '1'
  c.style.transform = `translate(${x - 2}px, ${y - 2}px)`
  await new Promise((r) => setTimeout(r, 480))
  if (mode === 'click' || mode === 'scroll') {
    const ring = document.createElement('div')
    const size = mode === 'click' ? 34 : 52
    ring.setAttribute('aria-hidden', 'true')
    ring.style.cssText = `position:fixed;left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px;border-radius:50%;` +
      `border:3px solid #c8613c;background:rgba(200,97,60,.18);z-index:2147483646;pointer-events:none;transform:scale(.3);opacity:1;transition:transform .45s ease-out,opacity .45s ease-out`
    ;(document.body || document.documentElement).appendChild(ring)
    requestAnimationFrame(() => {
      ring.style.transform = 'scale(1.4)'
      ring.style.opacity = '0'
    })
    setTimeout(() => ring.remove(), 600)
  }
  window.__mkpHide = setTimeout(() => (c.style.opacity = '0'), 5000)
}

/** Элемент по номеру: показать его, подвести курсор. */
async function mkpReach(i, mode) {
  const el = document.querySelector('[data-va="' + Number(i) + '"]')
  if (!el) return null
  el.scrollIntoView({ block: 'center', behavior: 'instant' })
  const r = el.getBoundingClientRect()
  await mkpCursorTo(r.left + Math.min(r.width / 2, 40), r.top + r.height / 2, mode)
  return el
}

async function mkpClick(i) {
  const el = await mkpReach(i, 'click')
  if (!el) return false
  el.focus()
  el.click()
  return true
}

/** Печать по буквам: человек видит, что вводится; сайты на React и т. п. получают событие на каждую букву. */
async function mkpType(i, text, submit) {
  const el = await mkpReach(i, 'click')
  if (!el) return false
  el.focus()
  const step = Math.max(8, Math.min(45, 1800 / Math.max(1, text.length)))
  if (el.isContentEditable) {
    el.textContent = ''
    for (let k = 1; k <= text.length; k++) {
      el.textContent = text.slice(0, k)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text[k - 1], inputType: 'insertText' }))
      await new Promise((r) => setTimeout(r, step))
    }
  } else if ('value' in el) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set
    if (el.tagName === 'SELECT') {
      set.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      for (let k = 0; k <= text.length; k++) {
        set.call(el, text.slice(0, k))
        el.dispatchEvent(new Event('input', { bubbles: true }))
        if (k) await new Promise((r) => setTimeout(r, step))
      }
    }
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

/** Прокрутка: на экран вниз или вверх (той области, что под элементом i или под серединой экрана), либо до элемента i. */
async function mkpScroll(up, i, to) {
  const target = i != null ? document.querySelector('[data-va="' + Number(i) + '"]') : null
  if (i != null && !target) return { ok: false, moved: false }
  if (target && to) {
    await mkpReach(i, 'move')
    return { ok: true, moved: true }
  }
  const box = mkpScroller(target)
  const page = box === document.scrollingElement || box === document.documentElement
  const r = page ? { left: 0, top: 0, width: innerWidth, height: innerHeight } : box.getBoundingClientRect()
  const cx = Math.max(0, r.left) + Math.min(r.width, innerWidth) / 2
  const cy = Math.max(0, r.top) + Math.min(r.height, innerHeight) / 2
  await mkpCursorTo(cx, cy, 'scroll')
  const before = box.scrollTop
  box.scrollBy({ top: (up ? -1 : 1) * Math.max(100, Math.min(box.clientHeight, innerHeight) * 0.85), behavior: 'smooth' })
  await new Promise((res) => setTimeout(res, 550))
  if (Math.abs(box.scrollTop - before) < 2) box.scrollTop = before + (up ? -1 : 1) * Math.max(100, box.clientHeight * 0.85) // плавная прокрутка отключена сайтом
  return { ok: true, moved: Math.abs(box.scrollTop - before) >= 2 }
}
