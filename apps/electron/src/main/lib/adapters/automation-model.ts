import type { Automation, Channel, ChannelModel } from '@proma/shared'

export interface AutomationChannelModel {
  id: string
  name: string
  enabled: boolean
}

export interface AutomationChannel {
  id: string
  name: string
  provider: string
  enabled: boolean
  models: readonly AutomationChannelModel[]
}

export interface AvailableAutomationChannel {
  channelId: string
  channelName: string
  provider: string
  isCurrent: boolean
  models: Array<{ id: string; name: string }>
}

export interface AvailableAutomationModelsSummary {
  currentChannelId?: string
  currentModelId?: string
  channels: AvailableAutomationChannel[]
}

export interface AutomationModelDescription {
  channelId: string
  channelName?: string
  channelProvider?: string
  channelAvailable: boolean
  modelId?: string
  modelName?: string
  modelAvailable: boolean
}

export interface ResolvedAutomationModelSelection {
  changed: boolean
  channelId?: string
  channelName?: string
  channelProvider?: string
  modelId?: string
  modelName?: string
}

/** 将 Channel 数组归一化为只含安全元数据的最小视图，绝不携带 apiKey / baseUrl。 */
export function toAutomationChannels(channels: readonly Pick<Channel, 'id' | 'name' | 'provider' | 'enabled' | 'models'>[]): AutomationChannel[] {
  return channels.map((channel) => ({
    id: channel.id,
    name: channel.name,
    provider: String(channel.provider),
    enabled: channel.enabled,
    models: channel.models.map((model: Pick<ChannelModel, 'id' | 'name' | 'enabled'>) => ({
      id: model.id,
      name: model.name,
      enabled: model.enabled,
    })),
  }))
}

/** 列出全部已启用且可用于定时任务的渠道与模型（与前端 ModelSelector 范围一致，不含凭据）。 */
export function listAvailableAutomationModels(
  channels: readonly AutomationChannel[],
  currentChannelId?: string,
  currentModelId?: string,
): AvailableAutomationModelsSummary {
  const normalizedCurrentChannelId = currentChannelId?.trim() || undefined
  const normalizedCurrentModelId = currentModelId?.trim() || undefined

  const availableChannels: AvailableAutomationChannel[] = []
  for (const channel of channels) {
    if (!channel.enabled) continue
    const enabledModels = channel.models
      .filter((model) => model.enabled)
      .map(({ id, name }) => ({ id, name }))
    if (enabledModels.length === 0) continue
    availableChannels.push({
      channelId: channel.id,
      channelName: channel.name,
      provider: channel.provider,
      isCurrent: channel.id === normalizedCurrentChannelId,
      models: enabledModels,
    })
  }

  return {
    ...(normalizedCurrentChannelId ? { currentChannelId: normalizedCurrentChannelId } : {}),
    ...(normalizedCurrentModelId ? { currentModelId: normalizedCurrentModelId } : {}),
    channels: availableChannels,
  }
}

/**
 * 为定时任务生成带渠道名与模型显示名的模型快照。
 * 返回 modelName 可区分代理别名（如 raw modelId 带 claude- 前缀但显示名为 GPT/DeepSeek 的模型）。
 */
export function describeAutomationModel(
  automation: Pick<Automation, 'channelId' | 'modelId'>,
  channelsById: ReadonlyMap<string, AutomationChannel>,
): AutomationModelDescription {
  const channel = automation.channelId ? channelsById.get(automation.channelId) : undefined
  const model = automation.modelId
    ? channel?.models.find((item) => item.id === automation.modelId)
    : undefined

  return {
    channelId: automation.channelId,
    ...(channel ? { channelName: channel.name, channelProvider: channel.provider } : {}),
    channelAvailable: Boolean(channel?.enabled),
    ...(automation.modelId !== undefined ? { modelId: automation.modelId } : {}),
    ...(model ? { modelName: model.name } : {}),
    modelAvailable: Boolean(channel?.enabled && model?.enabled),
  }
}

/**
 * 无人值守自动任务、自动任务来源会话（含子任务完成后的 delegation-wake 唤醒）与协作子 Agent
 * 均不能修改定时任务的渠道或模型，防止越权换模或成本放大。
 * 注意：仅在用户主动触发（triggeredBy === 'user'）时才放行，哪怕用户是在某个自动任务会话里手动追问也不放行，
 * 除非没有 sourceAutomationId/sourceDelegationId —— 更严格地，只要会话本身归属自动任务或协作子会话且非 user 主动发言，
 * 或 triggeredBy 为 automation/delegation，一律拒绝。
 */
