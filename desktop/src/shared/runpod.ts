// «Картинка Pro»: модели на своём RunPod Serverless (ComfyUI). Каталог общий для интерфейса и основного процесса.

export type ProFamily = 'qwen-edit' | 'qwen-rapid' | 'kontext' | 'qwen-image' | 'chroma' | 'zimage' | 'sdxl' | 'qwen3-pro' | 'krea2'

export interface ProModel {
  id: string
  name: string
  family: ProFamily
  /** edit — инструкция по фото (фото обязательно); gen — по тексту, фото по желанию как основа (img2img) */
  kind: 'edit' | 'gen'
  maxRefs: number
  /** есть ли быстрый режим (Lightning / Turbo) */
  fast?: boolean
  /** работает ли негатив: в быстром режиме у Qwen Edit его нет */
  negative: (fast: boolean) => boolean
  lora: boolean
  /** где считается: свой RunPod (по умолчанию) или WaveSpeedAI по API (file — путь модели в их API) */
  provider?: 'runpod' | 'wavespeed'
  note: string
  /** файл модели на сетевом диске (для проверки и SDXL-чекпоинтов) */
  file: string
  /** сколько своих LoRA можно подключить (по умолчанию 3) */
  maxLoras?: number
  /** сила перерисовки фото по умолчанию (img2img) */
  strength?: number
}

export const PRO_MODELS: ProModel[] = [
  {
    id: 'ws-qwen3-pro-edit', name: 'Qwen Image 3 Pro Edit', family: 'qwen3-pro', kind: 'edit', maxRefs: 3, provider: 'wavespeed',
    negative: () => false, lora: false, file: 'alibaba/qwen-image-3.0-pro/edit',
    note: 'Закрытая модель Alibaba через WaveSpeed: правка по 1–3 фото, лучшая кожа и детали. ~$0.04 (2K — ~$0.08) за картинку.',
  },
  {
    id: 'ws-qwen3-pro', name: 'Qwen Image 3 Pro', family: 'qwen3-pro', kind: 'gen', maxRefs: 0, provider: 'wavespeed',
    negative: () => false, lora: false, file: 'alibaba/qwen-image-3.0-pro/text-to-image',
    note: 'Закрытая модель Alibaba через WaveSpeed: картинка по тексту. ~$0.04 (2K — ~$0.075).',
  },
  {
    id: 'qwen-edit-2511', name: 'Qwen Edit 2511', family: 'qwen-edit', kind: 'edit', maxRefs: 3, fast: true,
    negative: (fast) => !fast, lora: true, file: 'qwen_image_edit_2511_fp8mixed.safetensors',
    note: 'Правка по 1–3 фото: одежда, фон, поза, свет — человек остаётся тем же. Главная модель.',
  },
  {
    id: 'qwen-rapid', name: 'Qwen Rapid', family: 'qwen-rapid', kind: 'edit', maxRefs: 3, fast: true,
    negative: () => false, lora: true, file: 'Qwen-Rapid-v23.safetensors',
    note: 'Раздевание и ню: правка по 1–3 фото, человек остаётся тем же. Своя модель на твоём RunPod, без цензуры. Обычный режим — 8 шагов (так лучше), «Быстро» — 4 шага, грубее.',
  },
  {
    id: 'kontext-dev', name: 'Flux Kontext dev', family: 'kontext', kind: 'edit', maxRefs: 2,
    negative: () => false, lora: true, file: 'flux1-dev-kontext_fp8_scaled.safetensors',
    note: 'Правка по фото: лучше всего меняет ровно одну вещь, остальное почти не трогает. Лицензия некоммерческая.',
  },
  {
    id: 'qwen-image-2512', name: 'Qwen Image 2512', family: 'qwen-image', kind: 'gen', maxRefs: 1,
    negative: () => true, lora: true, file: 'qwen_image_2512_fp8_e4m3fn.safetensors',
    note: 'Фотореализм и надписи на картинке. С фото — перерисовывает его (img2img).',
  },
  {
    id: 'chroma-hd', name: 'Chroma HD', family: 'chroma', kind: 'gen', maxRefs: 1,
    negative: () => true, lora: true, file: 'Chroma1-HD-fp8mixed.safetensors',
    note: 'Без цензуры, гибкая по стилям. С фото — перерисовывает его (img2img).',
  },
  {
    id: 'z-image-turbo', name: 'Z-Image Turbo', family: 'zimage', kind: 'gen', maxRefs: 1,
    negative: () => false, lora: true, file: 'z_image_turbo_bf16.safetensors',
    note: 'Очень быстрая (8 шагов), хороший фотореализм. Негатив не поддерживает.',
  },
  {
    // воркфлоу владельца «AI Syndicate Krea 2 Reference I2I v1»: фото-образец → VAEEncode → 8 шагов euler/beta, shift 4,
    // сила 0.65; 2 слота LoRA (модель + текст). Без фото — по тексту, как официальный шаблон Comfy-Org (euler/simple).
    id: 'krea2-turbo', name: 'Krea 2 Turbo', family: 'krea2', kind: 'gen', maxRefs: 1, maxLoras: 2, strength: 0.65,
    negative: () => false, lora: true, file: 'krea2_turbo_fp8_scaled.safetensors',
    note: 'Krea 2 (8 шагов). С фото-образцом — перерисовывает его по промпту: 0.25–0.45 — почти как образец, 0.5–0.7 — заметные изменения, 0.75+ — сильно. Триггер LoRA — в начало промпта. Негатив не поддерживает. Берёт одно фото: чтобы объединить 2–3 фото (например, перенести лицо с одного на другое) — Qwen Edit 2511.',
  },
  {
    id: 'realvis-xl', name: 'RealVisXL V5', family: 'sdxl', kind: 'gen', maxRefs: 1,
    negative: () => true, lora: true, file: 'RealVisXL_V5.0_fp16.safetensors',
    note: 'SDXL-фотореализм: лёгкая и дешёвая, огромный выбор LoRA. С фото — img2img.',
  },
  {
    id: 'juggernaut-xi', name: 'Juggernaut XI', family: 'sdxl', kind: 'gen', maxRefs: 1,
    negative: () => true, lora: true, file: 'Juggernaut-XI-byRunDiffusion.safetensors',
    note: 'SDXL: кинематографичный фотореализм, LoRA. С фото — img2img.',
  },
]


