// Отдельный процесс для тяжёлой работы с данными: текст из PDF/Word/Excel, SQL по таблицам, запись .xlsx/.csv.
// Запускается из main/data.ts на один запрос: зависший запрос снимается вместе с процессом, окно программы не замирает.
// Файл самодостаточный (только npm и node) и без «неисполняемого» TypeScript — тесты запускают его прямо в Node.
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parse } from 'node-html-parser'

export type Cell = string | number | null
export interface TableInfo { name: string; source: string; rows: number; columns: { name: string; type: string }[]; sample: Cell[][]; notes: string[] }
export type DataRequest =
  | { op: 'text'; path: string }
  | { op: 'query'; files: string[]; sql?: string; max: number }
  | { op: 'export'; path: string; title: string; columns: string[]; rows: Cell[][] }
export interface QueryResult { columns: string[]; rows: Cell[][]; total: number; tables: TableInfo[] }

const MAX_FILE = 300 * 1024 * 1024
const SQLITE = new Set(['.db', '.sqlite', '.sqlite3', '.db3'])

// ---------------------------------------------------------------- чтение таблиц

/** Текст файла: UTF-8, UTF-16 с меткой или Windows-1251 (так сохраняет CSV русский Excel). */
function decode(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf)
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return new TextDecoder('windows-1251').decode(buf)
  }
}

/** Разделитель — тот, что чаще и ровнее встречается вне кавычек в первых строках. */
function delimiterOf(text: string): string {
  const lines = text.slice(0, 20_000).replace(/"(?:[^"]|"")*"/g, '').split(/\r?\n/).filter(Boolean).slice(0, 15)
  let best = ','
  let score = 0
  for (const d of [';', '\t', ',', '|']) {
    const n = lines.map((l) => l.split(d).length - 1)
    const min = Math.min(...n)
    const s = min * 100 + n.filter((x) => x === n[0] && x > 0).length
    if (n.length && n[0] > 0 && s > score) {
      best = d
      score = s
    }
  }
  return best
}

export function parseCsv(text: string): { rows: string[][]; delimiter: string } {
  const sep = /^sep=(.)\r?\n/i.exec(text)
  if (sep) text = text.slice(sep[0].length)
  const d = sep ? sep[1] : delimiterOf(text)
  const rows: string[][] = []
  let row: string[] = []
  let i = 0
  const n = text.length
  const endRow = () => {
    if (row.length > 1 || row[0] !== '') rows.push(row)
    row = []
  }
  while (i < n) {
    let v = ''
    if (text[i] === '"') {
      i++
      for (;;) {
        const q = text.indexOf('"', i)
        if (q < 0) {
          v += text.slice(i)
          i = n
          break
        }
        v += text.slice(i, q)
        if (text[q + 1] === '"') {
          v += '"'
          i = q + 2
        } else {
          i = q + 1
          break
        }
      }
    }
    const from = i
    while (i < n && text[i] !== d && text[i] !== '\n') i++
    let tail = text.slice(from, i)
    if (tail.endsWith('\r')) tail = tail.slice(0, -1)
    row.push(v + tail)
    if (text[i] === d) {
      i++
      if (i === n) row.push('')
    } else {
      i++
      endRow()
    }
  }
  if (row.length) endRow()
  return { rows, delimiter: d }
}

// ---------------------------------------------------------------- типы столбцов

const CURRENCY = /\s*(₽|руб\.?|р\.|\$|€|£|₸|₴)\s*$|^\s*(\$|€|£|₽)\s*/gi
const clean = (s: string) => s.trim().replace(CURRENCY, '').replace(/[\u00a0\u202f\u2009 ](?=\d{3}(\D|$))/g, '').replace(/^[−–]/, '-')
const iso = (d: Date) => {
  const s = d.toISOString()
  return s.endsWith('T00:00:00.000Z') ? s.slice(0, 10) : s.slice(0, 19).replace('T', ' ')
}

/** Число из текста; comma — запятая в этом столбце отделяет дробную часть. */
function toNumber(s: string, comma: boolean): number | null {
  let t = clean(s)
  if (comma) t = t.replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')
  else t = t.replace(/,(?=\d{3}(\D|$))/g, '')
  if (!/^-?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(t)) return null
  if (/^-?0\d/.test(t)) return null // 007, телефон, артикул
  if (t.replace(/\D/g, '').length > 15) return null // длинный номер потеряет цифры
  return Number(t)
}
const DATE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
function toDate(s: string): string | null {
  const m = DATE.exec(s.trim())
  if (!m || +m[2] > 12 || +m[1] > 31 || !+m[1] || !+m[2]) return null
  const p = (x: string) => x.padStart(2, '0')
  return `${m[3]}-${p(m[2])}-${p(m[1])}` + (m[4] ? ` ${p(m[4])}:${m[5]}:${m[6] || '00'}` : '')
}

