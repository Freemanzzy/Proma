import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { isT3WorkspaceAllowed } from './personal-t3-watch-io'
import type { T3Query } from './personal-t3-watch'

export function isT3StopSessionAllowed(meta: { archived?: boolean; parentSessionId?: string; sourceDelegationId?: string; sourceAutomationId?: string; workspaceId?: string } | undefined, workspace: { externalAccess?: string } | undefined): boolean {
  return !!meta && !meta.archived && !meta.parentSessionId && !meta.sourceDelegationId && !meta.sourceAutomationId && !!meta.workspaceId && isT3WorkspaceAllowed(workspace)
}

export type T3StopOutcome = 'interrupted' | 'idle' | 'not-configured' | 'reauthorize' | 'offline' | 'timeout' | 'schema-mismatch' | 'failed'
export interface T3StopConnection { url: string; headers: Record<string, string> }
export interface T3StopDependencies {
  enabled: () => boolean
  allowed: (sessionId: string) => boolean | Promise<boolean>
  take: (sessionId: string) => Promise<string[]>
  query: (threadId: string) => Promise<T3Query>
  connection: () => Promise<T3StopConnection | T3StopOutcome>
  interrupt?: (connection: T3StopConnection, threadId: string) => Promise<T3StopOutcome>
  feedback: (sessionId: string, outcomes: T3StopOutcome[]) => void
}
/** Fail closed unless the server advertises exactly the expected call shape. */
export function isT3InterruptSchema(schema: unknown, threadId?: string): boolean {
  if (!schema || typeof schema !== 'object') return false
  const s = schema as Record<string, any>
  const p = s.properties?.threadId
  const rootKeys = ['type', 'properties', 'required', 'additionalProperties', '$schema', 'title', 'description']
  const stringKeys = ['type', 'title', 'description', 'minLength', 'maxLength']
  return Object.keys(s).every(k => rootKeys.includes(k)) && !!p && Object.keys(p).every(k => stringKeys.includes(k))
    && (p.minLength === undefined || (Number.isSafeInteger(p.minLength) && p.minLength >= 0 && (threadId === undefined || threadId.length >= p.minLength)))
    && (p.maxLength === undefined || (Number.isSafeInteger(p.maxLength) && p.maxLength >= 0 && (threadId === undefined || threadId.length <= p.maxLength)))
    && s.type === 'object' && !s.oneOf && !s.anyOf && !s.allOf && !s.$ref
    && Array.isArray(s.required) && s.required.length === 1 && s.required[0] === 'threadId'
    && s.properties && Object.keys(s.properties).length === 1
    && s.properties.threadId?.type === 'string' && !s.properties.threadId.$ref
}
export function classifyT3StopError(error: unknown): T3StopOutcome {
  const e = error as { code?: unknown; message?: string; name?: string }
  if (e?.code === 401 || /\b401\b|unauthorized|凭据已过期|重新授权/i.test(e?.message ?? '')) return 'reauthorize'
  if (/timeout|timed out|超时/i.test(e?.message ?? '') || e?.name === 'TimeoutError') return 'timeout'
  return 'offline'
}
/** Entire handshake + tools/list + interrupt is bounded, with no OAuth auto-login. */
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
        if (!tool || !isT3InterruptSchema(tool.inputSchema, threadId)) return 'schema-mismatch'
        if (!await stillAllowed()) return 'failed'
        if (abort.signal.aborted) return 'timeout'
        const result = await client.callTool({ name: 't3_thread_interrupt', arguments: { threadId } }, undefined, { signal: abort.signal, timeout: timeoutMs })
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
        for (const id of ids) {
          if (!await d.allowed(sessionId)) break
          let result: T3Query
          try { result = await d.query(id) } catch { outcomes.push('offline'); continue }
          if (result.kind === 'missing' || result.thread.archived || (result.thread.status !== 'running' && !result.thread.activeRunId)) { outcomes.push('idle'); continue }
          connection ??= await d.connection()
          if (typeof connection === 'string') { outcomes.push(connection); break }
          if (!await d.allowed(sessionId)) break
          outcomes.push(await (d.interrupt ?? ((c, threadId) => interruptT3Thread(c, threadId, 15_000, () => d.enabled() && d.allowed(sessionId))))(connection, id))
        }
      } catch (error) { outcomes.push(classifyT3StopError(error)) }
      finally {
        if (outcomes.length) {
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
    offline: 'T3 未运行或不可达', timeout: 'T3 中断超时', 'schema-mismatch': 'T3 interrupt schema 不匹配，未调用', failed: 'T3 中断失败',
  }
  return [...new Set(outcomes)].map(o => `${labels[o]} ${outcomes.filter(x => x === o).length} 个`).join('；')
}
