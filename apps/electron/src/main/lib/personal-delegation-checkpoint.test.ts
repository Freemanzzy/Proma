import { describe, expect, test } from 'bun:test'
import type { Agent, AgentEvent } from '@earendil-works/pi-agent-core'
import {
  installPersonalDelegationCheckpoint,
  loadPersonalDelegationCheckpoint,
  isDelegationCheckpointRunEligible,
  resolveDelegationCheckpointSettings,
} from './personal-delegation-checkpoint'

const delegate = 'mcp__collaboration__delegate_agent'
const eligible = { session: {}, collaborationAvailable: true, tools: [{ name: delegate }] }
const notice = (n: number, m: number) => `【Proma 委派检查点】本轮已调用工具 ${n} 次，其中修改文件 ${m} 次，尚未委派子 Agent。请按 Skill subagent-dispatch 重新判断：边界清楚、耗时明显或高风险的实现应派给子 Agent，由你审查；若决定继续自己做，请在给用户的回复里用一句话说明理由。`

function harness(settings: unknown = { enabled: true, toolCalls: 20 }, toolNames = ['read', 'write', delegate], authorized = true) {
  let listener: ((event: AgentEvent) => void | Promise<void>) | undefined
  const logs: unknown[][] = []
  const agent = {
    state: { tools: toolNames.map(name => ({ name })) },
    subscribe(callback: typeof listener) { listener = callback; return () => { listener = undefined } },
  } as unknown as Agent
  const unsubscribe = installPersonalDelegationCheckpoint(agent, {
    sessionId: 'abcdefgh-ignored-suffix', settings: authorized ? settings : undefined,
    onDiagnosticEvent: (event, fields) => { logs.push([event, fields]) },
  })
  async function call(name = 'read', content: unknown = [{ type: 'text', text: 'original' }], isError = false) {
    const result = { content, details: { sentinel: true }, terminate: true, usage: { synthetic: 1 } }
    await listener?.({ type: 'tool_execution_start', toolCallId: 'call', toolName: name, args: {} })
    const event = { type: 'tool_execution_end', toolCallId: 'call', toolName: name, result, isError }
    await listener?.(event as unknown as AgentEvent)
    return event
  }
  return { call, logs, unsubscribe }
}

