// Увеличение фото для наборов LoRA на своём RunPod (ComfyUI):
//  «Максимум» — SeedVR2 7B fp16 на эндпоинте mouse-king-upscale (узел и модели — на сетевом диске, worker/upscale);
//  «Быстро»   — 4x-UltraSharp на основном эндпоинте «Картинки Pro».
// Цель — короткая сторона 1344 px (чуть больше максимального разрешения обучения 1328), длинная — не больше 2048.
import { nativeImage } from 'electron'
import { call, endpointByName, type RunpodCfg } from './runpod'

export type UpscaleMode = 'max' | 'fast'
export const UPSCALE_ENDPOINT = 'mouse-king-upscale'
export const TARGET_SHORT = 1344
const MAX_SIDE = 2048
/** Подкачка блоков SeedVR2 7B: карты эндпоинта — от 24 ГБ, без подкачки модель fp16 туда не помещается */
const BLOCKS_TO_SWAP = 16

/** Размер результата: короткая сторона TARGET_SHORT, длинная не больше MAX_SIDE, кратно 8. */
export function targetSize(w: number, h: number) {
  let k = TARGET_SHORT / Math.min(w, h)
  if (Math.max(w, h) * k > MAX_SIDE) k = MAX_SIDE / Math.max(w, h)
  const r8 = (x: number) => Math.max(8, Math.round(x / 8) * 8)
  return { w: r8(w * k), h: r8(h * k) }
}

function workflow(mode: UpscaleMode, w: number, h: number): Record<string, unknown> {
  const load = { class_type: 'LoadImage', inputs: { image: 'in.png' } }
  const save = (from: string) => ({ class_type: 'SaveImage', inputs: { images: [from, 0], filename_prefix: 'up' } })
  if (mode === 'fast') {
    const t = targetSize(w, h)
    return {
      1: load,
      2: { class_type: 'UpscaleModelLoader', inputs: { model_name: '4x-UltraSharp.safetensors' } },
      3: { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['2', 0], image: ['1', 0] } },
      4: { class_type: 'ImageScale', inputs: { image: ['3', 0], upscale_method: 'lanczos', width: t.w, height: t.h, crop: 'disabled' } },
      5: save('4'),
    }
  }
  return {
    1: load,
    2: { class_type: 'SeedVR2LoadDiTModel', inputs: { model: 'seedvr2_ema_7b_fp16.safetensors', device: 'cuda:0', blocks_to_swap: BLOCKS_TO_SWAP,
      swap_io_components: true, offload_device: 'cpu', cache_model: true, attention_mode: 'sdpa' } },
    3: { class_type: 'SeedVR2LoadVAEModel', inputs: { model: 'ema_vae_fp16.safetensors', device: 'cuda:0', encode_tiled: true, encode_tile_size: 1024,
      encode_tile_overlap: 128, decode_tiled: true, decode_tile_size: 1024, decode_tile_overlap: 128, tile_debug: 'false', offload_device: 'cpu', cache_model: true } },
    // lab — перенос цвета с исходника (не «перекрашивает» кожу), шум 0 — меньше выдуманных деталей
    4: { class_type: 'SeedVR2VideoUpscaler', inputs: { image: ['1', 0], dit: ['2', 0], vae: ['3', 0], seed: 42, resolution: TARGET_SHORT,
      max_resolution: MAX_SIDE, batch_size: 1, uniform_batch_size: false, temporal_overlap: 0, prepend_frames: 0, color_correction: 'lab',
      input_noise_scale: 0, latent_noise_scale: 0, offload_device: 'cpu', enable_debug: false } },
    5: save('4'),
  }
}

/** Эндпоинт для режима: «Максимум» — свой (по имени), «Быстро» — основной «Картинки Pro». */
export async function endpointFor(key: string, mode: UpscaleMode, mainEndpoint: string): Promise<string> {
  if (mode === 'fast') {
    if (!mainEndpoint) throw new Error('Не указан эндпоинт RunPod «Картинки Pro» (Настройки → RunPod)')
    return mainEndpoint
  }
  const id = await endpointByName(key, UPSCALE_ENDPOINT).catch(() => null)
  if (!id) throw new Error(`В аккаунте RunPod нет эндпоинта ${UPSCALE_ENDPOINT}`)
  return id
}

/** Увеличить одну картинку: PNG/JPEG на входе, PNG на выходе. */
export async function upscaleOne(cfg: RunpodCfg, file: string, mode: UpscaleMode, stopped: () => boolean): Promise<Buffer> {
  const img = nativeImage.createFromPath(file)
  if (img.isEmpty()) throw new Error('не удалось открыть картинку')
  const { width, height } = img.getSize()
  let data = img.toPNG()
  if (data.length > 7 * 1024 * 1024) data = img.toJPEG(95) // запрос RunPod — до 10 МБ
  const job = await call(cfg, '/run', { input: { workflow: workflow(mode, width, height), images: [{ name: 'in.png', image: data.toString('base64') }] } })
  for (;;) {
    if (stopped()) {
      await call(cfg, `/cancel/${job.id}`, {}).catch(() => {})
      throw new Error('Остановлено')
    }
    await new Promise((r) => setTimeout(r, 2500))
    const s = await call(cfg, `/status/${job.id}`)
    if (s.status === 'COMPLETED') {
      const im = s.output?.images?.[0]
      if (!im?.data) throw new Error('RunPod вернул пустой результат')
      return Buffer.from(im.data, 'base64')
    }
    if (['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(s.status)) {
      const err = typeof s.error === 'string' ? s.error : JSON.stringify(s.error || s.output || {})
      throw new Error(`RunPod: ${s.status} — ${err.slice(0, 400)}`)
    }
  }
}
