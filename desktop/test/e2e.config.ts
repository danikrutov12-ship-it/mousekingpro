import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// проверки в настоящих программах (браузер): запускаются отдельно, не в npm test
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: { include: ['test/*.e2e.test.ts'], testTimeout: 60_000, fileParallelism: false },
})
