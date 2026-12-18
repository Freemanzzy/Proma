import { expect, test } from 'bun:test'
import { buildPersonalT3StopFeedback, personalT3StopFeedbackSender } from './personal-t3-stop-feedback'
import { PERSONAL_T3_STOP_CHANNELS } from '../../types/personal-t3-stop-feedback'
import { showPersonalT3StopFeedback } from '../../renderer/lib/personal-t3-stop-feedback'
import { getWebRemoteChannelPolicy } from './web-remote/full-ui/channel-policy'

test('success and error text are actionable; empty registrations do not produce a toast', () => {
  expect(buildPersonalT3StopFeedback('s', [])).toBeUndefined()
  expect(buildPersonalT3StopFeedback('s', ['interrupted', 'interrupted'])).toMatchObject({ message: '已中断 T3 线程 2 个', tone: 'success' })
  expect(buildPersonalT3StopFeedback('s', ['not-configured'])?.message).toBe('未配置 T3 连接')
  expect(buildPersonalT3StopFeedback('s', ['reauthorize'])?.message).toContain('default 工作区 MCP 的 t3 卡片重新授权')
  expect(buildPersonalT3StopFeedback('s', ['offline'])?.message).toContain('T3 未运行')
  expect(buildPersonalT3StopFeedback('s', ['interrupted', 'timeout'])?.tone).toBe('warning')
})
test('only initiating desktop target receives one ephemeral event; remote/closed windows are not redirected', () => {
  const calls: unknown[][] = []
  let destroyed = false
  const target = { isDestroyed: () => destroyed, send: (...args: unknown[]) => { calls.push(args) } }
  const report = personalT3StopFeedbackSender(target, 'owned-session', true)!
  report(['interrupted'])
  expect(calls).toEqual([[PERSONAL_T3_STOP_CHANNELS.feedback, { sessionId: 'owned-session', message: '已中断 T3 线程 1 个', tone: 'success' }]])
  report([]); expect(calls).toHaveLength(1)
  destroyed = true; report(['offline']); expect(calls).toHaveLength(1)
  expect(personalT3StopFeedbackSender(target, 'remote-session', false)).toBeUndefined()
  expect(getWebRemoteChannelPolicy(PERSONAL_T3_STOP_CHANNELS.feedback)?.level).toBe('denied')
})
test('renderer uses existing sonner interface once and rejects malformed events', () => {
  const calls: string[] = []
  const toast = { success: (s: string) => calls.push(s), warning: (s: string) => calls.push(s), info: (s: string) => calls.push(s) }
  showPersonalT3StopFeedback(buildPersonalT3StopFeedback('s', ['interrupted'])!, toast)
  expect(calls).toEqual(['已中断 T3 线程 1 个'])
  showPersonalT3StopFeedback({ sessionId: 's', tone: 'warning', message: 'x'.repeat(501) }, toast)
  expect(calls).toHaveLength(1)
})