describe('delegation checkpoint scope and settings', () => {
  test('only a known direct-user main session with a real delegation tool is eligible', async () => {
    expect(isDelegationCheckpointRunEligible(eligible)).toBe(true)
    expect(isDelegationCheckpointRunEligible({ ...eligible, triggeredBy: 'user' })).toBe(true)
    for (const context of [
      { ...eligible, session: undefined },
      { ...eligible, session: { parentSessionId: 'parent' } },
      { ...eligible, session: { sourceDelegationId: 'delegation' } },
      { ...eligible, session: { rootSessionId: 'root' } },
      { ...eligible, session: { delegationDepth: 1 } },
      { ...eligible, session: { sourceAutomationId: 'automation' } },
      { ...eligible, session: { confinedOrigin: true } },
      { ...eligible, triggeredBy: 'automation' as const },
      { ...eligible, triggeredBy: 'delegation' as const },
      { ...eligible, triggeredBy: 'external' as const },
      { ...eligible, automationContext: 'background' },
      { ...eligible, externalAccess: 'confined' },
      { ...eligible, externalAccess: 'read-only' },
      { ...eligible, collaborationAvailable: false },
      { ...eligible, tools: [] },
      { ...eligible, tools: [{ name: 'mcp__collaboration__get_delegation_results' }] },
    ]) {
      expect(isDelegationCheckpointRunEligible(context)).toBe(false)
      const snapshot = loadPersonalDelegationCheckpoint(context, () => ({ delegationCheckpoint: { toolCalls: 1 } }))
      const excluded = harness(snapshot, ['write', delegate], snapshot !== undefined)
      for (let i = 0; i < 21; i++) expect(JSON.stringify(await excluded.call('write'))).not.toContain('【Proma')
      expect(excluded.logs).toEqual([])
    }
  })

  test('settings are read once per main request, never for excluded sessions, and failures default safely', () => {
    let reads = 0
    let current = { delegationCheckpoint: { enabled: false, toolCalls: 7 } }
    const read = () => { reads++; return current }
    expect(loadPersonalDelegationCheckpoint({ ...eligible, externalAccess: 'confined' }, read)).toBeUndefined()
    expect(reads).toBe(0)
    const first = loadPersonalDelegationCheckpoint(eligible, read)
    expect(first).toEqual({ enabled: false, toolCalls: 7 })
    current = { delegationCheckpoint: { enabled: true, toolCalls: 3 } }
    expect(first).toEqual({ enabled: false, toolCalls: 7 })
    expect(loadPersonalDelegationCheckpoint(eligible, read)).toEqual({ enabled: true, toolCalls: 3 })
    expect(reads).toBe(2)
    for (const readSettings of [() => undefined, () => ({}), () => { throw new Error('synthetic unreadable file') }]) {
      expect(loadPersonalDelegationCheckpoint(eligible, readSettings)).toEqual({ enabled: true, toolCalls: 20 })
    }
  })

  test('defaults and invalid fields fall back independently', () => {
    for (const value of [undefined, null, false, [], 'invalid']) {
      expect(resolveDelegationCheckpointSettings(value)).toEqual({ enabled: true, toolCalls: 20 })
    }
    for (const value of [undefined, null, false, '5', 0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(resolveDelegationCheckpointSettings({ enabled: false, toolCalls: value })).toEqual({ enabled: false, toolCalls: 20 })
    }
    expect(resolveDelegationCheckpointSettings({ enabled: 'false', toolCalls: 3 })).toEqual({ enabled: true, toolCalls: 3 })
  })
})

describe('delegation checkpoint run', () => {
  test('no trigger before the threshold, or without an edit even after the threshold', async () => {
    const a = harness()
    await a.call('write')
    for (let i = 1; i < 19; i++) expect(JSON.stringify(await a.call())).not.toContain('【Proma')
    expect(a.logs).toEqual([])
    const b = harness()
    for (let i = 0; i < 25; i++) await b.call('bash')
    expect(b.logs).toEqual([])
    expect(JSON.stringify(await b.call('edit'))).toContain(notice(26, 1))
  })

  test('all tools including MCP count; only exact Pi edit/write names count as file edits', async () => {
    const a = harness({ toolCalls: 3 })
    await a.call('mcp__service__lookup')
    await a.call('mcp__service__write')
    expect(JSON.stringify(await a.call('bash'))).not.toContain('【Proma')
    expect(JSON.stringify(await a.call('write'))).toContain(notice(4, 1))
  })

  test('appends exactly once to the final text block of only the just-finished result', async () => {
    const a = harness({ toolCalls: 2 })
    const old = await a.call('edit')
    const content = [{ type: 'text', text: 'first' }, { type: 'text', text: 'last' }]
    const current = await a.call('read', content)
    expect(current.result.content).toEqual([{ type: 'text', text: 'first' }, { type: 'text', text: `last\n\n${notice(2, 1)}` }])
    expect(content).toEqual([{ type: 'text', text: 'first' }, { type: 'text', text: 'last' }])
    expect(JSON.stringify(old)).not.toContain('【Proma')
    expect(JSON.stringify(await a.call('write'))).not.toContain('【Proma')
    expect(a.logs).toEqual([['delegation-checkpoint', { session: 'abcdefgh', tools: 2, edits: 1 }]])
  })

  test('a new run counts independently even for the same session', async () => {
    const a = harness({ toolCalls: 2 })
    await a.call('write'); await a.call()
    a.unsubscribe()
    const b = harness({ toolCalls: 2 })
    expect(JSON.stringify(await b.call())).not.toContain('【Proma')
    expect(JSON.stringify(await b.call('edit'))).toContain(notice(2, 1))
  })

  test('delegation before the threshold suppresses the checkpoint, including MCP prefixes', async () => {
    for (const name of ['delegate_agent', 'delegate_agents', delegate, 'mcp__collaboration__delegate_agents', 'mcp__server__delegate_agent']) {
      const a = harness({ toolCalls: 2 })
      await a.call(name)
      expect(JSON.stringify(await a.call('write'))).not.toContain('【Proma')
      expect(a.logs).toEqual([])
    }
  })

  test('a delegation after the checkpoint logs followed once; ignoring it adds no log', async () => {
    const a = harness({ toolCalls: 1 })
    await a.call('edit')
    await a.call(delegate)
    await a.call('mcp__collaboration__delegate_agents')
    expect(a.logs).toEqual([
      ['delegation-checkpoint', { session: 'abcdefgh', tools: 1, edits: 1 }],
      ['delegation-checkpoint-followed', { session: 'abcdefgh' }],
    ])
  })

  test('disabled, missing authorization snapshot or no active delegation tool never triggers', async () => {
    for (const a of [harness({ enabled: false, toolCalls: 1 }), harness(undefined, ['write', delegate], false), harness({ toolCalls: 1 }, ['write'])]) {
      for (let i = 0; i < 22; i++) expect(JSON.stringify(await a.call('write'))).not.toContain('【Proma')
      expect(a.logs).toEqual([])
    }
  })

  test('no text block adds one; error state, details, usage and termination are preserved', async () => {
    for (const content of [[], undefined, [{ type: 'image', data: 'synthetic', mimeType: 'image/png' }]]) {
      const a = harness({ toolCalls: 1 })
      // Explicitly override the default argument for the absent-content case.
      const event = await a.call('edit', content ?? null, true)
      expect(event.isError).toBe(true)
      expect(event.result.details).toEqual({ sentinel: true })
      expect(event.result.usage).toEqual({ synthetic: 1 })
      expect(event.result.terminate).toBe(true)
      const expected = [...(content ?? []), { type: 'text', text: notice(1, 1) }]
      expect(event.result.content).toEqual(expected)
    }
  })
})
