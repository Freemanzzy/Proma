import { join } from 'node:path'
import type { AgentExternalRunSource, AgentSendInput } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe } from './safe-file'
import { recordPersonalInfo } from './personal-log-writer'

export interface DelegationWakeRecord {
  delegationId: string
  parentSessionId: string
  title: string
  status: string
  channelId: string
  modelId?: string
  workspaceId?: string
  permissionMode?: AgentSendInput['permissionModeOverride']
}

interface ParentSession {
  channelId?: string
  modelId?: string
  workspaceId?: string
  permissionMode?: AgentSendInput['permissionModeOverride']
  archived?: boolean
  stoppedByUser?: boolean
}

interface WakeCallbacks {
  source: AgentExternalRunSource
  originSessionId: string
  onError: (error: string) => void
  onComplete: () => void
  onTitleUpdated: (title: string) => void
  onUserMessagePersisted?: () => void
  isCancelled?: () => boolean
}

export interface DelegationWakeDependencies {
  enabled: () => boolean
  getParentSession: (sessionId: string) => ParentSession | undefined | Promise<ParentSession | undefined>
  isBusy: (sessionId: string) => boolean | Promise<boolean>
  runAgentHeadless: (input: AgentSendInput, callbacks: WakeCallbacks) => Promise<void>
  now?: () => number
  coalesceMs?: number
  pollMs?: number
  windowMs?: number
  maxPerHour?: number
  log?: (message: string) => void
  /** Optional personal integrations; delegation defaults remain unchanged. */
  formatMessage?: (records: DelegationWakeRecord[]) => string
  deferWhenRateLimited?: boolean
  requireDeliveryConfirmation?: boolean
  /** T3 only: consumed notices also cancel a dequeued, not-yet-persisted delivery. */
  cancelConsumedBeforeDelivery?: boolean
  onSettled?: (records: DelegationWakeRecord[], reason: string) => void
}

const WINDOW_MS = 60 * 60 * 1000
const COALESCE_MS = 30_000
const MAX_PER_HOUR = 10

