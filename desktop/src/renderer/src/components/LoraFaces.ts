// Проверка лиц в наборе LoRA: модели распознавания (скачиваются один раз) и цвет числа сходства.
import { LIKENESS } from '@shared/lora'
import { api } from '../lib/api'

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
