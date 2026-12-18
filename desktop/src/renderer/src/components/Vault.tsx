import { Copy, ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { LockState, VaultProgress, VaultState } from '@shared/types'
import { toast } from '../lib/actions'
import { api } from '../lib/api'
import { humanSize } from '../lib/format'
import { errorText } from './Account'

/** Вместо программы, пока файлы шифруются или расшифровываются. */
export function VaultProgressScreen({ p }: { p: VaultProgress }) {
  return (
    <div className="app lock-screen">
      <div className="lock-box" style={{ width: 340 }}>
        <ShieldCheck size={34} className="mark" />
        <h2>Обрабатываю файлы</h2>
        <div className="update-bar" style={{ width: '100%' }}><i style={{ width: `${p.total ? (p.done / p.total) * 100 : 0}%` }} /></div>
        <div className="sub">{p.done} из {p.total}</div>
        <div className="sub" style={{ textAlign: 'center' }}>Программа сама перезапустится и спросит код. Если компьютер выключится, работа продолжится с этого места.</div>
      </div>
    </div>
  )
}

function Code({ code }: { code: string }) {
  return (
    <div className="recovery">
      <code className="selectable">{code}</code>
      <button className="btn" type="button" onClick={() => navigator.clipboard.writeText(code).then(() => toast('Скопировано', 'ok'))}><Copy size={14} />Копировать</button>
    </div>
  )
}

/** Настройки → Безопасность → Шифрование. */
export function VaultSettings() {
  const [st, setSt] = useState<VaultState | null>(null)
  const [lock, setLock] = useState<LockState | null>(null)
  const [mode, setMode] = useState<'on' | 'off' | 'code' | null>(null)
  const [pin, setPin] = useState('')
  const [code, setCode] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [check, setCheck] = useState<VaultProgress | null>(null)
  const [sure, setSure] = useState<{ missing: number } | null>(null)
  const load = () => {
    api.vault.state().then(setSt, () => {})
    api.lock.state().then(setLock, () => {})
  }
  useEffect(() => {
    load()
    window.addEventListener('lock-settings', load)
    const off = api.vault.onProgress((p) => p.check && setCheck(p))
    return () => {
      window.removeEventListener('lock-settings', load)
      off()
    }
  }, [])
  if (!st || !lock) return null
  const reset = (m: typeof mode = null) => {
    setMode(m)
    setPin('')
    setCode('')
    setTyped('')
  }
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toast(errorText(e), 'error')
    }
    setBusy(false)
    setCheck(null)
  }
  const ready = lock.enabled && lock.length >= 6
  const next = () => act(async () => {
    if (mode === 'on') code ? await api.vault.enable(pin, typed) : setCode(await api.vault.prepare(pin))
    else if (mode === 'off') await api.vault.disable(pin)
    else setCode(await api.vault.newCode(pin))
  })
  return (
    <div className="side-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <ShieldCheck size={18} style={{ color: st.on ? 'var(--ok)' : 'var(--accent)', flex: 'none' }} />
        <div style={{ flex: 1 }}><b>Шифрование {st.on ? 'включено' : ''}</b>
          <div className="sub">{st.on ? 'Фото, видео, чаты, промпты и память открываются только в этой программе' : `Будет зашифровано файлов: ${st.files} (${humanSize(st.size || 0)})`}</div></div>
        {!mode && !st.on && <button className="btn primary" disabled={!ready} onClick={() => reset('on')}>Включить</button>}
      </div>
      {!mode && st.on && <div className="row-end" style={{ marginTop: 12 }}><button className="btn" onClick={() => reset('code')}>Новый код восстановления</button><button className="btn danger" onClick={() => reset('off')}>Выключить</button></div>}
      {!st.on && !ready && <div className="sub" style={{ marginTop: 10 }}>Сначала задайте код-пароль от 6 цифр: он откроет зашифрованные данные.</div>}
      {mode && (
        <form style={{ marginTop: 14 }} onSubmit={(e) => {
          e.preventDefault()
          if (mode === 'code' && code) reset()
          else next()
        }}>
          {!code && <div className="field"><label>Ваш код-пароль</label>
            <input className="input" style={{ width: 160, letterSpacing: 4 }} type="password" inputMode="numeric" maxLength={8} autoFocus value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} /></div>}
          {code && <>
            <div className="field"><label>Код восстановления</label><Code code={code} />
              <div className="hint">Запишите его на бумаге или в менеджере паролей. Если забыть код-пароль и потерять эту строку, данные не вернёт никто, даже разработчик. {mode === 'code' && 'Прежний код больше не действует.'}</div></div>
            {mode === 'on' && <div className="field"><label>Введите последние 4 знака, когда запишете</label>
              <input className="input" style={{ width: 160, letterSpacing: 4 }} maxLength={4} autoFocus value={typed} onChange={(e) => setTyped(e.target.value.toUpperCase())} /></div>}
          </>}
          {mode === 'on' && code && <div className="sub" style={{ marginBottom: 12 }}>Другие программы и команды агента не смогут открыть эти фото: для них есть «Сохранить как…». Фото исчезнут из папки проектов и будут лежать в скрытой папке программы. Туда же переедут папки, где только фото. Код, документы и распакованные архивы останутся на месте обычными. Исходные файлы сохранятся отдельно, пока вы сами их не удалите.</div>}
          {mode === 'off' && <div className="sub" style={{ marginBottom: 12 }}>Все файлы снова станут обычными, их увидит любой, кто откроет папку.</div>}
          <div className="row-end">
            <button className="btn primary" disabled={busy || (code ? mode === 'on' && typed.length < 4 : pin.length < 4)}>{busy ? 'Подождите…' : mode === 'on' ? (code ? 'Зашифровать' : 'Дальше') : mode === 'off' ? 'Расшифровать всё' : code ? 'Готово' : 'Показать'}</button>
            {!(mode === 'code' && code) && <button type="button" className="btn ghost" onClick={() => reset()}>Отмена</button>}
          </div>
        </form>
      )}
      {st.old && !mode && (
        <div className="old-copies">
          <div style={{ flex: 1 }}><b>Остались незашифрованные копии</b>
            <div className="sub">{busy && check ? `Проверяю: ${check.done} из ${check.total}` : sure ? `Проверка прошла.${sure.missing ? ` Файлов, удалённых вами уже после включения: ${sure.missing}.` : ''} Удаление необратимо.`
              : `${humanSize(st.old.size)}. Посмотрите галерею и чаты: если всё на месте, копии можно удалить.`}</div></div>
          {sure ? <>
            <button className="btn danger" disabled={busy} onClick={() => act(async () => {
              await api.vault.removeOld()
              setSure(null)
              toast('Незашифрованные копии удалены', 'ok')
              load()
            })}><Trash2 size={14} />Удалить навсегда</button>
            <button className="btn ghost" onClick={() => setSure(null)}>Отмена</button>
          </> : <button className="btn" disabled={busy} onClick={() => act(async () => {
            const r = await api.vault.check()
            if (r.bad.length) throw new Error(`Не прошли проверку: ${r.bad.length}. ${r.bad[0]}`)
            setSure({ missing: r.missing })
          })}>Проверить и удалить</button>}
        </div>
      )}
    </div>
  )
}
