// Клиент RunPod: GraphQL аккаунта (поды, диски), сетевой диск с моделями, расходы.
import type { RunpodSpendInfo } from '@shared/types'
import * as s3 from './s3'

export interface RunpodAccount {
  endpoints: { id: string; name: string; networkVolumeId: string | null }[]
  networkVolumes: { id: string; name: string; dataCenterId: string }[]
}

/** Эндпоинты и сетевые диски аккаунта — через GraphQL: он надёжнее REST (rest.runpod.io бывал недоступен целиком). */
export async function account(key: string): Promise<RunpodAccount> {
  const r = await fetch('https://api.runpod.io/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query { myself { endpoints { id name networkVolumeId } networkVolumes { id name dataCenterId } } }' }),
    signal: AbortSignal.timeout(20_000),
  })
  const d = await r.json().catch(() => null)
  const me = d?.data?.myself
  if (!r.ok || !me) throw new Error(r.status === 401 ? 'Ключ RunPod не подошёл' : `RunPod не ответил (${r.status})`)
  return { endpoints: me.endpoints || [], networkVolumes: me.networkVolumes || [] }
}

/** Баланс аккаунта RunPod (GraphQL). */
export async function balance(key: string): Promise<number | null> {
  const r = await fetch('https://api.runpod.io/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query { myself { clientBalance } }' }), signal: AbortSignal.timeout(20_000),
  })
  const d = await r.json().catch(() => null)
  return d?.data?.myself?.clientBalance ?? null
}

/** Расходы без подсчёта картинок (его добавляет index.ts по галерее). */
export type RunpodSpend = Omit<RunpodSpendInfo, 'images'>

async function rest(key: string, path: string) {
  const r = await fetch(`https://rest.runpod.io/v1/${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(`RunPod ${r.status}`)
  return r.json()
}

/** Расходы RunPod: видеокарты (по типам), диск, текущая ставка и баланс. */
export async function spend(key: string): Promise<RunpodSpend> {
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
  const today = now.toISOString().slice(0, 10)
  const q = `bucketSize=day&startTime=${start}&endTime=${now.toISOString()}`
  const [gpu, disk, me] = await Promise.all([
    rest(key, `billing/pods?${q}&grouping=gpuTypeId`) as Promise<{ amount: number; timeBilledMs: number; gpuTypeId: string; time: string }[]>,
    (rest(key, `billing/networkvolumes?${q}`) as Promise<{ amount: number }[]>).catch(() => []),
    fetch('https://api.runpod.io/graphql', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'query { myself { clientBalance currentSpendPerHr } }' }), signal: AbortSignal.timeout(20_000),
    }).then((r) => r.json()).then((d) => d?.data?.myself).catch(() => null),
  ])
  const by = new Map<string, { usd: number; sec: number }>()
  let month = 0, todaySum = 0
  for (const b of gpu) {
    month += b.amount
    if (String(b.time).startsWith(today)) todaySum += b.amount
    const name = String(b.gpuTypeId || '—').replace(/^NVIDIA (GeForce )?/, '')
    const g = by.get(name) || { usd: 0, sec: 0 }
    g.usd += b.amount
    g.sec += (b.timeBilledMs || 0) / 1000
    by.set(name, g)
  }
  return {
    today: todaySum, month, disk: disk.reduce((s, b) => s + (b.amount || 0), 0),
    perHour: me?.currentSpendPerHr ?? null, balance: me?.clientBalance ?? null,
    gpus: [...by].map(([name, g]) => ({ name, ...g })).sort((a, b) => b.usd - a.usd),
  }
}

/** Запрос к GraphQL RunPod (поды, эндпоинты, диски). */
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

/** Имя сетевого диска с моделями и лабораторией (если его нет — берётся первый диск аккаунта). */
export const VOLUME_NAME = 'mouse-king-pro-models'

/** S3 сетевого диска с моделями. */
export async function volumeS3(key: string, keys: { access: string; secret: string } | null): Promise<s3.S3Cfg> {
  if (!keys) throw new Error('Нужен S3-ключ RunPod: Настройки → RunPod')
  const acc = await account(key)
  const vol = acc.networkVolumes.find((v) => v.name === VOLUME_NAME) || acc.networkVolumes[0]
  if (!vol) throw new Error('В аккаунте RunPod нет сетевого диска')
  return s3.runpodS3(keys.access, keys.secret, vol.id, vol.dataCenterId)
}