export function assertAutomationModelChangeAllowed(context: {
  triggeredBy?: string
  sourceAutomationId?: string
  sourceDelegationId?: string
}): void {
  if (context.triggeredBy === 'automation' || context.triggeredBy === 'delegation') {
    throw new Error('定时任务自动执行或协作子 Agent 禁止修改定时任务的执行渠道或模型；请由用户主会话发起')
  }
  if (context.sourceDelegationId) {
    throw new Error('协作子 Agent 会话禁止修改定时任务的执行渠道或模型；请由用户主会话发起')
  }
  if (context.sourceAutomationId && context.triggeredBy !== 'user') {
    throw new Error('定时任务自动会话（含子任务完成唤醒）禁止修改定时任务的执行渠道或模型；请由用户主会话发起')
  }
}

/**
 * 校验并解析定时任务的渠道/模型选择。
 *
 * 规则：
 * - 未传入 channelId/modelId 且 requireExplicitPair=false：保留原值（changed=false）。
 * - 显式传入 channelId 时必须同时传入 modelId，防止跨渠道模型 ID 错配。
 * - 只传入 modelId 时，在 fallbackChannelId 内校验该模型已启用。
 * - 目标渠道与模型必须同时存在且 enabled=true。
 */
export function resolveAutomationModelSelection(input: {
  channels: readonly AutomationChannel[]
  fallbackChannelId?: string
  fallbackModelId?: string
  requestedChannelId?: unknown
  requestedModelId?: unknown
  requireExplicitPair?: boolean
}): ResolvedAutomationModelSelection {
  const hasRequestedChannel = input.requestedChannelId !== undefined
  const hasRequestedModel = input.requestedModelId !== undefined

  if (hasRequestedChannel && (typeof input.requestedChannelId !== 'string' || !input.requestedChannelId.trim())) {
    throw new Error('channelId 必须是非空渠道 ID；请先使用 list_models 查询')
  }
  if (hasRequestedModel && (typeof input.requestedModelId !== 'string' || !input.requestedModelId.trim())) {
    throw new Error('modelId 必须是非空模型 ID；请先使用 list_models 查询')
  }

  const requestedChannelId = hasRequestedChannel ? (input.requestedChannelId as string).trim() : undefined
  const requestedModelId = hasRequestedModel ? (input.requestedModelId as string).trim() : undefined

  if (input.requireExplicitPair && (!requestedChannelId || !requestedModelId)) {
    throw new Error('必须同时提供有效的 channelId 和 modelId；请先使用 list_models 查询')
  }

  if (!requestedChannelId && !requestedModelId) {
    return {
      changed: false,
      channelId: input.fallbackChannelId,
      modelId: input.fallbackModelId,
    }
  }

  if (requestedChannelId && !requestedModelId) {
    throw new Error('指定 channelId 时必须同时提供 modelId；请先使用 list_models 查询目标渠道的精确模型 ID')
  }

  const targetChannelId = requestedChannelId ?? input.fallbackChannelId?.trim()
  if (!targetChannelId) {
    throw new Error('当前任务尚未配置渠道，请同时提供 channelId 和 modelId；可先使用 list_models 查询')
  }

  const channel = input.channels.find((item) => item.id === targetChannelId)
  if (!channel || !channel.enabled) {
    throw new Error(`目标渠道不存在或未启用: ${targetChannelId}；请先使用 list_models 查询可用渠道`)
  }

  const targetModelId = requestedModelId!
  const model = channel.models.find((item) => item.id === targetModelId && item.enabled)
  if (!model) {
    throw new Error(`模型不属于目标渠道或未启用: ${targetModelId}（渠道: ${channel.name}）；请先使用 list_models 查询`)
  }

  return {
    changed: true,
    channelId: channel.id,
    channelName: channel.name,
    channelProvider: channel.provider,
    modelId: model.id,
    modelName: model.name,
  }
}

/** 校验并去重批量操作的任务 ID 列表，保留首次出现顺序。 */
export function normalizeBatchAutomationIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('ids 必须是非空定时任务 ID 数组')
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of ids) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('ids 中的每一项都必须是非空定时任务 ID')
    }
    const id = raw.trim()
    if (!seen.has(id)) {
      seen.add(id)
      normalized.push(id)
    }
  }
  return normalized
}

/** 判断历史会话记录的渠道/模型是否仍与定时任务当前配置一致。 */
export function isAutomationSessionModelAligned(
  sessionMeta: { channelId?: string; modelId?: string },
  automation: Pick<Automation, 'channelId' | 'modelId'>,
): boolean {
  return (
    (sessionMeta.channelId ?? '') === (automation.channelId ?? '') &&
    (sessionMeta.modelId ?? '') === (automation.modelId ?? '')
  )
}
