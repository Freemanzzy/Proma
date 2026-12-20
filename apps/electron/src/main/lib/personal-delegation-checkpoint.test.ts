import { describe, expect, test } from 'bun:test'
import type { Agent, AgentEvent } from '@earendil-works/pi-agent-core'
import {
  CONFIRM_SELF_EXECUTION_TOOL_NAME,
  PRE_WRITE_GATE_BLOCKED_MESSAGE,
  createPersonalDelegationGateController,
  installPersonalDelegationCheckpoint,
  isDelegationCheckpointRunEligible,
  isDelegationGateCodeWritePath,
  loadPersonalDelegationCheckpoint,
  resolveDelegationCheckpointSettings,
  type PersonalDelegationGateController,
} from './personal-delegation-checkpoint'

const delegate = 'mcp__collaboration__delegate_agent'
const eligible = { session: {}, collaborationAvailable: true, tools: [{ name: delegate }] }
const noticeWithEdits = (n: number, m: number) => `【Proma 委派检查点】本轮已调用工具 ${n} 次，其中修改文件 ${m} 次，尚未委派子 Agent。请按 Skill subagent-dispatch 重新判断：边界清楚、耗时明显或高风险的实现应派给子 Agent，由你审查；若决定继续自己做，请在给用户的回复里用一句话说明理由。`
const noticeWithoutEdits = (n: number) => `【Proma 委派检查点】本轮已调用工具 ${n} 次，尚未委派子 Agent。请按 Skill subagent-dispatch 重新判断：边界清楚、耗时明显或高风险的任务应派给子 Agent，由你审查；若决定继续自己做，请在给用户的回复里用一句话说明理由。`

function harness(
  settings: unknown = { enabled: true, toolCalls: 10, preWriteGate: true },
  toolNames = ['read', 'write', delegate],
  authorized = true,
  gateController?: PersonalDelegationGateController,
) {
  let listener: ((event: AgentEvent) => void | Promise<void>) | undefined
  const logs: unknown[][] = []
  let seq = 0
  const agent = {
    state: { tools: toolNames.map(name => ({ name })) },
    subscribe(callback: typeof listener) { listener = callback; return () => { listener = undefined } },
  } as unknown as Agent
  const unsubscribe = installPersonalDelegationCheckpoint(agent, {
    sessionId: 'abcdefgh-ignored-suffix',
    settings: authorized ? settings : undefined,
    gateController,
    onDiagnosticEvent: (event, fields) => { logs.push([event, fields]) },
  })
  async function call(
    name = 'read',
    content: unknown = [{ type: 'text', text: 'original' }],
    isError = false,
    args: Record<string, unknown> = {},
  ) {
    const toolCallId = `call-${++seq}`
    const result = { content, details: { sentinel: true }, terminate: true, usage: { synthetic: 1 } }
    await listener?.({ type: 'tool_execution_start', toolCallId, toolName: name, args })
    const event = { type: 'tool_execution_end', toolCallId, toolName: name, result, isError }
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
      for (let i = 0; i < 12; i++) expect(JSON.stringify(await excluded.call('write'))).not.toContain('【Proma')
      expect(excluded.logs).toEqual([])
    }
  })

  test('settings are read once per main request, never for excluded sessions, and failures default safely', () => {
    let reads = 0
    let current: Record<string, unknown> = { delegationCheckpoint: { enabled: false, toolCalls: 7, preWriteGate: false } }
    const read = () => { reads++; return current }
    expect(loadPersonalDelegationCheckpoint({ ...eligible, externalAccess: 'confined' }, read)).toBeUndefined()
    expect(reads).toBe(0)
    const first = loadPersonalDelegationCheckpoint(eligible, read)
    expect(first).toEqual({ enabled: false, toolCalls: 7, preWriteGate: false })
    current = { delegationCheckpoint: { enabled: true, toolCalls: 3 } }
    expect(first).toEqual({ enabled: false, toolCalls: 7, preWriteGate: false })
    expect(loadPersonalDelegationCheckpoint(eligible, read)).toEqual({ enabled: true, toolCalls: 3, preWriteGate: true })
    expect(reads).toBe(2)
    for (const readSettings of [() => undefined, () => ({}), () => { throw new Error('synthetic unreadable file') }]) {
      expect(loadPersonalDelegationCheckpoint(eligible, readSettings)).toEqual({ enabled: true, toolCalls: 10, preWriteGate: true })
    }
  })

  test('defaults and invalid fields fall back independently', () => {
    for (const value of [undefined, null, false, [], 'invalid']) {
      expect(resolveDelegationCheckpointSettings(value)).toEqual({ enabled: true, toolCalls: 10, preWriteGate: true })
    }
    for (const value of [undefined, null, false, '5', 0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(resolveDelegationCheckpointSettings({ enabled: false, toolCalls: value, preWriteGate: 'no' })).toEqual({
        enabled: false, toolCalls: 10, preWriteGate: true,
      })
    }
    expect(resolveDelegationCheckpointSettings({ enabled: 'false', toolCalls: 20, preWriteGate: false })).toEqual({
      enabled: true, toolCalls: 20, preWriteGate: false,
    })
  })
})

