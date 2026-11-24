// «Набор для LoRA»: проекты (персонаж, стиль, сцена, предмет) и их наборы фото — подготовка к обучению (например, на Civitai). Общее для интерфейса и основного процесса.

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

// ---------------------------------------------------------------- проверка лиц

/** Проверка лиц в наборе: лиц на фото и сходство с «образом» по остальным фото (null — лица нет). */
export interface LoraFaceCheck {
  items: Record<string, { faces: number; sim: number | null }>
  /** сколько фото с лицом вошло в «образ» */
  ref: number
  at: number
}

/** Пороги сходства (ArcFace) для подсказок в интерфейсе. */
export const LIKENESS = { great: 0.6, good: 0.45, weak: 0.3 }
export const likenessLabel = (s: number) =>
  s >= LIKENESS.great ? 'очень похоже' : s >= LIKENESS.good ? 'похоже' : s >= LIKENESS.weak ? 'слабо похоже' : 'не похоже'
