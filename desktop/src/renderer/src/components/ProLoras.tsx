// «Картинка Pro»: свои LoRA — выбор из списка файлов на диске RunPod (models/loras), загрузка с компьютера.
// Подходит ли LoRA к выбранной модели, программа знает по самому файлу (main/loras.ts). Без S3-ключа — ввод имени вручную.
import { Loader2, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { LORA_ARCH, loraFits, type LoraFile, type ProModel } from '@shared/runpod'
import { saveSettings, toast } from '../lib/actions'
import { api } from '../lib/api'
import { get, set } from '../lib/store'

type Opts = NonNullable<import('@shared/types').Settings['pro_opts']>
type Lora = { name: string; weight: number }

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} ГБ` : `${Math.round(n / 1e6)} МБ`)
const errText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

// список общий для всех открытых панелей и переживает переключение моделей
let shared: { files: LoraFile[]; need?: 's3' } | null = null

export function ProLoras({ m, opts }: { m: ProModel; opts: Opts }) {
  const [list, setList] = useState(shared)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const loras: Lora[] = opts.loras || []
  const max = m.maxLoras ?? 3
  const upd = (next: Lora[]) => saveSettings({ pro_opts: { ...opts, loras: next } })

  const load = async (force = false) => {
    setBusy('Читаю список LoRA на диске RunPod…')
    setError('')
    try {
      shared = await api.runpod.loras(force)
      setList(shared)
    } catch (e) {
      setError(errText(e))
    }
    setBusy('')
  }
  useEffect(() => {
    if (!shared) load()
  }, [])

  const upload = async () => {
    const off = api.runpod.onLoraProgress((p) => setBusy(`Загружаю ${p.name}… ${Math.round((p.done / p.total) * 100)}%`))
    try {
      const r = await api.runpod.loraUpload()
      if (r.length) {
        toast(`Загружено на диск RunPod: ${r.map((x) => `${x.name}${x.arch ? ` (${LORA_ARCH[x.arch as keyof typeof LORA_ARCH]?.name})` : ''}`).join(', ')}`, 'ok')
        await load(true)
        // одну загруженную — сразу в свободный слот
        if (r.length === 1 && loras.length < max && !loras.some((l) => l.name === r[0].name)) upd([...loras.filter((l) => l.name), { name: r[0].name, weight: 0.8 }])
      }
    } catch (e) {
      toast(errText(e), 'error')
    } finally {
      off()
      setBusy('')
    }
  }

  const removeFile = async (name: string) => {
    if (!confirm(`Удалить файл ${name} с диска RunPod? Вернуть его можно будет только повторной загрузкой.`)) return
    setBusy(`Удаляю ${name}…`)
    try {
      await api.runpod.loraRemove(name)
      upd(loras.filter((l) => l.name !== name))
      await load(true)
    } catch (e) {
      toast(errText(e), 'error')
    }
    setBusy('')
  }

  const addTrigger = (trigger: string) => {
    const draft = get().draft
    if (new RegExp(`\\b${trigger}\\b`, 'i').test(draft)) return
    set({ draft: draft.trim() ? `${trigger}, ${draft.trim()}` : `${trigger}, ` })
  }

  const files = list?.files || []
  const manual = !list || !!list.need || !!error
  const fileOf = (name: string) => files.find((f) => f.name === name)
  const groups: [string, LoraFile[]][] = [
    [`Подходят к ${m.name}`, files.filter((f) => loraFits(f, m) === true)],
    ['Модель не определена', files.filter((f) => loraFits(f, m) === null)],
    ['Для других моделей', files.filter((f) => loraFits(f, m) === false)],
  ]
  const label = (f: LoraFile) => `${f.name} · ${f.arch ? LORA_ARCH[f.arch].name : '?'} · ${mb(f.size)}${f.trigger ? ` · триггер ${f.trigger}` : ''}`

  return (
    <div className="pro-loras">
      {loras.slice(0, Math.max(max, loras.length)).map((l, i) => {
        const f = fileOf(l.name)
        const fits = f ? loraFits(f, m) : null
        const setRow = (patch: Partial<Lora>) => upd(loras.map((x, j) => (j === i ? { ...x, ...patch } : x)))
        return (
          <div key={i} className="pro-lora-block">
            <div className="pro-lora">
              {manual ? (
                <input className="input mono" placeholder="имя_файла.safetensors" value={l.name} onChange={(e) => setRow({ name: e.target.value.trim() })} />
              ) : (
                <select className="input mono" value={l.name} onChange={(e) => {
                  setRow({ name: e.target.value })
                  const t = fileOf(e.target.value)?.trigger
                  if (t) addTrigger(t)
                }}>
                  <option value="">— выберите LoRA —</option>
                  {l.name && !f && <option value={l.name}>{l.name} (нет на диске)</option>}
                  {groups.map(([title, g]) => g.length > 0 && (
                    <optgroup key={title} label={title}>{g.map((x) => <option key={x.name} value={x.name}>{label(x)}</option>)}</optgroup>
                  ))}
                </select>
              )}
              <input type="range" className="range" min={0} max={1.5} step={0.05} value={l.weight} onChange={(e) => setRow({ weight: Number(e.target.value) })} />
              <em>{l.weight.toFixed(2)}</em>
              <button className="icon-btn sm" title="Убрать из генерации (файл останется на диске)" onClick={() => upd(loras.filter((_, j) => j !== i))}><X size={12} /></button>
            </div>
            {i >= max && <div className="opt-warn">{m.name} берёт только {max} LoRA — эта не подключится.</div>}
            {f && fits === false && <div className="opt-warn">Эта LoRA для {LORA_ARCH[f.arch!].name} — к {m.name} не подойдёт (не подействует или испортит картинку).</div>}
            {f && !manual && (
              <div className="pro-lora-info">
                {f.trigger && <>Слово-триггер: <code>{f.trigger}</code> <button className="meta-btn" onClick={() => addTrigger(f.trigger!)}>в промпт</button></>}
                {f.project && <span className="sub"> · обучена в программе: «{f.project}»</span>}
                <span style={{ flex: 1 }} />
                <button className="icon-btn sm" title="Удалить файл с диска RunPod" onClick={() => removeFile(f.name)}><Trash2 size={12} /></button>
              </div>
            )}
          </div>
        )
      })}
      <div className="pro-lora-actions">
        {loras.length < max && (
          <button className="meta-btn" style={{ opacity: 1 }} onClick={() => upd([...loras, { name: '', weight: 0.8 }])}>
            <Plus size={13} />LoRA {loras.length ? '' : max < 3 ? `(необязательно, до ${max})` : '(необязательно)'}
          </button>
        )}
        {list && !list.need && (
          <>
            <button className="meta-btn" style={{ opacity: 1 }} disabled={!!busy} title="Загрузить .safetensors с компьютера на диск RunPod (models/loras)" onClick={upload}>
              <Upload size={13} />Загрузить с компьютера</button>
            <button className="icon-btn sm" disabled={!!busy} title="Обновить список с диска RunPod" onClick={() => load(true)}><RefreshCw size={12} /></button>
          </>
        )}
        {busy && <span className="sub"><Loader2 size={12} className="spin" /> {busy}</span>}
      </div>
      {list?.need === 's3' && <div className="sub">Чтобы выбирать LoRA списком и загружать свои, добавьте S3-ключ RunPod: Настройки → RunPod. Пока имя файла вписывается вручную.</div>}
      {error && <div className="opt-warn">Список LoRA не получить: {error}. Имя файла можно вписать вручную.</div>}
      {loras.some((l) => l.name) && manual && <div className="sub">LoRA должна быть сделана для семейства этой модели, иначе не подействует или испортит картинку.</div>}
    </div>
  )
}
