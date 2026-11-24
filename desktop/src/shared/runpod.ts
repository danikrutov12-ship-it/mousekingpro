// Свои LoRA на сетевом диске RunPod (models/loras) — для ComfyUI-лаборатории.

/** Архитектура LoRA — определяется по слоям и метаданным файла (main/loras.ts). */
export type LoraArch = 'qwen' | 'zimage' | 'krea2' | 'flux' | 'sdxl'

export const LORA_ARCH: Record<LoraArch, { name: string }> = {
  qwen: { name: 'Qwen Image' },
  zimage: { name: 'Z-Image' },
  krea2: { name: 'Krea 2' },
  flux: { name: 'Flux' },
  sdxl: { name: 'SDXL' },
}

export interface LoraFile {
  /** имя файла в models/loras — его и выбирают в узле LoRA */
  name: string
  size: number
  modified: number
  /** null — не удалось понять, для какой модели */
  arch: LoraArch | null
}
