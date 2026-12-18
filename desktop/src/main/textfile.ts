// Текстовые файлы без потерь: кодировка (UTF-8 или Windows-1251), метка BOM и переносы строк остаются какими были.
import { readFileSync, writeFileSync } from 'node:fs'

export interface TextFile { text: string; encoding: 'utf-8' | 'windows-1251'; bom: boolean; crlf: boolean }

export function decodeText(data: Buffer): TextFile {
  let text: string
  let encoding: TextFile['encoding'] = 'utf-8'
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    encoding = 'windows-1251'
    text = new TextDecoder('windows-1251').decode(data)
  }
  const bom = text.startsWith('\uFEFF')
  if (bom) text = text.slice(1)
  const crlf = (text.match(/\r\n/g) || []).length
  return { text, encoding, bom, crlf: crlf > 0 && crlf >= (text.match(/(?<!\r)\n/g) || []).length }
}

export const readText = (path: string) => decodeText(readFileSync(path))

let table: Map<string, number> | null = null
/** null — в тексте есть знаки, которых нет в Windows-1251. */
function to1251(text: string): Buffer | null {
  if (!table) {
    const all = new TextDecoder('windows-1251').decode(Uint8Array.from({ length: 256 }, (_, i) => i))
    table = new Map([...all].map((c, i) => [c, i]))
  }
  const out = Buffer.alloc(text.length)
  for (let i = 0; i < text.length; i++) {
    const b = table.get(text[i])
    if (b == null) return null
    out[i] = b
  }
  return out
}

/** Записать в том же виде, что был; нет исходного — обычный UTF-8. */
export function writeText(path: string, text: string, as?: TextFile) {
  if (as?.encoding === 'windows-1251') {
    const data = to1251(text)
    if (data) return writeFileSync(path, data)
  }
  writeFileSync(path, (as?.bom ? '\uFEFF' : '') + text, 'utf-8')
}

/** Переносы строк как в файле. */
export const likeFile = (text: string, f: TextFile) => (f.crlf ? text.replace(/\r?\n/g, '\r\n') : text)

export interface Edit { old_string: string; new_string: string; replace_all?: boolean }
export class EditError extends Error {}

/** Применить правки по очереди: либо все, либо ни одной. */
export function applyEdits(f: TextFile, edits: Edit[]): { text: string; count: number } {
  let text = f.text
  let count = 0
  edits.forEach((e, i) => {
    const at = edits.length > 1 ? `Правка ${i + 1} из ${edits.length}: ` : ''
    const tail = edits.length > 1 ? ' Ни одна правка не применена.' : ''
    if (!e.old_string) throw new EditError(`${at}old_string пустой. Для нового файла используй write_file.${tail}`)
    if (e.old_string === e.new_string) throw new EditError(`${at}old_string и new_string одинаковые.${tail}`)
    // модель видит и пишет \n, а в файле может быть \r\n (Windows) или вперемешку
    const pair = [[e.old_string, e.new_string], [e.old_string, e.new_string].map((s) => s.replace(/\r?\n/g, '\r\n')), [e.old_string, e.new_string].map((s) => s.replace(/\r\n/g, '\n'))]
      .find(([o]) => text.includes(o))
    if (!pair) throw new EditError(`${at}old_string не найден. ${hint(text, e.old_string)}${tail}`)
    const [from, to] = [pair[0], likeFile(pair[1], pair[0].includes('\n') ? { ...f, crlf: pair[0].includes('\r\n') } : f)]
    const n = text.split(from).length - 1
    if (n > 1 && !e.replace_all) throw new EditError(`${at}old_string встречается ${n} раз. Добавь соседние строки или укажи replace_all=true.${tail}`)
    text = e.replace_all ? text.split(from).join(to) : text.replace(from, () => to)
    count += e.replace_all ? n : 1
  })
  return { text, count }
}

/** Похожее место, отличающееся только пробелами: показываем точный текст, чтобы модель не гадала. */
function hint(text: string, old: string): string {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
  const lines = text.split(/\r?\n/)
  const want = old.split(/\r?\n/).map(norm)
  while (want.length && !want[0]) want.shift()
  while (want.length && !want[want.length - 1]) want.pop()
  if (want.length) {
    const flat = lines.map(norm)
    const hits = flat.flatMap((_, i) => (want.every((w, k) => flat[i + k] === w) ? [i] : []))
    if (hits.length === 1) {
      return `Отличие только в пробелах или отступах. В файле (строки ${hits[0] + 1}–${hits[0] + want.length}) точно так:\n${lines.slice(hits[0], hits[0] + want.length).join('\n')}\n`
    }
  }
  return 'Прочитай файл заново и скопируй фрагмент точно, с отступами, без номеров строк.'
}
