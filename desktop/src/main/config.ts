// Настройки и пути к данным. Те же файлы, что у версии на Python: ~/.local/share/venice-agent.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import type { Settings } from '@shared/types'

// Linux: ~/.local/share/venice-agent (папка осталась от прежнего названия — так сохраняются чаты и настройки);
// Windows: %APPDATA%\\Mouse King Pro
export const APP_DIR = process.platform === 'win32'
  ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Mouse King Pro')
  : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'venice-agent')
const SETTINGS_FILE = join(APP_DIR, 'settings.json')

export const DEFAULTS: Settings = {
  api_key: '',
  base_url: 'https://api.venice.ai/api/v1',
  text_model: 'deepseek-v4-1-flash-1017-uncensored',
  image_model: '',
  video_model: '',
  temperature: 0.7,
  max_steps: 40,
  tool_mode: 'auto',
  venice_system_prompt: false,
  venice_web_search: 'off',
  safe_mode: false,
  theme: 'system',
  sidebar: true,
  context_budget: 200_000,
  auto_safe_commands: true,
  auto_check: true,
  show_thinking: true,
  allowed_commands: [],
  limit_chat_usd: 0,
  limit_day_usd: 0,
  servers: [],
  tts_model: 'tts-xai-v1',
  tts_voice: '',
  stt_model: 'openai/whisper-large-v3',
  memory_enabled: true,
  mcp_servers: [],
  git_auto: true,
  telegram: { enabled: false },
  schedules: [],
  fast_model: 'deepseek-v4-flash',
  embedding_model: 'text-embedding-qwen3-0-6b',
  notifications: true,
  browser_auto: false,
  autostart: false,
  prompts: [],
  vision_model: '',
  ref_sets: [],
  edit_model: 'qwen-edit-uncensored',
}

let cache: Settings | null = null

/** Личное в настройках: при включённом шифровании лежит в поле private (ключ даёт vault.ts). */
const PRIVATE = ['prompts', 'user_instructions', 'ref_sets', 'schedules', 'servers', 'mcp_servers'] as const
export const privacy: { seal(text: string): string | null | undefined; open(text: string): string | null } = { seal: () => undefined, open: () => null }

function hide(data: Record<string, any>): Record<string, any> {
  const own = Object.fromEntries(PRIVATE.filter((k) => data[k] !== undefined).map((k) => [k, data[k]]))
  const sealed = privacy.seal(JSON.stringify(own))
  const rest = { ...data }
  if (sealed === undefined) {
    delete rest.private
    return rest
  }
  if (!sealed && !rest.private) return rest // включение шифрования прервалось раньше, чем дошло до настроек
  PRIVATE.forEach((k) => delete rest[k])
  if (sealed) rest.private = sealed // null — код ещё не введён: прежнее зашифрованное остаётся на месте
  return rest
}

/** После ввода кода личное становится доступно. */
/** Для синхронизации: личные поля настроек (промпты, инструкции, наборы…). */
export const privateFields = (): Record<string, any> => Object.fromEntries(PRIVATE.map((k) => [k, (loadSettings() as any)[k]]))
export const PRIVATE_FIELDS: readonly string[] = PRIVATE

export const reloadSettings = () => {
  cache = null
  return loadSettings()
}

/** Ключ (Venice или вход в аккаунт) лежит в файле зашифрованным ключом системного хранилища. */
function sealed(saved: Record<string, any>, key: string): Record<string, any> {
  if (!safeStorage.isEncryptionAvailable()) {
    // хранилища в системе нет — остаётся файл, доступный только этому пользователю
    const { api_key_enc: _e, ...rest } = saved
    return { ...rest, api_key: key }
  }
  return { ...saved, api_key: '', api_key_enc: key ? safeStorage.encryptString(key).toString('base64') : '' }
}

const write = (all: Record<string, any>) => {
  const data = hide(all)
  mkdirSync(APP_DIR, { recursive: true })
  const tmp = SETTINGS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, SETTINGS_FILE)
}

export function loadSettings(): Settings {
  if (cache) return cache
  let saved: Record<string, any> = {}
  try {
    saved = JSON.parse(readFileSync(SETTINGS_FILE, 'utf-8'))
  } catch {
    // первый запуск или повреждённый файл — берём значения по умолчанию
  }
  const { api_key_enc: enc, private: own, ...plain } = saved
  if (own) {
    const text = privacy.open(own)
    if (text) Object.assign(saved, JSON.parse(text)), Object.assign(plain, JSON.parse(text))
  }
  cache = { ...DEFAULTS, ...plain } as Settings
  if (cache.api_key && safeStorage.isEncryptionAvailable()) write(sealed(saved, cache.api_key)) // ключ из прежних версий лежал открытым
  else if (enc && !cache.api_key) {
    try {
      cache.api_key = safeStorage.decryptString(Buffer.from(enc, 'base64'))
    } catch {
      // хранилище недоступно или сменилось — зашифрованное значение в файле не трогаем
    }
  }
  if (!cache.api_key) cache.api_key = process.env.VENICE_API_KEY || ''
  return cache
}

export function saveSettings(patch: Partial<Settings>): Settings {
  // читаем файл заново, чтобы не потерять ключи, которые знает только версия на Python
  let saved: Record<string, any> = {}
  try {
    saved = JSON.parse(readFileSync(SETTINGS_FILE, 'utf-8'))
  } catch {
    saved = {}
  }
  cache = { ...loadSettings(), ...patch }
  const next = { ...saved, ...cache }
  // ключ не меняли и прочитать его не удалось — оставляем в файле то, что было
  write(patch.api_key === undefined && !cache.api_key && saved.api_key_enc ? { ...next, api_key: '' } : sealed(next, cache.api_key))
  return cache
}