export const proModel = (id?: string) => PRO_MODELS.find((m) => m.id === id) || PRO_MODELS.find((m) => m.id === 'qwen-edit-2511')!
export const isWavespeed = (m: ProModel) => m.provider === 'wavespeed'

export interface ProLora { name: string; weight: number }

export interface ProParams {
  model: string
  prompt: string
  negative?: string
  /** быстрый режим (Qwen Edit: Lightning 4 шага, без негатива) */
  fast?: boolean
  /** img2img: насколько менять фото, 0.2–0.9 */
  strength?: number
  /** без фото: размер */
  aspect?: '1:1' | '3:4' | '4:3' | '9:16' | '16:9' | '2:3' | '3:2'
  seed?: number
  loras?: ProLora[]
  /** правка по фото: из генерации взять только изменённое, остальное — пиксели оригинала (main/blend.ts) */
  keep?: boolean
  /** правка: фото в ~1.6 МП вместо 1 МП — больше деталей, ~1.7× дольше */
  hires?: boolean
  /** правка: второй проход Z-Image Turbo на малой силе — возвращает текстуру кожи и ткани */
  detail?: boolean
  /** увеличить результат ×2 (4x-UltraSharp) */
  upscale?: boolean
  /** «Уточнить лицо»: найти лица (локально), перерисовать каждое крупно той же моделью с LoRA и вклеить обратно */
  faceFix?: boolean
}

/** У каких моделей есть «Уточнить лицо»: нужна перерисовка по фото (img2img) — это модели «по тексту» на RunPod. */
export const canFaceFix = (m: ProModel) => m.kind === 'gen' && m.maxRefs > 0 && !isWavespeed(m)

