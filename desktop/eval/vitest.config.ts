// Проверочные задания на настоящих моделях Venice (стоят денег): npm run eval
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const src = resolve(process.env.EVAL_SRC || 'src') // другая версия исходников — для сравнения «до и после»
export default defineConfig({
  resolve: { alias: { '@shared': resolve(src, 'shared'), '@agent': resolve(src, 'main/agent.ts'), electron: resolve('test/electron-stub.ts') } },
  test: { include: ['eval/*.eval.ts'], setupFiles: ['test/setup.ts'], testTimeout: 420_000, maxConcurrency: 8, reporters: ['dot'] },
})
