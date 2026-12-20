import { join } from 'node:path'
import type { Agent } from '@earendil-works/pi-agent-core'
import type { AgentSessionMeta, AgentSendInput } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe } from './safe-file'

export const DEFAULT_DELEGATION_CHECKPOINT_TOOL_CALLS = 10
export const CONFIRM_SELF_EXECUTION_TOOL_NAME = 'confirm_self_execution'

export const PRE_WRITE_GATE_BLOCKED_MESSAGE =
  '【Proma 委派门禁】本轮首次修改代码文件前，必须先按 Skill subagent-dispatch 显式决策，不可直接改代码。请二选一：(1) 适合并行/耗时/独立边界 → 先读 subagent-dispatch 并调用 delegate_agent(s) 委派子 Agent；(2) 确需主 Agent 直接改（如单文件小改、强依赖当前上下文）→ 先调用 confirm_self_execution 说明理由，再重试本次修改。'

export const CONFIRM_SELF_EXECUTION_NOTE =
  '已记录直接执行决策，本轮后续代码修改已放行。请在给用户的回复里用一句话说明自做理由；代码改动完成后记得按 codex-code-review 做只读审查。'

export interface DelegationCheckpointSettings {
  enabled: boolean
  toolCalls: number
  preWriteGate: boolean
}

export type DelegationCheckpointDiagnosticEvent =
  | 'delegation-checkpoint'
  | 'delegation-checkpoint-followed'
  | 'delegation-gate-blocked'
  | 'delegation-gate-self'
  | 'delegation-gate-delegated'

const DELEGATION_CHECKPOINT_DIAGNOSTIC_EVENT_SET: ReadonlySet<string> = new Set<DelegationCheckpointDiagnosticEvent>([
  'delegation-checkpoint',
  'delegation-checkpoint-followed',
  'delegation-gate-blocked',
  'delegation-gate-self',
  'delegation-gate-delegated',
])

export function isDelegationCheckpointDiagnosticEvent(name: unknown): name is DelegationCheckpointDiagnosticEvent {
  return typeof name === 'string' && DELEGATION_CHECKPOINT_DIAGNOSTIC_EVENT_SET.has(name)
}

export type DelegationCheckpointDiagnosticLogger = (
  event: DelegationCheckpointDiagnosticEvent,
  fields: Record<string, string | number | boolean>,
) => void

export interface PersonalDelegationGateState {
  readonly delegated: boolean
  readonly selfConfirmed: boolean
  readonly blockedCount: number
  readonly codeEdits: number
}

export interface PersonalDelegationGateController {
  checkBeforeWrite(toolName: string, params: unknown): { allowed: true } | { allowed: false; message: string }
  confirmSelfExecution(): { ok: true; allowed: true; note: string }
  markDelegated(): void
  getState(): PersonalDelegationGateState
}

interface RunScope {
  session?: Pick<AgentSessionMeta, 'parentSessionId' | 'rootSessionId' | 'sourceDelegationId' | 'delegationDepth' | 'sourceAutomationId' | 'confinedOrigin'>
  triggeredBy?: AgentSendInput['triggeredBy']
  automationContext?: string
  externalAccess?: string
  collaborationAvailable: boolean
  tools: readonly { name: string }[]
}

const EXEMPT_DIR_SEGMENTS = new Set([
  'memory',
  'plan',
  '.context',
  'obsidian vault',
  'vault',
])

const EXEMPT_DOC_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.rst',
  '.adoc',
  '.org',
  '.csv',
  '.tsv',
  '.log',
])

function isDelegationTool(name: string): boolean {
  // Native Proma name is mcp__collaboration__delegate_agent(s). Accept the
  // unprefixed and MCP-prefixed forms, but never continue/get/wait operations.
  return /^(?:mcp__.+__)?delegate_agents?$/.test(name)
}

export function hasDelegationTool(tools: readonly { name: string }[] | undefined): boolean {
  return Boolean(tools?.some(tool => isDelegationTool(tool.name)))
}

export function isDelegationActivation(toolName: string, args?: unknown): boolean {
  if (isDelegationTool(toolName)) return true
  if (/^(?:mcp__.+__)?t3_watch$/.test(toolName)) return true
  if (toolName === 'bash' && args && typeof args === 'object') {
    const command = (args as Record<string, unknown>).command
    if (typeof command === 'string' && /\bt3\s+thread\s+start\b/i.test(command)) return true
  }
  return false
}

