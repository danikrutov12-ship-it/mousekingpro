// «Обучение LoRA» на RunPod: отдельный под с видеокартой и AI-Toolkit (образ ostris/aitoolkit).
//
// Как устроено (подробно — docs/RUNPOD.md, раздел «Обучение LoRA»):
//  1. Фото и подписи загружаются на сетевой диск через S3 в lora-train/<id>/data/, туда же — задание job.json
//     (конфиг AI-Toolkit, скрипт worker/lora/train.py, пути на диске для всего, что под читает и пишет).
//  2. Создаётся под (любой датацентр Secure Cloud — диск ему не нужен, всё идёт через S3). Подписанных ссылок
//     S3 RunPod не понимает (401), поэтому S3-ключ передаётся поду в переменных окружения — только Secure Cloud,
//     не на чужие машины Community Cloud. Загрузчик в dockerArgs скачивает job.json и запускает train.py.
//  3. Программа раз в 10 с читает состояние через прокси RunPod (порт 8000), качает пробные картинки.
//     Если программа закрыта — под доучит сам, положит LoRA в models/loras и удалит себя; состояние останется на диске.
//  4. Под не живёт дольше предела (оценка ×1.5 + 20 мин): его выключит и сам скрипт, и программа.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { baseSpec, estimate, samplePrompts, stepsFor, type LoraBase, type LoraTraining, type TrainCloud, type TrainPreset } from '@shared/lora'
import trainScript from '../../../worker/lora/train.py?raw'
import * as lora from './lora'
import { account, balance } from './runpod'
import * as s3 from './s3'

export const IMAGE = 'ostris/aitoolkit:0.13.43'
const CKPT_SLOTS = 4
const UA = 'mkp-lora/1.0' // стандартный User-Agent urllib Cloudflare перед RunPod отклоняет
const SAMPLE_SLOTS = 64

export interface TrainKeys { key: string; s3: { access: string; secret: string } | null; endpoint: string }

export async function gql(key: string, query: string, variables?: unknown) {
  const r = await fetch('https://api.runpod.io/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000),
  })
  const d = await r.json().catch(() => null)
  if (d?.errors?.length) throw new Error(d.errors.map((e: { message: string }) => e.message).join('; '))
  if (!r.ok || !d?.data) throw new Error(r.status === 401 ? 'Ключ RunPod не подошёл' : `RunPod не ответил (${r.status})`)
  return d.data
}

// ---------------------------------------------------------------- цена и выбор карты

export interface Quote { gpu: string; price: number; steps: number; minutes: number; usd: number; capMinutes: number; balance: number | null; alternatives: number }

/** Первая карта из списка пресета, которая сейчас есть в наличии, и оценка по её цене. */
export async function quote(key: string, base: LoraBase, preset: TrainPreset, cloud: TrainCloud, images: number): Promise<Quote> {
  const gpus = await available(key, base, preset, cloud)
  if (!gpus.length) throw new Error('Подходящих видеокарт сейчас нет в наличии — попробуйте позже или другой пресет / облако')
  const e = estimate(base, preset, images, gpus[0].price)
  return { gpu: gpus[0].id, price: gpus[0].price, ...e, balance: await balance(key).catch(() => null), alternatives: gpus.length - 1 }
}

async function available(key: string, base: LoraBase, preset: TrainPreset, cloud: TrainCloud) {
  const secure = cloud === 'SECURE'
  const d = await gql(key, `query { gpuTypes { id securePrice communityPrice lowestPrice(input: {gpuCount: 1, secureCloud: ${secure}}) { stockStatus } } }`)
  const list: { id: string; securePrice: number; communityPrice: number; lowestPrice: { stockStatus: string | null } | null }[] = d.gpuTypes
  return baseSpec(base).presets[preset].gpus
    .map((id) => list.find((g) => g.id === id))
    .filter((g): g is NonNullable<typeof g> => !!g && !!g.lowestPrice?.stockStatus && (secure ? g.securePrice : g.communityPrice) > 0)
    .map((g) => ({ id: g.id, price: secure ? g.securePrice : g.communityPrice }))
}

// ---------------------------------------------------------------- запуск

