// Вложения: копирование в папку проекта, распаковка архивов, текст для модели.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { hashOf } from './gallery'
import { basename, extname, join, relative, sep } from 'node:path'
import type { Attachment } from '@shared/types'
import * as data from './data'
import { mediaPath } from './store'
import * as vault from './vault'
import { decodeText } from './textfile'
import { defaultExtractDir, extract, humanSize, isArchive, treePreview } from './tools'

const MAX_INLINE_TEXT = 30_000 // больше — агент дочитает файл сам по частям
export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
export const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.mkv'])
const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
}

/** таблицы крупнее — описанием (столбцы, типы, примеры), мельче — целиком */
const SMALL_TABLE = 8_000

const inside = (root: string, p: string) => p.startsWith(root + sep)

export function dataUrl(path: string): string {
  const mime = MIME[extname(path).toLowerCase()] || 'application/octet-stream'
  return `data:${mime};base64,${vault.read(path).toString('base64')}`
}

/** Файл с тем же содержимым в папке (сравниваем размер, потом sha256). */
function sameFile(dir: string, src: string): string | null {
  const size = vault.size(src)
  let hash = ''
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    try {
      const st = statSync(p)
      if (!st.isFile() || vault.size(p) !== size) continue
      hash ||= hashOf(src)
      if (hashOf(p) === hash) return p
    } catch {
      // файл исчез — пропускаем
    }
  }
  return null
}

export async function prepare(srcPath: string, rootPath: string): Promise<Attachment> {
  mkdirSync(rootPath, { recursive: true })
  const root = realpathSync(rootPath)
  const src = realpathSync(srcPath)
  if (statSync(src).isDirectory()) return { kind: 'folder', name: basename(src) + '/', path: src }
  let dest = src
  if (!inside(root, src) && !inside(vault.HIDDEN, src)) {
    const isMedia = IMAGE_EXT.has(extname(src).toLowerCase()) || VIDEO_EXT.has(extname(src).toLowerCase())
    const uploads = isMedia ? vault.mediaDir(root, 'uploads') : join(root, 'uploads')
    mkdirSync(uploads, { recursive: true })
    // этот файл уже лежит в uploads (прикрепляли раньше) — берём его, а не делаем ещё одну копию
    dest = sameFile(uploads, src) || mediaPath(uploads, basename(src))
    if (dest !== src && !existsSync(dest)) copyFileSync(src, dest)
    vault.seal(dest)
  }
  const att: Attachment = { kind: 'binary', name: basename(src), path: dest, rel: vault.shown(root, dest), size: vault.size(dest) }
  const ext = extname(dest).toLowerCase()
  if (isArchive(dest)) {
    const target = defaultExtractDir(dest)
    const count = await extract(dest, target)
    Object.assign(att, { kind: 'archive', extracted: relative(root, target), count, tree: treePreview(target, 80) })
  } else if (IMAGE_EXT.has(ext)) att.kind = 'image'
  else if (VIDEO_EXT.has(ext)) att.kind = 'video'
  else if (data.TABLES.has(ext) && (data.DOCS.has(ext) || ext.startsWith('.db') || ext.startsWith('.sqlite') || att.size! > SMALL_TABLE)) {
    // таблица: модели нужны её устройство и предупреждения, а не первые тысячи строк
    try {
      att.text = data.describe((await data.query([dest], undefined, 0)).tables)
      att.kind = 'text'
      att.table = true
    } catch (e) {
      att.text = `Не удалось прочитать: ${(e as Error).message}`
      att.kind = 'text'
    }
  } else if (data.DOCS.has(ext)) {
    try {
      const full = await data.text(dest)
      Object.assign(att, { kind: 'text', truncated: full.length > MAX_INLINE_TEXT, text: full.slice(0, MAX_INLINE_TEXT) })
    } catch (e) {
      Object.assign(att, { kind: 'text', text: `Не удалось прочитать: ${(e as Error).message}` })
    }
  } else {
    const head = readFileSync(dest).subarray(0, MAX_INLINE_TEXT + 1)
    if (!head.subarray(0, 8192).includes(0)) {
      att.kind = 'text'
      att.truncated = head.length > MAX_INLINE_TEXT
      // граница могла разрезать букву — убираем её обломок, чтобы кодировка определилась верно
      let part = head.subarray(0, MAX_INLINE_TEXT)
      if (att.truncated) for (let cut = 0; cut < 4; cut++) {
        const t = decodeText(head.subarray(0, MAX_INLINE_TEXT - cut))
        if (t.encoding === 'utf-8') {
          part = head.subarray(0, MAX_INLINE_TEXT - cut)
          break
        }
      }
      att.text = decodeText(part).text
    }
  }
  return att
}

/** Описание вложений для модели. vision — модель получает картинки в этом сообщении и видит их сама. */
export function notes(list: Attachment[], vision = false): string {
  return list.map((a) => {
    switch (a.kind) {
      case 'text':
        if (a.table) return `[Таблица ${a.rel} (${humanSize(a.size || 0)}). Здесь только её устройство; данные, суммы и выборки — через query_data.]\n${a.text}`
        return `<file path="${a.rel}">\n${a.text}${a.truncated ? '\n[файл обрезан — дочитай через read_file]' : ''}\n</file>`
      case 'archive':
        return `[Архив ${a.name} сохранён как ${a.rel} и распакован в ${a.extracted}/ (${a.count} файлов):\n${a.tree}]`
      case 'folder':
        return `[Пользователь указал папку: ${a.path}]`
      case 'image':
        return vision
          ? `[Прикреплено изображение: ${a.rel} — оно в этом сообщении, ты его видишь; describe_image для него не нужен]`
          : `[Прикреплено изображение: ${a.rel} — ты его НЕ видишь; чтобы посмотреть, вызови describe_image]`
      default:
        return `[Прикреплён файл: ${a.rel} (${humanSize(a.size || 0)})]`
    }
  }).join('\n\n')
}
