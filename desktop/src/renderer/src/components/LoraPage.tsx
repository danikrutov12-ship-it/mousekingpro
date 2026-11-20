import { AlertTriangle, ArrowUpFromLine, Brain, Loader2, RotateCcw, Check, ChevronLeft, ChevronRight, CheckSquare, Eye, EyeOff, Film, FolderInput, GraduationCap, FolderOpen, ImagePlus, MessageSquareText, Plus, ScanFace, ShieldCheck, Trash2, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useMemo, useState } from 'react'
import { ISSUE_TEXT, issuesOf, KINDS, MIN_SIDE, stagesFor, type LoraFaceCheck, type LoraIssue, type LoraItem, type LoraKind, type LoraProject, type LoraStage, type LoraSummary } from '@shared/lora'
import { toast } from '../lib/actions'
import { api } from '../lib/api'
import { fileUrl } from '../lib/format'
import { Header } from './ChatPage'
import { LoraFrames } from './LoraFrames'
import { ensureFaceModels, simClass, TrainDialog, TrainRuns } from './LoraTrain'
import { Modal } from './Modal'

const IMG = /\.(png|jpe?g|webp|bmp)$/i
const VID = /\.(mp4|mov|webm|mkv|m4v)$/i
const UPSCALE_MODES = [
  { id: 'max' as const, name: 'Максимум — SeedVR2 7B', note: 'Восстанавливает резкость и мелкие детали (кожа, волосы, ткань), лучший вариант для кадров из видео. Иногда дорисовывает лишнее на почти чистых фото — проверяйте лицо в сравнении «было / стало».', sec: 35, usd: 0.009 },
  { id: 'fast' as const, name: 'Быстро — 4x-UltraSharp', note: 'Просто увеличивает и подчёркивает резкость, ничего не выдумывает. Подходит для чётких, но мелких фото.', sec: 4, usd: 0.001 },
]
const UPSCALER: Record<string, string> = { max: 'SeedVR2', fast: 'UltraSharp' }
const SOURCE: Record<string, string> = { photo: 'фото', import: 'импорт', video: 'видео', generated: 'сгенерировано' }
/** Фото набора «выбивается», если сходство с остальными ниже этого (у одного человека обычно 0.65–0.85). */
const FACE_LOW = 0.5
const errText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** Слово-триггер из имени: латиница без пробелов + редкое окончание, чтобы не совпасть с обычным словом. */
function triggerFrom(name: string) {
  const map: Record<string, string> = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ы: 'y', э: 'e', ю: 'yu', я: 'ya' }
  const base = name.toLowerCase().split('').map((c) => map[c] ?? c).join('').replace(/[^a-z0-9]+/g, '').slice(0, 10)
  return (base || 'person') + 'xz'
}

/** «Обучение LoRA»: проекты слева, набор выбранного проекта справа. */
export function LoraPage() {
  const [list, setList] = useState<LoraSummary[]>([])
  const [cur, setCur] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const reload = () => api.lora.list().then((l) => {
    setList(l)
    if (!cur && l[0]) setCur(l[0].id)
  })
  useEffect(() => {
    reload()
  }, [])
  return (
    <>
      <Header><div /></Header>
      <div className="lora-page">
        <aside className="lora-list">
          <button className="btn primary" style={{ width: '100%' }} onClick={() => setCreating(true)}><Plus size={15} />Новый проект</button>
          {list.map((p) => (
            <button key={p.id} className={`lora-proj ${p.id === cur ? 'on' : ''}`} onClick={() => setCur(p.id)}>
              {p.cover ? <img src={fileUrl(p.cover)} /> : <span className="ph"><Brain size={16} /></span>}
              <span className="t"><b>{p.name}</b><span>{KINDS.find((k) => k.id === p.kind)?.name} · {p.count} фото</span></span>
            </button>
          ))}
          {!list.length && <div className="sub" style={{ padding: 8 }}>Проектов пока нет. Проект — это один персонаж, стиль, сцена или предмет со своим набором фото.</div>}
        </aside>
        <main className="lora-main">
          {cur ? <LoraWorkspace key={cur} id={cur} onChanged={reload} onDeleted={() => {
            setCur(null)
            reload()
          }} /> : (
            <div className="empty-state"><div className="big"><Brain size={30} /></div><h3>Обучение LoRA</h3>
              <p>Соберите набор фото персонажа по этапам — лицо, тело, приметы, разнообразие — или загрузите готовую папку.<br />Программа проверит качество кадров и подскажет, чего не хватает.</p>
              <button className="btn primary" onClick={() => setCreating(true)}><Plus size={15} />Новый проект</button></div>
          )}
        </main>
      </div>
      {creating && <NewProject onClose={() => setCreating(false)} onCreated={(p) => {
        setCreating(false)
        setCur(p.id)
        reload()
      }} />}
    </>
  )
}