export async function bucketOf(keys: TrainKeys): Promise<s3.S3Cfg> {
  if (!keys.s3) throw new Error('Нужен S3-ключ RunPod: Настройки → RunPod / WaveSpeed')
  const acc = await account(keys.key)
  const volId = acc.endpoints.find((e) => e.id === keys.endpoint)?.networkVolumeId || acc.networkVolumes[0]?.id
  const vol = acc.networkVolumes.find((v) => v.id === volId)
  if (!vol) throw new Error('В аккаунте RunPod нет сетевого диска')
  return s3.runpodS3(keys.s3.access, keys.s3.secret, vol.id, vol.dataCenterId)
}

const dirOf = (tid: string) => `lora-train/${tid}`

function configFor(name: string, trigger: string, base: LoraBase, preset: TrainPreset, steps: number, prompts: string[], debug: boolean) {
  const b = baseSpec(base)
  const ps = b.presets[preset]
  const sampleEvery = debug ? Math.max(5, Math.floor(steps / 2)) : b.sampleEvery
  return {
    job: 'extension',
    config: {
      name,
      process: [{
        type: 'sd_trainer', training_folder: '/out', device: 'cuda:0', trigger_word: trigger,
        network: { type: 'lora', linear: 32, linear_alpha: 32 },
        save: { dtype: 'bf16', save_every: debug ? steps : 250, max_step_saves_to_keep: CKPT_SLOTS },
        datasets: [{ folder_path: '/data', caption_ext: 'txt', caption_dropout_rate: 0.05, shuffle_tokens: false,
          cache_latents_to_disk: true, cache_text_embeddings: b.cacheText, resolution: ps.resolution }],
        train: {
          batch_size: 1, steps, gradient_accumulation: 1, train_unet: true, train_text_encoder: false,
          gradient_checkpointing: true, noise_scheduler: 'flowmatch', optimizer: 'adamw8bit', lr: 1e-4,
          optimizer_params: { weight_decay: 1e-4 }, timestep_type: 'weighted', dtype: 'bf16', cache_text_embeddings: b.cacheText,
        },
        model: {
          name_or_path: b.path, arch: b.arch, quantize: ps.quantize, qtype: 'qfloat8', quantize_te: b.quantizeTe, qtype_te: 'qfloat8',
          low_vram: false, ...(b.assistant ? { assistant_lora_path: b.assistant } : {}),
        },
        sample: {
          sampler: 'flowmatch', sample_every: sampleEvery, width: 832, height: 1216, prompts, neg: '', seed: 42, walk_seed: false,
          guidance_scale: b.guidance, sample_steps: b.sampleSteps,
        },
      }],
    },
    meta: { name: '[name]', version: '1.0' },
  }
}

/** Скачать job.json с диска (подпись SigV4 на Python — как в train.py). */
export function fetchJobPy(b: s3.S3Cfg, key: string) {
  return `import datetime,hashlib,hmac,os,urllib.parse,urllib.request
E=${JSON.stringify(b.endpoint)};B=${JSON.stringify(b.bucket)};R=${JSON.stringify(b.region)};K=${JSON.stringify(key)}
A,S=os.environ['MKP_S3_ACCESS'],os.environ['MKP_S3_SECRET']
q=lambda x:urllib.parse.quote(x,safe='-_.~')
host=urllib.parse.urlparse(E).netloc;path='/'+'/'.join(q(x) for x in [B,*K.split('/')])
now=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ');day=now[:8];h=hashlib.sha256(b'').hexdigest()
canon='\\n'.join(['GET',path,'','host:%s\\nx-amz-content-sha256:%s\\nx-amz-date:%s\\n'%(host,h,now),'host;x-amz-content-sha256;x-amz-date',h])
scope='%s/%s/s3/aws4_request'%(day,R);k=('AWS4'+S).encode()
for p in (day,R,'s3','aws4_request'):k=hmac.new(k,p.encode(),hashlib.sha256).digest()
sig=hmac.new(k,'\\n'.join(['AWS4-HMAC-SHA256',now,scope,hashlib.sha256(canon.encode()).hexdigest()]).encode(),hashlib.sha256).hexdigest()
hd={'x-amz-content-sha256':h,'x-amz-date':now,'User-Agent':'${UA}','authorization':'AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=%s'%(A,scope,sig)}
open('/tmp/job.json','wb').write(urllib.request.urlopen(urllib.request.Request(E+path,headers=hd),timeout=120).read())
`
}

