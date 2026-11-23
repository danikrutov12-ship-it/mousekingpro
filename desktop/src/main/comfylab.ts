// ComfyUI-лаборатория: свой ComfyUI с полным интерфейсом на поде RunPod — открыть свои воркфлоу, менять, гонять.
// Под берёт сетевой диск владельца (модели, LoRA, узлы, воркфлоу — всё там) и запускает
// /runpod-volume/comfylab/start.sh (worker/comfylab). Наружу — только proxy.py: вход по ключу из программы,
// автовыключение при простое (под удаляет себя сам, даже если программа закрыта), страховка по времени.
// Платится только время работы пода; диск и всё на нём остаются.
import { randomBytes } from 'node:crypto'
import type { ComfyLabState } from '@shared/types'
import { account } from './runpod'
import * as s3 from './s3'
import * as secrets from './secrets'
import { gql } from './train'

const NAME = 'mkp-comfylab'
const IMAGE = 'runpod/worker-comfyui:5.10.0-base'
/** Максимум: полная Krea 2 (bf16, 26 ГБ) + энкодер (9 ГБ) + апскейл SeedVR2 7B без выгрузки — от 48 ГБ, лучше 80–96.
 *  Перебор по порядку, пока RunPod не выдаст свободную карту в датацентре диска. */
const GPUS: Record<'max' | 'eco', string[]> = {
  max: ['NVIDIA RTX PRO 6000 Blackwell Server Edition', 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', 'NVIDIA H100 NVL',
    'NVIDIA H100 PCIe', 'NVIDIA H100 80GB HBM3', 'NVIDIA A100 80GB PCIe', 'NVIDIA A100-SXM4-80GB',
    'NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA RTX PRO 5000 Blackwell', 'NVIDIA RTX A6000', 'NVIDIA A40'],
  // те же 48 ГБ подешевле (полная модель влезает, медленнее), потом 24–32 ГБ — для fp8-воркфлоу
  eco: ['NVIDIA A40', 'NVIDIA RTX A6000', 'NVIDIA L40', 'NVIDIA RTX PRO 5000 Blackwell', 'NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation',
    'NVIDIA GeForce RTX 4090', 'NVIDIA GeForce RTX 5090', 'NVIDIA RTX PRO 4500 Blackwell'],
}

/** Ключ входа в ComfyUI (живёт в зашифрованных секретах программы). */
function token(): string {
  let t = secrets.get('app:comfylab')
  if (!t) secrets.set('app:comfylab', (t = randomBytes(24).toString('hex')))
  return t
}

const base = (podId: string) => `https://${podId}-8000.proxy.runpod.net`
export const openUrl = (podId: string) => `${base(podId)}/?key=${token()}`

interface Pod { id: string; name: string; desiredStatus: string; costPerHr: number; runtime: { uptimeInSeconds: number } | null; machine: { gpuDisplayName: string } | null }

async function findPod(key: string): Promise<Pod | null> {
  const d = await gql(key, 'query { myself { pods { id name desiredStatus costPerHr runtime { uptimeInSeconds } machine { gpuDisplayName } } } }')
  return (d.myself?.pods || []).find((p: Pod) => p.name === NAME) || null
}

export async function state(key: string): Promise<ComfyLabState> {
  const pod = await findPod(key)
  if (!pod) return { status: 'off' }
  const out: ComfyLabState = {
    status: 'starting', podId: pod.id, gpu: pod.machine?.gpuDisplayName || '', costPerHr: pod.costPerHr,
    uptime: pod.runtime?.uptimeInSeconds ?? 0,
  }
  try {
    const r = await fetch(`${base(pod.id)}/lab/status`, { headers: { 'X-Lab-Key': token() }, signal: AbortSignal.timeout(8000) })
    if (r.ok) {
      const s = await r.json()
      Object.assign(out, { idle: s.idle, idleLimit: s.idle_limit, queue: s.queue })
      if (s.ready) out.status = 'ready'
      else out.stage = 'ComfyUI загружается…'
    } else out.stage = 'Запускается под…'
  } catch {
    out.stage = out.uptime ? 'Запускается ComfyUI…' : 'Скачивается образ и запускается под…'
  }
  return out
}

export interface StartOpts { mode: 'max' | 'eco'; idleMin: number; maxHours: number }

export async function start(key: string, s3cfg: s3.S3Cfg, o: StartOpts, status: (s: string) => void): Promise<ComfyLabState> {
  if (await findPod(key)) return state(key)
  if ((await s3.getText(s3cfg, 'comfylab/start.sh')) === null) throw new Error('Лаборатория ещё не установлена на диск RunPod (нет comfylab/start.sh)')
  const acc = await account(key)
  const vol = acc.networkVolumes.find((v) => v.id === s3cfg.bucket)
  if (!vol) throw new Error('Не найден сетевой диск RunPod')
  const errors: string[] = []
  for (const g of GPUS[o.mode]) {
    status(`Ищу видеокарту: ${g.replace('NVIDIA ', '')}…`)
    try {
      const d = await gql(key, 'mutation($i: PodFindAndDeployOnDemandInput) { podFindAndDeployOnDemand(input: $i) { id } }', {
        i: {
          name: NAME, imageName: IMAGE, cloudType: 'SECURE', gpuCount: 1, gpuTypeId: g, containerDiskInGb: 30, volumeInGb: 0,
          networkVolumeId: vol.id, volumeMountPath: '/runpod-volume', dataCenterId: vol.dataCenterId, ports: '8000/http',
          dockerArgs: 'bash /runpod-volume/comfylab/start.sh',
          env: [{ key: 'LAB_TOKEN', value: token() }, { key: 'LAB_IDLE_MIN', value: String(o.idleMin) }, { key: 'LAB_MAX_HOURS', value: String(o.maxHours) }],
        },
      })
      if (d.podFindAndDeployOnDemand?.id) return state(key)
    } catch (e) {
      errors.push((e as Error).message)
    }
  }
  throw new Error(`В датацентре диска (${vol.dataCenterId}) сейчас нет свободных видеокарт${o.mode === 'max' ? ' для режима «Максимум» — попробуйте «Экономно» или позже' : ' — попробуйте позже'}` +
    (errors.length && !/no longer any instances/i.test(errors[errors.length - 1]) ? `: ${errors[errors.length - 1]}` : ''))
}

export async function stop(key: string) {
  const pod = await findPod(key)
  if (pod) await gql(key, `mutation { podTerminate(input: {podId: "${pod.id.replace(/[^a-z0-9]/gi, '')}"}) }`)
}

/** Воркфлоу в меню ComfyUI и последние результаты — с диска через S3 (без запущенного пода). */
export async function files(cfg: s3.S3Cfg) {
  const [wf, out] = await Promise.all([s3.list(cfg, 'comfylab/user/default/workflows/'), s3.list(cfg, 'comfylab/output/')])
  return {
    workflows: wf.filter((o) => o.key.endsWith('.json')).map((o) => o.key.split('/').pop()!).sort(),
    outputs: out.filter((o) => /\.(png|jpe?g|webp|mp4|webm)$/i.test(o.key)).sort((a, b) => b.modified - a.modified)
      .map((o) => ({ key: o.key, name: o.key.slice('comfylab/output/'.length), size: o.size, modified: o.modified })),
  }
}

/** Скачать результат с диска в папку на компьютере. */
export async function download(cfg: s3.S3Cfg, key: string, dest: string) {
  if (!key.startsWith('comfylab/output/') || key.includes('..')) throw new Error('Можно скачивать только результаты лаборатории')
  await s3.download(cfg, key, dest)
}
