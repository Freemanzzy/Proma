import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { createPersonalDelegationWakeController } from './personal-delegation-wake'
import { createPersonalT3WatchController, formatT3Notice, formatT3WakeMessage } from './personal-t3-watch'
import { createT3WatchStorage, isT3WorkspaceAllowed, queryT3Thread, readT3WatchEnabled } from './personal-t3-watch-io'
import { recordPersonalInfo } from './personal-log-writer'

export const isPersonalT3WatchEnabled = () => readT3WatchEnabled(join(getConfigDir(), 'personal-settings.json'))
const log = (message: string) => {
  if (message.startsWith('WARN') || /^(run-error|start-error|dependency-error)/.test(message)) console.warn(`[T3 监视] ${message}`)
  else recordPersonalInfo('T3 监视', message)
}
async function allowed(sessionId: string): Promise<boolean> {
  const { getAgentSessionMeta } = await import('./agent-session-manager')
  const { getAgentWorkspace } = await import('./agent-workspace-manager')
  const meta = getAgentSessionMeta(sessionId)
  return !!meta && !meta.archived && !meta.stoppedByUser && !!meta.workspaceId && isT3WorkspaceAllowed(getAgentWorkspace(meta.workspaceId))
}
// Lazy construction avoids creating config paths or loading state when disabled/imported by tests.
let service: ReturnType<typeof createService> | undefined
function createService() {
  const storage = createT3WatchStorage(join(getConfigDir(), 'personal-t3-watches.json'))
  const wake = createPersonalDelegationWakeController({
    enabled: isPersonalT3WatchEnabled,
    deferWhenRateLimited: true,
    requireDeliveryConfirmation: true,
    cancelConsumedBeforeDelivery: true,
    getParentSession: async (id) => await allowed(id) ? (await import('./agent-session-manager')).getAgentSessionMeta(id) : undefined,
    isBusy: async (id) => (await import('./agent-service')).isAgentSessionBusy(id),
    runAgentHeadless: async (input, callbacks) => {
      const service = await import('./agent-service')
      if (callbacks.isCancelled?.()) return
      return service.runAgentHeadless(input, callbacks)
    },
    formatMessage: records => formatT3WakeMessage(records.map(r => r.title)),
    onSettled: (records, reason) => {
      log(`settled reason=${reason} count=${records.length}`)
      // disabled：功能临时关闭时保留 outbox，重新开启后由下一轮 tick 补发。
      if (reason === 'start-error' || reason === 'not-delivered' || reason === 'disabled') { controller.retry(records.map(r => r.delegationId)); return }
      void controller.acknowledge(records.map(r => r.delegationId)).catch(() => log('WARN acknowledge-failed'))
    },
    log,
  })
  const controller = createPersonalT3WatchController({
    enabled: isPersonalT3WatchEnabled,
    allowed,
    query: id => queryT3Thread(id),
    ...storage,
    notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: formatT3Notice(n), status: n.kind, channelId: '' }),
    cancelNotice: id => wake.markConsumed([id]),
    log,
  })
  return { controller, wake }
}
export async function personalT3WatchAction(sessionId: string, input: { action: string; threadIds?: unknown; note?: unknown }) {
  if (!isPersonalT3WatchEnabled()) throw new Error('T3 监视已关闭。')
  service ??= createService()
  const result = await service.controller.action(sessionId, input)
  // Also handles settings enabled after startup; start is idempotent.
  void service.controller.start().catch(() => log('WARN start-failed; state preserved'))
  return result
}
export function startPersonalT3Watch(): void {
  if (!isPersonalT3WatchEnabled()) return
  service ??= createService()
  void service.controller.start().catch(() => log('WARN start-failed; state preserved'))
}
export function stopPersonalT3Watch(): void {
  service?.controller.stop()
  service?.wake.dispose()
}

/** User Stop must cancel the durable outbox even after meta.stoppedByUser becomes true. */
export async function takePersonalT3WatchesForUserStop(sessionId: string): Promise<string[]> {
  service ??= createService()
  return service.controller.takeForUserStop(sessionId)
}