/** Загрузчик пода: http-сервер на 8000 (состояние для программы), задание, скрипт. Если скрипт упал до того, как
 *  удалил под, — удаляем под отсюда; потом спим, чтобы RunPod не перезапускал контейнер. */
function bootstrap(b: s3.S3Cfg, jobKey: string) {
  const term = `curl -s https://api.runpod.io/graphql -H "Authorization: Bearer $RUNPOD_API_KEY" -H 'Content-Type: application/json' `
    + `-d "{\\"query\\":\\"mutation { podTerminate(input: {podId: \\\\\\"$RUNPOD_POD_ID\\\\\\"}) }\\"}"`
  const sh = [
    'mkdir -p /tmp/www && cd /tmp/www && (python3 -m http.server 8000 >/dev/null 2>&1 &)',
    `for i in 1 2 3 4 5 6; do python3 - > /tmp/www/runner.log 2>&1 <<'PYEOF' && break\n${fetchJobPy(b, jobKey)}PYEOF\nsleep 10; done`,
    `python3 -c 'import json;open("/tmp/train.py","w").write(json.load(open("/tmp/job.json"))["script"])' >> /tmp/www/runner.log 2>&1`,
    'python3 /tmp/train.py >> /tmp/www/runner.log 2>&1',
    'sleep 60', term, 'sleep infinity',
  ].join('\n')
  // скрипт — в файл, потом запуск: при «| bash» дочерние процессы могли бы прочитать остаток скрипта из stdin
  return `bash -c 'echo ${Buffer.from(sh).toString('base64')} | base64 -d > /tmp/boot.sh && bash /tmp/boot.sh < /dev/null'`
}

export interface StartOpts { base: LoraBase; preset: TrainPreset; cloud: TrainCloud; debugSteps?: number }

