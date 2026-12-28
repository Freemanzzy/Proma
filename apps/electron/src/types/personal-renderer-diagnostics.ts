export type PersonalRendererErrorKind =
  | 'error-boundary'
  | 'window-error'
  | 'unhandled-rejection'

export interface PersonalRendererErrorReport {
  kind: PersonalRendererErrorKind
  boundary?: string
  name: string
  message: string
  componentStack?: string
  source?: string
}

export const PERSONAL_RENDERER_DIAGNOSTICS_CHANNELS = {
  reportError: 'personal-renderer-diagnostics:report-error',
} as const
