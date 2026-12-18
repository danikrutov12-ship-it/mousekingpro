import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as sync from '../../src/main/comfysync'
import * as gallery from '../../src/main/gallery'
import type { S3Cfg } from '../../src/main/s3'

// маленький S3: список, чтение, удаление
const disk = new Map<string, { data: Buffer; at: number }>()
const deleted: string[] = []
const server = createServer((q, r) => {
  const u = new URL(q.url!, 'http://x')
  const key = decodeURIComponent(u.pathname.split('/').slice(2).join('/'))
  if (q.method === 'GET' && u.searchParams.has('list-type')) {
    const p = u.searchParams.get('prefix')!
    return r.end([...disk].filter(([k]) => k.startsWith(p)).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.data.length}</Size><LastModified>${new Date(v.at).toISOString()}</LastModified></Contents>`).join(''))
  }
  if (q.method === 'DELETE') {
    disk.delete(key)
    deleted.push(key)
    r.statusCode = 204
    return r.end()
  }
  const f = disk.get(key)
  if (!f) r.statusCode = 404
  r.end(f?.data)
})
let cfg: S3Cfg
const dir = mkdtempSync(join(tmpdir(), 'mkp-comfy-'))
const O = 'comfylab/output/'
const put = (name: string, data: string | Buffer, ago = 60_000) => disk.set((name.startsWith('comfylab') ? '' : O) + name, { data: Buffer.from(data as any), at: Math.floor((Date.now() - ago) / 1000) * 1000 })
const names = () => gallery.list().filter((i) => i.source === 'comfy').map((i) => i.path.slice(dir.length + 1).replace(/\\/g, '/')).sort()

beforeAll(async () => {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  cfg = { access: 'a', secret: 'b', region: 'x', bucket: 'vol', endpoint: `http://127.0.0.1:${(server.address() as any).port}` }
})
afterAll(() => server.close())

describe('результаты ComfyUI в галерее', () => {
  it('забирает новое один раз, пропуская пробы и недописанное', async () => {
    put('a_00001_.png', 'AAA')
    put('Carousel/001/001-01.png', 'c1')
    put('Carousel/001/001-02.png', 'c2')
    put('test_carousel/x.png', 'проба')
    put('свежий.png', 'пишется', 2000)
    put('notes.txt', 'не фото')
    expect(await sync.sync(cfg, dir)).toBe(3)
    expect(await sync.sync(cfg, dir)).toBe(0)
    expect(names()).toEqual(['Carousel/001/001-01.png', 'Carousel/001/001-02.png', 'a_00001_.png'])
    const groups = gallery.list().map((i) => i.group).filter(Boolean)
    expect(new Set(groups).size).toBe(1)
    expect(readdirSync(dir).some((f) => f.endsWith('.part'))).toBe(false)
  })
  it('убранное из галереи не возвращается', async () => {
    const it = gallery.list().find((i) => i.path.endsWith('a_00001_.png'))!
    rmSync(it.path)
    gallery.remove([it.id])
    expect(await sync.sync(cfg, dir)).toBe(0)
  })
  it('очистка: только то, что есть в галерее; модели и воркфлоу не трогает', async () => {
    put('comfylab/user/default/workflows/08.json', '{}')
    put('comfylab/models.png', 'не результат')
    const info = await sync.cleanInfo(cfg)
    expect(info.saved.count).toBe(2)
    expect(info.other.count).toBe(3) // убранный, проба, свежий
    put('появился-позже.png', 'x', 0)
    expect(await sync.clean(cfg, false)).toMatchObject({ count: 2, failed: 0 })
    expect(deleted.sort()).toEqual([O + 'Carousel/001/001-01.png', O + 'Carousel/001/001-02.png'])
    expect(names()).toHaveLength(2) // на компьютере остались
    expect(gallery.list().every((i) => existsSync(i.path))).toBe(true)
  })
  it('без свежего подсчёта не удаляет ничего', async () => {
    expect((await sync.clean(cfg, true)).count).toBe(0)
  })
  it('«и остальные»: файл, появившийся после подсчёта, остаётся', async () => {
    await sync.cleanInfo(cfg)
    put('совсем-новый.png', 'y', 0)
    await sync.clean(cfg, true)
    expect([...disk.keys()].sort()).toEqual(['comfylab/models.png', 'comfylab/user/default/workflows/08.json', O + 'notes.txt', O + 'совсем-новый.png'].sort())
  })
  it('после очистки нумерация начинается заново: новое фото не затирает старое', async () => {
    put('Carousel/001/001-01.png', 'НОВОЕ', 30_000)
    await sync.sync(cfg, dir)
    const same = gallery.list().filter((i) => /001-01/.test(i.path))
    expect(same.map((i) => readFileSync(i.path, 'utf-8')).sort()).toEqual(['c1', 'НОВОЕ'])
  })
  it('повреждённую копию не считает сохранённой', async () => {
    const it = gallery.list().find((i) => readFileSync(i.path, 'utf-8') === 'НОВОЕ')!
    rmSync(it.path)
    const before = await sync.cleanInfo(cfg)
    expect(before.saved.count).toBe(0)
    await sync.pick(cfg, dir, [O + 'Carousel/001/001-01.png'])
    expect((await sync.cleanInfo(cfg)).saved.count).toBe(1)
  })
})

it('промпт, модель и seed из графа ComfyUI', () => {
  const chunk = (t: string, d: Buffer) => {
    const n = Buffer.alloc(4)
    n.writeUInt32BE(d.length)
    return Buffer.concat([n, Buffer.from(t), d, Buffer.alloc(4)])
  }
  const graph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'sub/krea2.safetensors' } },
    2: { class_type: 'Text', inputs: { value: 'девушка на кухне' } }, 3: { class_type: 'Text', inputs: { text: 'watermark, bad anatomy and everything else that is bad' } },
    4: { class_type: 'Settings', inputs: { промт: ['2', 0], seed: 77 } }, 5: { class_type: 'CLIPTextEncode', inputs: { text: ['4', 6] } }, 6: { class_type: 'CLIPTextEncode', inputs: { text: ['3', 0] } },
    7: { class_type: 'KSampler', inputs: { seed: ['4', 2], positive: ['5', 0], negative: ['6', 0] } },
  }
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', Buffer.alloc(13)), chunk('tEXt', Buffer.from('prompt\0' + JSON.stringify(graph).replace('77', '77,"x":NaN'))), chunk('IDAT', deflateSync(''))])
  expect(sync.metaOf(png)).toEqual({ prompt: 'девушка на кухне', model: 'krea2', seed: 77 })
  expect(sync.metaOf(Buffer.from('не png'))).toEqual({ prompt: '' })
})