const CONSENT_TEXT = 'Человек на фото — я сам или дал согласие на обучение модели по своей внешности'

function NewProject({ onClose, onCreated }: { onClose(): void; onCreated(p: LoraProject): void }) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<LoraKind>('character')
  const [trigger, setTrigger] = useState('')
  const [who, setWho] = useState<'fictional' | 'real' | ''>('')
  const [consent, setConsent] = useState(false)
  const ok = name.trim() && (kind !== 'character' || who === 'fictional' || (who === 'real' && consent))
  return (
    <Modal open onClose={onClose} title="Новый проект LoRA" icon={<Brain size={18} />} width={620}
      footer={<>
        <button className="btn ghost" onClick={onClose}>Отмена</button>
        <button className="btn primary" disabled={!ok} onClick={async () => {
          try {
            const p = await api.lora.create(name, kind, trigger || triggerFrom(name))
            if (kind === 'character' && who === 'real') await api.lora.update(p.id, { consent: { at: Date.now(), text: CONSENT_TEXT } })
            onCreated(p)
          } catch (e) {
            toast(errText(e), 'error')
          }
        }}><Check size={14} />Создать</button>
      </>}>
      <div className="lora-form">
        <div className="field"><label>Название</label>
          <input className="input" autoFocus placeholder="Например: Алина" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div className="field"><label>Что обучаем</label>
          <div className="lora-kinds">
            {KINDS.map((k) => (
              <button key={k.id} className={`lora-kind ${kind === k.id ? 'on' : ''}`} onClick={() => setKind(k.id)}><b>{k.name}</b><span>{k.note}</span></button>
            ))}
          </div></div>
        {kind === 'character' && (
          <div className="field"><label>Чья внешность</label>
            <div className="lora-kinds two">
              <button className={`lora-kind ${who === 'fictional' ? 'on' : ''}`} onClick={() => setWho('fictional')}><b>Вымышленный персонаж</b><span>Создан нейросетью или нарисован — реального человека с такой внешностью нет.</span></button>
              <button className={`lora-kind ${who === 'real' ? 'on' : ''}`} onClick={() => setWho('real')}><b>Реальный человек</b><span>Вы сами или человек, который согласился на обучение по своим фото.</span></button>
            </div>
            {who === 'real' && (
              <label className="lora-consent"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /><ShieldCheck size={15} />{CONSENT_TEXT}</label>
            )}
          </div>
        )}
        <div className="field"><label>Слово-триггер</label>
          <input className="input mono" placeholder={triggerFrom(name || 'person')} value={trigger} onChange={(e) => setTrigger(e.target.value.replace(/\s+/g, ''))} />
          <div className="hint">Им LoRA вызывается в промпте. Редкое слово без пробелов, чтобы не совпало с обычным. Можно оставить предложенное.</div></div>
      </div>
    </Modal>
  )
}

