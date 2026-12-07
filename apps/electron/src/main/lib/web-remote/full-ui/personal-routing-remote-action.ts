/** Routing mutations must never turn an authorization failure into a successful null. */
const ROUTING_MUTATIONS = new Set(['agent:move-session-to-workspace', 'agent:personal-workspace-move-dismiss', 'agent:personal-workspace-move-create'])
export const isPersonalRoutingMutation = (channel: string): boolean => ROUTING_MUTATIONS.has(channel)
function actionError(value: unknown): Error {
  if (value instanceof Error) return value
  const error = value as { reason?: unknown; message?: unknown; needsConfirm?: unknown } | null
  if (error?.needsConfirm) return new Error('远程确认已失效，请重新点击并确认。')
  const text = error?.reason ?? error?.message ?? (typeof value === 'string' ? value : undefined)
  return new Error(typeof text === 'string' && text ? text : '远程操作未完成，请重试。')
}
export async function invokePersonalRoutingRemoteAction(
  request: (token?: string) => Promise<unknown>,
  confirm: (summary: string) => boolean,
  channel: string,
): Promise<unknown> {
  let challenge: { needsConfirm?: boolean; denied?: boolean; token?: string; summary?: string }
  try { return await request() } catch (error) {
    challenge = error as typeof challenge
    if (!challenge || challenge.denied || !challenge.needsConfirm || typeof challenge.token !== 'string' || !challenge.token) throw actionError(error)
  }
  if (!confirm(challenge.summary || `确认执行远程操作：${channel}`)) throw new Error('远程确认已取消或未显示，请保持页面在前台后重试。')
  // One retry only. The gateway rechecks scope and consumes the connection-bound token.
  try { return await request(challenge.token) } catch (error) { throw actionError(error) }
}