export function extractDelegationGateTargetPath(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') return undefined
  const record = params as Record<string, unknown>
  for (const key of ['path', 'file_path', 'filePath']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

/**
 * Pure classifier for the pre-write decision gate.
 * Returns true only for code / engineering configuration writes; returns false
 * for empty paths, memory/plan/.context/vault directories, and plain document extensions.
 */
export function isDelegationGateCodeWritePath(filePath: string | null | undefined): boolean {
  if (typeof filePath !== 'string') return false
  const trimmed = filePath.trim()
  if (!trimmed) return false
  const normalized = trimmed.replace(/\\/g, '/')
  const rawSegments = normalized.split('/')
  const basename = rawSegments[rawSegments.length - 1] ?? ''
  if (!basename) return false

  for (let i = 0; i < rawSegments.length - 1; i++) {
    const seg = rawSegments[i]!.toLowerCase()
    if (EXEMPT_DIR_SEGMENTS.has(seg)) return false
  }

  const dotIndex = basename.lastIndexOf('.')
  if (dotIndex > 0) {
    const ext = basename.slice(dotIndex).toLowerCase()
    if (EXEMPT_DOC_EXTENSIONS.has(ext)) return false
  }

  return true
}

export function resolveDelegationCheckpointSettings(value: unknown): DelegationCheckpointSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    toolCalls: typeof raw.toolCalls === 'number' && Number.isSafeInteger(raw.toolCalls) && raw.toolCalls > 0
      ? raw.toolCalls : DEFAULT_DELEGATION_CHECKPOINT_TOOL_CALLS,
    preWriteGate: typeof raw.preWriteGate === 'boolean' ? raw.preWriteGate : true,
  }
}

export function isDelegationCheckpointRunEligible(scope: RunScope): boolean {
  const meta = scope.session
  return !!meta
    && (scope.triggeredBy === undefined || scope.triggeredBy === 'user')
    && !scope.automationContext
    && !meta.parentSessionId && !meta.rootSessionId && !meta.sourceDelegationId && !meta.delegationDepth
    && !meta.sourceAutomationId && !meta.confinedOrigin
    && scope.externalAccess !== 'confined' && scope.externalAccess !== 'read-only'
    && scope.collaborationAvailable
    && hasDelegationTool(scope.tools)
}

/** Main process only: read once per outer request, like delegation-auto-wake. */
export function loadPersonalDelegationCheckpoint(
  scope: RunScope,
  readSettings: () => { delegationCheckpoint?: unknown } | null | undefined = () => readJsonFileSafe(join(getConfigDir(), 'personal-settings.json')),
): DelegationCheckpointSettings | undefined {
  if (!isDelegationCheckpointRunEligible(scope)) return undefined
  try {
    return resolveDelegationCheckpointSettings(readSettings()?.delegationCheckpoint)
  } catch {
    return resolveDelegationCheckpointSettings(undefined)
  }
}

function safeLog(
  logger: DelegationCheckpointDiagnosticLogger | undefined,
  event: DelegationCheckpointDiagnosticEvent,
  fields: Record<string, string | number | boolean>,
): void {
  try {
    logger?.(event, fields)
  } catch {
    /* Diagnostics must never fail a tool call. */
  }
}

export function createPersonalDelegationGateController(options: {
  sessionId: string
  settings?: unknown
  tools?: readonly { name: string }[]
  onDiagnosticEvent?: DelegationCheckpointDiagnosticLogger
}): PersonalDelegationGateController | undefined {
  if (options.settings === undefined) return undefined
  const settings = resolveDelegationCheckpointSettings(options.settings)
  if (!settings.enabled || !settings.preWriteGate) return undefined
  if (options.tools !== undefined && !hasDelegationTool(options.tools)) return undefined

  const session = options.sessionId.slice(0, 8)
  let delegated = false
  let selfConfirmed = false
  let blockedCount = 0
  let codeEdits = 0
  let gateDelegatedLogged = false

  return {
    checkBeforeWrite(toolName: string, params: unknown) {
      if (toolName !== 'edit' && toolName !== 'write') return { allowed: true }
      const targetPath = extractDelegationGateTargetPath(params)
      if (!isDelegationGateCodeWritePath(targetPath)) return { allowed: true }
      if (delegated || selfConfirmed) {
        codeEdits++
        return { allowed: true }
      }
      blockedCount++
      safeLog(options.onDiagnosticEvent, 'delegation-gate-blocked', { session, tool: toolName })
      return { allowed: false, message: PRE_WRITE_GATE_BLOCKED_MESSAGE }
    },
    confirmSelfExecution() {
      if (!selfConfirmed) {
        selfConfirmed = true
        safeLog(options.onDiagnosticEvent, 'delegation-gate-self', { session })
      }
      return { ok: true, allowed: true, note: CONFIRM_SELF_EXECUTION_NOTE }
    },
    markDelegated() {
      if (!delegated) {
        delegated = true
        if (blockedCount > 0 && !gateDelegatedLogged) {
          gateDelegatedLogged = true
          safeLog(options.onDiagnosticEvent, 'delegation-gate-delegated', { session })
        }
      }
    },
    getState() {
      return { delegated, selfConfirmed, blockedCount, codeEdits }
    },
  }
}