/** Столбец: текст → числа и даты, если это видно по данным. Сомнительное остаётся текстом, о нём — заметка. */
function typed(name: string, values: Cell[], semicolon: boolean, notes: string[]): { type: string; values: Cell[] } {
  const filled = values.filter((v) => v != null && v !== '')
  const texts = filled.filter((v): v is string => typeof v === 'string')
  const blank = (v: Cell) => (v === '' ? null : v)
  if (!filled.length) return { type: 'TEXT', values: values.map(blank) }
  if (texts.length) {
    if (texts.length === filled.length && texts.every((t) => toDate(t))) {
      notes.push(`«${name}»: даты переведены в вид ГГГГ-ММ-ДД`)
      return { type: 'DATE', values: values.map((v) => (v ? toDate(v as string) : null)) }
    }
    // артикулы и телефоны: хотя бы одно значение с ведущим нулём — весь столбец текст
    if (texts.some((t) => /^0\d+$/.test(t.trim()))) return { type: 'TEXT', values: values.map((v) => (v === '' || v == null ? null : String(v))) }
    const withComma = texts.filter((t) => /\d,\d/.test(t)).map(clean)
    const decimal = withComma.some((t) => !/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t))
    const comma = withComma.length > 0 && (decimal || semicolon)
    const nums = values.map((v) => (typeof v === 'string' && v !== '' ? toNumber(v, comma) : v === '' ? null : v))
    const bad = texts.filter((t) => toNumber(t, comma) == null)
    if (bad.length > filled.length * 0.2) return { type: 'TEXT', values: values.map(blank) }
    if (bad.length) {
      notes.push(`«${name}»: ${bad.length} из ${filled.length} значений не числа (${[...new Set(bad)].slice(0, 3).map((b) => `«${b.slice(0, 20)}»`).join(', ')}) — ` +
        `в расчётах отбрось их: WHERE typeof("${name}") IN ('integer','real')`)
      return { type: 'MIXED', values: values.map((v, i) => (typeof nums[i] === 'number' ? nums[i] : blank(v))) }
    }
    values = nums
  }
  return { type: values.every((v) => v == null || Number.isInteger(v)) ? 'INTEGER' : 'REAL', values }
}

/** Строка заголовков: у отчётов из Excel над таблицей бывают название и пустые строки. */
function headerRow(rows: Cell[][]): number {
  const width = (r: Cell[]) => r.filter((c) => c != null && c !== '').length
  const max = Math.max(...rows.slice(0, 50).map(width), 0)
  const at = rows.slice(0, 30).findIndex((r) => width(r) >= Math.max(1, max * 0.6))
  if (at < 0) return -1
  const cells = rows[at].filter((c) => c != null && c !== '')
  const numeric = cells.filter((c) => (typeof c === 'number' || toNumber(String(c), true) != null) && !/^(19|20)\d\d$/.test(String(c)))
  return numeric.length > cells.length / 2 ? -1 : at
}

