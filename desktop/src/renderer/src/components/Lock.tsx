import { Crown, Delete, Lock } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { LockState } from '@shared/types'
import { toast } from '../lib/actions'
import { api } from '../lib/api'
import { set } from '../lib/store'
import { errorText } from './Account'
import { Lights } from './Lights'

const pause = (s: number) => (s >= 60 ? `${Math.ceil(s / 60)} мин` : `${s} с`)

/** Экран кода-пароля: вместо всей программы. */
export function LockScreen() {
  const [st, setSt] = useState<LockState | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [wait, setWait] = useState(0)
  const [forgot, setForgot] = useState(false)
  const [password, setPassword] = useState('')
  const [next, setNext] = useState('')
  const [busy, setBusy] = useState(false)
  const typed = useRef('')

  useEffect(() => {
    api.lock.state().then((s) => {
      setSt(s)
      setWait(s.wait)
    })
  }, [])
  useEffect(() => {
    if (!wait) return
    const t = setTimeout(() => setWait(wait - 1), 1000)
    return () => clearTimeout(t)
  }, [wait])

  const put = (v: string) => {
    typed.current = v
    setCode(v)
  }
  const press = async (d: string) => {
    if (!st || wait || typed.current.length >= st.length) return
    setError('')
    put(typed.current + d)
    if (typed.current.length < st.length) return
    const r = await api.lock.unlock(typed.current)
    if (r.ok) return
    setError(r.error || 'Неверный код')
    setWait(r.wait)
    setTimeout(() => put(''), 250)
  }
  useEffect(() => {
    if (forgot) return
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key)
      else if (e.key === 'Backspace') put(typed.current.slice(0, -1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  const byPassword = async () => {
    setBusy(true)
    const r = st?.vault ? await api.lock.recover(password, next) : await api.lock.forgot(password)
    setBusy(false)
    if (!r.ok) setError(r.error || 'Не получилось')
  }

  return (
    <div className="app lock-screen">
      <div className="lock-top drag"><Lights /></div>
      <div className={`lock-box ${error ? 'bad' : ''}`} key={error && !code ? 'shake' : 'box'}>
        <Crown size={34} className="mark" />
        <h2>{!forgot ? 'Введите код' : st?.vault ? 'Код восстановления' : 'Пароль от аккаунта'}</h2>
        {forgot ? (
          <form onSubmit={(e) => {
            e.preventDefault()
            byPassword()
          }}>
            <input className="input" type={st?.vault ? 'text' : 'password'} placeholder={st?.vault ? 'XXXX-XXXX-…' : ''} autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            {st?.vault && <input className="input" type="password" inputMode="numeric" maxLength={8} placeholder="Новый код, от 6 до 8 цифр" value={next} onChange={(e) => setNext(e.target.value.replace(/\D/g, ''))} />}
            <button className="btn primary" disabled={busy || !password || (st?.vault && next.length < 6)}>{busy ? 'Проверяю…' : st?.vault ? 'Открыть с новым кодом' : 'Открыть и снять код'}</button>
          </form>
        ) : (
          <>
            <div className="lock-dots">{Array.from({ length: st?.length || 4 }, (_, i) => <i key={i} className={i < code.length ? 'on' : ''} />)}</div>
            <div className="lock-pad">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '<'].map((k, i) => (k === '' ? <span key={i} /> : (
                <button key={i} disabled={!!wait} aria-label={k === '<' ? 'Стереть' : k} onClick={() => (k === '<' ? put(typed.current.slice(0, -1)) : press(k))}>
                  {k === '<' ? <Delete size={20} /> : k}
                </button>
              )))}
            </div>
          </>
        )}
        <div className="lock-note">{wait ? `Слишком много попыток. Подождите ${pause(wait)}` : error}</div>
        {(st?.account || st?.vault) && <button className="btn ghost" onClick={() => {
          setForgot(!forgot)
          setError('')
        }}>{forgot ? 'Ввести код' : 'Забыли код?'}</button>}
      </div>
    </div>
  )
}

/** Настройки → Безопасность: включить, сменить, снять код. */
export function LockSettings() {
  const [st, setSt] = useState<LockState | null>(null)
  const [edit, setEdit] = useState<'set' | 'remove' | null>(null)
  const [cur, setCur] = useState('')
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const load = () => api.lock.state().then((s) => {
    setSt(s)
    window.dispatchEvent(new Event('lock-settings'))
    set({ lockOn: s.enabled })
  })
  useEffect(() => {
    load()
  }, [])
  if (!st) return null
  const open = (m: typeof edit) => {
    setEdit(m)
    setCur('')
    setA('')
    setB('')
  }
  const save = async () => {
    if (edit === 'set' && a !== b) return toast('Коды не совпадают', 'error')
    try {
      const r = edit === 'set' ? await api.lock.set(a, cur) : await api.lock.remove(cur)
      if (!r.ok) return toast(r.wait ? `${r.error}. Подождите ${pause(r.wait)}` : r.error || 'Не получилось', 'error')
      toast(edit === 'set' ? 'Код-пароль включён' : 'Код-пароль снят', 'ok')
      open(null)
      load()
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }
  const field = (label: string, v: string, on: (s: string) => void) => (
    <div className="field"><label>{label}</label>
      <input className="input" style={{ width: 160, letterSpacing: 4 }} type="password" inputMode="numeric" maxLength={8} value={v} onChange={(e) => on(e.target.value.replace(/\D/g, ''))} /></div>
  )
  return (
    <div className="side-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Lock size={18} style={{ color: 'var(--accent)', flex: 'none' }} />
        <div style={{ flex: 1 }}><b>Код-пароль</b>
          <div className="sub">{st.enabled ? 'Спрашивается при запуске, после простоя и по Ctrl+L' : 'Программу не откроет тот, кто сел за ваш компьютер'}</div></div>
        {!edit && <button className="btn" onClick={() => open('set')}>{st.enabled ? 'Сменить' : 'Включить'}</button>}
        {!edit && st.enabled && !st.vault && <button className="btn danger" onClick={() => open('remove')}>Снять</button>}
      </div>
      {st.enabled && !edit && (
        <div className="field" style={{ margin: '12px 0 0' }}><label>Блокировать после простоя</label>
          <div className="seg">{[[1, '1 мин'], [5, '5 мин'], [15, '15 мин'], [60, '1 час'], [0, 'Нет']].map(([m, t]) => (
            <button key={m} className={st.idleMin === m ? 'on' : ''} onClick={() => api.lock.idle(Number(m)).then(load)}>{t}</button>))}</div></div>
      )}
      {edit && (
        <form style={{ marginTop: 14 }} onSubmit={(e) => {
          e.preventDefault()
          save()
        }}>
          {st.enabled && field('Текущий код', cur, setCur)}
          {edit === 'set' && <>{field('Новый код, от ' + (st.vault ? 6 : 4) + ' до 8 цифр', a, setA)}{field('Ещё раз', b, setB)}</>}
          {edit === 'set' && !st.account && !st.vault && <div className="hint" style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 12 }}>Запомните код: без входа в аккаунт восстановить его нельзя.</div>}
          <div className="row-end"><button className="btn primary">{edit === 'set' ? 'Сохранить' : 'Снять код'}</button>
            <button type="button" className="btn ghost" onClick={() => open(null)}>Отмена</button></div>
        </form>
      )}
    </div>
  )
}
