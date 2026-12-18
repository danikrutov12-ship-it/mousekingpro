// Вкладка «ComfyUI» в галерее: ход загрузки с диска лаборатории и кнопка очистки этого диска.
import { AlertCircle, FlaskConical, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ComfySync } from '@shared/types'
import { toast } from '../lib/actions'
import { api } from '../lib/api'
import { humanSize } from '../lib/format'
import { set } from '../lib/store'
import { Modal } from './Modal'

const errText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** Строка над сеткой: что сейчас скачивается, или почему не получается. */
export function ComfyStatus({ empty }: { empty: boolean }) {
  const [st, setSt] = useState<(ComfySync & { ready: boolean }) | null>(null)
  const [checking, setChecking] = useState(false)
  useEffect(() => {
    api.comfy.state().then(setSt)
    return api.comfy.onSync((s) => setSt((p) => ({ ready: p?.ready ?? true, ...s })))
  }, [])
  if (!st) return null
  if (!st.ready) {
    return (
      <div className="empty-state"><div className="big"><FlaskConical size={30} /></div><h3>Нет доступа к диску лаборатории</h3>
        <p>Чтобы фото из ComfyUI появлялись здесь сами, добавьте ключ RunPod и S3-ключ: Настройки → RunPod.</p>
        <button className="btn" onClick={() => set({ settingsOpen: true })}>Открыть настройки</button></div>
    )
  }
  const check = async () => {
    setChecking(true)
    try {
      const n = await api.comfy.sync()
      if (!n) toast('Новых файлов нет', 'ok')
    } catch (e) {
      toast(errText(e), 'error')
    }
    setChecking(false)
  }
  return (
    <>
      <div className={`comfy-status ${st.error && !st.busy ? 'err' : ''}`}>
        {st.busy ? <><Loader2 size={14} className="spin" />Загружаю с диска лаборатории: {st.done} из {st.total}</>
          : st.error ? <><AlertCircle size={14} />{st.error}</> : 'Новые фото и видео появляются здесь сами.'}
        {!st.busy && <button className="meta-btn" disabled={checking} onClick={check}>{checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}Проверить сейчас</button>}
      </div>
      {empty && !st.busy && (
        <div className="empty-state"><div className="big"><FlaskConical size={30} /></div><h3>Здесь будут фото и видео из ComfyUI</h3>
          <p>Запустите генерацию в лаборатории — готовое появится примерно через полминуты.<br />Картинка должна сохраняться узлом Save Image: предпросмотр (Preview) на диск не попадает.</p></div>
      )}
    </>
  )
}

type Info = Awaited<ReturnType<typeof api.comfy.cleanInfo>>
const files = (n: number) => `${n.toLocaleString('ru-RU')} ${n % 10 === 1 && n % 100 !== 11 ? 'файл' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'файла' : 'файлов'}`

/** «Очистить диск Комфи»: удаляет готовые фото и видео с диска RunPod; модели, LoRA и воркфлоу не трогает. */
export function CleanButton({ onDone }: { onDone?(): void }) {
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<Info | null>(null)
  const [other, setOther] = useState(false)
  const [busy, setBusy] = useState(false)
  const show = async () => {
    setOpen(true)
    setInfo(null)
    setOther(false)
    try {
      setInfo(await api.comfy.cleanInfo())
    } catch (e) {
      toast(errText(e), 'error')
      setOpen(false)
    }
  }
  const go = async () => {
    setBusy(true)
    try {
      const r = await api.comfy.clean(other)
      toast(`Удалено с диска RunPod: ${files(r.count)}, ${humanSize(r.size)}${r.failed ? `. Не удалось: ${r.failed}` : ''}`, r.failed ? 'error' : 'ok')
      setOpen(false)
      onDone?.()
    } catch (e) {
      toast(errText(e), 'error')
    }
    setBusy(false)
  }
  const count = info ? info.saved.count + (other ? info.other.count : 0) : 0
  const size = info ? info.saved.size + (other ? info.other.size : 0) : 0
  const close = () => !busy && setOpen(false)
  return (
    <>
      <button className="btn" title="Удалить готовые фото и видео с диска RunPod" onClick={show}><Trash2 size={15} />Очистить диск Комфи</button>
      <Modal open={open} onClose={close} title="Очистить диск Комфи" width={500} footer={info && (info.saved.count + info.other.count > 0) ? <>
        <button className="btn ghost" disabled={busy} onClick={close}>Отмена</button>
        <button className="btn danger" disabled={busy || !count} onClick={go}>{busy ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}{count ? `Удалить ${files(count)} · ${humanSize(size)}` : 'Удалять нечего'}</button>
      </> : undefined}>
        <div className="modal-body">
          {!info ? <div className="comfy-status" style={{ margin: 0 }}><Loader2 size={14} className="spin" />Забираю новое и считаю файлы…</div>
            : !info.saved.count && !info.other.count ? <p>На диске нет готовых фото и видео — очищать нечего.</p> : <>
              <p style={{ margin: 0 }}>{info.saved.count ? <>С диска RunPod удалятся <b>{files(info.saved.count)}</b> ({humanSize(info.saved.size)}), которые уже есть в галерее. На компьютере они останутся.</>
                : 'Среди файлов на диске нет сохранённых в галерее.'}</p>
              {info.other.count > 0 && (
                <label className="clean-opt"><input type="checkbox" checked={other} onChange={(e) => setOther(e.target.checked)} />
                  <div>Удалить и те, которых нет в галерее: {files(info.other.count)}, {humanSize(info.other.size)}<br />
                    <span>{info.other.folders.length ? `Папки: ${info.other.folders.join(', ')}. ` : ''}Вернуть их будет нельзя.</span></div></label>
              )}
              <p className="sub" style={{ marginBottom: 0 }}>Модели, LoRA и воркфлоу не затрагиваются. Место освободится, но цена диска не изменится: RunPod берёт плату за его размер.</p>
            </>}
        </div>
      </Modal>
    </>
  )
}
