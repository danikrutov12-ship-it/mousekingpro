// «Обучение LoRA»: проекты (персонаж, стиль, сцена, предмет) и их наборы фото. Общее для интерфейса и основного процесса.

export type LoraKind = 'character' | 'style' | 'scene' | 'object'
export type LoraStage = 'face' | 'body' | 'details' | 'variety' | 'other'
export type LoraSource = 'photo' | 'import' | 'video' | 'generated'

export interface LoraItem {
  id: string
  /** имя файла в папке images проекта */
  file: string
  source: LoraSource
  stage: LoraStage
  /** подпись для обучения (заполняется на этапе подписей) */
  caption: string
  /** не брать в обучение, но оставить в проекте */
  excluded?: boolean
  w: number
  h: number
  /** резкость: дисперсия лапласиана на уменьшенной копии (больше — резче) */
  sharp: number
  /** перцептивный хеш (dHash, 16 hex) — для поиска дублей */
  hash: string
  /** откуда взято: исходный путь или «видео @ 12.4 с» */
  origin?: string
  /** фото увеличено: orig — файл исходника (остаётся в папке, можно вернуть) */
  upscaled?: { orig: string; mode: 'max' | 'fast'; w: number; h: number; at: number }
  added: number
}

export interface LoraProject {
  id: string
  name: string
  kind: LoraKind
  /** слово-триггер, которым LoRA вызывается в промпте */
  trigger: string
  notes: string
  /** согласие человека на обучение по его внешности (для персонажа-реального человека) */
  consent?: { at: number; text: string }
  created: number
  updated: number
  items: LoraItem[]
  /** запуски обучения (новые — в конце) */
  trainings?: LoraTraining[]
}

export interface LoraSummary { id: string; name: string; kind: LoraKind; count: number; cover?: string; updated: number }

export const KINDS: { id: LoraKind; name: string; note: string }[] = [
  { id: 'character', name: 'Персонаж', note: 'Конкретная внешность: лицо, волосы, фигура, приметы. Самый требовательный тип — собирается по этапам.' },
  { id: 'style', name: 'Стиль', note: 'Манера изображения: цвет, свет, фактура, обработка. Фото — разные сюжеты в одном стиле.' },
  { id: 'scene', name: 'Сцена', note: 'Место или обстановка: интерьер, локация. Фото — одно место с разных точек и при разном свете.' },
  { id: 'object', name: 'Предмет / одежда', note: 'Вещь, которую нужно воспроизводить точно. Фото — с разных сторон, на разном фоне.' },
]

export interface StageInfo { id: LoraStage; name: string; hint: string; target: number }

/** Этапы набора: для персонажа — цепочка «лицо → тело → приметы → разнообразие». */
export function stagesFor(kind: LoraKind): StageInfo[] {
  if (kind === 'character') {
    return [
      { id: 'face', name: 'Лицо', target: 12, hint: 'Крупные планы: анфас, три четверти слева и справа, профиль, разные выражения. Лицо — не меньше трети кадра, без рук и волос на лице.' },
      { id: 'body', name: 'Тело', target: 12, hint: 'По пояс и в полный рост, разные позы, сидя и стоя. Одежда разная — иначе LoRA запомнит один комплект.' },
      { id: 'details', name: 'Приметы', target: 4, hint: 'Татуировки, родинки, макияж, причёска — крупно и чётко. Подписи к ним важнее, чем к остальным фото.' },
      { id: 'variety', name: 'Разнообразие', target: 8, hint: 'Другие места, свет и время суток. Без этого LoRA запомнит одну комнату вместе с человеком.' },
      { id: 'other', name: 'Без этапа', target: 0, hint: 'Ещё не разложенные фото — перенесите в нужный этап или исключите.' },
    ]
  }
  return [
    { id: 'other', name: 'Набор', target: kind === 'style' ? 25 : 15, hint: 'Разные сюжеты и ракурсы, хорошее качество.' },
    { id: 'variety', name: 'Разнообразие', target: 0, hint: 'Необычные кадры, которые расширяют набор.' },
  ]
}

export const MIN_SIDE = 768
export const SHARP_MIN = 40

/** Разница двух dHash в битах. */
export function hashDistance(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return 64
  let d = 0
  for (let i = 0; i < a.length; i += 2) {
    let x = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16)
    while (x) {
      d += x & 1
      x >>= 1
    }
  }
  return d
}

export type LoraIssue = 'small' | 'blurry' | 'duplicate'
export const ISSUE_TEXT: Record<LoraIssue, string> = {
  small: `Мелкое: меньше ${MIN_SIDE} px по короткой стороне — модель выучит мыло`,
  blurry: 'Размытое или пережатое — для обучения нужна резкость',
  duplicate: 'Почти такое же фото уже есть — дубли перекашивают обучение',
}

