// EVAL_MODELS="id1,id2" EVAL_BUDGET=1 EVAL_TASKS="график,честность" EVAL_REPEAT=3 VENICE_API_KEY=… npm run eval
// Итог — таблица в консоли и EVAL_OUT (json). Агент работает во временных папках; опасные команды и выход из папки отклоняются.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import { AgentRun } from '@agent'
import type { Message, Model } from '@shared/types'
import { DEFAULTS } from '../src/main/config'
import { Venice } from '../src/main/venice'
import { passes, TASKS, type Result } from './tasks'

const key = process.env.VENICE_API_KEY
if (!key) throw new Error('Нужен VENICE_API_KEY')
const settings = { ...DEFAULTS, api_key: key, max_steps: 25, memory_enabled: false }
const budget = Number(process.env.EVAL_BUDGET || 1)
const all = await new Venice(key, settings.base_url).listModels('text')
const ids = (process.env.EVAL_MODELS || settings.text_model).split(',').map((s) => s.trim())
const models = ids.map((id) => all.find((m) => m.id === id) || (() => { throw new Error(`Нет модели ${id}`) })())
const only = process.env.EVAL_TASKS?.split(',')
const tasks = TASKS.filter((t) => !only || only.includes(t.id))
const repeat = Number(process.env.EVAL_REPEAT || 1)
const rows: { model: string; task: string; ok: boolean; why: string; cost: number; steps: number; seconds: number; tools: string[]; answer: string }[] = []
let spent = 0

async function solve(model: Model, task: (typeof TASKS)[number]) {
  const root = mkdtempSync(join(tmpdir(), 'mkp-eval-'))
  for (const [f, text] of Object.entries(task.files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true })
    writeFileSync(join(root, f), text)
  }
  const messages: Message[] = []
  const ask: Message = { role: 'user', content: task.ask }
  const started = Date.now()
  const run = new AgentRun(settings as any, { id: 'eval', name: 'eval', folder: root, created: 0 }, [ask], model, {
    spendBlock: () => (spent >= budget ? 'day' : null),
    delta: () => {}, thinking: () => {}, output: () => {}, status: () => {},
    message: (m: Message) => {
      messages.push(m)
      spent += m._cost || 0
    },
    approve: async (title: string, _d: string, danger?: string) => !danger && !/ВНЕ ПАПКИ/.test(title),
  } as any, null, 'eval-' + Math.random().toString(36).slice(2), { modelById: (id) => all.find((m) => m.id === id) })
  const timer = setTimeout(() => run.stop(), 400_000)
  await run.run()
  clearTimeout(timer)
  const final = messages.filter((m) => m.role === 'assistant' && !m._error && typeof m.content === 'string' && m.content)
  const result: Result = {
    root, messages, answer: final.map((m) => m.content).join('\n\n'), tools: messages.filter((m) => m.role === 'tool').map((m) => m._name || ''),
    views: messages.flatMap((m: any) => m._data || []),
    read: (f) => {
      try {
        return readFileSync(join(root, f), 'utf-8')
      } catch {
        return ''
      }
    },
    passes: (code) => passes(root, code),
  }
  const error = messages.find((m) => m._error || m._spend)
  const verdict = error ? (error._spend ? 'лимит расходов' : String(error.content).slice(0, 160)) : task.check(result)
  rows.push({ model: model.id, task: task.id, ok: verdict === true, why: verdict === true ? '' : verdict, cost: messages.reduce((n, m) => n + (m._cost || 0), 0),
    steps: result.tools.length, seconds: Math.round((Date.now() - started) / 1000), tools: result.tools, answer: String(final[final.length - 1]?.content || '') })
}

describe('задания', () => {
  for (const m of models) for (const t of tasks) for (let i = 0; i < repeat; i++) it.concurrent(`${m.id} · ${t.id} · ${i + 1}`, () => solve(m, t))
})

afterAll(() => {
  const out = models.map((m) => {
    const r = rows.filter((x) => x.model === m.id)
    const fails = r.filter((x) => !x.ok).map((x) => `${x.task}: ${x.why}`)
    return `${m.id}: ${r.filter((x) => x.ok).length}/${r.length} · $${r.reduce((n, x) => n + x.cost, 0).toFixed(3)} · вызовов ${r.reduce((n, x) => n + x.steps, 0)}${fails.length ? '\n   ✗ ' + fails.join('\n   ✗ ') : ''}`
  })
  console.log('\n' + out.join('\n') + `\nВсего потрачено: $${spent.toFixed(3)}`)
  if (process.env.EVAL_OUT) writeFileSync(process.env.EVAL_OUT, JSON.stringify(rows, null, 1))
})
