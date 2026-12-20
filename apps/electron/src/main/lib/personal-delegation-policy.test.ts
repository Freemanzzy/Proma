import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  DEFAULT_BLOCKED_MODEL_PATTERNS,
  DEFAULT_EXEMPT_MODEL_PATTERNS,
  DELEGATION_REVIEW_HINT,
  assertPersonalDelegationBatchAllowed,
  assertPersonalDelegationModelAllowed,
  loadPersonalDelegationPolicy,
  matchesDelegationModelPattern,
  resolvePersonalDelegationPolicy,
} from './personal-delegation-policy'

describe('personal delegation policy resolution', () => {
  test('resolves safe defaults for missing or malformed input', () => {
    for (const raw of [undefined, null, false, 'invalid', []]) {
      expect(resolvePersonalDelegationPolicy(raw)).toEqual({
        enabled: true,
        requireExplicitModel: true,
        blockedModelPatterns: [...DEFAULT_BLOCKED_MODEL_PATTERNS],
        exemptModelPatterns: [...DEFAULT_EXEMPT_MODEL_PATTERNS],
      })
    }

    expect(resolvePersonalDelegationPolicy({
      enabled: 'false',
      requireExplicitModel: 'no',
      blockedModelPatterns: ['', 123, null],
      exemptModelPatterns: ['   '],
    })).toEqual({
      enabled: true,
      requireExplicitModel: true,
      blockedModelPatterns: ['claude-*'],
      exemptModelPatterns: ['claude-fable-5-dd-*'],
    })
  })

  test('respects explicit custom values including empty pattern lists', () => {
    expect(resolvePersonalDelegationPolicy({
      enabled: false,
      requireExplicitModel: false,
      blockedModelPatterns: [],
      exemptModelPatterns: [],
    })).toEqual({
      enabled: false,
      requireExplicitModel: false,
      blockedModelPatterns: [],
      exemptModelPatterns: [],
    })

    expect(resolvePersonalDelegationPolicy({
      blockedModelPatterns: [' legacy-* ', 'openai-o1'],
      exemptModelPatterns: ['legacy-safe-*'],
    })).toEqual({
      enabled: true,
      requireExplicitModel: true,
      blockedModelPatterns: ['legacy-*', 'openai-o1'],
      exemptModelPatterns: ['legacy-safe-*'],
    })
  })

  test('loadPersonalDelegationPolicy falls back safely on read failures', () => {
    for (const reader of [
      () => undefined,
      () => null,
      () => ({}),
      () => { throw new Error('synthetic read failure') },
    ]) {
      expect(loadPersonalDelegationPolicy(reader)).toEqual({
        enabled: true,
        requireExplicitModel: true,
        blockedModelPatterns: ['claude-*'],
        exemptModelPatterns: ['claude-fable-5-dd-*'],
      })
    }

    expect(loadPersonalDelegationPolicy(() => ({
      delegationPolicy: { enabled: true, requireExplicitModel: false },
    }))).toEqual({
      enabled: true,
      requireExplicitModel: false,
      blockedModelPatterns: ['claude-*'],
      exemptModelPatterns: ['claude-fable-5-dd-*'],
    })
  })
})

describe('delegation model pattern matching', () => {
  test('matches wildcards and exact names case-insensitively and escapes regex metacharacters', () => {
    expect(matchesDelegationModelPattern('claude-opus-5-5', 'claude-*')).toBe(true)
    expect(matchesDelegationModelPattern('CLAUDE-SONNET-5-5', 'claude-*')).toBe(true)
    expect(matchesDelegationModelPattern('claude-fable-5-dd-artsa-3.6-tpg', 'claude-fable-5-dd-*')).toBe(true)
    expect(matchesDelegationModelPattern('claude-fable-5', 'claude-fable-5-dd-*')).toBe(false)
    expect(matchesDelegationModelPattern('gpt-6.1-sol', 'gpt-6.1-sol')).toBe(true)
    expect(matchesDelegationModelPattern('gpt-6X1-sol', 'gpt-6.1-sol')).toBe(false)
    expect(matchesDelegationModelPattern('gpt-6-luna', '*-luna')).toBe(true)
    expect(matchesDelegationModelPattern('', 'claude-*')).toBe(false)
    expect(matchesDelegationModelPattern('claude-opus-5-5', '  ')).toBe(false)
  })
})