export async function start(keys: TrainKeys, pid: string, o: StartOpts, status: (s: string) => void): Promise<LoraTraining> {
  o = { ...o, cloud: 'SECURE' } // S3-ключ уходит поду — только на серверы дата-центров, не на чужие машины
  const p = lora.get(pid)
  const items = p.items.filter((i) => !i.excluded)
  if (items.length < 5) throw new Error('Для обучения нужно хотя бы 5 фото')
  const nocap = items.filter((i) => !i.caption.trim()).length
  if (nocap) throw new Error(`Не подписано фото: ${nocap}. Сначала нажмите «Подписать»`)
  if (!p.trigger.trim()) throw new Error('Не задано слово-триггер')
  const bucket = await bucketOf(keys)
  status('Подбираю видеокарту…')
  const gpus = await available(keys.key, o.base, o.preset, o.cloud)
  if (!gpus.length) throw new Error('Подходящих видеокарт сейчас нет в наличии — попробуйте позже или другой пресет / облако')
  const b = baseSpec(o.base)
  const steps = o.debugSteps || stepsFor(b.presets[o.preset], items.length)
  const est = o.debugSteps ? { minutes: 25, usd: 0, capMinutes: 40 } : estimate(o.base, o.preset, items.length, gpus[0].price)
  const bal = await balance(keys.key).catch(() => null)
  const capUsd = (est.capMinutes / 60) * gpus[0].price
  if (bal != null && bal < capUsd) throw new Error(`На балансе RunPod $${bal.toFixed(2)}, а предел этого обучения — $${capUsd.toFixed(2)}. Пополните баланс`)

  const tid = randomBytes(8).toString('hex')
  const dir = dirOf(tid)
  const d = new Date()
  const stamp = [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].map((x) => String(x).padStart(2, '0')).join('')
  const loraName = `${p.trigger.replace(/[^A-Za-z0-9_-]/g, '') || 'lora'}-${o.base}-${stamp}.safetensors`
  const name = `${p.trigger.replace(/[^A-Za-z0-9_]/g, '') || 'lora'}_${o.base}`

  // набор → S3 (по 4 файла одновременно)
  const files: { name: string; key: string }[] = []
  const queue = items.map((it, n) => ({ it, n }))
  let done = 0
  const up = async () => {
    for (let x = queue.shift(); x; x = queue.shift()) {
      const ext = extname(x.it.file).toLowerCase() || '.png'
      const stem = `img${String(x.n + 1).padStart(3, '0')}`
      await s3.putBuffer(bucket, `${dir}/data/${stem}${ext}`, readFileSync(lora.itemPath(pid, x.it)))
      await s3.putBuffer(bucket, `${dir}/data/${stem}.txt`, Buffer.from(x.it.caption.trim()))
      files.push({ name: stem + ext, key: `${dir}/data/${stem}${ext}` }, { name: stem + '.txt', key: `${dir}/data/${stem}.txt` })
      status(`Загружаю набор на RunPod… ${++done} из ${items.length}`)
    }
  }
  await Promise.all([up(), up(), up(), up()])

  const prompts = samplePrompts(p)
  const job = {
    steps, max_seconds: est.capMinutes * 60, script: trainScript, files,
    s3: { endpoint: bucket.endpoint, bucket: bucket.bucket, region: bucket.region },
    config: configFor(name, p.trigger, o.base, o.preset, steps, prompts, !!o.debugSteps),
    put: {
      status: `${dir}/status.json`,
      final: `models/loras/${loraName}`,
      ckpts: Array.from({ length: CKPT_SLOTS }, (_, i) => `${dir}/ckpt-${i}.safetensors`),
      samples: Array.from({ length: SAMPLE_SLOTS }, (_, i) => `${dir}/samples/${i}.jpg`),
    },
  }
  await s3.putBuffer(bucket, `${dir}/job.json`, Buffer.from(JSON.stringify(job)))
  const args = bootstrap(bucket, `${dir}/job.json`)

  // под: перебираем карты, пока RunPod не выдаст свободную
  let pod: { id: string; costPerHr: number; gpu: string } | null = null
  const errors: string[] = []
  for (const g of gpus) {
    status(`Запускаю видеокарту: ${g.id.replace('NVIDIA ', '')}…`)
    try {
      const d = await gql(keys.key, `mutation($input: PodFindAndDeployOnDemandInput) { podFindAndDeployOnDemand(input: $input) { id costPerHr machine { gpuDisplayName } } }`, {
        input: {
          name: `mkp-lora-${tid}`, imageName: IMAGE, cloudType: o.cloud, gpuCount: 1, gpuTypeId: g.id,
          containerDiskInGb: b.presets[o.preset].disk, volumeInGb: 0, ports: '8000/http', dockerArgs: args,
          env: [{ key: 'MKP_S3_ACCESS', value: keys.s3!.access }, { key: 'MKP_S3_SECRET', value: keys.s3!.secret }],
          allowedCudaVersions: ['13.0', '13.1', '13.2'],
        },
      })
      const r = d.podFindAndDeployOnDemand
      if (r?.id) {
        pod = { id: r.id, costPerHr: r.costPerHr ?? g.price, gpu: r.machine?.gpuDisplayName || g.id }
        break
      }
    } catch (e) {
      errors.push((e as Error).message)
    }
  }
  if (!pod) {
    await cleanupData(bucket, tid, files.map((f) => f.name))
    throw new Error('RunPod не выдал видеокарту: ' + (errors[errors.length - 1] || 'нет свободных'))
  }
  const t: LoraTraining = {
    id: tid, base: o.base, preset: o.preset, cloud: o.cloud, steps, images: items.length, created: Date.now(), loraName,
    status: 'starting', podId: pod.id, gpu: pod.gpu, pricePerHr: pod.costPerHr, stage: 'pod',
    estimate: { minutes: est.minutes, usd: Math.round((est.minutes / 60) * pod.costPerHr * 100) / 100, capMinutes: est.capMinutes },
    prompts, samples: [], ckpts: [],
  }
  lora.addTraining(pid, t)
  writeFileSync(join(mkdirp(lora.trainingDir(pid, tid)), 'files.json'), JSON.stringify(files.map((f) => f.name)))
  return t
}

const mkdirp = (d: string) => (mkdirSync(d, { recursive: true }), d)

async function cleanupData(bucket: s3.S3Cfg, tid: string, names: string[]) {
  const q = [...names, 'job.json']
  const rm = async () => {
    for (let n = q.shift(); n; n = q.shift()) await s3.remove(bucket, n === 'job.json' ? `${dirOf(tid)}/job.json` : `${dirOf(tid)}/data/${n}`)
  }
  await Promise.all([rm(), rm(), rm(), rm()])
}

export async function terminate(key: string, podId: string) {
  await gql(key, `mutation { podTerminate(input: {podId: "${podId.replace(/[^a-z0-9]/gi, '')}"}) }`).catch(() => {})
}