const ident = (s: string) => '"' + s.replace(/"/g, '""') + '"'

function addTable(db: DatabaseSync, name: string, source: string, rows: Cell[][], semicolon: boolean): TableInfo {
  const notes: string[] = []
  const h = headerRow(rows)
  if (h > 0) notes.push(`заголовки взяты из строки ${h + 1}, строки выше пропущены`)
  if (h < 0 && rows.length) notes.push('строки заголовков нет — столбцы названы col_1, col_2…')
  const body = rows.slice(h + 1)
  // не rows.length в spread: у больших таблиц переполнился бы стек
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0)
  const used = new Set<string>()
  const names: string[] = []
  for (let i = 0; i < width; i++) {
    const base = (h >= 0 ? String(rows[h][i] ?? '') : '').replace(/\s+/g, ' ').trim() || `col_${i + 1}`
    let n = base
    for (let k = 2; used.has(n.toLowerCase()); k++) n = `${base}_${k}`
    used.add(n.toLowerCase())
    names.push(n)
  }
  if (!width) return { name, source, rows: 0, columns: [], sample: [], notes: ['пусто'] }
  const cols = names.map((n, i) => typed(n, body.map((r) => r[i] ?? null), semicolon, notes))
  // «Итого» внутри данных удваивает суммы — предупреждаем
  const totals = body.filter((r) => r.some((c) => typeof c === 'string' && /^\s*(итого|всего|total|grand total)\b/i.test(c.replace(/ё/g, 'е')) || typeof c === 'string' && /^\s*(итого|всего)(\s|:|$)/i.test(c))).length
  if (totals) notes.push(`есть строки «Итого/Всего» (${totals}) — исключи их из сумм, иначе результат удвоится`)
  db.exec(`CREATE TABLE ${ident(name)} (${names.map((n, i) => ident(n) + (cols[i].type === 'MIXED' ? '' : ' ' + (cols[i].type === 'DATE' ? 'TEXT' : cols[i].type))).join(', ')})`)
  const ins = db.prepare(`INSERT INTO ${ident(name)} VALUES (${names.map(() => '?').join(',')})`)
  db.exec('BEGIN')
  for (let r = 0; r < body.length; r++) ins.run(...cols.map((c) => c.values[r]))
  db.exec('COMMIT')
  return { name, source, rows: body.length, columns: names.map((n, i) => ({ name: n, type: cols[i].type })), sample: body.slice(0, 3).map((_, r) => cols.map((c) => c.values[r])), notes }
}

const xlsxCell = (c: unknown): Cell => (c == null ? null : c instanceof Date ? iso(c) : typeof c === 'boolean' ? (c ? 1 : 0) : typeof c === 'number' ? c : String(c))

async function sheets(path: string): Promise<{ name: string; rows: Cell[][] }[]> {
  const ext = extname(path).toLowerCase()
  if (ext === '.xls') throw new Error('Старый формат .xls не читается: открой файл в Excel или LibreOffice и сохрани как .xlsx')
  const read = (await import('read-excel-file/node')).default
  const all = await read(path) as unknown as { sheet: string; data: unknown[][] }[]
  return all.map((s) => ({ name: s.sheet, rows: s.data.map((r) => r.map(xlsxCell)) }))
}

const slug = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 't_$1') || 'table'

// ---------------------------------------------------------------- SQL

function open(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  // встроенные lower/upper/LIKE в SQLite не знают кириллицы: «Москва» и «москва» были бы разными
  const low = (s: unknown) => (s == null ? null : String(s).toLowerCase())
  db.function('lower', { deterministic: true }, low as any)
  db.function('upper', { deterministic: true }, ((s: unknown) => (s == null ? null : String(s).toUpperCase())) as any)
  const cache = new Map<string, RegExp>()
  const like = (p: string, v: string, esc: string): number | null => {
    if (p == null || v == null) return null
    const key = esc + '\0' + p
    let rx = cache.get(key)
    if (!rx) {
      let out = ''
      for (let i = 0; i < p.length; i++) {
        const c = p[i]
        if (esc && c === esc) out += (p[++i] || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        else out += c === '%' ? '[\\s\\S]*' : c === '_' ? '[\\s\\S]' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      }
      cache.set(key, rx = new RegExp(`^${out}$`, 'iu'))
    }
    return rx.test(String(v)) ? 1 : 0
  }
  db.function('like', { deterministic: true }, ((p: any, v: any) => like(p == null ? p : String(p), v, '')) as any)
  db.function('like', { deterministic: true }, ((p: any, v: any, e: any) => like(p == null ? p : String(p), v, String(e))) as any)
  return db
}

async function query(files: string[], sql: string | undefined, max: number): Promise<QueryResult> {
  const db = open()
  const tables: TableInfo[] = []
  const taken = new Set<string>()
  const free = (s: string) => {
    let n = slug(s)
    for (let k = 2; taken.has(n.toLowerCase()); k++) n = `${slug(s)}_${k}`
    taken.add(n.toLowerCase())
    return n
  }
  for (const f of files) {
    if (statSync(f).size > MAX_FILE) throw new Error(`Файл больше 300 МБ: ${basename(f)}`)
    const ext = extname(f).toLowerCase()
    const base = basename(f, extname(f))
    if (SQLITE.has(ext)) {
      const alias = free(base)
      db.prepare(`ATTACH DATABASE ? AS ${ident(alias)}`).run(pathToFileURL(f).href + '?mode=ro')
      const list = db.prepare(`SELECT name FROM ${ident(alias)}.sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name`).all() as { name: string }[]
      for (const { name } of list) {
        const t = `${ident(alias)}.${ident(name)}`
        const columns = (db.prepare(`PRAGMA ${ident(alias)}.table_info(${ident(name)})`).all() as any[]).map((c) => ({ name: c.name, type: c.type || 'ANY' }))
        const st = db.prepare(`SELECT * FROM ${t} LIMIT 3`)
        st.setReturnArrays(true)
        st.setReadBigInts(true)
        tables.push({ name: files.length > 1 ? `${alias}.${name}` : name, source: basename(f), rows: Number((db.prepare(`SELECT count(*) n FROM ${t}`).get() as any).n),
          columns, sample: (st.all() as any[]).map((r) => r.map(out)), notes: [] })
      }
    } else if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls') {
      const all = (await sheets(f)).filter((s) => s.rows.length)
      for (const s of all) tables.push(addTable(db, free(all.length > 1 ? `${base}_${s.name}` : base), `${basename(f)}, лист «${s.name}»`, s.rows, true))
    } else {
      const { rows, delimiter } = parseCsv(decode(readFileSync(f)).replace(/^\uFEFF/, ''))
      tables.push(addTable(db, free(base), basename(f), rows, delimiter === ';'))
    }
  }
  if (!sql) return { columns: [], rows: [], total: 0, tables }
  const body = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '')
  if (!/^(select|with|values|explain)\b/i.test(body)) throw new Error('Разрешены только запросы на чтение: SELECT или WITH')
  db.exec('PRAGMA query_only = 1')
  const st = db.prepare(body)
  st.setReturnArrays(true)
  st.setReadBigInts(true)
  const rows: Cell[][] = []
  let total = 0
  for (const r of st.iterate() as Iterable<any>) {
    if (++total <= max) rows.push(r.map(out))
  }
  return { columns: st.columns().map((c) => c.name), rows, total, tables }
}

