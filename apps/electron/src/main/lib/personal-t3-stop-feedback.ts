import { PERSONAL_T3_STOP_CHANNELS, type PersonalT3StopFeedback } from '../../types/personal-t3-stop-feedback'
import type { T3StopOutcome } from './personal-t3-stop-sync'

export function buildPersonalT3StopFeedback(sessionId: string, outcomes: T3StopOutcome[]): PersonalT3StopFeedback | undefined {
  if (!outcomes.length) return undefined
  const count = outcomes.filter(o => o === 'interrupted').length
  const errors: Partial<Record<T3StopOutcome, string>> = {
    'not-configured': '未配置 T3 连接',
    reauthorize: 'T3 授权缺失或已过期，请在 default 工作区 MCP 的 t3 卡片重新授权',
    'renew-failed': 'T3 授权即将/已经过期，自动续约失败，请在 t3 卡片手动授权',
    offline: 'T3 未运行或不可达', timeout: 'T3 中断超时', 'schema-mismatch': 'T3 工具参数不匹配，未调用中断', failed: 'T3 中断失败',
  }
  const failures = [...new Set(outcomes)].flatMap(o => o === 'reauthorize' && outcomes.includes('renew-failed') ? [] : errors[o] ? [errors[o]!] : [])
  const message = [count ? `已中断 T3 线程 ${count} 个` : '', ...failures].filter(Boolean).join('；') || '登记的 T3 线程已空闲或不存在，无需中断'
  return { sessionId, message, tone: failures.length ? 'warning' : count ? 'success' : 'info' }
}
/** The initiating desktop sender is captured by the IPC handler; no fallback window. */
export function personalT3StopFeedbackSender(target: { isDestroyed(): boolean; send(channel: string, value: unknown): void }, sessionId: string, desktop: boolean): ((outcomes: T3StopOutcome[]) => void) | undefined {
  if (!desktop) return undefined
  return outcomes => {
    const value = buildPersonalT3StopFeedback(sessionId, outcomes)
    if (!value || target.isDestroyed()) return
    try { target.send(PERSONAL_T3_STOP_CHANNELS.feedback, value) } catch { /* A closed window must not break Stop. */ }
  }
}
