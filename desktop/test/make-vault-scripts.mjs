// Сценарии для проверки шифрования в собранной программе (CI, Windows и Linux): node test/make-vault-scripts.mjs ПАПКА
// 1.json — завести код и зашифровать; 2.json — после перезапуска ввести код и увидеть фото.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dir = process.argv[2]
mkdirSync(dir, { recursive: true })
const gen = join(homedir(), 'MouseKingPro', 'Общий', 'generated')
mkdirSync(gen, { recursive: true })
copyFileSync('build/icon-256.png', join(gen, 'тайное описание.png'))

const wait = (c) => `await (async()=>{const t=Date.now();while(!(${c})){if(Date.now()-t>40000)throw new Error('не дождались: '+${JSON.stringify(c)});await new Promise(r=>setTimeout(r,50))}})();`
const run = (b) => `(async()=>{${b}})()`
const pause = 'await new Promise(r=>setTimeout(r,150));'
const T = `window.T={b:t=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===t&&!b.disabled),click:t=>{const b=T.b(t);if(!b)throw new Error('нет кнопки '+t);b.click()},fill:(e,v)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}))},inp:()=>[...document.querySelectorAll('.settings-main form input')],on:()=>[...document.querySelectorAll('.settings-main .btn.primary')].find(b=>b.textContent==='Включить'&&!b.disabled)};1`
writeFileSync(join(dir, '1.json'), JSON.stringify([
  [T, 10, null],
  [run(`${wait('__va.get().ready')}const d=await api.dataFolder.get();await api.gallery.ensure(d+(api.platform==='win32'?'\\\\':'/')+['generated','тайное описание.png'].join(api.platform==='win32'?'\\\\':'/'));
    __va.set({settingsOpen:true});${wait("T.b('Безопасность')")}T.click('Безопасность');${wait("T.b('Включить')")}T.click('Включить');${wait('T.inp().length===2')}T.fill(T.inp()[0],'258013');T.fill(T.inp()[1],'258013');${pause}T.click('Сохранить');
    ${wait('T.on()')}T.on().click();${wait('T.inp().length===1')}T.fill(T.inp()[0],'258013');${pause}T.click('Дальше');${wait("document.querySelector('.recovery code')")}T.fill(T.inp()[0],document.querySelector('.recovery code').textContent.slice(-4));return 'код восстановления показан'`), 300, 'vault-1-code'],
  [run(`T.click('Зашифровать');await new Promise(r=>setTimeout(r,60000))`), 1, null],
]))
writeFileSync(join(dir, '2.json'), JSON.stringify([
  [T, 10, null],
  [run(`${wait("document.querySelector('.lock-dots i')")}return 'закрыто'`), 400, 'vault-2-locked'],
  [run(`for(const d of '258013')window.dispatchEvent(new KeyboardEvent('keydown',{key:d}));${wait('__va.get().ready&&!__va.get().locked')}__va.set({settingsOpen:false,view:{page:'gallery'}});
    ${wait("[...document.querySelectorAll('img')].some(i=>i.src.startsWith('vault://')&&i.naturalWidth===256)")}const p=(await api.gallery.list())[0].path;if(/тайное/.test(p)||!/[\\\\/]media[\\\\/]/.test(p))throw new Error('фото не спрятано: '+p);return 'VAULT-OK'`), 500, 'vault-3-gallery'],
]))