/** Проблемы каждого фото набора (дубль — второе и следующие из похожих). */
export function issuesOf(items: LoraItem[]): Map<string, LoraIssue[]> {
  const out = new Map<string, LoraIssue[]>()
  const seen: LoraItem[] = []
  for (const it of items) {
    const list: LoraIssue[] = []
    if (Math.min(it.w, it.h) < MIN_SIDE) list.push('small')
    if (it.sharp < SHARP_MIN) list.push('blurry')
    if (!it.excluded && seen.some((s) => hashDistance(s.hash, it.hash) <= 5)) list.push('duplicate')
    if (!it.excluded) seen.push(it)
    out.set(it.id, list)
  }
  return out
}

/** Этап по пути при импорте папки: 01_face/front → лицо, 02_body → тело, tattoos/makeup → приметы. */
export function stageFromPath(rel: string): LoraStage {
  const p = rel.toLowerCase()
  if (/face|лиц|portrait|портрет|head|голов/.test(p)) return 'face'
  if (/body|тел|full|waist|рост|пояс|pose|поз/.test(p)) return 'body'
  if (/tattoo|тату|makeup|макияж|detail|детал|hair|волос|nail|ногт/.test(p)) return 'details'
  if (/variety|разн|location|локац|outdoor|улиц/.test(p)) return 'variety'
  return 'other'
}

// ---------------------------------------------------------------- подписи

const STAGE_FOCUS: Record<LoraStage, string> = {
  face: 'This is a close-up. Mention the framing (close-up portrait, three-quarter view, profile), head angle, gaze direction and facial expression.',
  body: 'Mention the framing (waist-up, full body, sitting), the pose and what the hands are doing.',
  details: 'This photo shows a distinctive detail of the subject (tattoo, mole, makeup, hairstyle, nails). Name the detail and where it is on the body briefly, e.g. "close-up of TRIGGER\'s left forearm with a small line tattoo".',
  variety: 'Pay extra attention to the location, time of day and lighting.',
  other: 'Mention the framing and the pose.',
}

/** Задание модели со зрением: подпись для обучения LoRA на английском (так их понимают все базовые модели). */
export function captionInstruction(p: Pick<LoraProject, 'kind' | 'trigger' | 'notes'>, stage: LoraStage): string {
  const t = p.trigger
  const notes = p.notes.trim() ? `\nOwner notes about the subject (context only, do not copy):\n${p.notes.trim().slice(0, 1500)}\n` : ''
  const head = 'Write one training caption for this image for LoRA fine-tuning of an image model. Plain English, one paragraph, 25-60 words, no lists, no quotes, no preamble.\n'
  if (p.kind === 'character') {
    return head + `The person in the photo is "${t}". Start the caption with "${t}, a woman" or "${t}, a man" (pick what fits; use girl/boy only for clearly young adults styled that way).
Do NOT describe permanent identity traits — face shape, eye colour, nose, lips, skin tone, body build, natural hair colour: the LoRA must learn those from the trigger word.
DO describe everything that changes between photos: clothing and accessories, hairstyle (only the style, e.g. ponytail, loose, wet), expression, pose, framing and camera angle, background and location, lighting, photo type (selfie, studio shot, phone photo, film still).
${STAGE_FOCUS[stage].replace('TRIGGER', t)}
Describe what is visible factually and neutrally.${notes}`
  }
  const what = p.kind === 'style' ? `the visual style "${t}". Start with "${t} style,". Describe the subject and composition of the image, but NOT the style itself (colours, texture, rendering) — the LoRA must learn the style from the trigger word.`
    : p.kind === 'scene' ? `the place "${t}". Start with "${t},". Describe the camera position, time of day, lighting, weather and any people or temporary objects, but NOT the permanent features of the place.`
      : `the object "${t}". Start with "${t},". Describe how and where it is shown: angle, background, surface, lighting, who holds or wears it — but NOT the object's own shape, colours and details.`
  return head + `This image is a training example for ${what}${notes}`
}