/** Значение SQLite → JSON: большие целые — текстом (без потери цифр), двоичные — размером. */
function out(v: unknown): Cell {
  if (typeof v === 'bigint') return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v.toString()
  if (v instanceof Uint8Array) return `[двоичные данные, ${v.length} байт]`
  return v as Cell
}

// ---------------------------------------------------------------- документы

async function pdfText(path: string): Promise<string> {
  const { getDocumentProxy } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(readFileSync(path)))
  const parts: string[] = []
  let chars = 0
  for (let n = 1; n <= pdf.numPages; n++) {
    const items = (await (await pdf.getPage(n)).getTextContent()).items as any[]
    let text = ''
    let y: number | null = null
    let end = 0
    for (const it of items) {
      if (typeof it.str !== 'string') continue
      const [, , , , x, yy] = it.transform
      const h = it.height || Math.abs(it.transform[3]) || 10
      if (it.str.trim()) { // пробелы pdf.js присылает отдельно — ширину промежутка считаем сами
        if (y != null && Math.abs(yy - y) > h * 0.5) text += '\n'
        else if (y != null && x - end > h * 1.2) text += '\t' // широкий промежуток — соседний столбец таблицы
        else if (y != null && x - end > h * 0.15 && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' '
        text += it.str
        y = yy
        end = x + it.width
      }
    }
    chars += text.replace(/\s/g, '').length
    parts.push(`=== Страница ${n} из ${pdf.numPages} ===\n${text.replace(/[ ]*\t[ \t]*/g, '\t').trim()}`)
  }
  if (chars < pdf.numPages * 5) return `В PDF (${pdf.numPages} стр.) нет текстового слоя: это скан или картинки. Прочитать его как текст нельзя.`
  return parts.join('\n\n')
}

