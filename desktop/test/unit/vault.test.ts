import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const os = vi.hoisted(() => ({ on: true }))
vi.mock('electron', () => ({ nativeImage: {}, safeStorage: {
  isEncryptionAvailable: () => os.on,
  encryptString: (s: string) => Buffer.from(s, 'utf-8').map((b) => b ^ 0xff),
  decryptString: (b: Buffer) => {
    if (!os.on) throw new Error('нет хранилища')
    return Buffer.from(b.map((x) => x ^ 0xff)).toString('utf-8')
  },
} }))

const PIN = '258013'
let home = ''
/** Программа «запущена заново»: модули с чистого листа, данные прежние. */
const boot = async () => {
  vi.resetModules()
  const m = (n: string) => import(`../../src/main/${n}.ts`)
  return { vault: await m('vault'), migrate: await m('migrate'), store: await m('store'), gallery: await m('gallery'), lock: await m('lock'), config: await m('config'), memory: await m('memory') }
}
type App = Awaited<ReturnType<typeof boot>>
const APP = () => join(home, 'data', process.platform === 'win32' ? 'Mouse King Pro' : 'venice-agent')
const ROOT = () => join(home, 'Общий')
const SECRET = 'секретное описание'
const allText = (dir: string, skip = /before-encryption|vault\.json/) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && !skip.test(join(e.parentPath, e.name))).map((e) => e.name + readFileSync(join(e.parentPath, e.name)).toString('utf-8')).join('\n')

const photo = randomBytes(200_000)
async function fill(): Promise<App> {
  const a = await boot()
  mkdirSync(join(ROOT(), 'generated', 'comfy'), { recursive: true })
  mkdirSync(join(ROOT(), 'uploads', 'архив'), { recursive: true })
  const p = a.store.createProject('Общий', '', ROOT())
  a.store.saveProject({ ...p, default: true })
  const f = join(ROOT(), 'generated', 'sekretnoe-opisanie.png')
  mkdirSync(join(ROOT(), 'снимки'))
  mkdirSync(join(ROOT(), 'сайт'))
  writeFileSync(join(ROOT(), 'снимки', 'a.png'), photo.subarray(9))
  writeFileSync(join(ROOT(), 'сайт', 'logo.png'), 'часть кода')
  writeFileSync(join(ROOT(), 'сайт', 'index.html'), '<img src=logo.png>')
  writeFileSync(f, photo)
  writeFileSync(join(ROOT(), 'generated', 'comfy', 'ComfyUI_1.png'), photo.subarray(0, 70_000))
  writeFileSync(join(ROOT(), 'uploads', 'моё фото.jpg'), photo.subarray(5))
  writeFileSync(join(ROOT(), 'uploads', 'договор.txt'), 'обычный документ')
  writeFileSync(join(ROOT(), 'uploads', 'архив', 'icon.png'), 'часть кода')
  a.gallery.add({ path: f, prompt: SECRET, source: 'generate' })
  a.store.saveChat(p.id, { ...a.store.newChat(), id: 'c1', title: SECRET, messages: [{ role: 'user', content: SECRET, _photos: [join(ROOT(), 'uploads', 'моё фото.jpg')] }, { role: 'assistant', content: 'Готово', _media: [f] }] })
  a.memory.add(SECRET)
  a.config.saveSettings({ prompts: [{ id: '1', title: 'x', text: SECRET }], ref_sets: [{ id: 'r', name: 'n', paths: [f] }], theme: 'dark' })
  expect(a.lock.set(PIN).ok).toBe(true)
  return a
}
function enable(a: App): string {
  const code = a.vault.prepare()
  a.migrate.preview()
  a.migrate.plan()
  a.vault.begin(PIN, code.slice(-4))
  a.lock.rehash(PIN)
  return code
}
const check = (a: App) => {
  const chat = a.store.loadChat(a.store.defaultProject().id, 'c1')!
  expect(chat.title).toBe(SECRET)
  const path = chat.messages[1]._media![0]
  expect(a.vault.read(path).equals(photo)).toBe(true)
  expect(a.gallery.list().find((i: any) => i.path === path)?.prompt).toBe(SECRET) // путь в чате и в галерее один и тот же
  expect(a.vault.read(chat.messages[0]._photos![0]).equals(photo.subarray(5))).toBe(true)
  expect(a.memory.list()[0].text).toBe(SECRET)
  expect(a.config.reloadSettings()).toMatchObject({ theme: 'dark', prompts: [{ text: SECRET }], ref_sets: [{ paths: [path] }] })
  expect(a.store.projects()).toHaveLength(1)
  return path
}

beforeEach(() => {
  os.on = true
  home = mkdtempSync(join(tmpdir(), 'mkp-vault-'))
  process.env.XDG_DATA_HOME = process.env.APPDATA = join(home, 'data')
  return () => rmSync(home, { recursive: true, force: true })
})