describe('assertPersonalDelegationModelAllowed', () => {
  const defaultPolicy = resolvePersonalDelegationPolicy(undefined)

  test('requires explicit channelId and modelId by default', () => {
    for (const input of [
      { channelId: undefined, modelId: 'gpt-6-luna' },
      { channelId: '   ', modelId: 'gpt-6-luna' },
      { channelId: 'codex', modelId: undefined },
      { channelId: 'codex', modelId: '  ' },
      { channelId: undefined, modelId: undefined, fallbackModelId: 'gpt-6-luna' },
    ]) {
      expect(() => assertPersonalDelegationModelAllowed({
        ...input,
        policy: defaultPolicy,
      })).toThrow(/【Proma 委派红线】委派子 Agent 必须显式指定 channelId 和 modelId/)
    }
  })

  test('blocks pure Claude models under default policy', () => {
    for (const modelId of [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5',
      'CLAUDE-OPUS-4-6',
    ]) {
      expect(() => assertPersonalDelegationModelAllowed({
        channelId: 'clipproxyapi',
        modelId,
        policy: defaultPolicy,
      })).toThrow(/【Proma 委派红线】模型 ".*" 已被个人策略停用（命中规则 claude-\*）/)
    }
  })

  test('does NOT block claude-fable-5-dd-* disguised GPT/DeepSeek aliases or other allowed models', () => {
    for (const modelId of [
      'claude-fable-5-dd-artsa-3.6-tpg',
      'claude-fable-5-dd-deepseek-v3',
      'CLAUDE-FABLE-5-DD-GPT-5',
      'gpt-6-luna',
      'gpt-6.1-sol',
      'gemini-4-neon-high',
    ]) {
      expect(() => assertPersonalDelegationModelAllowed({
        channelId: 'clipproxyapi',
        modelId,
        policy: defaultPolicy,
      })).not.toThrow()
    }
  })

  test('checks fallbackModelId when requireExplicitModel is false', () => {
    const relaxedPolicy = resolvePersonalDelegationPolicy({ requireExplicitModel: false })
    expect(() => assertPersonalDelegationModelAllowed({
      fallbackModelId: 'claude-sonnet-5-5',
      policy: relaxedPolicy,
    })).toThrow(/已被个人策略停用/)

    expect(() => assertPersonalDelegationModelAllowed({
      fallbackModelId: 'claude-fable-5-dd-artsa-3.6-tpg',
      policy: relaxedPolicy,
    })).not.toThrow()

    expect(() => assertPersonalDelegationModelAllowed({
      fallbackModelId: 'gpt-6-luna',
      policy: relaxedPolicy,
    })).not.toThrow()
  })

  test('allows everything when policy is disabled', () => {
    const disabledPolicy = resolvePersonalDelegationPolicy({ enabled: false })
    expect(() => assertPersonalDelegationModelAllowed({
      modelId: 'claude-opus-5-5',
      policy: disabledPolicy,
    })).not.toThrow()
  })

  test('supports custom blocked and exempt model patterns', () => {
    const customPolicy = resolvePersonalDelegationPolicy({
      blockedModelPatterns: ['deprecated-*', 'openai-legacy'],
      exemptModelPatterns: ['deprecated-safe-*'],
    })

    expect(() => assertPersonalDelegationModelAllowed({
      channelId: 'ch1',
      modelId: 'deprecated-v1',
      policy: customPolicy,
    })).toThrow(/命中规则 deprecated-\*/)

    expect(() => assertPersonalDelegationModelAllowed({
      channelId: 'ch1',
      modelId: 'openai-legacy',
      policy: customPolicy,
    })).toThrow(/命中规则 openai-legacy/)

    expect(() => assertPersonalDelegationModelAllowed({
      channelId: 'ch1',
      modelId: 'deprecated-safe-v2',
      policy: customPolicy,
    })).not.toThrow()

    // Pure Claude is no longer blocked when custom blockedModelPatterns omits it
    expect(() => assertPersonalDelegationModelAllowed({
      channelId: 'ch1',
      modelId: 'claude-sonnet-5-5',
      policy: customPolicy,
    })).not.toThrow()
  })
})

