import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { writeTextFileAtomic } from './safe-file'
import type { PersonalComputerUseSettings } from '../../types/personal-computer-use'

const DEFAULT_PERSONAL_COMPUTER_USE_SETTINGS: PersonalComputerUseSettings = {
  codexComputerUseEnabled: true,
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function defaultSettings(): PersonalComputerUseSettings {
  return { ...DEFAULT_PERSONAL_COMPUTER_USE_SETTINGS }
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

export function resolvePersonalComputerUseSettings(raw: unknown): PersonalComputerUseSettings {
  if (!isPlainObject(raw)) return defaultSettings()
  return {
    codexComputerUseEnabled: typeof raw.codexComputerUseEnabled === 'boolean'
      ? raw.codexComputerUseEnabled
      : DEFAULT_PERSONAL_COMPUTER_USE_SETTINGS.codexComputerUseEnabled,
  }
}

export function readPersonalComputerUseSettings(path = personalSettingsPath()): PersonalComputerUseSettings {
  try {
    return resolvePersonalComputerUseSettings(readPrimarySettings(path))
  } catch {
    return defaultSettings()
  }
}

export function savePersonalComputerUseSettings(
  updates: Partial<PersonalComputerUseSettings>,
  path = personalSettingsPath(),
): PersonalComputerUseSettings {
  // This strict read deliberately rejects malformed primary settings instead of replacing them.
  const raw = readPrimarySettings(path) ?? {}
  const current = resolvePersonalComputerUseSettings(raw)
  const next: PersonalComputerUseSettings = {
    codexComputerUseEnabled: typeof updates?.codexComputerUseEnabled === 'boolean'
      ? updates.codexComputerUseEnabled
      : current.codexComputerUseEnabled,
  }
  writeTextFileAtomic(path, JSON.stringify({ ...raw, ...next }, null, 2))
  return next
}
