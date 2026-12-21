import { Ban, ChevronDown, Cloud, Copy, FolderOpen, KeyRound, LifeBuoy, LogOut, MonitorX, RefreshCw, Trash2, UserPlus } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { money } from '@shared/pricing'
import type { AccountUser, Friend, FriendUsage, Settings, SyncStatus } from '@shared/types'
import { accountChanged, toast } from '../lib/actions'
import { api } from '../lib/api'
import { ago, humanSize } from '../lib/format'

/** Electron добавляет к ошибкам служебное начало — показываем только сам текст. */
export const errorText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

const limitText = (spent: number, limit: number) => money(spent) + (limit > 0 ? ` из ${money(limit)}` : '')

// ---------------------------------------------------------------- вход

export function AccountCard({ settings, ownKey }: { settings: Settings; ownKey: ReactNode }) {
  const [mode, setMode] = useState<'join' | 'login' | 'own'>(settings.api_key ? 'own' : 'join')
  if (settings.account) return <><h3>Аккаунт</h3><Signed settings={settings} /><SyncCard settings={settings} /></>
  return (
    <>
      <h3>Аккаунт</h3>
      <div className="seg" style={{ marginBottom: 16 }}>
        {([['join', 'По приглашению'], ['login', 'Вход'], ['own', 'Свой ключ Venice']] as const).map(([k, t]) => (
          <button key={k} className={mode === k ? 'on' : ''} onClick={() => setMode(k)}>{t}</button>))}
      </div>
      {mode === 'own' ? ownKey : <Enter key={mode} join={mode === 'join'} />}
    </>
  )
}

function Enter({ join }: { join: boolean }) {
  const [invite, setInvite] = useState('')
  const [info, setInfo] = useState<{ server: string; login: string } | null>(null)
  const [server, setServer] = useState('')
  const [login, setLogin] = useState('')
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [agree, setAgree] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (join) api.account.invite(invite).then(setInfo)
  }, [invite, join])
  const ready = join ? info && a.length >= 10 && b && agree : server.trim() && login.trim() && a
  const go = async () => {
    if (join && a !== b) return setError('Пароли не совпадают')
    setBusy(true)
    setError('')
    try {
      const s = join ? await api.account.join(invite, a) : await api.account.login(server, login, a)
      accountChanged(s)
      toast(`Вы вошли как ${s.account?.login}`, 'ok')
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <form onSubmit={(e) => {
      e.preventDefault()
      if (ready && !busy) go()
    }}>
      {join ? (
        <div className="field"><label>Приглашение</label>
          <input className="input" value={invite} placeholder="MKP1.…" onChange={(e) => setInvite(e.target.value)} />
          <div className="hint">{info ? <>Логин: <b>{info.login}</b> · сервер {info.server.replace('https://', '')}</> : invite ? 'Вставьте приглашение целиком: оно начинается с MKP1.' : 'Строка, которую прислал владелец. Действует 7 дней и один раз.'}</div></div>
      ) : (
        <div className="grid2">
          <div className="field"><label>Адрес сервера</label><input className="input" value={server} placeholder="адрес от владельца" onChange={(e) => setServer(e.target.value)} /></div>
          <div className="field"><label>Логин</label><input className="input" value={login} autoComplete="username" onChange={(e) => setLogin(e.target.value)} /></div>
        </div>
      )}
      <div className={join ? 'grid2' : ''}>
        <div className="field"><label>{join ? 'Придумайте пароль' : 'Пароль'}</label><input className="input" type="password" value={a} onChange={(e) => setA(e.target.value)} />
          {join && <div className="hint">Не короче 10 знаков. Владелец его не увидит.</div>}</div>
        {join && <div className="field"><label>Пароль ещё раз</label><input className="input" type="password" value={b} onChange={(e) => setB(e.target.value)} /></div>}
      </div>
      {join && (
        <label className="agree">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
          <span>Мне есть 18 лет, и я принимаю <a href="https://venice.ai/legal/tos" onClick={(e) => {
            e.preventDefault()
            api.shell.external('https://venice.ai/legal/tos')
          }}>правила Venice</a>. Понимаю, что владелец сервера видит время запросов, модели, расходы и название моего компьютера. Тексты и фото сервер передаёт в Venice, но не сохраняет.</span>
        </label>
      )}
      {error && <div className="test-result err">{error}</div>}
      <button className="btn primary" disabled={!ready || busy}>{busy ? 'Вхожу…' : join ? 'Создать аккаунт' : 'Войти'}</button>
    </form>
  )
}