describe('pre-write gate path classification', () => {
  test('exempts empty paths, directory paths, memory/plan/.context/vault segments, and doc extensions', () => {
    for (const path of [
      '',
      '   ',
      undefined as unknown as string,
      null as unknown as string,
      '/repo/src/',
      '/workspace/memory/notes.json',
      'memory/MEMORY.ts',
      '/repo/session/plan/my-plan.json',
      'plan/spec.yaml',
      '/repo/.context/state.json',
      '.context/evidence.ts',
      '/docs/Obsidian Vault/config.json',
      'C:\\Docs\\OBSIDIAN VAULT\\snippet.ts',
      '/home/user/vault/custom.js',
      'C:\\repo\\Vault\\script.py',
      'README.md',
      'docs/guide.MARKDOWN',
      'content/post.mdx',
      '/tmp/new.txt',
      'docs/spec.rst',
      'notes/manual.adoc',
      'agenda.org',
      'data/export.csv',
      'data/table.tsv',
      'logs/run.log',
    ]) {
      expect(isDelegationGateCodeWritePath(path)).toBe(false)
    }
  })

  test('classifies code and engineering config files as code writes without false exemptions', () => {
    for (const path of [
      'src/app.ts',
      'src/App.tsx',
      'scripts/build.js',
      'src/view.jsx',
      'config.mjs',
      'config.cjs',
      'tools/check.py',
      'scripts/deploy.sh',
      'scripts/init.bash',
      'scripts/env.zsh',
      'cmd/main.go',
      'src/lib.rs',
      'src/Main.java',
      'src/Main.kt',
      'Sources/App.swift',
      'native/mod.c',
      'native/mod.cpp',
      'native/mod.h',
      'styles/app.css',
      'styles/app.scss',
      'index.html',
      'package.json',
      'config.yaml',
      'ci.yml',
      'Cargo.toml',
      'migrations/001.sql',
      'app.dockerfile',
      'Dockerfile',
      'Makefile',
      '.env',
      // Names containing exempt keywords as file names rather than directory segments
      'src/memory-cache.ts',
      'src/planner.ts',
      'src/vault-client.go',
    ]) {
      expect(isDelegationGateCodeWritePath(path)).toBe(true)
    }
  })
})

