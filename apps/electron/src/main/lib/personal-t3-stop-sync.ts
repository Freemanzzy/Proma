import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { isT3WorkspaceAllowed } from './personal-t3-watch-io'
import { isT3ThreadActive, type T3Query } from './personal-t3-watch'

export function isT3StopSessionAllowed(meta: { archived?: boolean; parentSessionId?: string; sourceDelegationId?: string; sourceAutomationId?: string; workspaceId?: string } | undefined, workspace: { externalAccess?: string } | undefined): boolean {
  return !!meta && !meta.archived && !meta.parentSessionId && !meta.sourceDelegationId && !meta.sourceAutomationId && !!meta.workspaceId && isT3WorkspaceAllowed(workspace)
}

export type T3StopOutcome = 'interrupted' | 'idle' | 'not-configured' | 'reauthorize' | 'renew-failed' | 'offline' | 'timeout' | 'schema-mismatch' | 'failed'
export interface T3StopConnection { url: string; headers: Record<string, string> }
export interface T3StopDependencies {
  enabled: () => boolean
  allowed: (sessionId: string) => boolean | Promise<boolean>
  take: (sessionId: string) => Promise<string[]>
  query: (threadId: string) => Promise<T3Query>
  connection: () => Promise<T3StopConnection | T3StopOutcome>
  interrupt?: (connection: T3StopConnection, threadId: string) => Promise<T3StopOutcome>
  renew?: () => Promise<boolean>
  authWarning?: () => boolean | Promise<boolean>
  feedback: (sessionId: string, outcomes: T3StopOutcome[]) => void
}
/**
 * 真实 T3 v0.1.16 的 interrupt 输入为 { environmentId?, threadId, runId?, reason?, stop?, clientRequestId? }。
 * 只要求：根为普通 object、必需参数恰好只有 threadId、声明了 threadId；不展开 threadId 的品牌/格式约束
 * （服务器会校验）。声明了布尔 `stop` 时返回 'stop'，按 T3 Stop 按钮语义调用（含后台/委派任务）。
 */
export function isT3InterruptSchema(schema: unknown): false | 'stop' | 'interrupt' {
  if (!schema || typeof schema !== 'object') return false
  const s = schema as Record<string, any>
  if (s.type !== 'object' || s.oneOf || s.anyOf || s.allOf || s.not || s.$ref) return false
  if (!s.properties || typeof s.properties !== 'object' || !s.properties.threadId) return false
  if (!Array.isArray(s.required) || s.required.length !== 1 || s.required[0] !== 'threadId') return false
  // threadId 必须是对象 schema：显式 string，或单个 $ref（T3 的品牌 ID）；其余（组合、缺类型、非对象）拒绝。
  const t = s.properties.threadId
  if (!t || typeof t !== 'object' || Array.isArray(t)) return false
  if (t.anyOf || t.oneOf || t.allOf || t.not) return false
  if (t.type === undefined ? typeof t.$ref !== 'string' : t.type !== 'string') return false
  return s.properties.stop?.type === 'boolean' ? 'stop' : 'interrupt'
}
export function classifyT3StopError(error: unknown): T3StopOutcome {
  const e = error as { code?: unknown; message?: string; name?: string }
  if (e?.code === 401 || /\b401\b|unauthorized|凭据已过期|重新授权/i.test(e?.message ?? '')) return 'reauthorize'
  if (/timeout|timed out|超时/i.test(e?.message ?? '') || e?.name === 'TimeoutError') return 'timeout'
  return 'offline'
}
/** Entire handshake + tools/list + interrupt is bounded; renewal is controlled by the caller. */
export async function interruptT3Thread(connection: T3StopConnection, threadId: string, timeoutMs = 15_000, stillAllowed: () => boolean | Promise<boolean> = () => true): Promise<T3StopOutcome> {
  const abort = new AbortController()
  const client = new Client({ name: 'proma-personal-t3-stop', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: connection.headers, redirect: 'error' },
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.any([abort.signal, ...(init?.signal ? [init.signal] : [])]) }),
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (async (): Promise<T3StopOutcome> => {
        await client.connect(transport)
        const tools = await client.listTools({}, { signal: abort.signal, timeout: timeoutMs })
        const tool = tools.tools.find(t => t.name === 't3_thread_interrupt')
        const shape = tool ? isT3InterruptSchema(tool.inputSchema) : false
        if (!shape) return 'schema-mismatch'
        if (!await stillAllowed()) return 'failed'
        if (abort.signal.aborted) return 'timeout'
        const result = await client.callTool({ name: 't3_thread_interrupt', arguments: shape === 'stop' ? { threadId, stop: true } : { threadId } }, undefined, { signal: abort.signal, timeout: timeoutMs })
        return result.isError ? 'failed' : 'interrupted'
      })(),
      new Promise<T3StopOutcome>(resolve => { timer = setTimeout(() => { abort.abort(); resolve('timeout') }, timeoutMs) }),
    ])
  } catch (error) { return classifyT3StopError(error) }
  finally {
    if (timer) clearTimeout(timer)
    abort.abort()
    // Closing local transport only; never terminate another MCP session or wait on Stop.
    void client.close().catch(() => {})
  }
}