/**
 * Pi 0.87 emits/awaits tool_execution_end before constructing the new
 * toolResult message. Replace only that fresh result's content array here;
 * never transform provider context, system prompts, or existing messages.
 * Unlike afterToolCall, this also sees invalid/blocked/unknown-tool errors.
 */
export function installPersonalDelegationCheckpoint(
  agent: Pick<Agent, 'subscribe' | 'state'>,
  options: {
    sessionId: string
    settings?: unknown
    gateController?: PersonalDelegationGateController
    onDiagnosticEvent?: DelegationCheckpointDiagnosticLogger
  },
): () => void {
  // Missing scope authorization is disabled, even though a missing settings
  // field on an authorized main request resolves to the enabled defaults.
  if (options.settings === undefined) return () => {}
  const settings = resolveDelegationCheckpointSettings(options.settings)
  if (!settings.enabled || !hasDelegationTool(agent.state.tools)) return () => {}

  let tools = 0
  let edits = 0
  let delegated = false
  let selfConfirmed = false
  let triggered = false
  const pendingCalls = new Map<string, { toolName: string; args?: unknown }>()
  const session = options.sessionId.slice(0, 8)
  const log = (event: DelegationCheckpointDiagnosticEvent, fields: Record<string, string | number | boolean>) => {
    safeLog(options.onDiagnosticEvent, event, fields)
  }

  return agent.subscribe(event => {
    if (event.type === 'tool_execution_start') {
      tools++
      if (event.toolName === 'edit' || event.toolName === 'write') edits++
      pendingCalls.set(event.toolCallId, { toolName: event.toolName, args: event.args })
    } else if (event.type === 'tool_execution_end') {
      const started = pendingCalls.get(event.toolCallId)
      pendingCalls.delete(event.toolCallId)

      if (!event.isError) {
        if (event.toolName === CONFIRM_SELF_EXECUTION_TOOL_NAME) {
          selfConfirmed = true
        }
        if (isDelegationActivation(event.toolName, started?.args)) {
          const wasDelegated = delegated
          delegated = true
          options.gateController?.markDelegated()
          if (!wasDelegated && triggered) log('delegation-checkpoint-followed', { session })
        }
      }

      const gateState = options.gateController?.getState()
      const isDelegated = delegated || Boolean(gateState?.delegated)
      const isSelfConfirmed = selfConfirmed || Boolean(gateState?.selfConfirmed)

      if (!triggered && !isDelegated && !isSelfConfirmed && tools >= settings.toolCalls) {
        const text = edits > 0
          ? `【Proma 委派检查点】本轮已调用工具 ${tools} 次，其中修改文件 ${edits} 次，尚未委派子 Agent。请按 Skill subagent-dispatch 重新判断：边界清楚、耗时明显或高风险的实现应派给子 Agent，由你审查；若决定继续自己做，请在给用户的回复里用一句话说明理由。`
          : `【Proma 委派检查点】本轮已调用工具 ${tools} 次，尚未委派子 Agent。请按 Skill subagent-dispatch 重新判断：边界清楚、耗时明显或高风险的任务应派给子 Agent，由你审查；若决定继续自己做，请在给用户的回复里用一句话说明理由。`
        const content = [...(event.result.content ?? [])]
        const lastText = content.findLastIndex(block => block.type === 'text')
        if (lastText < 0) content.push({ type: 'text', text })
        else content[lastText] = { ...content[lastText]!, text: `${(content[lastText] as { text: string }).text}\n\n${text}` }
        event.result.content = content
        triggered = true
        log('delegation-checkpoint', { session, tools, edits })
      }
    }
  })
}