describe('assertPersonalDelegationBatchAllowed', () => {
  test('validates the entire batch with a single settings read and fails atomically on any invalid item', () => {
    let reads = 0
    const readSettings = () => {
      reads++
      return { delegationPolicy: { enabled: true, requireExplicitModel: true } }
    }

    expect(() => assertPersonalDelegationBatchAllowed([
      { channelId: 'codex', modelId: 'gpt-6-luna' },
      { channelId: 'clipproxyapi', modelId: 'claude-fable-5-dd-artsa-3.6-tpg' },
    ], 'gemini-4-neon-high', { readSettings })).not.toThrow()
    expect(reads).toBe(1)

    expect(() => assertPersonalDelegationBatchAllowed([
      { channelId: 'codex', modelId: 'gpt-6-luna' },
      { channelId: 'clipproxyapi', modelId: 'claude-opus-5-5' },
    ], 'gemini-4-neon-high', { readSettings })).toThrow(/claude-opus-5-5.*已被个人策略停用/)
    expect(reads).toBe(2)

    expect(() => assertPersonalDelegationBatchAllowed([
      { channelId: 'codex', modelId: 'gpt-6-luna' },
      { channelId: 'codex' },
    ], 'gemini-4-neon-high', { readSettings })).toThrow(/必须显式指定 channelId 和 modelId/)
    expect(reads).toBe(3)
  })

  test('validates per-item resolved fallbackModelId when requireExplicitModel is false', () => {
    const relaxedPolicy = resolvePersonalDelegationPolicy({ requireExplicitModel: false })
    expect(() => assertPersonalDelegationBatchAllowed([
      { channelId: 'codex', modelId: 'gpt-6-luna' },
      { channelId: 'claude-ch', fallbackModelId: 'claude-sonnet-5-5' },
    ], 'gemini-4-neon-high', { policy: relaxedPolicy })).toThrow(/claude-sonnet-5-5.*已被个人策略停用/)
  })
})

describe('collaboration tool integration wiring', () => {
  test('agent-collaboration-tools wires single/batch model guards and wait_for_delegations reviewHint', () => {
    const source = readFileSync(new URL('./agent-collaboration-tools.ts', import.meta.url), 'utf8')
    const startFnIdx = source.indexOf('function startDelegation(')
    const resolveTargetIdx = source.indexOf('const target = resolveDelegationTarget(ctx, args)', startFnIdx)
    const startGuardIdx = source.indexOf('assertPersonalDelegationModelAllowed(', resolveTargetIdx)
    expect(startFnIdx).toBeGreaterThan(-1)
    expect(resolveTargetIdx).toBeGreaterThan(startFnIdx)
    expect(startGuardIdx).toBeGreaterThan(resolveTargetIdx)

    const delegateIdx = source.indexOf("name: 'mcp__collaboration__delegate_agent'")
    const delegateGuardIdx = source.indexOf('assertPersonalDelegationModelAllowed(', delegateIdx)
    const startSingleIdx = source.indexOf('startDelegation(ctx, parent, args)', delegateIdx)
    expect(delegateIdx).toBeGreaterThan(-1)
    expect(delegateGuardIdx).toBeGreaterThan(delegateIdx)
    expect(delegateGuardIdx).toBeLessThan(startSingleIdx)

    const batchIdx = source.indexOf("name: 'mcp__collaboration__delegate_agents'")
    const batchGuardIdx = source.indexOf('assertPersonalDelegationBatchAllowed(', batchIdx)
    const batchLoopIdx = source.indexOf('args.items.forEach((item, index)', batchIdx)
    expect(batchIdx).toBeGreaterThan(-1)
    expect(batchGuardIdx).toBeGreaterThan(batchIdx)
    expect(batchGuardIdx).toBeLessThan(batchLoopIdx)

    const waitIdx = source.indexOf("name: 'mcp__collaboration__wait_for_delegations'")
    const settledCheckIdx = source.indexOf("item.status !== 'running'", waitIdx)
    const hintIdx = source.indexOf('reviewHint: DELEGATION_REVIEW_HINT', waitIdx)
    expect(waitIdx).toBeGreaterThan(-1)
    expect(settledCheckIdx).toBeGreaterThan(waitIdx)
    expect(hintIdx).toBeGreaterThan(waitIdx)
    expect(DELEGATION_REVIEW_HINT).toContain('codex-code-review')
  })
})