function LoraWorkspace({ id, onChanged, onDeleted }: { id: string; onChanged(): void; onDeleted(): void }) {
  const [p, setP] = useState<LoraProject | null>(null)
  const [dir, setDir] = useState('')
  const [tab, setTab] = useState<LoraStage | 'all' | 'issues' | 'nocap' | 'faces'>('all')
  const [fc, setFc] = useState<LoraFaceCheck | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [sel, setSel] = useState<string[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [videos, setVideos] = useState<string[]>([])
  const [busy, setBusy] = useState('')
  const [drag, setDrag] = useState(false)
  const [upIds, setUpIds] = useState<string[] | null>(null)
  const [capIds, setCapIds] = useState<string[] | null>(null)
  const [training, setTraining] = useState(false)
  const load = () => api.lora.get(id).then((r) => {
    setP(r.project)
    setDir(r.dir)
  })
  useEffect(() => {
    load()
  }, [id])
  useEffect(() => api.lora.onTrain((x) => x.pid === id && x.tid && load()), [id])
  useEffect(() => {
    api.lora.resume(id)
  }, [id])
  // проверка лиц: если модели уже скачаны — сама (по кэшу это быстро), иначе по кнопке
  const checkFaces = async (ask: boolean) => {
    try {
      if (ask ? !(await ensureFaceModels(id, setBusy)) : !(await api.lora.faceStatus()).ready) return setBusy('')
      const off = api.lora.onProgress((x) => x.pid === id && x.op === 'faces' && setBusy(`Ищу и сравниваю лица… ${x.done} из ${x.total}`))
      try {
        setFc(await api.lora.faceCheck(id))
      } finally {
        off()
      }
    } catch (e) {
      toast(errText(e), 'error')
    }
    setBusy('')
  }
  useEffect(() => {
    setFc(null)
  }, [id])
  const itemsKey = p ? p.items.map((i) => i.file + (i.excluded ? '-' : '')).join() : ''
  useEffect(() => {
    if (p?.kind === 'character' && itemsKey) checkFaces(false)
  }, [itemsKey])
  // для тестового режима (VA_SHOT): открыть отбор кадров без системного окна выбора файла
  useEffect(() => {
    const on = (e: Event) => setVideos((e as CustomEvent<string[]>).detail)
    window.addEventListener('lora:test-videos', on)
    return () => window.removeEventListener('lora:test-videos', on)
  }, [])
  const apply = (proj: LoraProject) => {
    setP(proj)
    onChanged()
  }
  const issues = useMemo(() => (p ? issuesOf(p.items) : new Map<string, LoraIssue[]>()), [p])
  if (!p) return null
  const stages = stagesFor(p.kind)
  const path = (it: LoraItem) => `${dir}/${it.file}`
  const included = p.items.filter((i) => !i.excluded)
  const problem = p.items.filter((i) => !i.excluded && issues.get(i.id)?.length)
  const small = p.items.filter((i) => !i.excluded && issues.get(i.id)?.includes('small'))
  const nocap = included.filter((i) => !i.caption.trim())
  const faceOf = (it: LoraItem) => fc?.items[it.id]
  // лицо не найдено там, где оно должно быть (этап «Лицо»), несколько лиц, или фото не похоже на остальные
  const faceBad = (it: LoraItem) => {
    const f = faceOf(it)
    return !!f && ((f.faces === 0 && it.stage === 'face') || f.faces > 1 || (f.sim != null && f.sim < FACE_LOW))
  }
  const faceIssues = fc ? included.filter(faceBad).sort((a, z) => (faceOf(a)?.sim ?? -1) - (faceOf(z)?.sim ?? -1)) : []
  const sims = fc ? included.map((i) => faceOf(i)?.sim).filter((v): v is number => v != null) : []
  const shown = tab === 'all' ? p.items : tab === 'issues' ? problem : tab === 'nocap' ? nocap : tab === 'faces' ? faceIssues : p.items.filter((i) => i.stage === tab)
  const addStage: LoraStage = tab === 'all' || tab === 'issues' || tab === 'nocap' || tab === 'faces' ? (stages.some((s) => s.id === 'other') ? 'other' : stages[0].id) : tab

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label)
    try {
      await fn()
    } catch (e) {
      toast(errText(e), 'error')
    }
    setBusy('')
    await load()
    onChanged()
  }
  const addPaths = (paths: string[]) => {
    const imgs = paths.filter((x) => IMG.test(x))
    const vids = paths.filter((x) => VID.test(x))
    if (imgs.length) run('Добавляю фото…', async () => {
      const r = await api.lora.addFiles(id, imgs, addStage)
      toast(`Добавлено фото: ${r.added}${r.skipped.length ? `, пропущено: ${r.skipped.length}` : ''}`, 'ok')
    })
    if (vids.length) setVideos(vids)
  }
  const ids = (list: LoraItem[]) => list.map((i) => i.id)
  const act = async (fn: Promise<LoraProject>) => {
    try {
      apply(await fn)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  return (
    <div className={`lora-ws ${drag ? 'drag' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDrag(true)
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDrag(false)}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setDrag(false)
        addPaths([...e.dataTransfer.files].map((f) => api.attach.pathFor(f)).filter(Boolean))
      }}>
      <div className="lora-head">
        <input className="lora-name" value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })}
          onBlur={() => act(api.lora.update(id, { name: p.name }))} />
        <span className="lora-tag">{KINDS.find((k) => k.id === p.kind)?.name}</span>
        {p.consent && <span className="lora-tag ok" title={p.consent.text}><ShieldCheck size={12} />согласие</span>}
        <label className="lora-inline">Триггер
          <input className="input mono" style={{ width: 150 }} value={p.trigger} onChange={(e) => setP({ ...p, trigger: e.target.value.replace(/\s+/g, '') })}
            onBlur={() => act(api.lora.update(id, { trigger: p.trigger }))} />
        </label>
        <span style={{ flex: 1 }} />
        <button className="btn primary" onClick={() => setTraining(true)}><GraduationCap size={15} />Обучить</button>
        <button className="icon-btn" title="Открыть папку проекта" onClick={() => api.lora.open(id)}><FolderOpen size={17} /></button>
        <button className="icon-btn" title="Удалить проект" onClick={async () => {
          if (!confirm(`Удалить проект «${p.name}» вместе со всеми его фото? Исходные файлы на диске не затрагиваются.`)) return
          await api.lora.remove(id)
          onDeleted()
        }}><Trash2 size={17} /></button>
      </div>

      <div className="lora-stages">
        {stages.filter((s) => s.target > 0).map((s) => {
          const n = included.filter((i) => i.stage === s.id).length
          return (
            <button key={s.id} className={`lora-stage ${tab === s.id ? 'on' : ''} ${n >= s.target ? 'full' : ''}`} onClick={() => setTab(s.id)} title={s.hint}>
              <span className="row"><b>{s.name}</b><span>{n} / {s.target}</span></span>
              <span className="lora-bar"><span style={{ width: `${Math.min(100, (n / s.target) * 100)}%` }} /></span>
              <span className="hint">{n >= s.target ? 'Достаточно' : s.hint}</span>
            </button>
          )
        })}
      </div>

      <div className="lora-tools">
        <div className="chips-row">
          <button className={`filter ${tab === 'all' ? 'on' : ''}`} onClick={() => setTab('all')}>Все {p.items.length}</button>
          {stages.map((s) => {
            const n = p.items.filter((i) => i.stage === s.id).length
            return (s.target > 0 || n > 0) && <button key={s.id} className={`filter ${tab === s.id ? 'on' : ''}`} onClick={() => setTab(s.id)}>{s.name} {n}</button>
          })}
          {problem.length > 0 && <button className={`filter warn ${tab === 'issues' ? 'on' : ''}`} onClick={() => setTab('issues')}><AlertTriangle size={12} />С проблемами {problem.length}</button>}
          {included.length > 0 && nocap.length > 0 && <button className={`filter ${tab === 'nocap' ? 'on' : ''}`} onClick={() => setTab('nocap')}>Без подписи {nocap.length}</button>}
          {faceIssues.length > 0 && <button className={`filter warn ${tab === 'faces' ? 'on' : ''}`} onClick={() => setTab('faces')}><ScanFace size={12} />Лица: проверить {faceIssues.length}</button>}
        </div>
        <div className="lora-actions">
          <button className="btn" onClick={async () => addPaths(await api.lora.pick('images'))}><ImagePlus size={15} />Фото</button>
          <button className="btn" onClick={async () => {
            const [d] = await api.lora.pick('folder')
            if (d) run('Импортирую папку…', async () => {
              const r = await api.lora.importFolder(id, d)
              toast(`Импортировано фото: ${r.added}${r.notes ? ', заметки добавлены' : ''}${r.videos.length ? `. Видео: ${r.videos.length} — отберите из них кадры` : ''}`, 'ok')
              if (r.videos.length) setVideos(r.videos)
            })
          }}><FolderInput size={15} />Импорт папки</button>
          <button className="btn" onClick={async () => {
            const v = await api.lora.pick('videos')
            if (v.length) setVideos(v)
          }}><Film size={15} />Кадры из видео</button>
          {small.length > 0 && <button className="btn" title="Увеличить фото меньше 768 px на RunPod" onClick={() => setUpIds(ids(small))}><ArrowUpFromLine size={15} />Увеличить мелкие ({small.length})</button>}
          {included.length > 0 && <button className="btn" title="Подписи для обучения — модель Venice со зрением" onClick={() => setCapIds(ids(nocap.length ? nocap : included))}>
            <MessageSquareText size={15} />{nocap.length ? `Подписать (${nocap.length})` : 'Подписи заново'}</button>}
          {p.kind === 'character' && included.length > 1 && <button className="btn" title="Найти лицо на каждом фото и сравнить с остальными — бесплатно, на этом компьютере"
            disabled={!!busy} onClick={() => checkFaces(true)}><ScanFace size={15} />{fc ? 'Лица заново' : 'Проверить лица'}</button>}
          <button className={`btn ${selecting ? 'primary' : ''}`} onClick={() => {
            setSelecting(!selecting)
            setSel([])
          }}><CheckSquare size={15} />{selecting ? 'Готово' : 'Выбрать'}</button>
        </div>
      </div>

      <TrainRuns p={p} onChanged={load} />
      {busy && <div className="opt-hint" style={{ margin: '6px 0' }}>{busy}</div>}
      {fc && p.kind === 'character' && sims.length > 0 && (tab === 'all' || tab === 'faces') && (
        <div className="opt-hint" style={{ margin: '6px 0' }}>
          Лицо найдено на {included.filter((i) => (faceOf(i)?.faces ?? 0) > 0).length} из {included.length} фото · среднее сходство с остальными фото{' '}
          <b>{(sims.reduce((a, b) => a + b, 0) / sims.length).toFixed(2)}</b>
          {faceIssues.length > 0
            ? <> · проверить: {faceIssues.length} (нет лица на этапе «Лицо», несколько лиц или сходство ниже {FACE_LOW} — другой человек, сильный фильтр, маска или лицо слишком мелкое)</>
            : ' · все фото похожи друг на друга'}
        </div>
      )}
      {tab !== 'all' && tab !== 'issues' && tab !== 'nocap' && tab !== 'faces' && <div className="opt-hint" style={{ margin: '6px 0 10px' }}>{stages.find((s) => s.id === tab)?.hint}</div>}

      {!p.items.length ? (
        <div className="lora-drop">
          <ImagePlus size={28} />
          <b>Перетащите сюда фото или видео</b>
          <span>Или «Импорт папки» — подпапки с названиями face, body, tattoo и т. п. сами разложатся по этапам. Из видео программа отберёт самые резкие кадры.</span>
        </div>
      ) : (
        <div className="lora-grid">
          {shown.map((it) => {
            const iss = issues.get(it.id) || []
            return (
              <button key={it.id} className={`lora-item ${it.excluded ? 'off' : ''} ${sel.includes(it.id) ? 'sel' : ''}`}
                onClick={() => (selecting ? setSel((x) => (x.includes(it.id) ? x.filter((y) => y !== it.id) : [...x, it.id])) : setOpen(it.id))}>
                <img src={fileUrl(path(it))} loading="lazy" draggable={false} />
                {iss.length > 0 && !it.excluded && <span className="lora-warn" title={iss.map((x) => ISSUE_TEXT[x]).join('\n')}><AlertTriangle size={12} />{iss.length}</span>}
                {it.excluded && <span className="lora-off"><EyeOff size={12} />исключено</span>}
                {it.upscaled && <span className="lora-up" title={`Увеличено (${UPSCALER[it.upscaled.mode]}) с ${it.upscaled.w}×${it.upscaled.h}`}><ArrowUpFromLine size={11} /></span>}
                {(() => {
                  const f = faceOf(it)
                  if (!f || p.kind !== 'character') return null
                  if (f.faces === 0) return it.stage === 'face' ? <span className="lora-face bad" title="Лицо не найдено">нет лица</span> : null
                  return <span className={`lora-face ${f.sim != null && f.sim < FACE_LOW ? 'bad' : f.sim != null ? simClass(f.sim) : ''}`}
                    title={`${f.faces > 1 ? `Лиц на фото: ${f.faces} — для обучения лучше одно. ` : ''}${f.sim != null ? `Сходство с остальными фото набора: ${f.sim.toFixed(2)}` : ''}`}>
                    {f.faces > 1 && <>лиц: {f.faces} · </>}{f.sim != null ? f.sim.toFixed(2) : ''}</span>
                })()}
                <span className="lora-meta">{stages.find((s) => s.id === it.stage)?.name} · {SOURCE[it.source]}</span>
                {selecting && <span className={`g-check ${sel.includes(it.id) ? 'on' : ''}`}>{sel.includes(it.id) && <Check size={14} />}</span>}
              </button>
            )
          })}
        </div>
      )}

      <details className="lora-notes" open={!!p.notes}>
        <summary>Заметки к набору</summary>
        <textarea className="input" rows={5} placeholder="Особенности персонажа: актуальный цвет волос, татуировки, что важно сохранить. Пригодится на этапе подписей."
          value={p.notes} onChange={(e) => setP({ ...p, notes: e.target.value })} onBlur={() => act(api.lora.update(id, { notes: p.notes }))} />
      </details>

      <AnimatePresence>
        {selecting && sel.length > 0 && (
          <motion.div className="sel-bar" initial={{ y: 40, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 40, opacity: 0 }}>
            <b>Выбрано: {sel.length}</b>
            <select className="input" value="" onChange={(e) => e.target.value && act(api.lora.items(id, sel, { stage: e.target.value as LoraStage }))}>
              <option value="">Перенести в этап…</option>
              {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <button className="btn" onClick={() => setUpIds(sel)}><ArrowUpFromLine size={15} />Увеличить</button>
            <button className="btn" onClick={() => setCapIds(sel)}><MessageSquareText size={15} />Подписать</button>
            <button className="btn" onClick={() => act(api.lora.items(id, sel, { excluded: true }))}><EyeOff size={15} />Исключить</button>
            <button className="btn" onClick={() => act(api.lora.items(id, sel, { excluded: false }))}><Eye size={15} />Вернуть</button>
            <button className="btn ghost danger" onClick={async () => {
              if (!confirm(`Удалить из проекта фото: ${sel.length}?`)) return
              await act(api.lora.removeItems(id, sel))
              setSel([])
            }}><Trash2 size={15} />Удалить</button>
            <button className="btn ghost" onClick={() => setSel(ids(shown))}>Все на экране</button>
            <button className="icon-btn sm" onClick={() => setSel([])}><X size={14} /></button>
          </motion.div>
        )}
      </AnimatePresence>

      {open && <ItemViewer p={p} dir={dir} onRecaption={(it) => api.lora.caption(id, [it]).then((r) => (r.failed ? toast(r.error || 'Не получилось', 'error') : load()))} onRevert={(it) => act(api.lora.revert(id, it))} id={open} list={shown} issues={issues} stages={stages} onOpen={setOpen} onClose={() => setOpen(null)}
        onChange={(ids_, patch) => act(api.lora.items(id, ids_, patch))}
        onRemove={async (it) => {
          const i = shown.findIndex((x) => x.id === it)
          await act(api.lora.removeItems(id, [it]))
          setOpen(shown[i + 1]?.id || shown[i - 1]?.id || null)
        }} />}
      {training && <TrainDialog p={p} onClose={() => {
        setTraining(false)
        load()
      }} onCaption={() => {
        setTraining(false)
        setCapIds(ids(nocap))
      }} />}
      {capIds && <CaptionDialog p={p} ids={capIds} onClose={() => {
        setCapIds(null)
        setSel([])
        load()
        onChanged()
      }} />}
      {upIds && <UpscaleDialog pid={id} ids={upIds} onClose={() => {
        setUpIds(null)
        setSel([])
        load()
        onChanged()
      }} />}
      {videos.length > 0 && <LoraFrames projectId={id} videos={videos} stages={stages} stage={addStage} onDone={() => {
        setVideos([])
        load()
        onChanged()
      }} />}
    </div>
  )
}

function ItemViewer({ p, dir, id, list, issues, stages, onOpen, onClose, onChange, onRemove, onRevert, onRecaption }: {
  onRevert(id: string): void
  onRecaption(id: string): Promise<unknown>
  p: LoraProject; dir: string; id: string; list: LoraItem[]; issues: Map<string, LoraIssue[]>; stages: ReturnType<typeof stagesFor>
  onOpen(id: string): void; onClose(): void; onChange(ids: string[], patch: Partial<LoraItem>): void; onRemove(id: string): void
}) {
  const it = p.items.find((x) => x.id === id)
  const i = list.findIndex((x) => x.id === id)
  const [caption, setCaption] = useState(it?.caption || '')
  const [showOrig, setShowOrig] = useState(false)
  const [capBusy, setCapBusy] = useState(false)
  useEffect(() => setCaption(it?.caption || ''), [id, it?.caption])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'TEXTAREA') return
      if (e.key === 'ArrowRight' && list[i + 1]) onOpen(list[i + 1].id)
      if (e.key === 'ArrowLeft' && list[i - 1]) onOpen(list[i - 1].id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [i, list])
  if (!it) return null
  const iss = issues.get(it.id) || []
  return (
    <Modal open onClose={onClose} width={1100} title={`${i + 1} из ${list.length}`}>
      <div className="lora-viewer">
        <div className="lora-viewer-img">
          <img src={fileUrl(`${dir}/${showOrig && it.upscaled ? it.upscaled.orig : it.file}`)} />
          {it.upscaled && <span className="lora-ba">{showOrig ? `Было: ${it.upscaled.w}×${it.upscaled.h}` : `Стало: ${it.w}×${it.h}`}</span>}
          {list[i - 1] && <button className="lora-nav l" onClick={() => onOpen(list[i - 1].id)}><ChevronLeft size={22} /></button>}
          {list[i + 1] && <button className="lora-nav r" onClick={() => onOpen(list[i + 1].id)}><ChevronRight size={22} /></button>}
        </div>
        <div className="lora-viewer-side">
          <div className="lora-facts">
            <span>{it.w}×{it.h}{Math.min(it.w, it.h) < MIN_SIDE ? ' — мелкое' : ''}</span>
            <span>резкость {it.sharp}</span>
            <span>{SOURCE[it.source]}</span>
          </div>
          {it.origin && <div className="sub" style={{ wordBreak: 'break-all' }}>{it.origin}</div>}
          {it.upscaled && (
            <div className="lora-upbox">
              <b><ArrowUpFromLine size={13} />Увеличено ({UPSCALER[it.upscaled.mode]}) с {it.upscaled.w}×{it.upscaled.h}</b>
              <div className="row">
                <button className="btn" onMouseDown={() => setShowOrig(true)} onMouseUp={() => setShowOrig(false)} onMouseLeave={() => setShowOrig(false)}>
                  <Eye size={14} />Держите — исходник</button>
                <button className="btn ghost" onClick={() => onRevert(it.id)}><RotateCcw size={14} />Вернуть исходник</button>
              </div>
              <span className="sub">Сравните лицо: если черты изменились, верните исходник или попробуйте «Быстро».</span>
            </div>
          )}
          {iss.map((x) => <div key={x} className="opt-warn">{ISSUE_TEXT[x]}</div>)}
          <div className="field"><label>Этап</label>
            <select className="input" value={it.stage} onChange={(e) => onChange([it.id], { stage: e.target.value as LoraStage })}>
              {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select></div>
          <div className="field"><label className="row" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>Подпись для обучения
            <button className="btn ghost sm" disabled={capBusy} onClick={async () => {
              setCapBusy(true)
              await onRecaption(it.id)
              setCapBusy(false)
            }}>{capBusy ? <Loader2 size={13} className="spin" /> : <MessageSquareText size={13} />}{it.caption ? 'Заново' : 'Подписать'}</button></label>
            <textarea className="input" rows={7} placeholder="Что на фото, кроме самой внешности: одежда, поза, место, свет. Начинается со слова-триггера. Можно написать вручную или нажать «Подписать»."
              value={caption} onChange={(e) => setCaption(e.target.value)} onBlur={() => caption !== it.caption && onChange([it.id], { caption })} /></div>
          <div className="lora-viewer-actions">
            <button className="btn" onClick={() => onChange([it.id], { excluded: !it.excluded })}>{it.excluded ? <><Eye size={15} />Вернуть в обучение</> : <><EyeOff size={15} />Исключить</>}</button>
            <button className="btn ghost danger" onClick={() => onRemove(it.id)}><Trash2 size={15} />Удалить</button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function UpscaleDialog({ pid, ids, onClose }: { pid: string; ids: string[]; onClose(): void }) {
  const [mode, setMode] = useState<'max' | 'fast'>('max')
  const [prog, setProg] = useState<{ done: number; total: number; failed: number } | null>(null)
  const [result, setResult] = useState<string>('')
  useEffect(() => api.lora.onProgress((p) => p.pid === pid && p.op === 'upscale' && setProg(p)), [pid])
  const m = UPSCALE_MODES.find((x) => x.id === mode)!
  const running = !!prog && !result
  const minutes = Math.max(1, Math.round((ids.length * m.sec) / 3 / 60 + (mode === 'max' ? 2 : 1)))
  return (
    <Modal open onClose={() => (running ? api.lora.upscaleStop() : onClose())} width={640} icon={<ArrowUpFromLine size={18} />}
      title={`Увеличить фото: ${ids.length}`}
      footer={result ? <button className="btn primary" onClick={onClose}><Check size={14} />Готово</button> : running ? (
        <button className="btn" onClick={() => api.lora.upscaleStop()}><X size={14} />Остановить</button>
      ) : <>
        <button className="btn ghost" onClick={onClose}>Отмена</button>
        <button className="btn primary" onClick={async () => {
          setProg({ done: 0, total: ids.length, failed: 0 })
          try {
            const r = await api.lora.upscale(pid, ids, mode)
            setResult(r.stopped ? `Остановлено. Увеличено: ${r.done}.` : `Увеличено: ${r.done}${r.failed ? `, не получилось: ${r.failed} — ${r.error}` : ''}.`)
          } catch (e) {
            setResult(errText(e))
          }
        }}><ArrowUpFromLine size={14} />Увеличить</button>
      </>}>
      <div className="lora-form">
        {!prog && UPSCALE_MODES.map((x) => (
          <button key={x.id} className={`lora-kind ${mode === x.id ? 'on' : ''}`} onClick={() => setMode(x.id)}><b>{x.name}</b><span>{x.note}</span></button>
        ))}
        {!prog && (
          <div className="opt-hint">
            Короткая сторона станет 1344 px. Исходники остаются — в просмотре фото их можно сравнить и вернуть.
            Примерно {minutes} мин и ${(ids.length * m.usd).toFixed(2)} на RunPod{mode === 'max' ? ' (включая запуск видеокарты)' : ''}.
          </div>
        )}
        {prog && (
          <div className="lora-scan" style={{ padding: '24px 0' }}>
            {!result && <Loader2 size={22} className="spin" />}
            <div>{result || `Увеличиваю на RunPod… ${prog.done} из ${prog.total}${prog.failed ? ` (ошибок: ${prog.failed})` : ''}`}</div>
            <div className="lora-bar"><span style={{ width: `${(prog.done / prog.total) * 100}%` }} /></div>
            {!result && prog.done === 0 && <span className="sub">Первое фото дольше: RunPod включает видеокарту и загружает модель.</span>}
          </div>
        )}
      </div>
    </Modal>
  )
}

function CaptionDialog({ p, ids, onClose }: { p: LoraProject; ids: string[]; onClose(): void }) {
  const [prog, setProg] = useState<{ done: number; total: number; failed: number } | null>(null)
  const [result, setResult] = useState('')
  useEffect(() => api.lora.onProgress((x) => x.pid === p.id && x.op === 'caption' && setProg(x)), [p.id])
  const running = !!prog && !result
  const filled = p.items.filter((i) => ids.includes(i.id) && i.caption.trim()).length
  return (
    <Modal open onClose={() => (running ? api.lora.captionStop() : onClose())} width={600} icon={<MessageSquareText size={18} />}
      title={`Подписи для обучения: ${ids.length} фото`}
      footer={result ? <button className="btn primary" onClick={onClose}><Check size={14} />Готово</button> : running ? (
        <button className="btn" onClick={() => api.lora.captionStop()}><X size={14} />Остановить</button>
      ) : <>
        <button className="btn ghost" onClick={onClose}>Отмена</button>
        <button className="btn primary" onClick={async () => {
          setProg({ done: 0, total: ids.length, failed: 0 })
          try {
            const r = await api.lora.caption(p.id, ids)
            setResult((r.stopped ? `Остановлено. Подписано: ${r.done}.` : `Подписано: ${r.done}${r.failed ? `, не получилось: ${r.failed} — ${r.error}` : ''}.`)
              + ` Модель ${r.model}, ~$${r.cost.toFixed(3)}. Проверьте несколько подписей в просмотре фото.`)
          } catch (e) {
            setResult(errText(e))
          }
        }}><MessageSquareText size={14} />Подписать</button>
      </>}>
      <div className="lora-form">
        {!prog && (
          <div className="opt-hint">
            Модель Venice со зрением опишет каждое фото по-английски и начнёт подпись со слова <b className="mono">{p.trigger}</b>.
            {p.kind === 'character'
              ? ' В подписи попадёт то, что меняется от фото к фото: одежда, причёска, поза, выражение, место, свет. Черты лица, цвет глаз, телосложение не описываются — их LoRA выучит из слова-триггера.'
              : ' В подписи попадёт всё, кроме того, что LoRA должна выучить из слова-триггера.'}
            {p.notes.trim() && ' Заметки к набору модель учтёт как контекст.'}
            {filled > 0 && <><br /><br />У {filled} из этих фото подпись уже есть — она будет заменена.</>}
          </div>
        )}
        {prog && (
          <div className="lora-scan" style={{ padding: '24px 0' }}>
            {!result && <Loader2 size={22} className="spin" />}
            <div>{result || `Подписываю… ${prog.done} из ${prog.total}${prog.failed ? ` (ошибок: ${prog.failed})` : ''}`}</div>
            <div className="lora-bar"><span style={{ width: `${(prog.done / prog.total) * 100}%` }} /></div>
          </div>
        )}
      </div>
    </Modal>
  )
}
