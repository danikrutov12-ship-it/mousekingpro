// «Обучение LoRA»: окно запуска (модель, пресет, облако, цена) и карточки запусков (прогресс, пробные картинки, сохранения).
import { AlertTriangle, Check, Copy, FolderOpen, GraduationCap, Loader2, MessageSquareText, ScanFace, ShieldCheck, Square, Star, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { BASES, baseSpec, LIKENESS, likenessLabel, type LoraBase, type LoraLikeness, type LoraProject, type LoraTraining, type TrainCloud, type TrainPreset } from '@shared/lora'
import { toast } from '../lib/actions'
import { api } from '../lib/api'
import { fileUrl } from '../lib/format'
import { Modal } from './Modal'

const errText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const PRESETS: TrainPreset[] = ['max', 'balanced', 'fast']
type Quote = Awaited<ReturnType<typeof api.lora.quote>>

/** Сходство заметно растёт на последних шагах — обучение остановилось раньше, чем лицо «доучилось». */
const rising = (lk: LoraLikeness) => {
  const st = lk.steps.filter((x) => x.n >= 2)
  if (st.length < 3) return false
  const last = st[st.length - 1]
  return lk.best === last.step && last.avg - st[st.length - 3].avg >= 0.04
}

/** Класс цвета для числа сходства. */
export const simClass = (v: number) => (v >= LIKENESS.great ? 'great' : v >= LIKENESS.good ? 'good' : v >= LIKENESS.weak ? 'weak' : 'bad')

/** Модели сравнения лиц скачаны? Если нет — спросить и скачать (один раз). false — пользователь отказался. */
export async function ensureFaceModels(pid: string, onText?: (t: string) => void): Promise<boolean> {
  const st = await api.lora.faceStatus()
  if (st.ready) return true
  if (!confirm(`Для сравнения лиц нужны модели распознавания (~${st.mb} МБ, скачиваются один раз с Hugging Face).\n\n` +
    'Сравнение работает на этом компьютере: бесплатно, фото никуда не отправляются. Модели insightface — для некоммерческого использования.\n\nСкачать?')) return false
  const off = api.lora.onProgress((x) => x.pid === pid && x.op === 'facesDl' && onText?.(`Скачиваю модели лиц… ${x.done}%`))
  try {
    await api.lora.faceDownload(pid)
  } finally {
    off()
  }
  return true
}
const gpuName = (g?: string) => (g || '').replace(/^NVIDIA (GeForce )?/, '')
const mins = (m: number) => (m < 60 ? `${Math.round(m)} мин` : `${Math.floor(m / 60)} ч ${Math.round(m % 60)} мин`)

export function TrainDialog({ p, onClose, onCaption }: { p: LoraProject; onClose(): void; onCaption(): void }) {
  const included = p.items.filter((i) => !i.excluded)
  const nocap = included.filter((i) => !i.caption.trim()).length
  const [bases, setBases] = useState<LoraBase[]>(['qwen2512', 'zimage'])
  const [preset, setPreset] = useState<TrainPreset>('max')
  const cloud: TrainCloud = 'SECURE' // только Secure Cloud: поду передаётся S3-ключ, на чужие машины его не отдаём
  const [quotes, setQuotes] = useState<Record<string, Quote | string>>({})
  const [busy, setBusy] = useState('')
  useEffect(() => api.lora.onTrain((x) => x.pid === p.id && x.text && setBusy(x.text)), [p.id])
  useEffect(() => {
    setQuotes({})
    let live = true
    for (const b of BASES) {
      api.lora.quote(b.id, preset, cloud, included.length)
        .then((q) => live && setQuotes((x) => ({ ...x, [b.id]: q })))
        .catch((e) => live && setQuotes((x) => ({ ...x, [b.id]: errText(e) })))
    }
    return () => {
      live = false
    }
  }, [preset, cloud])
  const chosen = bases.map((b) => quotes[b]).filter((q): q is Quote => !!q && typeof q !== 'string')
  const total = chosen.reduce((s, q) => s + q.usd, 0)
  const cap = chosen.reduce((s, q) => s + (q.capMinutes / 60) * q.price, 0)
  const balance = chosen[0]?.balance
  const ready = included.length >= 5 && !nocap && bases.length > 0 && chosen.length === bases.length && !busy
  return (
    <Modal open onClose={() => !busy && onClose()} width={760} icon={<GraduationCap size={18} />} title={`Обучить LoRA «${p.name}»`}
      footer={<>
        <button className="btn ghost" disabled={!!busy} onClick={onClose}>Отмена</button>
        <button className="btn primary" disabled={!ready} onClick={async () => {
          for (const base of bases) {
            setBusy('Готовлю…')
            try {
              await api.lora.train(p.id, { base, preset, cloud })
              toast(`Обучение ${baseSpec(base).name} запущено`, 'ok')
            } catch (e) {
              toast(`${baseSpec(base).name}: ${errText(e)}`, 'error')
            }
          }
          setBusy('')
          onClose()
        }}>{busy ? <Loader2 size={14} className="spin" /> : <GraduationCap size={14} />}{busy ? 'Запускаю…' : `Начать — около $${total.toFixed(2)}`}</button>
      </>}>
      <div className="lora-form lora-scroll">
        {busy && <div className="opt-hint"><Loader2 size={13} className="spin" /> {busy}</div>}
        <div className="opt-hint">
          Набор: <b>{included.length} фото</b>, триггер <b className="mono">{p.trigger}</b>.
          {nocap > 0 && <span className="opt-warn" style={{ display: 'block', marginTop: 8 }}>
            <AlertTriangle size={13} /> Без подписи: {nocap}. Без подписей LoRA запомнит фон и одежду вместе с человеком.{' '}
            <button className="btn sm" onClick={onCaption}><MessageSquareText size={13} />Подписать</button></span>}
          {included.length < 5 && <span className="opt-warn" style={{ display: 'block', marginTop: 8 }}>Нужно хотя бы 5 фото.</span>}
        </div>

        <div className="field"><label>Под какую модель (можно обе — каждая обучается отдельно)</label>
          <div className="lora-kinds two">
            {BASES.map((b) => {
              const q = quotes[b.id]
              const on = bases.includes(b.id)
              return (
                <button key={b.id} className={`lora-kind ${on ? 'on' : ''}`} onClick={() => setBases(on ? bases.filter((x) => x !== b.id) : [...bases, b.id])}>
                  <b>{on && <Check size={13} />} {b.name}</b><span>{b.note}</span>
                  <span className="lora-quote">{!q ? <><Loader2 size={12} className="spin" /> считаю…</> : typeof q === 'string' ? <span className="danger">{q}</span>
                    : <>{q.steps} шагов · ~{mins(q.minutes)} · <b>~${q.usd.toFixed(2)}</b><br />{gpuName(q.gpu)}, ${q.price.toFixed(2)}/ч{q.alternatives ? ` (+${q.alternatives} запасных)` : ''}</>}</span>
                </button>
              )
            })}
          </div></div>

        <div className="field"><label>Качество</label>
          <div className="lora-kinds three">
            {PRESETS.map((id) => {
              const ps = baseSpec(bases[0] || 'qwen2512').presets[id]
              return <button key={id} className={`lora-kind ${preset === id ? 'on' : ''}`} onClick={() => setPreset(id)}><b>{ps.name}</b>
                <span>{bases.map((b) => `${baseSpec(b).name}: ${baseSpec(b).presets[id].note}`).join(' ') || ps.note}</span></button>
            })}
          </div></div>

        <div className="opt-hint">
          <ShieldCheck size={13} /> Обучение идёт в Secure Cloud — на серверах дата-центров-партнёров RunPod, не на чужих компьютерах.
          Оценка примерная: время шага уточнится по ходу обучения. Каждые 250–500 шагов программа покажет пробные картинки — по ним
          можно выбрать лучшее сохранение. Готовая LoRA сама ляжет на диск RunPod (models/loras) и в папку проекта; видеокарта выключится сама,
          даже если закрыть программу. Предел на случай сбоя: <b>${cap.toFixed(2)}</b> — дольше под не проработает.
          {balance != null && <> Баланс RunPod: <b>${balance.toFixed(2)}</b>.</>}
        </div>
      </div>
    </Modal>
  )
}

const STAGE: Record<string, string> = {
  pod: 'Запускаю видеокарту и образ AI-Toolkit (2–6 мин)…', start: 'Под запущен…', data: 'Скачиваю набор…',
  load: 'Скачиваю и загружаю модель (первый раз — 5–15 мин)…', cache: 'Готовлю набор (латенты и подписи)…', train: 'Обучение',
  sample: 'Рисую пробные картинки…', upload: 'Сохраняю LoRA на диск RunPod…', done: 'Готово', error: 'Ошибка',
}

export function TrainRuns({ p, onChanged }: { p: LoraProject; onChanged(): void }) {
  const runs = [...(p.trainings || [])].reverse()
  if (!runs.length) return null
  return (
    <div className="lora-runs">
      <h4><GraduationCap size={15} />Обучения</h4>
      {runs.map((t) => <TrainCard key={t.id} pid={p.id} t={t} onChanged={onChanged} />)}
    </div>
  )
}

function TrainCard({ pid, t, onChanged }: { pid: string; t: LoraTraining; onChanged(): void }) {
  const [dir, setDir] = useState('')
  const [big, setBig] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [lk, setLk] = useState<LoraLikeness | null>(null)
  const [lkText, setLkText] = useState('')
  const [, tick] = useState(0)
  useEffect(() => {
    api.lora.trainDir(pid, t.id).then(setDir)
  }, [pid, t.id])
  const live = t.status === 'starting' || t.status === 'running'
  const measure = async (ask: boolean) => {
    try {
      if (ask ? !(await ensureFaceModels(pid, setLkText)) : !(await api.lora.faceStatus()).ready) return setLkText('')
      setLkText('Сравниваю лица с набором…')
      const off = api.lora.onProgress((x) => x.pid === pid && x.op === 'faces' && setLkText(`Сравниваю лица… ${x.done} из ${x.total}`))
      try {
        setLk(await api.lora.likeness(pid, t.id))
      } finally {
        off()
      }
      setLkText('')
    } catch (e) {
      setLkText(errText(e))
    }
  }
  // готовое обучение: сходство считается само, если модели лиц уже скачаны (результат кэшируется)
  useEffect(() => {
    if (!live && t.samples.length) measure(false)
  }, [pid, t.id, live, t.samples.length])
  useEffect(() => {
    if (!live) return
    const iv = setInterval(() => tick((x) => x + 1), 5000)
    return () => clearInterval(iv)
  }, [live])
  const b = baseSpec(t.base)
  const elapsedMin = ((t.finished || Date.now()) - t.created) / 60000
  const spent = t.pricePerHr ? (elapsedMin / 60) * t.pricePerHr : 0
  const left = t.sps && t.step != null ? ((t.steps - t.step) * t.sps) / 60 : null
  const pct = t.step ? Math.min(100, (t.step / t.steps) * 100) : 0
  const steps = [...new Set(t.samples.map((s) => s.step))].sort((a, z) => z - a)
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toast(errText(e), 'error')
    }
    setBusy(false)
    onChanged()
  }
  return (
    <div className={`lora-run ${t.status}`}>
      <div className="row">
        <b>{b.name}</b>
        <span className="lora-tag">{b.presets[t.preset].name}</span>
        <span className={`lora-tag ${t.status === 'done' ? 'ok' : t.status === 'error' ? 'bad' : ''}`}>
          {live && <Loader2 size={11} className="spin" />}{t.status === 'done' ? 'готово' : t.status === 'error' ? 'ошибка' : t.status === 'stopped' ? 'остановлено' : 'идёт'}</span>
        <span className="sub">{gpuName(t.gpu)}{t.pricePerHr ? ` · $${t.pricePerHr.toFixed(2)}/ч` : ''} · {mins(elapsedMin)} · ≈${spent.toFixed(2)}
          {live && <> из ~${t.estimate.usd.toFixed(2)}</>}</span>
        <span style={{ flex: 1 }} />
        {live && <button className="btn sm" disabled={busy} onClick={() => confirm('Остановить обучение? Видеокарта выключится, результат пропадёт.') && act(() => api.lora.trainStop(pid, t.id))}>
          <Square size={12} />Остановить</button>}
        <button className="icon-btn sm" title="Открыть папку запуска" onClick={() => api.lora.trainOpen(pid, t.id)}><FolderOpen size={14} /></button>
        {!live && <button className="icon-btn sm" title="Удалить запуск (LoRA в models/loras останется)" disabled={busy}
          onClick={() => confirm('Удалить этот запуск: сохранения и пробные картинки? Сама LoRA в models/loras на RunPod останется.') && act(() => api.lora.trainRemove(pid, t.id))}>
          <Trash2 size={14} /></button>}
      </div>
      {live && (
        <>
          <div className="sub">{t.stage === 'train' || t.stage === 'sample'
            ? `${STAGE[t.stage]}: шаг ${t.step} из ${t.steps}${t.loss != null ? ` · loss ${t.loss.toFixed(3)}` : ''}${left != null ? ` · осталось ~${mins(left)}` : ''}`
            : STAGE[t.stage || 'pod'] || t.stage}</div>
          <div className="lora-bar"><span style={{ width: `${pct}%` }} /></div>
        </>
      )}
      {t.error && <div className="opt-warn" style={{ whiteSpace: 'pre-wrap' }}>{t.error}</div>}
      {t.status === 'done' && (
        <div className="lora-upbox">
          <b><Check size={13} />LoRA готова и уже лежит на диске RunPod</b>
          <span className="sub">«Картинка Pro» → модель <b>{b.name}</b> → LoRA: впишите имя файла, вес 0.8–1.0, в промпте — слово-триггер.</span>
          <div className="row">
            <code className="mono">{t.loraName}</code>
            <button className="btn sm" onClick={() => {
              navigator.clipboard.writeText(t.loraName)
              toast('Имя LoRA скопировано', 'ok')
            }}><Copy size={12} />Скопировать</button>
          </div>
          {t.ckpts.length > 0 && (
            <div className="row">
              <span className="sub">Сохранение в models/loras:</span>
              <button className={`btn sm ${!t.chosenStep ? 'primary' : ''}`} disabled={busy} onClick={() => act(() => api.lora.trainChoose(pid, t.id, 0))}>итоговое ({t.steps})</button>
              {t.ckpts.filter((c) => c.step !== t.steps).map((c) => (
                <button key={c.step} className={`btn sm ${t.chosenStep === c.step ? 'primary' : ''}`} disabled={busy}
                  onClick={() => act(() => api.lora.trainChoose(pid, t.id, c.step))}>шаг {c.step}</button>
              ))}
              {busy && <Loader2 size={13} className="spin" />}
            </div>
          )}
        </div>
      )}
      {steps.length > 0 && (
        <div className="lora-lk">
          <ScanFace size={14} style={{ flex: 'none' }} />
          {lk ? (
            <span className="sub">Сходство лица с набором (ArcFace, на этом компьютере): ≥{LIKENESS.great} — очень похоже, {LIKENESS.good}–{LIKENESS.great} — похоже, ниже {LIKENESS.weak} — не похоже.
              {lk.best != null && <> Лучшее сохранение по сходству — <b>шаг {lk.best}</b>.</>}
              {rising(lk) && <b className="lora-rising"> Сходство всё ещё растёт к последнему шагу — LoRA недообучена: в следующий раз дайте больше шагов.</b>}</span>
          ) : <span className="sub">{lkText || 'Можно измерить, насколько лицо на пробных картинках похоже на человека из набора.'}</span>}
          {lkText && !lk && lkText.endsWith('…') ? <Loader2 size={13} className="spin" /> : (
            <button className="btn sm" disabled={!!lkText && lkText.includes('…')} onClick={() => measure(true)}><ScanFace size={12} />{lk ? 'Пересчитать' : 'Измерить сходство'}</button>
          )}
          {lk && t.status === 'done' && lk.best != null && (lk.best === t.steps ? !!t.chosenStep : t.chosenStep !== lk.best) && (
            <button className="btn sm primary" disabled={busy} onClick={() => act(() => api.lora.trainChoose(pid, t.id, lk.best === t.steps ? 0 : lk.best!))}>
              Взять шаг {lk.best}</button>
          )}
        </div>
      )}
      {steps.length > 0 && dir && (
        <div className="lora-samples">
          {steps.map((st) => (
            <div key={st} className="lora-srow">
              <span className="sub lora-sstep">шаг {st}
                {(() => {
                  const r = lk?.steps.find((x) => x.step === st)
                  return r && <span className={`lora-sim ${simClass(r.avg)}`} title={`Среднее сходство лица с набором: ${likenessLabel(r.avg)} (по ${r.n} картинкам)`}>{r.avg.toFixed(2)}</span>
                })()}
                {lk?.best === st && <span className="lora-best"><Star size={10} />лучшее</span>}
              </span>
              {t.samples.filter((s) => s.step === st).sort((a, z) => a.i - z.i).map((s) => {
                const v = lk?.samples[s.file]
                return (
                  <span key={s.file} className="lora-shot">
                    <img src={fileUrl(`${dir}/samples/${s.file}`)} title={t.prompts[s.i]?.replace('[trigger]', '…')} onClick={() => setBig(s.file)} />
                    {lk && s.file in lk.samples && (v == null
                      ? <span className="lora-sim none" title="Лицо не найдено">—</span>
                      : <span className={`lora-sim ${simClass(v)}`} title={likenessLabel(v)}>{v.toFixed(2)}</span>)}
                  </span>
                )
              })}
            </div>
          ))}
        </div>
      )}
      {big && (
        <Modal open onClose={() => setBig(null)} width={900} title={`Пробная картинка: шаг ${t.samples.find((s) => s.file === big)?.step}`}>
          <img src={fileUrl(`${dir}/samples/${big}`)} style={{ width: '100%', borderRadius: 10 }} />
          <div className="sub" style={{ marginTop: 8 }}>{t.prompts[t.samples.find((s) => s.file === big)?.i ?? 0]}</div>
        </Modal>
      )}
    </div>
  )
}
