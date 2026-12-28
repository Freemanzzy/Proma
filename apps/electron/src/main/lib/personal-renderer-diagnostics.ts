import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import {
  PERSONAL_RENDERER_DIAGNOSTICS_CHANNELS,
  type PersonalRendererErrorKind,
} from '../../types/personal-renderer-diagnostics'
import { recordPersonalInfo, sanitizePersonalLogSummary } from './personal-log-writer'

const ALLOWED_KINDS = new Set<PersonalRendererErrorKind>([
  'error-boundary',
  'window-error',
  'unhandled-rejection',
])

const SAFE_BOUNDARY_RE = /^[A-Za-z0-9:_-]{1,40}$/
const SAFE_NAME_RE = /^[A-Za-z0-9_$.:-]{1,64}$/
const SAFE_COMPONENT_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,40}$/
const MAX_COMPONENT_TRAIL = 6
const INTERNAL_CONSOLE_SKIP_PREFIXES = [
  '[PersonalRendererDiagnostics]',
  '[TabErrorBoundary]',
]

export function isTrustedDesktopRendererUrl(url: string): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'file:') return parsed.host === '' || parsed.host === 'localhost'
    return parsed.origin === 'http://127.0.0.1:5173'
  } catch {
    return false
  }
}

export function extractSafeSourceTag(sourceId?: string, lineNumber?: number): string {
  if (!sourceId || typeof sourceId !== 'string') return ''
  const withoutQuery = sourceId.split(/[?#]/, 1)[0] ?? ''
  const segments = withoutQuery.split(/[\\/]/).filter(Boolean)
  const fileName = segments.length > 0 ? segments[segments.length - 1]! : ''
  const safeFile = fileName.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
  if (!safeFile) return ''
  if (typeof lineNumber === 'number' && Number.isSafeInteger(lineNumber) && lineNumber > 0) {
    return `${safeFile}:${lineNumber}`
  }
  return safeFile
}

export function extractSafeComponentTrail(componentStack?: string): string {
  if (!componentStack || typeof componentStack !== 'string') return ''
  const names: string[] = []
  for (const rawLine of componentStack.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*at\s+([A-Za-z_$][A-Za-z0-9_$.]*)/)
    const candidate = match?.[1]
    if (!candidate || !SAFE_COMPONENT_NAME_RE.test(candidate)) continue
    names.push(candidate)
    if (names.length >= MAX_COMPONENT_TRAIL) break
  }
  return names.join('<')
}

export function formatPersonalRendererErrorSummary(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const value = input as Record<string, unknown>
  const kind = value.kind
  if (typeof kind !== 'string' || !ALLOWED_KINDS.has(kind as PersonalRendererErrorKind)) {
    return null
  }

  const rawBoundary = typeof value.boundary === 'string' ? value.boundary.trim() : ''
  const boundary = rawBoundary && SAFE_BOUNDARY_RE.test(rawBoundary) ? rawBoundary : ''

  const rawName = typeof value.name === 'string' ? value.name.trim() : 'Error'
  const safeName = SAFE_NAME_RE.test(rawName)
    ? rawName
    : (sanitizePersonalLogSummary(rawName).slice(0, 48) || 'Error')

  const rawMessage = typeof value.message === 'string' ? value.message : ''
  const safeMessage = sanitizePersonalLogSummary(rawMessage).slice(0, 140) || 'no message'
  const safeTrail = extractSafeComponentTrail(
    typeof value.componentStack === 'string' ? value.componentStack : undefined,
  )
  const safeSource = extractSafeSourceTag(
    typeof value.source === 'string' ? value.source : undefined,
  )

  const parts = [`event=renderer-error`, `kind=${kind}`]
  if (boundary) parts.push(`boundary=${boundary}`)
  parts.push(`name=${safeName}`)
  if (safeTrail) parts.push(`stack=${safeTrail}`)
  if (safeSource) parts.push(`src=${safeSource}`)
  parts.push(`msg=${safeMessage}`)
  return parts.join(' ')
}

export interface ConsoleMessageDetailsLike {
  level?: string | number
  message?: string
  lineNumber?: number
  sourceId?: string
}

export function formatPersonalConsoleErrorSummary(details: ConsoleMessageDetailsLike): string | null {
  const isError = details.level === 'error' || details.level === 3
  if (!isError) return null
  const rawMessage = typeof details.message === 'string' ? details.message : ''
  if (!rawMessage.trim()) return null
  // 由主动上报链路输出的内部诊断日志不重复写入
  if (INTERNAL_CONSOLE_SKIP_PREFIXES.some((prefix) => rawMessage.includes(prefix))) return null

  const safeSource = extractSafeSourceTag(details.sourceId, details.lineNumber)
  const safeMessage = sanitizePersonalLogSummary(rawMessage).slice(0, 170) || 'no message'
  const parts = ['event=renderer-console-error']
  if (safeSource) parts.push(`src=${safeSource}`)
  parts.push(`msg=${safeMessage}`)
  return parts.join(' ')
}

export interface RendererDiagnosticsSinks {
  recordError: (summary: string) => void
  recordInfo: (summary: string) => void
}

const defaultSinks: RendererDiagnosticsSinks = {
  recordError: (summary) => console.error(`[渲染诊断] ${summary}`),
  recordInfo: (summary) => recordPersonalInfo('服务诊断', summary),
}

export function attachPersonalRendererDiagnostics(
  win: BrowserWindow,
  sinks: RendererDiagnosticsSinks = defaultSinks,
  now: () => number = () => Date.now(),
): void {
  let unresponsiveStartedAt: number | null = null

  // Electron 43 uses Event<WebContentsConsoleMessageEventParams> as the first argument;
  // keep a fallback for the legacy (event, level, message, line, sourceId) signature in tests.
  win.webContents.on('console-message', (...args: unknown[]) => {
    const first = args[0] as (ConsoleMessageDetailsLike & Record<string, unknown>) | undefined
    const details: ConsoleMessageDetailsLike =
      first && (typeof first.level === 'string' || typeof first.level === 'number')
        ? {
            level: first.level,
            message: typeof first.message === 'string' ? first.message : undefined,
            lineNumber: typeof first.lineNumber === 'number' ? first.lineNumber : undefined,
            sourceId: typeof first.sourceId === 'string' ? first.sourceId : undefined,
          }
        : {
            level: typeof args[1] === 'number' || typeof args[1] === 'string' ? args[1] : undefined,
            message: typeof args[2] === 'string' ? args[2] : undefined,
            lineNumber: typeof args[3] === 'number' ? args[3] : undefined,
            sourceId: typeof args[4] === 'string' ? args[4] : undefined,
          }

    const summary = formatPersonalConsoleErrorSummary(details)
    if (summary) sinks.recordError(summary)
  })

  win.on('unresponsive', () => {
    if (unresponsiveStartedAt === null) unresponsiveStartedAt = now()
    sinks.recordInfo('event=window-unresponsive')
  })

  win.on('responsive', () => {
    const durationMs =
      unresponsiveStartedAt === null ? 0 : Math.max(0, Math.round(now() - unresponsiveStartedAt))
    unresponsiveStartedAt = null
    sinks.recordInfo(`event=window-responsive durationMs=${durationMs}`)
  })

  win.on('closed', () => {
    unresponsiveStartedAt = null
  })
}

export function registerPersonalRendererDiagnosticsIpc(
  ipc: Pick<IpcMain, 'handle'>,
  sinks: Pick<RendererDiagnosticsSinks, 'recordError'> = defaultSinks,
): void {
  ipc.handle(
    PERSONAL_RENDERER_DIAGNOSTICS_CHANNELS.reportError,
    (event: IpcMainInvokeEvent, input: unknown): void => {
      const url = event.senderFrame?.url ?? ''
      if (!isTrustedDesktopRendererUrl(url)) return
      const summary = formatPersonalRendererErrorSummary(input)
      if (!summary) return
      sinks.recordError(summary)
    },
  )
}