describe('pre-write gate controller', () => {
  test('disabled when unauthorized, disabled, preWriteGate=false, or no delegation tool', () => {
    expect(createPersonalDelegationGateController({ sessionId: 'abcdefgh', settings: undefined, tools: [{ name: delegate }] })).toBeUndefined()
    expect(createPersonalDelegationGateController({ sessionId: 'abcdefgh', settings: { enabled: false }, tools: [{ name: delegate }] })).toBeUndefined()
    expect(createPersonalDelegationGateController({ sessionId: 'abcdefgh', settings: { enabled: true, preWriteGate: false }, tools: [{ name: delegate }] })).toBeUndefined()
    expect(createPersonalDelegationGateController({ sessionId: 'abcdefgh', settings: { enabled: true, preWriteGate: true }, tools: [{ name: 'read' }] })).toBeUndefined()
  })

  test('blocks first code edit/write, allows exempt docs, and unlocks after confirmSelfExecution without leaking paths or reasons', () => {
    const logs: unknown[][] = []
    const gate = createPersonalDelegationGateController({
      sessionId: 'abcdefgh-secret-suffix',
      settings: { enabled: true, preWriteGate: true },
      tools: [{ name: delegate }],
      onDiagnosticEvent: (event, fields) => logs.push([event, fields]),
    })!
    expect(gate).toBeDefined()

    // Non-write tools and non-code files pass freely
    expect(gate.checkBeforeWrite('read', { path: 'src/index.ts' })).toEqual({ allowed: true })
    expect(gate.checkBeforeWrite('write', { path: 'docs/notes.md' })).toEqual({ allowed: true })
    expect(gate.checkBeforeWrite('edit', { path: '/repo/memory/state.json' })).toEqual({ allowed: true })
    expect(gate.checkBeforeWrite('write', {})).toEqual({ allowed: true })
    expect(logs).toEqual([])

    // Code writes are blocked until decision is made
    const blockedWrite = gate.checkBeforeWrite('write', { path: 'src/secret-file.ts' })
    expect(blockedWrite).toEqual({ allowed: false, message: PRE_WRITE_GATE_BLOCKED_MESSAGE })
    const blockedEdit = gate.checkBeforeWrite('edit', { file_path: 'src/other.py' })
    expect(blockedEdit).toEqual({ allowed: false, message: PRE_WRITE_GATE_BLOCKED_MESSAGE })
    expect(gate.getState()).toEqual({ delegated: false, selfConfirmed: false, blockedCount: 2, codeEdits: 0 })

    // Confirm self execution unlocks subsequent writes
    const confirmed = gate.confirmSelfExecution()
    expect(confirmed.ok).toBe(true)
    expect(confirmed.allowed).toBe(true)
    expect(confirmed.note).toContain('codex-code-review')
    expect(gate.checkBeforeWrite('write', { path: 'src/secret-file.ts' })).toEqual({ allowed: true })
    expect(gate.checkBeforeWrite('edit', { path: 'src/other.py' })).toEqual({ allowed: true })
    expect(gate.getState()).toEqual({ delegated: false, selfConfirmed: true, blockedCount: 2, codeEdits: 2 })

    // Logs must never include file paths or reasons
    expect(logs).toEqual([
      ['delegation-gate-blocked', { session: 'abcdefgh', tool: 'write' }],
      ['delegation-gate-blocked', { session: 'abcdefgh', tool: 'edit' }],
      ['delegation-gate-self', { session: 'abcdefgh' }],
    ])
  })

  test('unlocks and logs delegation-gate-delegated once when delegated after a block', () => {
    const logs: unknown[][] = []
    const gate = createPersonalDelegationGateController({
      sessionId: 'abcdefgh-suffix',
      settings: { enabled: true, preWriteGate: true },
      tools: [{ name: delegate }],
      onDiagnosticEvent: (event, fields) => logs.push([event, fields]),
    })!

    expect(gate.checkBeforeWrite('edit', { path: 'src/app.ts' }).allowed).toBe(false)
    gate.markDelegated()
    gate.markDelegated()
    expect(gate.checkBeforeWrite('edit', { path: 'src/app.ts' })).toEqual({ allowed: true })
    expect(gate.getState()).toEqual({ delegated: true, selfConfirmed: false, blockedCount: 1, codeEdits: 1 })
    expect(logs).toEqual([
      ['delegation-gate-blocked', { session: 'abcdefgh', tool: 'edit' }],
      ['delegation-gate-delegated', { session: 'abcdefgh' }],
    ])
  })
})

