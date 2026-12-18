// «ComfyUI»: своя лаборатория на RunPod — полный интерфейс ComfyUI в браузере, свои воркфлоу и LoRA.
// Запуск/остановка, видеокарта и цена, автовыключение при простое, воркфлоу в меню и результаты с диска.
import { Copy, ExternalLink, Images, FlaskConical, Loader2, Play, RefreshCw, Square, Upload } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ComfyLabState } from '@shared/types'
import { saveSettings, toast } from '../lib/actions'
import { api } from '../lib/api'
import { useApp } from '../lib/store'
import { Header } from './ChatPage'
import { CleanButton } from './ComfyGallery'

const errText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const mins = (s: number) => {
  const m = Math.round(s / 60)
  return m < 60 ? `${m} мин` : m % 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m / 60} ч`
}
type Files = Awaited<ReturnType<typeof api.runpod.labFiles>>

export function ComfyLabPage() {
  const cfg = useApp((s) => s.settings?.comfylab) || {}
  const mode = cfg.mode || 'max'
  const idleMin = cfg.idleMin || 60
  const [st, setSt] = useState<ComfyLabState | null>(null)
  const [busy, setBusy] = useState('')
  const [files, setFiles] = useState<Files | null>(null)
  const [sel, setSel] = useState<string[]>([])
  const upd = (patch: Partial<typeof cfg>) => saveSettings({ comfylab: { ...cfg, ...patch } })

  const refresh = () => api.runpod.lab().then(setSt).catch((e) => setSt({ status: 'off', stage: errText(e) }))
  const loadFiles = () => api.runpod.labFiles().then(setFiles).catch(() => {})
  useEffect(() => {
    refresh()
    loadFiles()
  }, [])
  // пока под работает — опрос; когда ComfyUI готов, реже
  useEffect(() => {
    if (!st || st.status === 'off') return
    const iv = setInterval(refresh, st.status === 'ready' ? 30_000 : 8000)
    return () => clearInterval(iv)
  }, [st?.status])
  useEffect(() => api.runpod.onLab((p) => setBusy(p.text)), [])

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label)
    try {
      await fn()
    } catch (e) {
      toast(errText(e), 'error')
    }
    setBusy('')
    refresh()
  }
  const live = st && st.status !== 'off'
  const spent = st?.uptime && st.costPerHr ? (st.uptime / 3600) * st.costPerHr : 0

  return (
    <>
      <Header><div /></Header>
      <div className="lab-page">
        <div className="lab-head">
          <h2><FlaskConical size={20} />ComfyUI-лаборатория</h2>
          <p className="sub">Свой ComfyUI на RunPod: полный интерфейс в браузере, твои воркфлоу и LoRA. Пароль не нужен — «Открыть ComfyUI» входит по ключу сама. Модели, узлы, воркфлоу и результаты лежат
            на диске RunPod и никуда не пропадают — платится только время, пока лаборатория запущена.</p>
        </div>

        <div className={`lab-card ${st?.status || 'off'}`}>
          <div className="row">
            <span className={`lab-dot ${st?.status || 'off'}`} />
            <b>{!st ? 'Проверяю…' : st.status === 'off' ? 'Выключена' : st.status === 'starting' ? 'Запускается' : 'Работает'}</b>
            {live && <span className="sub">{st!.gpu}{st!.costPerHr ? ` · $${st!.costPerHr.toFixed(2)}/ч` : ''} · {mins(st!.uptime || 0)} · ≈${spent.toFixed(2)}</span>}
            <span style={{ flex: 1 }} />
            {st?.status === 'ready' && <button className="btn primary" onClick={() => run('', () => api.runpod.labOpen())}><ExternalLink size={15} />Открыть ComfyUI</button>}
            {st?.status === 'ready' && <button className="btn" title="Ссылка с ключом входа — открыть в другом браузере или на другом устройстве. Не пересылайте её другим: по ней можно пользоваться видеокартой."
              onClick={() => run('', async () => {
                await api.runpod.labLink()
                toast('Ссылка со входом скопирована', 'ok')
              })}><Copy size={14} />Ссылка со входом</button>}
            {live && <button className="btn" disabled={!!busy} onClick={() => confirm('Выключить лабораторию? Видеокарта освободится, всё сохранённое на диске останется.') && run('Выключаю…', () => api.runpod.labStop())}>
              <Square size={14} />Выключить</button>}
            {st?.status === 'off' && <button className="btn primary" disabled={!!busy} onClick={() => run('Запускаю…', () => api.runpod.labStart())}><Play size={15} />Запустить</button>}
          </div>
          {st?.status === 'starting' && <div className="sub"><Loader2 size={12} className="spin" /> {st.stage || 'Запускается…'} Обычно 2–5 минут: под скачивает образ, ComfyUI загружает узлы.</div>}
          {st?.status === 'ready' && st.idleLimit != null && (
            <div className="sub">
              {st.queue && (st.queue.running || st.queue.pending) ? `Идёт генерация (в очереди ${st.queue.running + st.queue.pending}). ` : ''}
              Без действий {mins(st.idle || 0)} — выключится сама через {mins(Math.max(0, st.idleLimit - (st.idle || 0)))} простоя.
            </div>
          )}
          {st?.status === 'off' && st.stage && <div className="opt-warn">{st.stage}</div>}
          {busy && <div className="sub"><Loader2 size={12} className="spin" /> {busy}</div>}
        </div>

        <div className="lab-grid">
          <div className="lab-box">
            <h4>Видеокарта</h4>
            <label className={`lab-opt ${mode === 'max' ? 'on' : ''}`}>
              <input type="radio" checked={mode === 'max'} disabled={!!live} onChange={() => upd({ mode: 'max' })} />
              <span><b>Максимум</b> — RTX PRO 6000 96 ГБ (~$2.7/ч), если нет — H100 / A100 80 ГБ / 48 ГБ. Полная Krea 2 (bf16) и апскейл SeedVR2 7B без выгрузки.</span>
            </label>
            <label className={`lab-opt ${mode === 'eco' ? 'on' : ''}`}>
              <input type="radio" checked={mode === 'eco'} disabled={!!live} onChange={() => upd({ mode: 'eco' })} />
              <span><b>Экономно</b> — A40 / A6000 48 ГБ (~$0.6–0.7/ч): та же полная модель, медленнее; если их нет — 24–32 ГБ (там только fp8).</span>
            </label>
            <div className="row" style={{ marginTop: 8 }}>
              <span className="sub">Выключать после простоя:</span>
              <select className="input" style={{ width: 'auto', height: 32, padding: '0 10px' }} value={idleMin} disabled={!!live} onChange={(e) => upd({ idleMin: Number(e.target.value) })}>
                {[15, 30, 60, 120, 240].map((m) => <option key={m} value={m}>{mins(m * 60)}</option>)}
              </select>
            </div>
            <div className="sub">Простой — нет генераций и действий в интерфейсе. Лаборатория выключится сама, даже если программа закрыта. Страховка — не дольше 8 часов подряд.</div>
          </div>

          <div className="lab-box">
            <div className="row"><h4>Воркфлоу</h4><span style={{ flex: 1 }} /><button className="icon-btn sm" title="Обновить" onClick={loadFiles}><RefreshCw size={13} /></button></div>
            <div className="sub">В ComfyUI: меню Workflow → Open (или панель воркфлоу слева). Свои .json можно просто перетащить в окно ComfyUI — сохранённые там остаются на диске.</div>
            <ul className="lab-list">{(files?.workflows || []).map((w) => <li key={w}>{w.replace(/\.json$/, '')}</li>)}</ul>
            <div className="sub">Свои LoRA: загрузите на диск — появятся в списках узлов LoRA (после загрузки в работающей лаборатории нажмите R в ComfyUI).</div>
            <button className="btn" onClick={async () => {
              const off = api.runpod.onLoraProgress((p) => setBusy(`Загружаю ${p.name}… ${Math.round((p.done / p.total) * 100)}%`))
              try {
                const r = await api.runpod.loraUpload()
                if (r.length) toast(`Загружено в models/loras: ${r.map((x) => x.name).join(', ')}`, 'ok')
              } catch (e) {
                toast(errText(e), 'error')
              } finally {
                off()
                setBusy('')
              }
            }}><Upload size={14} />Загрузить LoRA с компьютера</button>
          </div>
        </div>

        <div className="lab-box">
          <div className="row">
            <h4>Результаты</h4>
            <span className="sub">{files ? `${files.outputs.length} файлов на диске (comfylab/output)` : ''}</span>
            <span style={{ flex: 1 }} />
            {sel.length > 0 && <button className="btn" onClick={() => run('Забираю в галерею…', async () => {
              await api.comfy.pick(sel)
              toast('Готово: фото в галерее, вкладка «ComfyUI»', 'ok')
              setSel([])
            })}><Images size={14} />Забрать в галерею ({sel.length})</button>}
            <CleanButton onDone={loadFiles} />
            <button className="icon-btn sm" title="Обновить" onClick={loadFiles}><RefreshCw size={13} /></button>
          </div>
          <div className="sub">Новые фото и видео сами появляются в галерее, вкладка «ComfyUI».</div>
          <ul className="lab-list lab-out">
            {(files?.outputs || []).slice(0, 60).map((o) => (
              <li key={o.key}>
                <label><input type="checkbox" checked={sel.includes(o.key)} onChange={(e) => setSel((x) => (e.target.checked ? [...x, o.key] : x.filter((k) => k !== o.key)))} />
                  {o.name}</label>
                <span className="sub">{new Date(o.modified).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {(o.size / 1e6).toFixed(1)} МБ</span>
              </li>
            ))}
            {files && !files.outputs.length && <li className="sub">Пока пусто — результаты ComfyUI сохраняются сюда автоматически.</li>}
          </ul>
        </div>
      </div>
    </>
  )
}
