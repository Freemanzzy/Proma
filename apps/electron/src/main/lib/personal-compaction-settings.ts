import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { writeTextFileAtomic } from './safe-file'
import {
  PERSONAL_AUTO_COMPACTION_CAP_400K_TOKENS,
  type PersonalCompactionSettings,
} from '../../types/personal-compaction'

export { PERSONAL_AUTO_COMPACTION_CAP_400K_TOKENS } from '../../types/personal-compaction'

const DEFAULT_PERSONAL_COMPACTION_SETTINGS: PersonalCompactionSettings = {
  autoCompactionCap400k: true,
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function defaultSettings(): PersonalCompactionSettings {
  return { ...DEFAULT_PERSONAL_COMPACTION_SETTINGS }
}

/** Strictly read only the primary settings file; never promote .tmp or .bak here. */
function readPrimarySettings(path: string): Record<string, unknown> | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isPlainObject(raw)) throw new Error('invalid settings object')
    return raw
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('个人设置主文件无法安全读取或格式损坏，未自动恢复或覆盖。')
  }
}

function personalSettingsPath(): string {
  return join(getConfigDir(), 'personal-settings.json')
}

export function resolvePersonalCompactionSettings(raw: unknown): PersonalCompactionSettings {
  if (!isPlainObject(raw)) return defaultSettings()
  return {
    autoCompactionCap400k: typeof raw.autoCompactionCap400k === 'boolean'
      ? raw.autoCompactionCap400k
      : DEFAULT_PERSONAL_COMPACTION_SETTINGS.autoCompactionCap400k,
  }
}

export function readPersonalCompactionSettings(path = personalSettingsPath()): PersonalCompactionSettings {
  try {
    return resolvePersonalCompactionSettings(readPrimarySettings(path))
  } catch {
    return defaultSettings()
  }
}

export function savePersonalCompactionSettings(
  updates: Partial<PersonalCompactionSettings>,
  path = personalSettingsPath(),
): PersonalCompactionSettings {
  // This strict read deliberately rejects malformed primary settings instead of replacing them.
  const raw = readPrimarySettings(path) ?? {}
  const current = resolvePersonalCompactionSettings(raw)
  const next: PersonalCompactionSettings = {
    autoCompactionCap400k: typeof updates?.autoCompactionCap400k === 'boolean'
      ? updates.autoCompactionCap400k
      : current.autoCompactionCap400k,
  }
  writeTextFileAtomic(path, JSON.stringify({ ...raw, ...next }, null, 2))
  return next
}

export function resolveEffectiveAutoCompactionTriggerTokens(options: {
  hasFeishuBinding: boolean
  settings?: PersonalCompactionSettings
}): number | undefined {
  const settings = resolvePersonalCompactionSettings(options.settings)
  const triggers: number[] = []
  if (options.hasFeishuBinding) triggers.push(120_000)
  if (settings.autoCompactionCap400k) triggers.push(PERSONAL_AUTO_COMPACTION_CAP_400K_TOKENS)
  return triggers.length > 0 ? Math.min(...triggers) : undefined
}
