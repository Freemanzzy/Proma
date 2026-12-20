export interface PersonalCompactionSettings {
  autoCompactionCap400k: boolean
}

export const PERSONAL_AUTO_COMPACTION_CAP_400K_TOKENS = 400_000

export const PERSONAL_COMPACTION_CHANNELS = {
  get: 'personal-compaction:get',
  update: 'personal-compaction:update',
  changed: 'personal-compaction:changed',
} as const