describe('delegation checkpoint run', () => {
  test('triggers at default threshold 10 even without edits (covers research or bash edits)', async () => {
    const a = harness({ enabled: true })
    for (let i = 0; i < 9; i++) expect(JSON.stringify(await a.call('read'))).not.toContain('【Proma')
    expect(a.logs).toEqual([])
    expect(JSON.stringify(await a.call('bash'))).toContain(noticeWithoutEdits(10))
    expect(a.logs).toEqual([['delegation-checkpoint', { session: 'abcdefgh', tools: 10, edits: 0 }]])
  })

  test('includes edit count when edit/write occurred before threshold', async () => {
    const a = harness({ toolCalls: 3 })
    await a.call('mcp__service__lookup')
    await a.call('write')
    expect(JSON.stringify(await a.call('bash'))).toContain(noticeWithEdits(3, 1))
  })

  test('appends exactly once to the final text block of only the just-finished result', async () => {
    const a = harness({ toolCalls: 2 })
    const old = await a.call('edit')
    const content = [{ type: 'text', text: 'first' }, { type: 'text', text: 'last' }]
    const current = await a.call('read', content)
    expect(current.result.content).toEqual([{ type: 'text', text: 'first' }, { type: 'text', text: `last\n\n${noticeWithEdits(2, 1)}` }])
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
    expect(JSON.stringify(await b.call('edit'))).toContain(noticeWithEdits(2, 1))
  })

  test('delegation, t3_watch, bash t3 thread start, or confirm_self_execution suppresses checkpoint', async () => {
    for (const [name, args] of [
      ['delegate_agent', {}],
      ['delegate_agents', {}],
      [delegate, {}],
      ['mcp__collaboration__delegate_agents', {}],
      ['mcp__server__delegate_agent', {}],
      ['t3_watch', {}],
      ['bash', { command: 't3 thread start --title demo' }],
      [CONFIRM_SELF_EXECUTION_TOOL_NAME, { reason: 'Single-line tweak' }],
    ] as const) {
      const a = harness({ toolCalls: 2 })
      await a.call(name, [{ type: 'text', text: 'ok' }], false, args as Record<string, unknown>)
      expect(JSON.stringify(await a.call('write'))).not.toContain('【Proma')
      expect(a.logs).toEqual([])
    }
  })

  test('failed delegation call does NOT mark delegated or bypass gate/checkpoint', async () => {
    const gateLogs: unknown[][] = []
    const gate = createPersonalDelegationGateController({
      sessionId: 'abcdefgh',
      settings: { enabled: true, preWriteGate: true },
      tools: [{ name: delegate }],
      onDiagnosticEvent: (event, fields) => gateLogs.push([event, fields]),
    })!
    const a = harness({ toolCalls: 2 }, ['read', 'write', delegate], true, gate)
    await a.call(delegate, [{ type: 'text', text: 'blocked by policy' }], true)
    expect(gate.getState().delegated).toBe(false)
    expect(gate.checkBeforeWrite('write', { path: 'src/app.ts' }).allowed).toBe(false)
    expect(JSON.stringify(await a.call('read'))).toContain(noticeWithoutEdits(2))
    expect(gateLogs).toEqual([['delegation-gate-blocked', { session: 'abcdefgh', tool: 'write' }]])
  })

  test('a delegation after the checkpoint logs followed once and notifies gate controller', async () => {
    const gateLogs: unknown[][] = []
    const gate = createPersonalDelegationGateController({
      sessionId: 'abcdefgh',
      settings: { enabled: true, preWriteGate: true },
      tools: [{ name: delegate }],
      onDiagnosticEvent: (event, fields) => gateLogs.push([event, fields]),
    })!
    expect(gate.checkBeforeWrite('edit', { path: 'src/app.ts' }).allowed).toBe(false)
    const a = harness({ toolCalls: 1 }, ['read', 'edit', delegate], true, gate)
    await a.call('edit')
    await a.call(delegate)
    await a.call('mcp__collaboration__delegate_agents')
    expect(a.logs).toEqual([
      ['delegation-checkpoint', { session: 'abcdefgh', tools: 1, edits: 1 }],
      ['delegation-checkpoint-followed', { session: 'abcdefgh' }],
    ])
    expect(gateLogs).toEqual([
      ['delegation-gate-blocked', { session: 'abcdefgh', tool: 'edit' }],
      ['delegation-gate-delegated', { session: 'abcdefgh' }],
    ])
  })

  test('disabled, missing authorization snapshot or no active delegation tool never triggers', async () => {
    for (const a of [harness({ enabled: false, toolCalls: 1 }), harness(undefined, ['write', delegate], false), harness({ toolCalls: 1 }, ['write'])]) {
      for (let i = 0; i < 12; i++) expect(JSON.stringify(await a.call('write'))).not.toContain('【Proma')
      expect(a.logs).toEqual([])
    }
  })

  test('no text block adds one; error state, details, usage and termination are preserved', async () => {
    for (const content of [[], undefined, [{ type: 'image', data: 'synthetic', mimeType: 'image/png' }]]) {
      const a = harness({ toolCalls: 1 })
      const event = await a.call('edit', content ?? null, true)
      expect(event.isError).toBe(true)
      expect(event.result.details).toEqual({ sentinel: true })
      expect(event.result.usage).toEqual({ synthetic: 1 })
      expect(event.result.terminate).toBe(true)
      const expected = [...(content ?? []), { type: 'text', text: noticeWithEdits(1, 1) }]
      expect(event.result.content).toEqual(expected)
    }
  })
})