export function createPersonalDelegationWakeController(dependencies: DelegationWakeDependencies) {
  const now = dependencies.now ?? Date.now
  const coalesceMs = dependencies.coalesceMs ?? COALESCE_MS
  const pollMs = dependencies.pollMs ?? 1000
  const windowMs = dependencies.windowMs ?? WINDOW_MS
  const maxPerHour = dependencies.maxPerHour ?? MAX_PER_HOUR
  // 正常流转（wake/consumed/queued/run-completed 等）记信息级；只有启动或运行失败记 WARN。
  const logger = dependencies.log ?? ((message: string) => {
    if (/^(?:run-error|start-error|dependency-error)\b/.test(message)) console.warn(`[子任务唤醒] ${message}`)
    else recordPersonalInfo('子任务唤醒', message)
  })
  let disposed = false
  const consumed = new Set<string>()
  const pending = new Map<string, {
    records: DelegationWakeRecord[]
    readyAt: number
    running: boolean
    timer?: ReturnType<typeof setTimeout>
    polling?: ReturnType<typeof setInterval>
  }>()
  const wakeTimes = new Map<string, number[]>()

  function dropPending(parentSessionId: string, item: NonNullable<ReturnType<typeof pending.get>>, reason?: string): void {
    if (item.timer) clearTimeout(item.timer)
    if (item.polling) clearInterval(item.polling)
    pending.delete(parentSessionId)
    if (reason) dependencies.onSettled?.(item.records, reason)
  }

  function markConsumed(ids: string[]): void {
    for (const id of ids) consumed.add(id)
  }

  /** continue_delegation 让委派重新运行：清除旧的“已收回”标记，下次完成才能再次唤醒父会话。 */
  function markRestarted(id: string): void {
    consumed.delete(id)
  }

  async function attempt(parentSessionId: string): Promise<void> {
    const item = pending.get(parentSessionId)
    if (disposed || !item || item.running || now() < item.readyAt) return
    item.running = true
    const log = (reason: string) => logger(`${reason}: parentSessionId=${parentSessionId}`)
    if (!dependencies.enabled()) { log('disabled'); dropPending(parentSessionId, item, 'disabled'); return }

    let meta: ParentSession | undefined
    let busy: boolean
    try {
      meta = await dependencies.getParentSession(parentSessionId)
      if (disposed || pending.get(parentSessionId) !== item) return
      busy = await dependencies.isBusy(parentSessionId)
      if (disposed || pending.get(parentSessionId) !== item) return
    } catch (error) {
      if (disposed || pending.get(parentSessionId) !== item) return
      item.running = false
      log(`dependency-error ${String(error).slice(0, 160)}`)
      if (!item.polling) item.polling = setInterval(() => { void attempt(parentSessionId) }, pollMs)
      return
    }
    if (!meta || meta.archived || !meta.channelId) { log('missing-or-archived'); dropPending(parentSessionId, item, 'missing-or-archived'); return }
    if (meta.stoppedByUser) { log('stopped'); dropPending(parentSessionId, item, 'stopped'); return }
    const ready = item.records.filter((record) => !consumed.has(record.delegationId))
    if (ready.length === 0) { log('consumed'); dropPending(parentSessionId, item, 'consumed'); return }
    if (busy) {
      item.running = false
      log('queued')
      if (!item.polling) item.polling = setInterval(() => { void attempt(parentSessionId) }, pollMs)
      return
    }
    if (item.polling) { clearInterval(item.polling); item.polling = undefined }
    const currentTime = now()
    const recent = (wakeTimes.get(parentSessionId) ?? []).filter((time) => currentTime - time < windowMs)
    wakeTimes.set(parentSessionId, recent)
    if (recent.length >= maxPerHour) {
      if (dependencies.deferWhenRateLimited) {
        log('rate-limited-queued')
        item.running = false
        item.readyAt = recent[0]! + windowMs
        item.timer = setTimeout(() => { void attempt(parentSessionId) }, Math.max(1, item.readyAt - currentTime))
        return
      }
      log('rate-limited'); dropPending(parentSessionId, item, 'rate-limited'); return
    }
    dropPending(parentSessionId, item)
    recent.push(currentTime)
    const notices = ready.map((record) => `- ${record.title}（${record.status}，delegationId=${record.delegationId}）`).join('\n')
    const userMessage = dependencies.formatMessage?.(ready) ?? `【子任务完成·自动通知】以下协作子任务已结束：\n${notices}\n请用 get_delegation_results 读取结果，按原计划复核并继续；若无需继续，简要说明即可。`
    log(`wake count=${ready.length}`)
    if (disposed) return
    let deliveryConfirmed = false
    const isCancelled = () => disposed || (!deliveryConfirmed && dependencies.cancelConsumedBeforeDelivery === true && ready.some(record => consumed.has(record.delegationId)))
    if (isCancelled()) { dependencies.onSettled?.(ready, 'not-delivered'); return }
    try {
      await dependencies.runAgentHeadless({
        sessionId: parentSessionId,
        userMessage,
        channelId: meta.channelId,
        modelId: meta.modelId,
        workspaceId: meta.workspaceId,
        permissionModeOverride: meta.permissionMode,
        // 自动通知是无人值守来源，但父会话不是子会话，必须保留父 Agent 的协作与 MCP 工具。
        triggeredBy: 'external',
        startedAt: currentTime,
      }, {
        // 'bridge' produces the regular run_completed event and generic completion push,
        // while keeping renderer routing independent from delegation-child attention logic.
        source: 'bridge',
        originSessionId: parentSessionId,
        onError: (error) => logger(`run-error: parentSessionId=${parentSessionId} error=${String(error).slice(0, 200)}`),
        onComplete: () => logger(`run-completed: parentSessionId=${parentSessionId}`),
        onTitleUpdated: () => {},
        // 回执即确认：不把确认推迟到整轮模型运行结束，避免正常退出后重启重复投递。
        onUserMessagePersisted: () => {
          if (deliveryConfirmed) return
          deliveryConfirmed = true
          if (dependencies.requireDeliveryConfirmation) dependencies.onSettled?.(ready, 'delivered')
        },
        isCancelled,
      })
      if (disposed) return
      if (dependencies.requireDeliveryConfirmation && deliveryConfirmed) return
      dependencies.onSettled?.(ready, !isCancelled() && (!dependencies.requireDeliveryConfirmation || deliveryConfirmed) ? 'delivered' : 'not-delivered')
    } catch (error) {
      if (disposed) return
      logger(`start-error: parentSessionId=${parentSessionId} error=${String(error).slice(0, 200)}`)
      if (dependencies.requireDeliveryConfirmation && deliveryConfirmed) return
      dependencies.onSettled?.(ready, 'start-error')
    }
  }

  function notifyFinished(record: DelegationWakeRecord): void {
    if (disposed) return
    if (!dependencies.enabled()) { logger(`disabled: delegationId=${record.delegationId}`); return }
    if (consumed.has(record.delegationId)) { logger(`consumed: delegationId=${record.delegationId}`); return }
    let item = pending.get(record.parentSessionId)
    if (!item) {
      item = { records: [], readyAt: 0, running: false }
      pending.set(record.parentSessionId, item)
    }
    if (!item.records.some((entry) => entry.delegationId === record.delegationId)) item.records.push(record)
    item.readyAt = now() + coalesceMs
    if (item.timer) clearTimeout(item.timer)
    item.timer = setTimeout(() => { void attempt(record.parentSessionId) }, coalesceMs)
  }

  function dispose(): void {
    disposed = true
    for (const [id, item] of pending) dropPending(id, item)
  }
  return { markConsumed, markRestarted, notifyFinished, dispose }
}

function isPersonalDelegationAutoWakeEnabled(): boolean {
  try {
    const settings = readJsonFileSafe<{ delegationAutoWake?: unknown }>(join(getConfigDir(), 'personal-settings.json'))
    return settings?.delegationAutoWake !== false
  } catch {
    return true
  }
}

const personalController = createPersonalDelegationWakeController({
  enabled: isPersonalDelegationAutoWakeEnabled,
  getParentSession: async (sessionId) => (await import('./agent-session-manager')).getAgentSessionMeta(sessionId),
  isBusy: async (sessionId) => (await import('./agent-service')).isAgentSessionBusy(sessionId),
  runAgentHeadless: async (input, callbacks) => {
    const service = await import('./agent-service')
    if (callbacks.isCancelled?.()) return
    return service.runAgentHeadless(input, callbacks)
  },
})

export function markPersonalDelegationsConsumed(ids: string[]): void {
  personalController.markConsumed(ids)
}

export function markPersonalDelegationRestarted(delegationId: string): void {
  personalController.markRestarted(delegationId)
}

export function notifyPersonalDelegationFinished(record: DelegationWakeRecord): void {
  personalController.notifyFinished(record)
}
