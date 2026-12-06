import { join } from 'node:path'
import type { Agent } from '@earendil-works/pi-agent-core'
import type { AgentSessionMeta, AgentSendInput } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe } from './safe-file'

export interface DelegationCheckpointSettings {
  enabled: boolean
  toolCalls: number
}

export type DelegationCheckpointDiagnosticEvent = 'delegation-checkpoint' | 'delegation-checkpoint-followed'

interface RunScope {
  session?: Pick<AgentSessionMeta, 'parentSessionId' | 'rootSessionId' | 'sourceDelegationId' | 'delegationDepth' | 'sourceAutomationId' | 'confinedOrigin'>
  triggeredBy?: AgentSendInput['triggeredBy']
  automationContext?: string
  externalAccess?: string
  collaborationAvailable: boolean
  tools: readonly { name: string }[]
}

function isDelegationTool(name: string): boolean {
  // Native Proma name is mcp__collaboration__delegate_agent(s). Accept the
  // unprefixed and MCP-prefixed forms, but never continue/get/wait operations.
  return /^(?:mcp__.+__)?delegate_agents?$/.test(name)
}

export function resolveDelegationCheckpointSettings(value: unknown): DelegationCheckpointSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    toolCalls: typeof raw.toolCalls === 'number' && Number.isSafeInteger(raw.toolCalls) && raw.toolCalls > 0
      ? raw.toolCalls : 20,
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
    && scope.tools.some(tool => isDelegationTool(tool.name))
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
    onDiagnosticEvent?: (event: DelegationCheckpointDiagnosticEvent, fields: Record<string, string | number | boolean>) => void
  },
): () => void {
  // Missing scope authorization is disabled, even though a missing settings
  // field on an authorized main request resolves to the enabled defaults.
  if (options.settings === undefined) return () => {}
  const settings = resolveDelegationCheckpointSettings(options.settings)
  if (!settings.enabled || !agent.state.tools.some(tool => isDelegationTool(tool.name))) return () => {}
  let tools = 0
  let edits = 0
  let delegated = false
  let triggered = false
  const session = options.sessionId.slice(0, 8)
  const log = (event: DelegationCheckpointDiagnosticEvent, fields: Record<string, string | number | boolean>) => {
    try { options.onDiagnosticEvent?.(event, fields) } catch { /* Reminders must never fail a tool. */ }
  }
  return agent.subscribe(event => {
    if (event.type === 'tool_execution_start') {
      tools++
      if (event.toolName === 'edit' || event.toolName === 'write') edits++
      if (isDelegationTool(event.toolName) && !delegated) {
        delegated = true
        if (triggered) log('delegation-checkpoint-followed', { session })
      }
    } else if (event.type === 'tool_execution_end' && !triggered && !delegated && tools >= settings.toolCalls && edits > 0) {
      const text = `【Proma 委派检查点】本轮已调用工具 ${tools} 次，其中修改文件 ${edits} 次，尚未委派子 Agent。请按 Skill subagent-dispatch 重新判断：边界清楚、耗时明显或高风险的实现应派给子 Agent，由你审查；若决定继续自己做，请在给用户的回复里用一句话说明理由。`
      const content = [...(event.result.content ?? [])]
      const lastText = content.findLastIndex(block => block.type === 'text')
      if (lastText < 0) content.push({ type: 'text', text })
      else content[lastText] = { ...content[lastText]!, text: `${(content[lastText] as { text: string }).text}\n\n${text}` }
      event.result.content = content
      triggered = true
      log('delegation-checkpoint', { session, tools, edits })
    }
  })
}
