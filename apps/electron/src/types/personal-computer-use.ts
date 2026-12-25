export interface PersonalComputerUseSettings { codexComputerUseEnabled: boolean }
export interface PersonalComputerUseStatus { enabled: boolean; available: boolean; reason?: string }

export const PERSONAL_COMPUTER_USE_CHANNELS = {
  get: 'personal-computer-use:get',
  update: 'personal-computer-use:update',
  changed: 'personal-computer-use:changed',
} as const
