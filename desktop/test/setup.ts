import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// данные программы — во временной папке: настоящие чаты и настройки не затрагиваются
const dir = mkdtempSync(join(tmpdir(), 'mkp-test-'))
process.env.XDG_DATA_HOME = dir
process.env.APPDATA = dir
process.env.MKP_DATA_WORKER = resolve('src/main/data-worker.ts')