describe('шифрование', () => {
  it('включение: на диске нет ни текстов, ни фото, ни имён; после запуска всё читается', async () => {
    let a = await fill()
    enable(a)
    expect(await a.migrate.run(() => {})).toEqual([])
    const disk = allText(home)
    for (const s of [SECRET, 'sekretnoe', 'моё фото', photo.toString('utf-8', 1000, 1040)]) expect(disk.includes(s), s).toBe(false)
    expect(readFileSync(join(ROOT(), 'uploads', 'договор.txt'), 'utf-8')).toBe('обычный документ')
    expect(readFileSync(join(ROOT(), 'uploads', 'архив', 'icon.png'), 'utf-8')).toBe('часть кода')
    // в папке проектов — только код и документы
    expect(readdirSync(ROOT(), { recursive: true }).map(String).sort()).toEqual(['uploads', join('uploads', 'архив'), join('uploads', 'архив', 'icon.png'), join('uploads', 'договор.txt'), 'сайт', join('сайт', 'index.html'), join('сайт', 'logo.png')].sort())
    expect(readFileSync(join(APP(), 'lock.json')).map((b) => b ^ 0xff).toString()).not.toMatch(createHash('sha1').update(PIN).digest('hex'))

    a = await boot()
    a.lock.start(() => {})
    expect(a.lock.locked()).toBe(true)
    // без кода — ошибка, а не «пусто»: иначе программа завела бы новую галерею поверх старой
    expect(() => a.gallery.list()).toThrow()
    expect(() => a.store.defaultProject()).toThrow()
    a.config.saveSettings({ theme: 'dark' })
    expect(a.lock.unlock('111111').ok).toBe(false)
    expect(a.lock.unlock(PIN).ok).toBe(true)
    const path = check(a)
    // старый путь из текста переписки тоже работает
    expect(a.vault.read(join(ROOT(), 'generated', 'sekretnoe-opisanie.png')).equals(photo)).toBe(true)
    // новое шифруется сразу
    const next = a.store.mediaPath(a.vault.mediaDir(ROOT(), 'generated'), 'golaya-pravda.png')
    expect(next.startsWith(a.vault.HIDDEN)).toBe(true)
    expect(a.vault.find(join(ROOT(), a.vault.shown(ROOT(), path)))).toBe(path)
    expect(a.vault.mediaDir(join(home, 'Другой'), 'generated')).toBe(join(home, 'Другой', 'generated'))
    expect(next).not.toContain('pravda')
    a.vault.write(next, photo)
    expect(a.vault.sealedFile(next)).toBe(true)
    expect(a.vault.size(path)).toBe(photo.length)
    // команда агента положила картинку на виду — при следующем запуске она убирается
    writeFileSync(join((mkdirSync(join(ROOT(), 'generated'), { recursive: true }), ROOT()), 'generated', 'plot.png'), photo)
    await a.vault.sweep()
    expect(existsSync(join(ROOT(), 'generated'))).toBe(false)
    expect(a.vault.read(join(ROOT(), 'generated', 'plot.png')).equals(photo)).toBe(true)
    expect([a.vault.takeLoose(), a.vault.takeLoose()]).toEqual([true, false])
    for (const [s, e] of [[0, 10], [65_530, 65_550], [131_000, 200_000], [199_999, 200_000]]) expect(a.vault.readRange(path, s, e).equals(photo.subarray(s, e))).toBe(true)
  })

  it('сбой на любом шаге: после перезапуска работа доводится до конца без потерь', async () => {
    const start = await fill()
    enable(start)
    const snap = join(home, '..', 'snap-' + randomBytes(4).toString('hex'))
    cpSync(home, snap, { recursive: true })
    try {
      const steps = JSON.parse(readFileSync(join(APP(), 'before-encryption', 'plan.json'), 'utf-8')).length as number
      for (let stop = 0; stop <= steps; stop++) {
        for (const half of [false, true]) {
          rmSync(home, { recursive: true, force: true })
          cpSync(snap, home, { recursive: true })
          let a = await boot()
          a.vault.openPin(PIN)
          await a.migrate.run((n: number) => {
            if (n > stop) throw new Error('выключили компьютер')
          }).catch(() => {})
          if (half) {
            // худший миг: исходный файл уже убран, новый ещё не встал на место
            const e = JSON.parse(readFileSync(join(APP(), 'before-encryption', 'plan.json'), 'utf-8')).find((x: any) => existsSync(x.old) && x.dst !== x.src)
            if (e) rmSync(e.dst, { force: true })
          }
          a = await boot()
          a.vault.openPin(PIN)
          a.config.reloadSettings()
          if (a.vault.migrating()) expect(await a.migrate.run(() => {})).toEqual([])
          else if (half) continue
          check(a)
          expect((await a.migrate.verify(() => {})).bad).toEqual([])
        }
      }
    } finally {
      rmSync(snap, { recursive: true, force: true })
    }
  }, 120_000)

  it('новый пользователь: ни настроек, ни чатов, ни фото ещё нет', async () => {
    let a = await boot()
    a.store.createProject('Общий', '', ROOT())
    a.store.defaultProject()
    expect(existsSync(join(APP(), 'settings.json'))).toBe(false)
    a.lock.set(PIN)
    enable(a)
    expect(await a.migrate.run(() => {})).toEqual([])
    a = await boot()
    expect(a.vault.openPin(PIN)).toBe(true)
    expect(a.store.defaultProject().name).toBe('Общий')
  })

  it('подмена и обрезка файла видны, чужой ключ не подходит', async () => {
    const a = await fill()
    enable(a)
    const b = a.vault.encrypt(photo)
    expect(a.vault.decrypt(b).equals(photo)).toBe(true)
    expect(a.vault.decrypt(a.vault.encrypt(Buffer.alloc(0))).length).toBe(0)
    const bad = Buffer.from(b)
    bad[100] ^= 1
    expect(() => a.vault.decrypt(bad)).toThrow()
    expect(() => a.vault.decrypt(b.subarray(0, 32 + 2 * (65536 + 16)))).toThrow() // ровно два куска из четырёх
    expect(a.vault.encrypt(photo).equals(b)).toBe(false)
  })

  it('забытый код и потерянное системное хранилище: помогает код восстановления', async () => {
    let a = await fill()
    const code = enable(a)
    await a.migrate.run(() => {})
    os.on = false
    a = await boot()
    a.lock.start(() => {})
    expect(a.lock.locked()).toBe(true)
    expect(a.lock.unlock(PIN).ok).toBe(false)
    a.lock.forget() // пароль от аккаунта зашифрованное не открывает
    expect(a.lock.locked()).toBe(true)
    expect(a.lock.recover('0000-0000', '999999').ok).toBe(false)
    expect(a.lock.recover(code.toLowerCase().replaceAll('-', ' '), '999999').ok).toBe(true)
    check(a)
    os.on = true
    a = await boot()
    expect(a.vault.openPin('999999')).toBe(true)
    const fresh = a.vault.newCode()
    expect(a.vault.openCode(code)).toBe(false)
    expect(a.vault.openCode(fresh)).toBe(true)
  })

  it('удалённый файл кода не открывает зашифрованную программу', async () => {
    let a = await fill()
    enable(a)
    await a.migrate.run(() => {})
    rmSync(join(APP(), 'lock.json'))
    a = await boot()
    a.lock.start(() => {})
    expect(a.lock.locked()).toBe(true)
    expect(a.lock.remove(PIN).ok).toBe(false)
    expect(a.lock.unlock(PIN).ok).toBe(true)
    expect(a.lock.set('1234', PIN).ok).toBe(false)
    expect(a.lock.set('777777', PIN).ok).toBe(true)
    expect((await boot()).vault.openPin('777777')).toBe(true)
  })

  it('данные, зашифрованные прежней версией прямо в папке проектов, переезжают в скрытую', async () => {
    let a = await fill()
    enable(a)
    await a.migrate.run(() => {})
    a = await boot()
    a.vault.openPin(PIN)
    // как было в прежней версии: всё лежит на виду, отметки hidden нет, папку с одними фото она не трогала
    const plan = JSON.parse(readFileSync(join(APP(), 'before-encryption', 'plan.json'), 'utf-8'))
    const back = new Map<string, string>()
    for (const e of plan) if (e.dst.startsWith(a.vault.HIDDEN)) {
      const to = join(ROOT(), a.vault.shown('', e.dst))
      back.set(e.dst, to)
      mkdirSync(dirname(to), { recursive: true })
      if (e.src.includes('снимки')) writeFileSync(e.src, readFileSync(e.old))
      else renameSync(e.dst, to)
    }
    a.vault.saveMoved(Object.fromEntries(back))
    for (const e of plan) if (back.has(e.dst)) e.dst = back.get(e.dst)
    writeFileSync(join(APP(), 'before-encryption', 'plan.json'), JSON.stringify(plan.filter((e: any) => !e.src.includes('снимки'))))
    rmSync(a.vault.HIDDEN, { recursive: true })
    const meta = JSON.parse(readFileSync(join(APP(), 'vault.json'), 'utf-8'))
    writeFileSync(join(APP(), 'vault.json'), JSON.stringify({ ...meta, hidden: undefined, loose: undefined }))

    a = await boot()
    a.lock.start(() => {})
    expect(a.lock.unlock(PIN).ok).toBe(true)
    a.store.defaultProject()
    await a.vault.sweep()
    expect(readdirSync(ROOT()).sort()).toEqual(['uploads', 'сайт'])
    expect(a.vault.walk(a.vault.HIDDEN)).toHaveLength(4)
    expect(a.vault.walk(a.vault.HIDDEN).every(a.vault.sealedFile)).toBe(true)
    expect(a.vault.takeLoose()).toBe(true)
    expect(a.gallery.list()[0].path.startsWith(a.vault.HIDDEN)).toBe(true)
    check({ ...a, config: { reloadSettings: () => ({ theme: 'dark', prompts: [{ text: SECRET }], ref_sets: [{ paths: [a.store.loadChat(a.store.defaultProject().id, 'c1')!.messages[1]._media![0]] }] }) } } as any)
    const v = await a.migrate.verify(() => {})
    expect([v.bad, v.missing]).toEqual([[], 0])
    // папку с одними фото забираем только в первый раз: позже это может быть часть проекта
    mkdirSync(join(ROOT(), 'icons'))
    writeFileSync(join(ROOT(), 'icons', 'x.png'), 'иконка')
    await a.vault.sweep()
    expect(existsSync(join(ROOT(), 'icons', 'x.png'))).toBe(true)
    await a.migrate.disable(a.gallery.list().map((i: any) => i.path), () => {})
    a = await boot()
    check(a)
  })

  it('незашифрованные копии удаляются только после проверки', async () => {
    let a = await fill()
    enable(a)
    await a.migrate.run(() => {})
    a = await boot()
    a.vault.openPin(PIN)
    const path = check(a)
    const good = readFileSync(path)
    writeFileSync(path, good.subarray(0, good.length - 1))
    await expect(a.migrate.removeOld(() => {})).rejects.toThrow('не прошли проверку')
    expect(a.migrate.oldCopies()).toBeTruthy()
    writeFileSync(path, good)
    expect((await a.migrate.removeOld(() => {})).missing).toBe(0)
    expect(a.migrate.oldCopies()).toBeNull()
    check(a)
  })

  it('повторное включение и смена папки: старые имена ведут к фото, при выключении ничего не забыто', async () => {
    let a = await fill()
    const restart = async () => {
      a = await boot()
      a.vault.openPin(PIN)
      a.config.reloadSettings()
    }
    const off = async () => {
      await a.migrate.disable(a.gallery.list().map((i: any) => i.path), () => {})
      a.lock.rehash(PIN)
      await a.migrate.removeOld(() => {})
      await restart()
    }
    enable(a)
    await a.migrate.run(() => {})
    await restart()
    await off()
    enable(a)
    await a.migrate.run(() => {})
    await restart()
    expect(a.vault.read(join(ROOT(), 'uploads', 'моё фото.jpg')).equals(photo.subarray(5))).toBe(true)
    const next = join(home, 'Другая')
    a.store.saveProject({ ...a.store.defaultProject(), folder: next })
    mkdirSync(join(next, 'generated'), { recursive: true })
    a.vault.write(join(next, 'generated', 'x.png'), photo)
    expect(a.vault.sealedFile(join(next, 'generated', 'x.png'))).toBe(true)
    await restart()
    a.store.defaultProject()
    await a.vault.sweep() // прежняя версия оставляла зашифрованное на виду
    expect(existsSync(join(next, 'generated'))).toBe(false)
    await off()
    for (const f of readdirSync(home, { recursive: true, withFileTypes: true })) if (f.isFile()) expect(a.vault.sealedFile(join(f.parentPath, f.name)), f.name).toBe(false)
  })

  it('выключение возвращает обычные файлы', async () => {
    let a = await fill()
    enable(a)
    await a.migrate.run(() => {})
    a = await boot()
    a.vault.openPin(PIN)
    a.config.reloadSettings()
    await a.migrate.disable(a.gallery.list().map((i: any) => i.path), () => {})
    a.lock.rehash(PIN)
    a = await boot()
    expect(a.vault.enabled()).toBe(false)
    const path = check(a)
    expect(path.startsWith(join(ROOT(), 'generated'))).toBe(true)
    expect(existsSync(join(APP(), 'media'))).toBe(false)
    expect(readdirSync(join(ROOT(), 'снимки'))).toHaveLength(1)
    expect(readFileSync(path).equals(photo)).toBe(true)
    expect(a.lock.unlock('000000').ok).toBe(false)
    expect(a.lock.unlock(PIN).ok).toBe(true)
    for (const f of readdirSync(home, { recursive: true, withFileTypes: true })) if (f.isFile()) expect(a.vault.sealedFile(join(f.parentPath, f.name)), f.name).toBe(false)
    expect((await a.migrate.removeOld(() => {})).bad).toEqual([]) // копии можно убрать и после выключения
    check(a)
  })
})
