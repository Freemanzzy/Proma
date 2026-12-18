import type { PersonalT3StopFeedback } from '../../types/personal-t3-stop-feedback'

/** Narrow, ephemeral toast path: never mutates session state or message history. */
export function showPersonalT3StopFeedback(value: PersonalT3StopFeedback, toast: Record<PersonalT3StopFeedback['tone'], (message: string, options: { duration: number }) => unknown>): void {
  if (!value || typeof value.sessionId !== 'string' || typeof value.message !== 'string' || !value.message || value.message.length > 500 || !['success', 'warning', 'info'].includes(value.tone)) return
  toast[value.tone](value.message, { duration: 6000 })
}