/** Что скачать на сетевой диск: [папка в models/, имя файла, ссылка]. Папки — как в worker-comfyui (unet, clip), а не diffusion_models/text_encoders. */
export const MODEL_FILES: [string, string, string][] = [
  ['unet', 'qwen_image_edit_2511_fp8mixed.safetensors', 'https://huggingface.co/Comfy-Org/Qwen-Image-Edit_ComfyUI/resolve/main/split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors'],
  ['loras', 'Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors', 'https://huggingface.co/lightx2v/Qwen-Image-Edit-2511-Lightning/resolve/main/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors'],
  ['clip', 'qwen_2.5_vl_7b_fp8_scaled.safetensors', 'https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors'],
  ['vae', 'qwen_image_vae.safetensors', 'https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/vae/qwen_image_vae.safetensors'],
  ['unet', 'qwen_image_2512_fp8_e4m3fn.safetensors', 'https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors'],
  ['unet', 'flux1-dev-kontext_fp8_scaled.safetensors', 'https://huggingface.co/Comfy-Org/flux1-kontext-dev_ComfyUI/resolve/main/split_files/diffusion_models/flux1-dev-kontext_fp8_scaled.safetensors'],
  ['clip', 'clip_l.safetensors', 'https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/clip_l.safetensors'],
  ['clip', 't5xxl_fp8_e4m3fn_scaled.safetensors', 'https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/t5xxl_fp8_e4m3fn_scaled.safetensors'],
  ['vae', 'ae.safetensors', 'https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/vae/ae.safetensors'],
  ['unet', 'Chroma1-HD-fp8mixed.safetensors', 'https://huggingface.co/Comfy-Org/Chroma1-HD_repackaged/resolve/main/split_files/diffusion_models/Chroma1-HD-fp8mixed.safetensors'],
  ['unet', 'z_image_turbo_bf16.safetensors', 'https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/diffusion_models/z_image_turbo_bf16.safetensors'],
  ['clip', 'qwen_3_4b_fp8_mixed.safetensors', 'https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/text_encoders/qwen_3_4b_fp8_mixed.safetensors'],
  ['checkpoints', 'RealVisXL_V5.0_fp16.safetensors', 'https://huggingface.co/SG161222/RealVisXL_V5.0/resolve/main/RealVisXL_V5.0_fp16.safetensors'],
  ['checkpoints', 'Juggernaut-XI-byRunDiffusion.safetensors', 'https://huggingface.co/RunDiffusion/Juggernaut-XI-v11/resolve/main/Juggernaut-XI-byRunDiffusion.safetensors'],
  ['upscale_models', '4x-UltraSharp.safetensors', 'https://huggingface.co/Kim2091/UltraSharp/resolve/main/4x-UltraSharp.safetensors'],
  ['unet', 'krea2_turbo_fp8_scaled.safetensors', 'https://huggingface.co/Comfy-Org/Krea2/resolve/main/diffusion_models/krea2_turbo_fp8_scaled.safetensors'],
  ['clip', 'qwen3vl_4b_fp8_scaled.safetensors', 'https://huggingface.co/Comfy-Org/Krea2/resolve/main/text_encoders/qwen3vl_4b_fp8_scaled.safetensors'],
  ['checkpoints', 'Qwen-Rapid-v23.safetensors', 'https://huggingface.co/Phr00t/Qwen-Image-Edit-Rapid-AIO/resolve/main/v23/Qwen-Rapid-AIO-NSFW-v23.safetensors'],
]

// ---------------------------------------------------------------- свои LoRA на диске RunPod (models/loras)

/** Архитектура LoRA — определяется по слоям и метаданным файла (main/loras.ts). */
export type LoraArch = 'qwen' | 'zimage' | 'krea2' | 'flux' | 'sdxl'

export const LORA_ARCH: Record<LoraArch, { name: string; families: ProFamily[] }> = {
  qwen: { name: 'Qwen Image', families: ['qwen-image', 'qwen-edit', 'qwen-rapid'] },
  zimage: { name: 'Z-Image', families: ['zimage'] },
  krea2: { name: 'Krea 2', families: ['krea2'] },
  flux: { name: 'Flux', families: ['kontext', 'chroma'] },
  sdxl: { name: 'SDXL', families: ['sdxl'] },
}

export interface LoraFile {
  /** имя файла в models/loras — его и вписывает воркфлоу */
  name: string
  size: number
  modified: number
  /** null — не удалось понять, для какой модели */
  arch: LoraArch | null
  /** обучена в программе: слово-триггер и проект */
  trigger?: string
  project?: string
}

/** Подходит ли LoRA к модели: true / false / null (неизвестно). */
export const loraFits = (f: LoraFile, m: ProModel): boolean | null => (f.arch ? LORA_ARCH[f.arch].families.includes(m.family) : null)