function Signed({ settings }: { settings: Settings }) {
  const [u, setU] = useState<AccountUser | null>(null)
  const [error, setError] = useState('')
  const [edit, setEdit] = useState(false)
  const [old, setOld] = useState('')
  const [next, setNext] = useState('')
  useEffect(() => {
    api.account.me().then(setU, (e) => setError(errorText(e)))
  }, [])
  const acc = settings.account!
  const change = async () => {
    try {
      await api.account.password(old, next)
      toast('Пароль изменён, на других компьютерах нужно войти заново', 'ok')
      setEdit(false)
      setOld('')
      setNext('')
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }
  return (
    <div className="side-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ flex: 1 }}><b>{acc.login}</b>{acc.admin && <span className="sub"> · владелец</span>}<div className="sub">{acc.server.replace('https://', '')}</div></div>
        <button className="btn" onClick={() => setEdit(!edit)}><KeyRound size={14} />Сменить пароль</button>
        <button className="btn" onClick={async () => accountChanged(await api.account.logout())}><LogOut size={14} />Выйти</button>
      </div>
      {error && <div className="test-result err" style={{ marginTop: 12 }}>{error}</div>}
      {u && (
        <div style={{ display: 'flex', gap: 28, marginTop: 14 }}>
          <div><div className="sub">Сегодня</div><div className="big-num">{limitText(u.spent.day, u.limit_day)}</div></div>
          <div><div className="sub">В этом месяце</div><div className="big-num">{limitText(u.spent.month, u.limit_month)}</div></div>
        </div>
      )}
      {edit && (
        <form style={{ marginTop: 14 }} onSubmit={(e) => {
          e.preventDefault()
          change()
        }}>
          <div className="grid2">
            <div className="field"><label>Старый пароль</label><input className="input" type="password" value={old} onChange={(e) => setOld(e.target.value)} /></div>
            <div className="field"><label>Новый, от 10 знаков</label><input className="input" type="password" value={next} onChange={(e) => setNext(e.target.value)} /></div>
          </div>
          <button className="btn primary" disabled={!old || next.length < 10}>Сохранить</button>
        </form>
      )}
    </div>
  )
}

export function DataFolder() {
  const [dir, setDir] = useState('')
  const [hidden, setHidden] = useState(false)
  useEffect(() => {
    api.dataFolder.get().then(setDir)
    api.lock.state().then((s) => setHidden(s.vault))
  }, [])
  return (
    <div className="field">
      <label>{hidden ? 'Папка для файлов' : 'Папка для картинок, видео и файлов'}</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <input className="input" readOnly value={dir} />
        <button className="btn" onClick={() => api.dataFolder.pick().then((d) => d && setDir(d))}><FolderOpen size={14} />Выбрать</button>
      </div>
      <div className="hint">{hidden ? 'Здесь код и документы. Фото и видео зашифрованы и лежат отдельно, в скрытой папке программы.' : 'Новые файлы будут появляться здесь. Прежние останутся на месте и не пропадут из галереи.'}</div>
    </div>
  )
}

// ---------------------------------------------------------------- синхронизация

const GB = 1024 ** 3
const gb = (n: number) => (n / GB < 0.1 ? humanSize(n) : `${(n / GB).toFixed(1).replace('.0', '')} ГБ`)

function SyncCard({ settings }: { settings: Settings }) {
  const [st, setSt] = useState<SyncStatus | null>(null)
  const [vaultOn, setVaultOn] = useState(false)
  const [has, setHas] = useState(false)
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [agree, setAgree] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sure, setSure] = useState(false)
  useEffect(() => {
    api.sync.status().then(setSt)
    api.lock.state().then((s) => setVaultOn(s.vault))
    api.sync.serverHas().then(setHas)
    return api.sync.onStatus(setSt)
  }, [])
  if (!st) return null
  const admin = settings.account?.admin
  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true)
    try {
      await fn()
      if (ok) toast(ok, 'ok')
    } catch (e) {
      toast(errorText(e), 'error')
    }
    setBusy(false)
    setSure(false)
    api.sync.status().then(setSt)
  }
  const working = st.phase === 'pull' || st.phase === 'push'
  return (
    <div className="side-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Cloud size={18} style={{ color: st.on ? 'var(--ok)' : 'var(--accent)', flex: 'none' }} />
        <div style={{ flex: 1 }}><b>Синхронизация {st.on && !st.waiting ? 'включена' : ''}</b>
          <div className="sub">{!st.on ? 'Чаты, галерея, фото и видео, память и промпты — на всех ваших компьютерах'
            : st.waiting ? 'Ключ к вашим данным сейчас только у владельца сервера: попросите его нажать «Вернуть доступ к данным»'
            : working ? `${st.phase === 'pull' ? 'Получаю' : 'Отправляю'}${st.total ? `: ${st.done || 0} из ${st.total}` : '…'}`
            : st.last ? `Последняя синхронизация ${ago(st.last / 1000)}` : 'Готовлюсь…'}</div></div>
        {!st.on && !st.otherAccount && !open && <button className="btn primary" disabled={!vaultOn} onClick={() => setOpen(true)}>Включить</button>}
        {st.on && <button className="btn" disabled={working} onClick={() => act(() => api.sync.now())}><RefreshCw size={14} />Сейчас</button>}
      </div>
      {!st.on && !vaultOn && <div className="sub" style={{ marginTop: 10 }}>Сначала включите шифрование («Безопасность»): на сервер уходит только зашифрованное.</div>}
      {!st.on && vaultOn && has && !open && <div className="sub" style={{ marginTop: 10 }}>На сервере уже есть ваши данные с другого компьютера — включите, чтобы получить их здесь.</div>}
      {st.otherAccount && <div className="sub" style={{ marginTop: 10 }}>Синхронизацию на этом компьютере включали под другим аккаунтом. <a href="#" onClick={(e) => {
        e.preventDefault()
        act(() => api.sync.disable(false))
      }}>Выключить её здесь</a></div>}
      {st.on && st.limit != null && (
        <div style={{ marginTop: 12 }}>
          <div className="update-bar"><i style={{ width: `${Math.min(100, ((st.used || 0) / Math.max(1, st.limit)) * 100)}%` }} /></div>
          <div className="sub" style={{ marginTop: 6 }}>На сервере: {gb(st.used || 0)} из {gb(st.limit)}</div>
        </div>
      )}
      {st.error && <div className="test-result err" style={{ marginTop: 10 }}>{st.error}</div>}
      {!!st.skipped?.length && <div className="sub" style={{ marginTop: 6 }}>Не переносятся (больше 95 МБ): {st.skipped.length}</div>}
      {open && (
        <form style={{ marginTop: 14 }} onSubmit={(e) => {
          e.preventDefault()
          act(async () => {
            await api.sync.enable(password)
            setOpen(false)
            setPassword('')
          }, 'Синхронизация включена')
        }}>
          <div className="field"><label>Пароль от аккаунта</label>
            <input className="input" type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            <div className="hint">Им заперт ключ к вашим данным на сервере. Сам пароль никуда не отправляется.</div></div>
          {!admin && (
            <label className="agree">
              <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
              <span>Понимаю: на сервере всё хранится зашифрованным, но у владельца сервера есть запасной ключ. С ним он может вернуть мне доступ, если я забуду пароль, и технически может прочитать мои чаты и фото.</span>
            </label>
          )}
          <div className="row-end">
            <button className="btn primary" disabled={busy || !password || (!admin && !agree)}>{busy ? 'Подождите…' : 'Включить'}</button>
            <button type="button" className="btn ghost" onClick={() => setOpen(false)}>Отмена</button>
          </div>
        </form>
      )}
      {st.on && (
        <div className="row-end" style={{ marginTop: 12 }}>
          <button className="btn" disabled={busy} onClick={() => act(() => api.sync.disable(false), 'Синхронизация на этом компьютере выключена')}>Выключить на этом компьютере</button>
          <button className="btn danger" disabled={busy} onClick={() => (sure ? act(() => api.sync.disable(true), 'Данные на сервере стёрты') : setSure(true))}>
            <Trash2 size={14} />{sure ? 'Стереть копию на сервере для всех компьютеров?' : 'Стереть с сервера'}</button>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- друзья и расходы

const KIND: Record<string, string> = {
  chat: 'Текст', embed: 'Поиск по файлам', image: 'Картинка', upscale: 'Увеличение', background: 'Удаление фона', edit: 'Правка картинки',
  video: 'Видео', speech: 'Озвучка', transcribe: 'Распознавание речи',
}

export function FriendsTab() {
  const [list, setList] = useState<Friend[] | null>(null)
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const [invite, setInvite] = useState<{ login: string; text: string } | null>(null)
  const [f, setF] = useState({ login: '', name: '', day: '', month: '10' })
  const load = () => api.account.friends().then((l) => {
    setList(l)
    setError('')
  }, (e) => setError(errorText(e)))
  useEffect(() => {
    load()
  }, [])
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn()
      if (done) toast(done, 'ok')
    } catch (e) {
      toast(errorText(e), 'error')
    }
    load()
  }
  const add = () => act(async () => {
    const login = f.login.trim().toLowerCase()
    setInvite({ login, text: await api.account.create({ login, name: f.name, limit_day: Number(f.day) || 0, limit_month: Number(f.month) || 0 }) })
    setAdding(false)
    setF({ login: '', name: '', day: '', month: '10' })
  })
  const total = (k: 'day' | 'month') => (list || []).reduce((n, u) => n + u.spent[k], 0)
  const [disk, setDisk] = useState<{ free: number; total: number } | null>(null)
  useEffect(() => {
    api.account.server().then(setDisk, () => {})
  }, [list])
  return (
    <>
      <h3>Друзья и расходы</h3>
      <div className="side-card" style={{ display: 'flex', gap: 28, alignItems: 'center' }}>
        <div><div className="sub">Все вместе сегодня</div><div className="big-num">{money(total('day'))}</div></div>
        <div style={{ flex: 1 }}><div className="sub">В этом месяце</div><div className="big-num">{money(total('month'))}</div></div>
        <button className="icon-btn" title="Обновить" onClick={load}><RefreshCw size={16} /></button>
        <button className="btn primary" onClick={() => setAdding(!adding)}><UserPlus size={15} />Пригласить</button>
      </div>
      {error && <div className="test-result err">{error}</div>}
      {adding && (
        <form className="side-card" onSubmit={(e) => {
          e.preventDefault()
          add()
        }}>
          <div className="grid2">
            <div className="field"><label>Логин</label><input className="input" autoFocus value={f.login} placeholder="латиницей, например anna" onChange={(e) => setF({ ...f, login: e.target.value })} /></div>
            <div className="field"><label>Имя</label><input className="input" value={f.name} placeholder="как подписать в списке" onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
            <div className="field"><label>Лимит в день, $</label><input className="input" type="number" min={0} step="any" value={f.day} placeholder="без лимита" onChange={(e) => setF({ ...f, day: e.target.value })} /></div>
            <div className="field"><label>Лимит в месяц, $</label><input className="input" type="number" min={0} step="any" value={f.month} placeholder="без лимита" onChange={(e) => setF({ ...f, month: e.target.value })} /></div>
          </div>
          <button className="btn primary" disabled={!f.login.trim()}>Создать приглашение</button>
        </form>
      )}
      {invite && (
        <div className="side-card">
          <b>Приглашение для {invite.login}</b>
          <div className="sub" style={{ margin: '4px 0 10px' }}>Отправьте эту строку лично: по ней создаётся пароль. Действует 7 дней и один раз, повторно её не показать.</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input" readOnly value={invite.text} onFocus={(e) => e.target.select()} />
            <button className="btn" onClick={() => navigator.clipboard.writeText(invite.text).then(() => toast('Скопировано', 'ok'))}><Copy size={14} />Копировать</button>
          </div>
        </div>
      )}
      {list?.map((u) => <FriendRow key={u.id} u={u} act={act} onInvite={(text) => setInvite({ login: u.login, text })} />)}
      {disk && <div className="sub" style={{ marginBottom: 6 }}>Свободно на сервере: {gb(disk.free)} из {gb(disk.total)}</div>}
      <div className="sub">Видны время, модель и стоимость. Тексты запросов и картинки сервер не сохраняет; у кого включена синхронизация, их данные лежат на сервере зашифрованными, запасной ключ — у вас.</div>
    </>
  )
}

function FriendRow({ u, act, onInvite }: { u: Friend; act(fn: () => Promise<unknown>, done?: string): void; onInvite(text: string): void }) {
  const [open, setOpen] = useState(false)
  const [usage, setUsage] = useState<FriendUsage | null>(null)
  const [sure, setSure] = useState(false)
  useEffect(() => {
    if (open) api.account.usage(u.id).then(setUsage, () => {})
  }, [open, u.id])
  const status = u.blocked ? 'отключён' : !u.joined ? (u.invited ? 'ждёт регистрации' : 'приглашение устарело')
    : u.devices[0] ? `был(а) ${ago(u.devices[0].last)}` : 'нет активных входов'
  const limit = (k: 'limit_day' | 'limit_month', label: string) => (
    <div className="field"><label>{label}</label>
      <input className="input" type="number" min={0} step="any" defaultValue={u[k] || ''} placeholder="без лимита"
        onBlur={(e) => {
          const v = Math.max(0, Number(e.target.value) || 0)
          if (v !== u[k]) act(() => api.account.update(u.id, { [k]: v }), 'Лимит сохранён')
        }} /></div>
  )
  return (
    <div className="friend">
      <div className="friend-head" onClick={() => setOpen(!open)}>
        <div style={{ flex: 1, minWidth: 0 }}><b>{u.name || u.login}</b>{u.name && <span className="sub"> {u.login}</span>}
          <div className="sub">{u.admin ? 'владелец · ' : ''}{status} · запросов за месяц: {u.requests}{u.sync?.on ? ` · синхронизация: ${gb(u.sync.used)} из ${gb(u.sync.limit)}` : ''}</div></div>
        <div style={{ textAlign: 'right' }}><b>{limitText(u.spent.month, u.limit_month)}</b><div className="sub">сегодня {limitText(u.spent.day, u.limit_day)}</div></div>
        <ChevronDown size={16} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
      </div>
      {open && (
        <div className="friend-body">
          <div className="grid2">{limit('limit_day', 'Лимит в день, $')}{limit('limit_month', 'Лимит в месяц, $')}</div>
          <div className="field"><label>Место для синхронизации, ГБ</label>
            <input className="input" type="number" min={0} step="any" style={{ width: 160 }} defaultValue={u.sync ? u.sync.limit / GB : 20}
              onBlur={(e) => {
                const v = Math.max(0, Number(e.target.value) || 0)
                if (u.sync && v !== u.sync.limit / GB) act(() => api.account.update(u.id, { storage: v }), 'Место сохранено')
              }} /></div>
          {u.sync?.waiting && (
            <div className="side-card" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <div style={{ flex: 1 }} className="sub">{u.name || u.login} вошёл по новому приглашению, и его данные на сервере пока заперты. Вернуть доступ можете только вы.</div>
              <button className="btn primary" onClick={() => act(() => api.account.restore(u.id), 'Доступ к данным возвращён')}><LifeBuoy size={14} />Вернуть доступ к данным</button>
            </div>
          )}
          {u.devices.length > 0 && <div className="sub" style={{ marginBottom: 10 }}>Компьютеры: {u.devices.map((d) => `${d.device} (${ago(d.last)})`).join(', ')}</div>}
          <div className="row-end" style={{ flexWrap: 'wrap', marginBottom: 12 }}>
            {!u.admin && <button className="btn" onClick={() => act(() => api.account.update(u.id, { blocked: !u.blocked }), u.blocked ? 'Доступ открыт' : 'Доступ отключён')}><Ban size={14} />{u.blocked ? 'Открыть доступ' : 'Отключить'}</button>}
            {!u.admin && u.devices.length > 0 && <button className="btn" onClick={() => act(() => api.account.signout(u.id), 'Вход отозван на всех компьютерах')}><MonitorX size={14} />Разлогинить</button>}
            {!u.admin && <button className="btn" title="Если забыт пароль или приглашение устарело" onClick={() => act(async () => onInvite(await api.account.reinvite(u.id)))}><KeyRound size={14} />Новое приглашение</button>}
            {!u.admin && <button className="btn danger" onClick={() => (sure ? act(() => api.account.remove(u.id), 'Удалён') : setSure(true))}><Trash2 size={14} />{sure ? 'Точно удалить вместе с историей?' : 'Удалить'}</button>}
          </div>
          {usage && usage.last.length > 0 ? (
            <div className="usage">
              <table><thead><tr><th>Когда</th><th>Что</th><th>Модель</th><th>Стоимость</th></tr></thead>
                <tbody>{usage.last.map((r, i) => (
                  <tr key={i}><td>{new Date(r.ts * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</td>
                    <td>{KIND[r.kind] || r.kind}{r.status >= 400 ? ' · ошибка' : ''}</td><td title={r.model}>{r.model}</td><td title={r.approx ? 'Оценка: точную цену Venice не прислал' : ''}>{r.approx ? '≈ ' : ''}{money(r.cost)}</td></tr>))}</tbody></table>
            </div>
          ) : <div className="sub">Запросов ещё не было</div>}
        </div>
      )}
    </div>
  )
}
