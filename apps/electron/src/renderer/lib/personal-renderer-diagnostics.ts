import type { PersonalRendererErrorReport } from '../../types/personal-renderer-diagnostics'

const DEDUPE_WINDOW_MS = 30_000
const MAX_RECENT_SIGNATURES = 100
const MAX_MESSAGE_LENGTH = 300
const MAX_STACK_LENGTH = 1200

const recentSignatures = new Map<string, number>()
let globalHandlersInstalled = false

export function normalizeRendererError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return {
      name: (error.name || 'Error').slice(0, 64),
      message: (error.message || 'Unknown error').slice(0, MAX_MESSAGE_LENGTH),
    }
  }
  if (typeof error === 'string') {
    return {
      name: 'Error',
      message: (error || 'Unknown error').slice(0, MAX_MESSAGE_LENGTH),
    }
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : 'Error'
    const message = typeof record.message === 'string' && record.message.trim()
      ? record.message.trim()
      : String(error)
    return {
      name: name.slice(0, 64),
      message: message.slice(0, MAX_MESSAGE_LENGTH),
    }
  }
  return {
    name: 'Error',
    message: String(error ?? 'Unknown error').slice(0, MAX_MESSAGE_LENGTH),
  }
}

export function resetPersonalRendererErrorDedupeForTests(): void {
  recentSignatures.clear()
}

export function reportPersonalRendererError(
  report: PersonalRendererErrorReport,
  now: () => number = () => Date.now(),
  sender?: (payload: PersonalRendererErrorReport) => Promise<void> | void,
): boolean {
  try {
    const payload: PersonalRendererErrorReport = {
      kind: report.kind,
      ...(report.boundary ? { boundary: report.boundary.slice(0, 40) } : {}),
      name: (report.name || 'Error').slice(0, 64),
      message: (report.message || 'Unknown error').slice(0, MAX_MESSAGE_LENGTH),
      ...(report.componentStack ? { componentStack: report.componentStack.slice(0, MAX_STACK_LENGTH) } : {}),
      ...(report.source ? { source: report.source.slice(0, 200) } : {}),
    }

    const signature = `${payload.kind}:${payload.boundary ?? ''}:${payload.name}:${payload.message}`
    const current = now()
    const previous = recentSignatures.get(signature)
    if (previous !== undefined && current - previous < DEDUPE_WINDOW_MS) {
      return false
    }
    recentSignatures.delete(signature)
    recentSignatures.set(signature, current)
    if (recentSignatures.size > MAX_RECENT_SIGNATURES) {
      const oldestKey = recentSignatures.keys().next().value
      if (oldestKey !== undefined) recentSignatures.delete(oldestKey)
    }

    const invoke =
      sender ??
      ((typeof window !== 'undefined' && window.electronAPI?.reportPersonalRendererError)
        ? (item: PersonalRendererErrorReport) => window.electronAPI.reportPersonalRendererError(item)
        : null)
    if (!invoke) return false

    const result = invoke(payload)
    if (result && typeof (result as Promise<void>).catch === 'function') {
      ;(result as Promise<void>).catch(() => {
        // 诊断上报失败绝不能再次触发未捕获拒绝
      })
    }
    return true
  } catch {
    return false
  }
}

export function installPersonalRendererErrorHandlers(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined =
    typeof window !== 'undefined' ? window : undefined,
  reporter: (report: PersonalRendererErrorReport) => void = (report) => {
    reportPersonalRendererError(report)
  },
): () => void {
  if (!target) return () => {}
  if (target === (typeof window !== 'undefined' ? window : undefined) && globalHandlersInstalled) {
    return () => {}
  }

  const isGlobalWindow = target === (typeof window !== 'undefined' ? window : undefined)
  if (isGlobalWindow) globalHandlersInstalled = true

  const onError = (event: Event): void => {
    const errorEvent = event as ErrorEvent
    const normalized = normalizeRendererError(errorEvent.error ?? errorEvent.message)
    const source = errorEvent.filename
      ? `${errorEvent.filename}${errorEvent.lineno ? `:${errorEvent.lineno}` : ''}`
      : undefined
    reporter({
      kind: 'window-error',
      name: normalized.name,
      message: normalized.message,
      ...(source ? { source } : {}),
    })
  }

  const onUnhandledRejection = (event: Event): void => {
    const rejectionEvent = event as PromiseRejectionEvent
    const normalized = normalizeRendererError(rejectionEvent.reason)
    reporter({
      kind: 'unhandled-rejection',
      name: normalized.name,
      message: normalized.message,
    })
  }

  target.addEventListener('error', onError)
  target.addEventListener('unhandledrejection', onUnhandledRejection)

  return () => {
    target.removeEventListener('error', onError)
    target.removeEventListener('unhandledrejection', onUnhandledRejection)
    if (isGlobalWindow) globalHandlersInstalled = false
  }
}
