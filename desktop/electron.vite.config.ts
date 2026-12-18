import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    // data-worker — отдельный процесс для документов и таблиц (main/data.ts)
    build: { externalizeDeps: true, rollupOptions: { input: { index: resolve('src/main/index.ts'), 'data-worker': resolve('src/main/data-worker.ts') } } },
    resolve: { alias: { '@shared': resolve('src/shared') } },
  },
  preload: {
    build: { externalizeDeps: true, rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } },
  },
  renderer: {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    plugins: [react()],
  },
})