async function podAlive(key: string, podId: string): Promise<boolean> {
  const d = await gql(key, 'query { myself { pods { id } } }')
  return (d.myself?.pods || []).some((x: { id: string }) => x.id === podId)
}

// ---------------------------------------------------------------- слежение

interface PodStatus {
  stage: string; step: number; total: number; loss: number | null; sps: number | null; error: string | null; final: boolean
  samples: { file: string; step: number; i: number; slot?: number }[]; ckpts: { step: number; slot: number }[]; started: number; updated: number; gpu: string; log: string[]
}

const watching = new Map<string, boolean>()

/** Следить за обучением до конца (можно вызвать повторно после перезапуска программы). */
export async function watch(keys: TrainKeys, pid: string, tid: string, notify: () => void) {
  if (watching.get(tid)) return
  watching.set(tid, true)
  try {
    const bucket = await bucketOf(keys)
    let lastS3 = 0
    let seen = Date.now()
    for (;;) {
      const t = lora.get(pid).trainings?.find((x) => x.id === tid)
      if (!t || !t.podId || ['done', 'error', 'stopped'].includes(t.status)) return
      let st: PodStatus | null = null
      try {
        const r = await fetch(`https://${t.podId}-8000.proxy.runpod.net/status.json`, { signal: AbortSignal.timeout(15_000), cache: 'no-store' })
        if (r.ok) st = await r.json()
      } catch {
        // под ещё запускается или уже удалён
      }
      if (!st && Date.now() - lastS3 > 60_000) {
        lastS3 = Date.now()
        const txt = await s3.getText(bucket, `${dirOf(tid)}/status.json`).catch(() => null)
        if (txt) st = JSON.parse(txt)
        if (!st || !['done', 'error'].includes(st.stage)) {
          // под пропал, а итога нет — значит, его удалили снаружи
          if (!(await podAlive(keys.key, t.podId).catch(() => true))) {
            lora.patchTraining(pid, tid, { status: 'error', error: 'Под RunPod остановлен до конца обучения', finished: Date.now() })
            await cleanupData(bucket, tid, filesOf(pid, tid))
            notify()
            return
          }
        }
      }
      if (st) {
        seen = Date.now()
        await update(pid, tid, st, t.podId)
        notify()
        if (st.stage === 'done' || st.stage === 'error') {
          await finalize(keys, bucket, pid, tid, st)
          notify()
          return
        }
      }
      // аварийный предел: оценка ×1.5 + 20 мин от создания пода (+10 мин запаса), или 25 мин без вестей после старта
      const age = (Date.now() - t.created) / 60_000
      const silent = t.status === 'running' && Date.now() - seen > 25 * 60_000
      if (age > t.estimate.capMinutes + 10 || silent) {
        await terminate(keys.key, t.podId)
        lora.patchTraining(pid, tid, { status: 'error', finished: Date.now(),
          error: silent ? 'Под перестал отвечать — остановлен, чтобы не тратить деньги' : 'Обучение не уложилось в предел времени — под остановлен' })
        await cleanupData(bucket, tid, filesOf(pid, tid))
        notify()
        return
      }
      await new Promise((r) => setTimeout(r, 10_000))
    }
  } finally {
    watching.delete(tid)
  }
}

const filesOf = (pid: string, tid: string): string[] => {
  const f = join(lora.trainingDir(pid, tid), 'files.json')
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf-8')) : []
}

async function update(pid: string, tid: string, st: PodStatus, podId: string) {
  // новые пробные картинки — скачать в папку запуска (пока под жив)
  const sdir = mkdirp(join(lora.trainingDir(pid, tid), 'samples'))
  for (const s of st.samples) {
    const f = join(sdir, s.file)
    if (existsSync(f)) continue
    try {
      const r = await fetch(`https://${podId}-8000.proxy.runpod.net/samples/${encodeURIComponent(s.file)}`, { signal: AbortSignal.timeout(30_000) })
      if (r.ok) writeFileSync(f, Buffer.from(await r.arrayBuffer()))
    } catch {
      // докачаем в следующий раз или с диска после конца
    }
  }
  lora.patchTraining(pid, tid, (t) => ({
    status: st.stage === 'error' ? t.status : 'running', stage: st.stage, step: st.step, loss: st.loss, sps: st.sps,
    started: t.started || (st.stage === 'train' ? Date.now() : undefined), samples: st.samples, ckpts: st.ckpts,
    gpu: st.gpu || t.gpu,
  }))
}