/** Word → Markdown: заголовки, списки и таблицы сохраняются. */
async function docxText(path: string): Promise<string> {
  const mammoth: any = (await import('mammoth')).default
  let pictures = 0
  const { value } = await mammoth.convertToHtml({ path }, { convertImage: mammoth.images.imgElement(async () => ({ src: `#${++pictures}` })) })
  const inline = (n: any): string => {
    if (n.nodeType === 3) return n.text
    const s = (n.childNodes || []).map(inline).join('')
    const tag = String(n.rawTagName || '').toLowerCase()
    if (tag === 'strong' && s.trim()) return `**${s.trim()}**`
    if (tag === 'em' && s.trim()) return `*${s.trim()}*`
    if (tag === 'br') return ' '
    if (tag === 'img') return '[картинка]'
    if (tag === 'a' && n.getAttribute('href')?.startsWith('http')) return `[${s}](${n.getAttribute('href')})`
    return tag === 'p' ? s + ' ' : s
  }
  const lines: string[] = []
  const block = (n: any, depth = 0) => {
    const tag = String(n.rawTagName || '').toLowerCase()
    if (/^h[1-6]$/.test(tag)) lines.push('', '#'.repeat(Number(tag[1])) + ' ' + inline(n).trim(), '')
    else if (tag === 'ul' || tag === 'ol') {
      n.childNodes.filter((c: any) => c.rawTagName).forEach((li: any, i: number) => {
        const sub = li.childNodes.filter((c: any) => /^(ul|ol)$/i.test(c.rawTagName || ''))
        const own = li.childNodes.filter((c: any) => !sub.includes(c)).map(inline).join('').trim()
        lines.push('  '.repeat(depth) + (tag === 'ol' ? `${i + 1}. ` : '- ') + own)
        sub.forEach((s: any) => block(s, depth + 1))
      })
    } else if (tag === 'table') {
      const rows = n.querySelectorAll('tr').map((r: any) => r.querySelectorAll('td, th').map((c: any) => inline(c).replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|')))
      rows.forEach((r: string[], i: number) => {
        lines.push(`| ${r.join(' | ')} |`)
        if (!i) lines.push(`|${r.map(() => '---').join('|')}|`)
      })
      lines.push('')
    } else if (inline(n).trim()) lines.push(inline(n).trim(), '')
  }
  parse(value).childNodes.forEach((n: any) => block(n))
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() || '(в документе нет текста)'
}

async function xlsxText(path: string): Promise<string> {
  const all = await sheets(path)
  return all.map((s) => `=== Лист «${s.name}»: строк ${s.rows.length} ===\n` + s.rows.slice(0, 200).map((r, i) => `${i + 1}\t${r.map((c) => c ?? '').join('\t')}`).join('\n') +
    (s.rows.length > 200 ? `\n… ещё ${s.rows.length - 200} строк: считать и искать по всей таблице — через query_data` : '')).join('\n\n')
}

// ---------------------------------------------------------------- запись

async function exportTable(path: string, title: string, columns: string[], rows: Cell[][]) {
  if (extname(path).toLowerCase() === '.csv') {
    // «;» и метка UTF-8 — чтобы русский Excel открыл файл двойным щелчком
    const q = (c: Cell) => {
      const s = c == null ? '' : typeof c === 'number' ? String(c).replace('.', ',') : c
      return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
    }
    writeFileSync(path, '\uFEFF' + [columns, ...rows].map((r) => r.map(q).join(';')).join('\r\n') + '\r\n')
    return
  }
  const write = (await import('write-excel-file/node')).default as any
  const head = columns.map((c) => ({ value: c, type: String, fontWeight: 'bold' }))
  const data = rows.map((r) => r.map((c) => (c == null ? null : typeof c === 'number' ? { value: c, type: Number } : { value: String(c).slice(0, 32_767), type: String })))
  await write([head, ...data], {
    sheet: (title.replace(/[\\/?*[\]:]/g, ' ').trim() || 'Данные').slice(0, 31),
    stickyRowsCount: 1,
    columns: columns.map((c, i) => ({ width: Math.min(50, Math.max(c.length, ...rows.slice(0, 200).map((r) => String(r[i] ?? '').length)) + 2) })),
  }).toFile(path)
}

async function handle(r: DataRequest): Promise<unknown> {
  if (r.op === 'query') return query(r.files, r.sql, r.max)
  if (r.op === 'export') return exportTable(r.path, r.title, r.columns, r.rows)
  const ext = extname(r.path).toLowerCase()
  if (ext === '.pdf') return pdfText(r.path)
  if (ext === '.docx') return docxText(r.path)
  return xlsxText(r.path)
}

if (process.env.MKP_WORKER && process.send) {
  process.once('message', async (r: DataRequest) => {
    let reply: unknown
    try {
      reply = { ok: await handle(r) ?? null }
    } catch (e) {
      reply = { error: String((e as Error)?.message || e) }
    }
    process.send!(reply, () => process.exit(0))
  })
}