/** Called only by explicit desktop/remote Stop, never by run completion or teardown. */
export function createPersonalT3StopSync(d: T3StopDependencies) {
  const inFlight = new Map<string, Promise<void>>()
  return (sessionId: string, userInitiated: boolean, onResult?: (outcomes: T3StopOutcome[]) => void): Promise<void> => {
    // Settings readers may fail; a Stop must always remain usable.
    try { if (!userInitiated || !d.enabled()) return Promise.resolve() } catch { return Promise.resolve() }
    const existing = inFlight.get(sessionId)
    if (existing) return existing
    const run = (async () => {
      const outcomes: T3StopOutcome[] = []
      try {
        if (!await d.allowed(sessionId)) return
        // Detach before querying: Stop cancels future reports even if auth/server fails.
        const ids = await d.take(sessionId)
        if (!ids.length) return
        let connection: T3StopConnection | T3StopOutcome | undefined
        let renewalAttempted = false
        for (const id of ids) {
          if (!await d.allowed(sessionId)) break
          let result: T3Query
          try { result = await d.query(id) } catch { outcomes.push('offline'); continue }
          if (result.kind === 'missing' || result.thread.archived || !isT3ThreadActive(result.thread)) { outcomes.push('idle'); continue }
          const deadline = Date.now() + 30_000
          const bounded = async <T>(operation: () => Promise<T>): Promise<T> => {
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              return await Promise.race([operation(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('T3 Stop timeout')), Math.max(0, deadline - Date.now())) })])
            } finally { if (timer) clearTimeout(timer) }
          }
          const connect = async () => { try { return await bounded(d.connection) } catch (e) { return classifyT3StopError(e) } }
          const attempt = async (): Promise<T3StopOutcome> => {
            connection ??= await connect()
            if (typeof connection === 'string') return connection
            if (!await d.allowed(sessionId) || !d.enabled()) return 'failed'
            return bounded(() => d.interrupt ? d.interrupt(connection as T3StopConnection, id)
              : interruptT3Thread(connection as T3StopConnection, id, Math.min(15_000, Math.max(1, deadline - Date.now())), () => d.enabled() && d.allowed(sessionId)))
          }
          let outcome = await attempt()
          if (outcome === 'reauthorize' && d.renew && !renewalAttempted && d.enabled() && await d.allowed(sessionId)) {
            renewalAttempted = true
            if (await bounded(d.renew)) { connection = undefined; outcome = await attempt() }
          }
          outcomes.push(outcome)
          if (outcome === 'reauthorize' || outcome === 'not-configured') break
        }
      } catch (error) { outcomes.push(classifyT3StopError(error)) }
      finally {
        if (outcomes.length) {
          try { if (await d.authWarning?.()) outcomes.push('renew-failed') } catch { /* Feedback must not break Stop. */ }
          try { d.feedback(sessionId, outcomes) } finally { onResult?.(outcomes) }
        }
      }
    })().catch(() => { /* Feedback/dependency errors must never reach Stop. */ }).finally(() => { inFlight.delete(sessionId) })
    inFlight.set(sessionId, run)
    return run
  }
}
export function formatT3StopFeedback(outcomes: T3StopOutcome[]): string {
  const labels: Record<T3StopOutcome, string> = {
    interrupted: '成功中断', idle: '已空闲或不存在', 'not-configured': '未配置 T3 连接', reauthorize: 'T3 授权缺失或过期，请在 default 工作区 MCP 卡片重新授权',
    'renew-failed': 'T3 授权即将/已经过期，自动续约失败，请在 t3 卡片手动授权',
    offline: 'T3 未运行或不可达', timeout: 'T3 中断超时', 'schema-mismatch': 'T3 interrupt schema 不匹配，未调用', failed: 'T3 中断失败',
  }
  return [...new Set(outcomes)].filter(o => o !== 'reauthorize' || !outcomes.includes('renew-failed')).map(o => `${labels[o]} ${outcomes.filter(x => x === o).length} 个`).join('；')
}
