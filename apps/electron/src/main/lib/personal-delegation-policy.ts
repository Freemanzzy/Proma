import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe } from './safe-file'

export interface PersonalDelegationPolicySettings {
  enabled: boolean
  requireExplicitModel: boolean
  blockedModelPatterns: string[]
  exemptModelPatterns: string[]
}

export const DEFAULT_BLOCKED_MODEL_PATTERNS: readonly string[] = ['claude-*']
export const DEFAULT_EXEMPT_MODEL_PATTERNS: readonly string[] = ['claude-fable-5-dd-*']

export const DELEGATION_REVIEW_HINT =
  '若子会话修改了代码，请主 Agent 核验 diff/测试并在报告完成前按 Skill codex-code-review 做独立只读审查。'

function resolvePatternList(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  if (value.length === 0) return []
  const cleaned = value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
  return cleaned.length > 0 ? cleaned : [...fallback]
}

export function resolvePersonalDelegationPolicy(value: unknown): PersonalDelegationPolicySettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    requireExplicitModel: typeof raw.requireExplicitModel === 'boolean' ? raw.requireExplicitModel : true,
    blockedModelPatterns: resolvePatternList(raw.blockedModelPatterns, DEFAULT_BLOCKED_MODEL_PATTERNS),
    exemptModelPatterns: resolvePatternList(raw.exemptModelPatterns, DEFAULT_EXEMPT_MODEL_PATTERNS),
  }
}

export function loadPersonalDelegationPolicy(
  readSettings: () => { delegationPolicy?: unknown } | null | undefined = () => readJsonFileSafe(join(getConfigDir(), 'personal-settings.json')),
): PersonalDelegationPolicySettings {
  try {
    return resolvePersonalDelegationPolicy(readSettings()?.delegationPolicy)
  } catch {
    return resolvePersonalDelegationPolicy(undefined)
  }
}

export function matchesDelegationModelPattern(modelId: string, pattern: string): boolean {
  const target = modelId.trim()
  const rule = pattern.trim()
  if (!target || !rule) return false
  const escaped = rule
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 'i').test(target)
}

export interface AssertPersonalDelegationModelInput {
  channelId?: string
  modelId?: string
  fallbackModelId?: string
  policy?: PersonalDelegationPolicySettings
  readSettings?: () => { delegationPolicy?: unknown } | null | undefined
}

export function assertPersonalDelegationModelAllowed(input: AssertPersonalDelegationModelInput): void {
  const policy = input.policy ?? loadPersonalDelegationPolicy(input.readSettings)
  if (!policy.enabled) return

  const channelId = input.channelId?.trim()
  const requestedModelId = input.modelId?.trim()

  if (policy.requireExplicitModel && (!channelId || !requestedModelId)) {
    throw new Error(
      '【Proma 委派红线】委派子 Agent 必须显式指定 channelId 和 modelId（禁止静默继承）。请先读 Skill subagent-dispatch 核对名单并调用 list_available_agent_models 后再派发。',
    )
  }

  const effectiveModelId = requestedModelId || input.fallbackModelId?.trim()
  if (!effectiveModelId) return

  if (policy.exemptModelPatterns.some(pattern => matchesDelegationModelPattern(effectiveModelId, pattern))) {
    return
  }

  const matchedPattern = policy.blockedModelPatterns.find(pattern => matchesDelegationModelPattern(effectiveModelId, pattern))
  if (matchedPattern) {
    throw new Error(
      `【Proma 委派红线】模型 "${effectiveModelId}" 已被个人策略停用（命中规则 ${matchedPattern}），禁止派发。请按 Skill subagent-dispatch 改派当前可用模型（如 gpt-6-luna、gpt-6.1-sol、claude-fable-5-dd-artsa-3.6-tpg 或 gemini-4-neon-high）。`,
    )
  }
}

export function assertPersonalDelegationBatchAllowed(
  items: ReadonlyArray<{ channelId?: string; modelId?: string; fallbackModelId?: string }>,
  fallbackModelId?: string,
  options?: {
    policy?: PersonalDelegationPolicySettings
    readSettings?: () => { delegationPolicy?: unknown } | null | undefined
  },
): void {
  const policy = options?.policy ?? loadPersonalDelegationPolicy(options?.readSettings)
  if (!policy.enabled) return
  for (const item of items) {
    assertPersonalDelegationModelAllowed({
      channelId: item.channelId,
      modelId: item.modelId,
      fallbackModelId: item.fallbackModelId ?? fallbackModelId,
      policy,
    })
  }
}