/** Привести ответ модели к одной строке и гарантировать триггер в начале. */
export function cleanCaption(text: string, trigger: string): string {
  let s = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^\s*(caption|подпись)\s*:\s*/i, '').replace(/\s+/g, ' ').trim().replace(/^["'«]+|["'»]+$/g, '').trim()
  if (trigger && !s.toLowerCase().includes(trigger.toLowerCase())) s = `${trigger}, ${s}`
  return s
}

// ---------------------------------------------------------------- обучение (RunPod + AI-Toolkit)

export type LoraBase = 'qwen2512' | 'zimage'
export type TrainPreset = 'max' | 'balanced' | 'fast'
export type TrainCloud = 'SECURE' | 'COMMUNITY'

export interface PresetSpec {
  name: string
  note: string
  /** шаги: на фото, но в пределах [min, max] */
  perImage: number; min: number; max: number
  resolution: number[]
  /** квантовать ли саму модель в fp8 (иначе — bf16, нужна карта побольше) */
  quantize: boolean
  /** видеокарты по порядку предпочтения (id RunPod) */
  gpus: string[]
  /** секунд на шаг на первой карте списка — для оценки; уточняется по факту обучения */
  sec: number
  disk: number
}

export interface BaseSpec {
  id: LoraBase
  name: string
  note: string
  /** id модели «Картинки Pro», к которой подходит LoRA */
  proModel: string
  arch: string
  path: string
  assistant?: string
  /** пробные картинки: каждые N шагов; шагов генерации и CFG */
  sampleEvery: number; sampleSteps: number; guidance: number
  /** сек на одну пробную картинку и минуты на запуск (скачать модель, загрузить, кешировать) */
  sampleSec: number; overheadMin: number
  cacheText: boolean
  /** сжимать ли текстовый энкодер в fp8. Для Qwen — нет: AI-Toolkit переносит его между CPU и GPU при подготовке
   *  подписей, а сжатый (quanto QLinear) с torch 2.13 не переносится — «Couldn't swap QLinear.weight» (проверено) */
  quantizeTe: boolean
  presets: Record<TrainPreset, PresetSpec>
}

const GPU_96_80 = ['NVIDIA RTX PRO 6000 Blackwell Server Edition', 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', 'NVIDIA H100 NVL', 'NVIDIA H100 PCIe', 'NVIDIA H100 80GB HBM3', 'NVIDIA A100 80GB PCIe', 'NVIDIA A100-SXM4-80GB']
const GPU_48 = ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA RTX PRO 5000 Blackwell', 'NVIDIA L40', 'NVIDIA A40', 'NVIDIA RTX A6000']
const GPU_32 = ['NVIDIA RTX PRO 4500 Blackwell', 'NVIDIA RTX PRO 4500 Blackwell Server Edition', 'NVIDIA GeForce RTX 5090']

export const BASES: BaseSpec[] = [
  {
    id: 'qwen2512', name: 'Qwen Image 2512', proModel: 'qwen-image-2512',
    note: 'Самая точная передача лица и деталей. Обучение дольше и дороже.',
    arch: 'qwen_image', path: 'Qwen/Qwen-Image-2512', sampleEvery: 500, sampleSteps: 25, guidance: 4, sampleSec: 30, overheadMin: 18, cacheText: true, quantizeTe: false,
    presets: {
      max: { name: 'Максимум', note: 'Модель в полной точности (bf16) на карте 80–96 ГБ, разрешение до 1280.', perImage: 45, min: 2500, max: 4000,
        resolution: [768, 1024, 1280], quantize: false, gpus: GPU_96_80, sec: 3.2, disk: 160 },
      balanced: { name: 'Сбалансированно', note: 'Модель в fp8 на карте 48 ГБ — качество почти то же, вдвое дешевле.', perImage: 35, min: 2000, max: 3000,
        resolution: [512, 768, 1024], quantize: true, gpus: [...GPU_48, ...GPU_96_80], sec: 3.6, disk: 140 },
      fast: { name: 'Быстро', note: 'Проверить набор: 1500 шагов, fp8.', perImage: 0, min: 1500, max: 1500,
        resolution: [512, 768, 1024], quantize: true, gpus: [...GPU_48, ...GPU_96_80], sec: 3.6, disk: 140 },
    },
  },
  {
    id: 'zimage', name: 'Z-Image Turbo', proModel: 'z-image-turbo',
    note: 'Быстрая генерация (8–9 шагов), обучение в несколько раз дешевле. Учится через адаптер, который сохраняет «турбо».',
    arch: 'zimage', path: 'Tongyi-MAI/Z-Image-Turbo', assistant: 'ostris/zimage_turbo_training_adapter/zimage_turbo_training_adapter_v2.safetensors',
    sampleEvery: 250, sampleSteps: 9, guidance: 1, sampleSec: 6, overheadMin: 9, cacheText: false, quantizeTe: true,
    presets: {
      max: { name: 'Максимум', note: 'Модель в bf16, разрешение до 1280.', perImage: 45, min: 2500, max: 4000,
        resolution: [768, 1024, 1280], quantize: false, gpus: [...GPU_32, ...GPU_48], sec: 2.2, disk: 70 },
      balanced: { name: 'Сбалансированно', note: 'bf16, разрешение до 1024.', perImage: 35, min: 2000, max: 3000,
        resolution: [512, 768, 1024], quantize: false, gpus: [...GPU_32, ...GPU_48], sec: 1.5, disk: 70 },
      fast: { name: 'Быстро', note: 'Проверить набор: 1500 шагов.', perImage: 0, min: 1500, max: 1500,
        resolution: [512, 768, 1024], quantize: false, gpus: [...GPU_32, ...GPU_48], sec: 1.5, disk: 70 },
    },
  },
]
export const baseSpec = (id: LoraBase) => BASES.find((b) => b.id === id)!

export const stepsFor = (p: PresetSpec, images: number) => Math.round(Math.min(p.max, Math.max(p.min, images * p.perImage)) / 250) * 250

/** Проверка лиц в наборе: лиц на фото и сходство с «образом» по остальным фото (null — лица нет). */
export interface LoraFaceCheck {
  items: Record<string, { faces: number; sim: number | null }>
  /** сколько фото с лицом вошло в «образ» */
  ref: number
  at: number
}

/** Сходство пробных картинок обучения с человеком из набора. */
export interface LoraLikeness {
  samples: Record<string, number | null>
  steps: { step: number; avg: number; n: number }[]
  /** шаг с лучшим средним сходством среди сохранений */
  best?: number
}

/** Пороги сходства (ArcFace) для подсказок в интерфейсе. */
export const LIKENESS = { great: 0.6, good: 0.45, weak: 0.3 }
export const likenessLabel = (s: number) =>
  s >= LIKENESS.great ? 'очень похоже' : s >= LIKENESS.good ? 'похоже' : s >= LIKENESS.weak ? 'слабо похоже' : 'не похоже'

export interface TrainSample { file: string; step: number; i: number; slot?: number }

export interface LoraTraining {
  id: string
  base: LoraBase
  preset: TrainPreset
  cloud: TrainCloud
  steps: number
  images: number
  created: number
  /** файл LoRA на диске RunPod (models/loras) — его вписывают в «Картинке Pro» */
  loraName: string
  status: 'starting' | 'running' | 'done' | 'error' | 'stopped'
  podId?: string
  gpu?: string
  pricePerHr?: number
  stage?: string
  step?: number
  loss?: number | null
  sps?: number | null
  error?: string
  started?: number
  finished?: number
  estimate: { minutes: number; usd: number; capMinutes: number }
  prompts: string[]
  samples: TrainSample[]
  ckpts: { step: number; slot: number }[]
  /** скачанная копия LoRA в папке проекта */
  local?: string
  /** какое сохранение сейчас лежит в models/loras (по умолчанию — итоговое) */
  chosenStep?: number
}

/** Пробные промпты: по ним видно, выучилось ли лицо и не прилип ли один фон/одежда. */
export function samplePrompts(p: Pick<LoraProject, 'kind' | 'items'>): string[] {
  if (p.kind !== 'character') {
    const w = p.kind === 'style' ? 'in [trigger] style' : '[trigger]'
    return [`${w}, a quiet street in the morning`, `${w}, a portrait of an old man`, `${w}, a bowl of fruit on a wooden table`, `${w}, a city skyline at night`]
  }
  const caps = p.items.filter((i) => !i.excluded).map((i) => i.caption.toLowerCase())
  const man = caps.filter((c) => /, a (man|boy)\b/.test(c)).length > caps.length / 2
  const who = man ? 'a man' : 'a woman'
  return [
    `[trigger], ${who}, close-up portrait, looking at the camera, soft window light`,
    `[trigger], ${who} walking down a city street at night, full body, wearing a long black coat, neon lights`,
    `[trigger], ${who} sitting in a cozy cafe, smiling, holding a cup of coffee, warm light`,
    `[trigger], ${who}, professional studio photo, black turtleneck, grey background, waist-up`,
  ]
}

/** Оценка: минуты и доллары при цене карты pricePerHr. Предел — оценка ×1.5 + 20 мин (под выключится сам). */
export function estimate(base: LoraBase, preset: TrainPreset, images: number, pricePerHr: number, prompts = 4) {
  const b = baseSpec(base)
  const ps = b.presets[preset]
  const steps = stepsFor(ps, images)
  const sampling = (Math.floor(steps / b.sampleEvery) + 1) * prompts * b.sampleSec
  const minutes = Math.round(b.overheadMin + (steps * ps.sec + sampling) / 60)
  const capMinutes = Math.round(minutes * 1.5 + 20)
  return { steps, minutes, capMinutes, usd: Math.round((minutes / 60) * pricePerHr * 100) / 100 }
}