async function finalize(keys: TrainKeys, bucket: s3.S3Cfg, pid: string, tid: string, st: PodStatus) {
  const t = lora.get(pid).trainings!.find((x) => x.id === tid)!
  await terminate(keys.key, t.podId!) // под удаляет себя сам; это — на всякий случай
  const tdir = lora.trainingDir(pid, tid)
  // пробные картинки, которые не успели скачать через прокси, — с диска
  for (const s of st.samples) {
    const f = join(tdir, 'samples', s.file)
    if (!existsSync(f) && s.slot != null) await s3.download(bucket, `${dirOf(tid)}/samples/${s.slot}.jpg`, f).catch(() => {})
  }
  if (st.stage === 'done') {
    const local = join(tdir, 'final.safetensors')
    let err: string | undefined
    await s3.download(bucket, `models/loras/${t.loraName}`, local).catch((e) => (err = (e as Error).message))
    lora.patchTraining(pid, tid, { status: 'done', stage: 'done', finished: Date.now(), samples: st.samples, ckpts: st.ckpts,
      local: err ? undefined : local, error: err ? `LoRA на диске RunPod, но скачать копию не вышло: ${err}` : undefined })
  } else {
    lora.patchTraining(pid, tid, { status: 'error', stage: 'error', finished: Date.now(), error: st.error || 'Ошибка обучения', samples: st.samples })
  }
  await cleanupData(bucket, tid, filesOf(pid, tid))
}

export async function stop(keys: TrainKeys, pid: string, tid: string) {
  const t = lora.get(pid).trainings?.find((x) => x.id === tid)
  if (!t) return
  if (t.podId) await terminate(keys.key, t.podId)
  lora.patchTraining(pid, tid, { status: 'stopped', finished: Date.now() })
  if (keys.s3) await cleanupData(await bucketOf(keys), tid, filesOf(pid, tid)).catch(() => {})
}

/** Положить в models/loras выбранное сохранение (шаг) вместо итогового; step = 0 — вернуть итоговое. */
export async function choose(keys: TrainKeys, pid: string, tid: string, step: number) {
  const t = lora.get(pid).trainings?.find((x) => x.id === tid)
  if (!t || t.status !== 'done') throw new Error('Обучение ещё не закончено')
  const bucket = await bucketOf(keys)
  const tdir = lora.trainingDir(pid, tid)
  let file = join(tdir, 'final.safetensors')
  if (step) {
    const c = t.ckpts.find((x) => x.step === step)
    if (!c) throw new Error('Такого сохранения нет')
    file = join(tdir, `step-${step}.safetensors`)
    if (!existsSync(file)) await s3.download(bucket, `${dirOf(tid)}/ckpt-${c.slot}.safetensors`, file)
  }
  if (!existsSync(file)) throw new Error('Нет локальной копии итоговой LoRA')
  await s3.upload(bucket, `models/loras/${t.loraName}`, file, () => {}, () => false)
  return lora.patchTraining(pid, tid, { chosenStep: step || undefined, local: file })
}

/** Удалить запуск: его файлы на диске RunPod (сохранения, картинки) и локально. LoRA в models/loras остаётся. */
export async function removeRun(keys: TrainKeys, pid: string, tid: string) {
  const t = lora.get(pid).trainings?.find((x) => x.id === tid)
  if (t?.podId && ['starting', 'running'].includes(t.status)) await terminate(keys.key, t.podId)
  if (keys.s3 && t) {
    const bucket = await bucketOf(keys)
    const keysToRm = [`${dirOf(tid)}/status.json`, `${dirOf(tid)}/job.json`,
      ...Array.from({ length: CKPT_SLOTS }, (_, i) => `${dirOf(tid)}/ckpt-${i}.safetensors`),
      ...Array.from({ length: SAMPLE_SLOTS }, (_, i) => `${dirOf(tid)}/samples/${i}.jpg`)]
    await Promise.all(keysToRm.map((k) => s3.remove(bucket, k)))
    await cleanupData(bucket, tid, filesOf(pid, tid))
  }
  return lora.removeTraining(pid, tid)
}
