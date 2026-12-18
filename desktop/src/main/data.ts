// Документы и таблицы: запускает data-worker.ts отдельным процессом и отдаёт его ответ.
import { fork } from 'node:child_process'
import { extname, join } from 'node:path'
import type { Cell, DataRequest, QueryResult, TableInfo } from './data-worker'

export type { Cell, QueryResult, TableInfo }

/** Документы, из которых умеем доставать текст. */
export const DOCS = new Set(['.pdf', '.docx', '.xlsx', '.xlsm'])
/** Файлы, по которым можно делать SQL-запросы. */
export const TABLES = new Set(['.csv', '.tsv', '.xlsx', '.xlsm', '.xls', '.db', '.sqlite', '.sqlite3', '.db3'])
export const extOf = (p: string) => extname(p).toLowerCase()

function call<T>(req: DataRequest, signal?: AbortSignal, seconds = 90): Promise<T> {
  return new Promise((resolve, reject) => {
    // MKP_DATA_WORKER — путь к исходнику для тестов в Node; в программе — собранный файл рядом
    const child = fork(process.env.MKP_DATA_WORKER || join(__dirname, 'data-worker.js'), [], { env: { ...process.env, MKP_WORKER: '1' }, serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    let err = ''
    child.stderr?.on('data', (b) => (err = (err + b).slice(-1000)))
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      child.removeAllListeners()
      child.kill('SIGKILL')
      fn()
    }
    const abort = () => finish(() => reject(new Error('Отменено пользователем.')))
    const timer = setTimeout(() => finish(() => reject(new Error(`Не успели за ${seconds} с — упрости запрос или возьми меньший файл`))), seconds * 1000)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort)
    child.once('message', (m: { ok?: T; error?: string }) => finish(() => (m.error ? reject(new Error(m.error)) : resolve(m.ok as T))))
    child.once('error', (e) => finish(() => reject(e)))
    child.once('exit', (code) => finish(() => reject(new Error(`Обработка данных прервалась (код ${code})${err ? ': ' + err.trim().split('\n').pop() : ''}`))))
    child.send(req)
  })
}

export const text = (path: string, signal?: AbortSignal) => call<string>({ op: 'text', path }, signal)
export const query = (files: string[], sql: string | undefined, max: number, signal?: AbortSignal) => call<QueryResult>({ op: 'query', files, sql, max }, signal)
export const exportTable = (path: string, title: string, columns: string[], rows: Cell[][]) => call<null>({ op: 'export', path, title, columns, rows })

const cell = (c: Cell) => (c == null ? '' : String(c).replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 200))
export const markdown = (columns: string[], rows: Cell[][]) =>
  [`| ${columns.map(cell).join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n')

/** Описание таблиц для модели: имена, типы, примеры и предупреждения. */
export function describe(tables: TableInfo[]): string {
  return tables.map((t) => `Таблица "${t.name}" (${t.source}), строк: ${t.rows}\n` +
    `Столбцы: ${t.columns.map((c) => `"${c.name}" ${c.type}`).join(', ')}` +
    (t.sample.length ? `\nПервые строки:\n${markdown(t.columns.map((c) => c.name), t.sample)}` : '') +
    (t.notes.length ? `\nВнимание:\n${t.notes.map((n) => '- ' + n).join('\n')}` : '')).join('\n\n')
}
