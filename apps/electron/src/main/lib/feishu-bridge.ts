/**
 * 飞书 Bridge 服务
 *
 * 核心职责：
 * - 通过 WebSocket 长连接接收飞书消息
 * - 路由命令或转发用户消息到 Agent/Chat 服务
 * - 监听 AgentEventBus 事件，累积完整回复后发送到飞书
 * - 管理聊天绑定（chatId ↔ sessionId）
 * - Session 镜像：桌面发起的会话可同步为飞书群内流式卡片
 */

import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { getMainWindow } from './main-window-store'
import type {
  AgentStreamPayload,
  AgentSendInput,
  FeishuBridgeState,
  FeishuChatBinding,
  FeishuTestResult,
  FeishuMention,
  FeishuGroupInfo,
  FeishuGroupMember,
  FeishuMessageContext,
  FeishuChatMessage,
  FeishuUpdateBindingInput,
  FeishuBotConfig,
  AgentSessionMeta,
  SDKAssistantMessage,
  SDKUserMessage,
} from '@proma/shared'
import { FEISHU_IPC_CHANNELS, AGENT_IPC_CHANNELS } from '@proma/shared'
import { getDecryptedBotAppSecret } from './feishu-config'
import { agentEventBus, runAgentHeadless, stopAgent } from './agent-service'
import { createAgentSession, listAgentSessions, getAgentSessionMeta, updateAgentSessionMeta } from './agent-session-manager'
import {
  listAgentWorkspacesByUpdatedAt,
  getAgentWorkspace,
  getProjectFilesPath,
  getWorkspaceCapabilities,
} from './agent-workspace-manager'
import { confinedBridgeWorkspaceId, isConfinedBridgeCommandAllowed, CONFINED_BRIDGE_DENIED, CONFINED_HELP, isConfinedGroupHistoryAllowed } from './personal-confined-workspace'
import { getFeishuBotBindingsPath, getFeishuBotMetadataPath, getAgentWorkspacePath, getConfigDir } from './config-paths'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import {
  inferImageMediaType as inferImageMediaTypeShared,
  saveImageToSession as saveImageToSessionShared,
  saveFileToSession as saveFileToSessionShared,
  inferExtension,
  buildSessionFileTree,
  buildFileTree,
} from './bridge-attachment-utils'
import { getSettings } from './settings-service'
import {
  buildAgentReplyCard,
  buildErrorCard,
  buildSessionListCard,
  buildWorkspaceSwitchedCard,
  buildWorkspaceListCard,
  buildHelpCard,
  buildChannelListCard,
  buildModelListCard,
  buildModelSwitchedCard,
  accumulateToolStart,
  splitLongContent,
} from './feishu-message'
import {
  listSwitchableChannels,
  getEnabledModels,
  resolveChannelByIndex,
  resolveModelByIndex,
  describeBindingModel,
} from './bridge-model-utils'
import type { ToolSummary, FormattedAgentResult, WorkspaceListItem } from './feishu-message'
import { resolveBridgeModelSelection } from './bridge-model-selection'
import { CardStream } from './feishu/card-stream'
import {
  createInitialState,
  finalizeIfRunning,
  markError,
  markInterrupted,
  reduce as reduceRunState,
  type RunState,
} from './feishu/card-run-state'
import { renderCard as renderRunCard } from './feishu/card-renderer-v2'
import { buildSessionMirrorGroupName, normalizeSessionMirrorUserOpenId } from './feishu/session-mirror'
import { resolveGroupMessageAccess } from './feishu/group-message-policy'
import { canToggleDesktopMirror } from './feishu/desktop-mirror'
import { ScopedQueue } from './feishu/scoped-queue'
import { RunCoordinator } from './feishu/run-coordinator'
import {
  CardActionRelay,
  splitCardActionBatch,
  type CardClickDeliveryResult,
  type RelayedCardClick,
} from './feishu/card-action-relay'
import { extractFinalAssistantText, isPartialSDKMessage } from './bridge-agent-message-utils'
import {
  buildAgentUserMessage,
  fetchQuotedMessage,
  resolveQuotedAttachment,
  uniqueAttachmentFileName,
  type BridgeContext,
  type QuotedMessage,
} from './feishu/prompt-builder'

import { redactSensitiveLogText, redactSensitiveLogValue, summarizeBridgeError } from './bridge-log-redaction'
import { getFeishuApiBaseUrl, normalizeFeishuDomain } from './feishu-domain'

// ===== 类型定义 =====

/** 飞书图片附件（已下载，待保存到 session 工作目录） */
interface FeishuImageAttachment {
  /** 飞书 image_key */
  imageKey: string
  /** 图片二进制数据 */
  data: Buffer
  /** MIME 类型 */
  mediaType: string
}

/** 飞书文件附件（已下载，待保存到 session 工作目录） */
interface FeishuFileAttachment {
  /** 飞书 file_key */
  fileKey: string
  /** 原始文件名 */
  fileName: string
  /** 文件二进制数据 */
  data: Buffer
}

/** 会话累积缓冲 */
interface SessionBuffer {
  text: string
  toolSummaries: Map<string, ToolSummary>
  startedAt: number
}

/** 消息上下文；个人版用 messageSource 标记卡片按钮点击转来的消息 */
type BridgeMessageContext = FeishuMessageContext & { messageSource?: 'card_action' }

/** 进入 ScopedQueue 防抖队列的飞书消息载荷 */
interface QueuedFeishuMessage {
  msgCtx: BridgeMessageContext
  text: string
  imageAttachments: FeishuImageAttachment[]
  fileAttachments: FeishuFileAttachment[]
  /** 用户长按"回复"指向的消息 id（飞书 message.parent_id） */
  parentMessageId?: string
}

const MESSAGE_DEBOUNCE_MS = 600
const DEFAULT_MAX_CONCURRENT_RUNS = 3

// ===== Bridge =====

class FeishuBridge {
  /** Bot 配置（构造时注入，workspace 切换时同步更新） */
  private botConfig: FeishuBotConfig

  /** SDK Client（发消息用，等于 channel.rawClient） */
  private client: InstanceType<typeof import('@larksuiteoapi/node-sdk').Client> | null = null
  /** LarkChannel（统一 WebSocket + 卡片回调路由） */
  private channel: import('@larksuiteoapi/node-sdk').LarkChannel | null = null

  /** 连接状态 */
  private status: FeishuBridgeState = { status: 'disconnected', activeBindings: 0 }

  /** Bot 自身的 open_id（连接时获取，用于群聊 @Bot 精确检测） */
  private botOpenId: string | null = null

  /** chatId → 绑定信息 */
  private chatBindings = new Map<string, FeishuChatBinding>()
  /** sessionId → chatId（反向索引） */
  private sessionToChat = new Map<string, string>()
  /** sessionId → 文本累积缓冲（桌面通知场景仍依赖） */
  private sessionBuffers = new Map<string, SessionBuffer>()
  /** sessionId → 流式卡片状态（飞书发起的会话才有） */
  private streamingRunStates = new Map<string, RunState>()
  /** sessionId → 流式卡片句柄（飞书发起的会话才有） */
  private streamingCards = new Map<string, CardStream>()
  /** 用过流式卡的 sessionId 集合（complete 时判定是否需要降级回复卡） */
  private streamingCardsUsedSessions = new Set<string>()
  /** 已经由飞书流式卡处理过终态的 session → 标记时间戳。
   *  收到 result 时 delete 即可；如果 Agent 异常退出 result 不到达，
   *  下次写入会顺手回收 5 分钟前的过期条目，避免长尾泄漏。 */
  private streamingTerminalHandledSessions = new Map<string, number>()

  /** 防抖队列：scope → 累积的待处理消息（合并 batch 触发一次 Agent） */
  private readonly messageQueue = new ScopedQueue<QueuedFeishuMessage>(
    MESSAGE_DEBOUNCE_MS,
    (scope, batch) => this.flushMessageBatch(scope, batch),
  )

  /** Run 协调：per-scope 串行 + 全局并发上限 */
  private readonly runCoordinator = new RunCoordinator(DEFAULT_MAX_CONCURRENT_RUNS)
  /** 最近与该 Bot 交互的用户 open_id，用于桌面 Session 镜像建群。 */
  private lastInteractedUserOpenId: string | null = null

  /** chatId → 待合并的图片（纯图片消息暂存，等待后续文本一起发送） */
  private pendingImages = new Map<string, FeishuImageAttachment[]>()
  /** chatId → 待合并的文件（纯文件消息暂存，等待后续文本一起发送） */
  private pendingFiles = new Map<string, FeishuFileAttachment[]>()

  /** chatId → 最近收到的用户消息 ID（用于群聊 thread reply） */
  private lastUserMessageId = new Map<string, string>()
  /** chatId → 群聊信息缓存 */
  private groupInfoCache = new Map<string, FeishuGroupInfo>()
  /** open_id → 用户显示名称缓存 */
  private userNameCache = new Map<string, string>()
  /** 群信息缓存有效期（毫秒）：1 小时 */
  private static readonly GROUP_CACHE_TTL = 3600_000

  /** 消息去重（防止 SDK WebSocket 重复投递） */
  private recentMessageIds = new Set<string>()
  /** 事件去重（防止网关超时重投） */
  private recentEventIds = new Set<string>()
  /** chatId 级处理锁（防止 bot 回复触发的事件重入） */
  private processingChats = new Set<string>()
  private static readonly DEDUP_MAX = 200

  /** EventBus 监听器取消函数 */
  private eventBusUnsubscribe: (() => void) | null = null
  /** 个人版：卡片按钮点击转发（start 时按当前 appId 创建） */
  private cardActionRelay: CardActionRelay | null = null
  /** 个人版：scope → 取消代次。命令取消累积消息时递增，运行中的批次据此放弃剩余分组 */
  private readonly scopeCancelGeneration = new Map<string, number>()

  constructor(botConfig: FeishuBotConfig) {
    this.botConfig = botConfig
  }

  /** 获取 Bot 配置 */
  getBotConfig(): FeishuBotConfig {
    return this.botConfig
  }

  // ===== 生命周期 =====

  async start(): Promise<void> {
    const { appId, appSecret } = this.botConfig
    if (!appId || !appSecret) {
      throw new Error('请先配置 App ID 和 App Secret')
    }

    this.updateStatus({ status: 'connecting' })

    try {
      const plainSecret = getDecryptedBotAppSecret(this.botConfig.id)
      const lark = await import('@larksuiteoapi/node-sdk')
      const domain = normalizeFeishuDomain(this.botConfig.domain)
      const apiBaseUrl = getFeishuApiBaseUrl(domain)

      // 用 createLarkChannel 替代 lark.Client + lark.WSClient + EventDispatcher 老组合
      // 关键收益：channel.on({cardAction}) 能拿到卡片按钮回调（老 WSClient.handleEventData
      // 只处理 MessageType.event 通道，会直接丢掉 MessageType.card 帧）
      // 其余调用通过 channel.rawClient 路由，所有现有 client.* API 零改动
      this.channel = lark.createLarkChannel({
        appId,
        appSecret: plainSecret,
        domain: domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
        loggerLevel: lark.LoggerLevel.warn,
        policy: {
          dmMode: 'open',
          requireMention: false,
          respondToMentionAll: false,
        },
        // 关闭 SDK 内部 per-chat 串行（chatQueue），我们的并发模型自己控
        safety: { chatQueue: { enabled: false } },
        // 接 raw event 用于把 NormalizedMessage 反构成旧 handleFeishuMessage 形态
        includeRawEvent: true,
      })
      this.client = this.channel.rawClient

      // 获取 Bot 自身的 open_id（用于群聊 @Bot 精确检测）
      try {
        const botInfoResp = await this.client.request<{
          code?: number
          bot?: { open_id?: string; app_name?: string }
          data?: { bot?: { open_id?: string; app_name?: string } }
        }>({
          method: 'GET',
          url: `${apiBaseUrl}/open-apis/bot/v3/info/`,
        })
        console.log('[飞书 Bridge] Bot info 响应:', redactSensitiveLogValue(botInfoResp))
        // 飞书 API 返回 bot 在顶层，Lark SDK 可能包装在 data 下，兼容两种
        this.botOpenId = botInfoResp?.bot?.open_id ?? botInfoResp?.data?.bot?.open_id ?? null
        if (this.botOpenId) {
          console.log(`[飞书 Bridge] Bot open_id: ${this.botOpenId}`)
        } else {
          console.warn('[飞书 Bridge] 未能获取 Bot open_id，群聊 @Bot 检测将使用回退策略')
        }
      } catch (error) {
        console.warn('[飞书 Bridge] 获取 Bot info 失败（非致命）:', redactSensitiveLogValue(error))
      }

      // 个人版：卡片按钮点击转发。飞书后台需开启「长连接接收回调」并订阅
      // card.action.trigger，回调才会经长连接到达；未开启时仍走 HTTP 回调地址，
      // 这里收不到。只处理 value.proma_relay === 1 的按钮，其余点击忽略。
      this.cardActionRelay = new CardActionRelay({
        appId,
        recordDir: join(getConfigDir(), 'feishu-card-actions'),
        hasBinding: (chatId) => !!this.client && !!this.getScopedBinding(chatId),
        isBusy: (chatId) => this.processingChats.has(chatId),
        deliver: (click) => this.deliverCardActionClick(click),
        notify: (chatId, text) => this.sendMessage(chatId, text),
      })

      // 注册消息接收与卡片按钮回调。
      // cardAction 处理函数只做同步校验与记录后立即返回：SDK 在处理函数结束后才向
      // 飞书回应答（3 秒内），且 LarkChannel 丢弃处理函数返回值，无法返回 toast。
      this.channel.on({
        cardAction: (evt) => {
          this.handleCardAction(evt)
        },
        message: (msg) => {
          // 把 NormalizedMessage 反构成旧 handleFeishuMessage 期望的 raw 形态，
          // 这样 700 行业务逻辑一行不动；msg.raw 含原始 RawMessageEvent 全字段
          const raw = (msg as { raw?: Record<string, unknown> }).raw ?? {}
          this.handleFeishuMessage(raw).catch((error) => {
            console.error('[飞书 Bridge] 处理消息异常:', redactSensitiveLogValue(error))
          })
        },
      })

      await this.channel.connect()

      // 注册 EventBus 监听器
      this.eventBusUnsubscribe = agentEventBus.on((sessionId, payload) => {
        this.handleAgentPayload(sessionId, payload)
      })

      // 恢复之前的聊天绑定
      this.loadBindings()
      // 恢复运行时元数据（最近交互用户等）
      this.loadMetadata()

      this.updateStatus({ status: 'connected', connectedAt: Date.now() })
      console.log('[飞书 Bridge] 已连接')
    } catch (error) {
      const message = redactSensitiveLogText(error instanceof Error ? error.message : String(error))
      this.updateStatus({ status: 'error', errorMessage: message })
      console.error('[飞书 Bridge] 启动失败:', redactSensitiveLogValue(error))
    }
  }

  stop(): void {
    // 取消 EventBus 监听
    this.eventBusUnsubscribe?.()
    this.eventBusUnsubscribe = null

    // 关闭 LarkChannel（含底层 WSClient）
    if (this.channel) {
      void this.channel.disconnect().catch(() => {
        // 忽略关闭时的错误
      })
      this.channel = null
    }
    this.client = null

    // 清理状态
    this.chatBindings.clear()
    this.sessionToChat.clear()
    this.sessionBuffers.clear()
    // 清空防抖队列与 run 协调状态
    this.messageQueue.cancelAll()
    for (const scope of this.scopeCancelGeneration.keys()) {
      this.scopeCancelGeneration.set(scope, (this.scopeCancelGeneration.get(scope) ?? 0) + 1)
    }
    this.runCoordinator.abortAll()
    // 关闭所有正在跑的流式卡（不等返回，避免阻塞 stop）
    for (const stream of this.streamingCards.values()) {
      void stream.close().catch(() => {})
    }
    this.streamingCards.clear()
    this.streamingRunStates.clear()
    this.streamingCardsUsedSessions.clear()
    this.streamingTerminalHandledSessions.clear()
    this.recentMessageIds.clear()
    this.recentEventIds.clear()
    this.processingChats.clear()
    this.cardActionRelay = null
    this.lastUserMessageId.clear()
    this.groupInfoCache.clear()
    this.userNameCache.clear()
    // 注意：lastInteractedUserOpenId 不在 stop 中清空——它代表"用户曾经与该 Bot 互动过"的事实，
    // 重启后仍需用来给桌面 Session 镜像建群。完整重置请删除 ~/.proma/feishu-metadata-{botId}.json。
    this.botOpenId = null

    this.updateStatus({ status: 'disconnected', activeBindings: 0 })
    console.log('[飞书 Bridge] 已停止')
  }

  async restart(): Promise<void> {
    this.stop()
    await this.start()
  }

  // ===== 绑定持久化 =====

  // Preserve ignored old bindings on disk; never route them while default is confined.
  private confinedIgnoredBindings: FeishuChatBinding[] = []

  private effectiveDefaultWorkspaceId(): string | undefined {
    const requested = this.botConfig.defaultWorkspaceId ?? getSettings().agentWorkspaceId
    if (requested) return requested
    const workspaces = listAgentWorkspacesByUpdatedAt()
    return (workspaces.find(ws => ws.slug === 'default') ?? workspaces[0])?.id
  }

  private confinedWorkspaceId(chatId: string): string | undefined {
    // A discarded legacy binding must retain the customer lock until replaced.
    const binding = this.chatBindings.get(chatId) ?? [...this.confinedIgnoredBindings].reverse().find(b =>
      b.chatId === chatId && confinedBridgeWorkspaceId(b.workspaceId, getAgentSessionMeta(b.sessionId)?.workspaceId, getAgentWorkspace))
    const boundId = binding && confinedBridgeWorkspaceId(binding.workspaceId, getAgentSessionMeta(binding.sessionId)?.workspaceId, getAgentWorkspace)
    return confinedBridgeWorkspaceId(this.effectiveDefaultWorkspaceId(), boundId, getAgentWorkspace)
  }

  private getScopedBinding(chatId: string): FeishuChatBinding | undefined {
    const binding = this.chatBindings.get(chatId)
    const forced = confinedBridgeWorkspaceId(this.effectiveDefaultWorkspaceId(), undefined, getAgentWorkspace)
    const scoped = forced ?? this.confinedWorkspaceId(chatId)
    if (binding && scoped && (binding.workspaceId !== scoped || getAgentSessionMeta(binding.sessionId)?.workspaceId !== scoped || getAgentSessionMeta(binding.sessionId)?.confinedOrigin !== true)) {
      this.confinedIgnoredBindings.push(binding)
      this.chatBindings.delete(chatId)
      this.sessionToChat.delete(binding.sessionId)
      return undefined
    }
    return binding
  }

  /** 从磁盘恢复聊天绑定（应用重启后延续之前的会话） */
  private loadBindings(): void {
    const bindingsPath = getFeishuBotBindingsPath(this.botConfig.id)
    if (!existsSync(bindingsPath)) return

    try {
      const raw = readFileSync(bindingsPath, 'utf-8')
      const bindings = JSON.parse(raw) as FeishuChatBinding[]

      for (const b of bindings) {
        const forced = confinedBridgeWorkspaceId(this.effectiveDefaultWorkspaceId(), undefined, getAgentWorkspace)
        const scoped = forced ?? confinedBridgeWorkspaceId(b.workspaceId, getAgentSessionMeta(b.sessionId)?.workspaceId, getAgentWorkspace)
        if (scoped && (b.workspaceId !== scoped || getAgentSessionMeta(b.sessionId)?.workspaceId !== scoped || getAgentSessionMeta(b.sessionId)?.confinedOrigin !== true)) {
          this.confinedIgnoredBindings.push(b)
          continue
        }
        // 验证对应会话仍然存在
        const session = getAgentSessionMeta(b.sessionId)
        if (session) {
          if (b.source === 'session-mirror' && session.archived) {
            b.archived = true
            b.archivedAt ??= session.updatedAt
          }
          // 个人版：不再在启动时用应用默认模型覆盖 binding。
          // 模型按“会话 → binding → Bot 默认 → 应用设置”分级解析，不可用时自动回退；
          // 覆盖会让 binding 这一级失效，并在下一次保存时改写绑定文件。
          this.chatBindings.set(b.chatId, b)
          if (!b.archived) {
            this.sessionToChat.set(b.sessionId, b.chatId)
          }
        }
      }
      if (this.chatBindings.size > 0) {
        console.log(`[飞书 Bridge] 已恢复 ${this.chatBindings.size} 个聊天绑定`)
        this.updateStatus({ activeBindings: this.getActiveBindingCount() })
      }
    } catch (error) {
      console.error('[飞书 Bridge] 加载绑定失败:', redactSensitiveLogValue(error))
    }
  }

  /** 持久化聊天绑定到磁盘 */
  private saveBindings(): void {
    try {
      const bindings = [...this.confinedIgnoredBindings, ...this.chatBindings.values()]
      const bindingsPath = getFeishuBotBindingsPath(this.botConfig.id)
      writeJsonFileAtomic(bindingsPath, bindings)
    } catch (error) {
      console.error('[飞书 Bridge] 保存绑定失败:', redactSensitiveLogValue(error))
    }
  }

  /**
   * 加载 Bot 级运行时元数据（如最近交互用户的 open_id）。
   *
   * 之所以用独立文件而非合入 bindings：bindings 是数组，元数据是对象，
   * 形态不同；并且元数据需要在 disconnect/stop 时仍然保留，被显式
   * 重置才会清空。
   */
  private loadMetadata(): void {
    const metaPath = getFeishuBotMetadataPath(this.botConfig.id)
    const data = readJsonFileSafe<{ lastInteractedUserOpenId?: string }>(metaPath)
    const userOpenId = normalizeSessionMirrorUserOpenId(data?.lastInteractedUserOpenId)
    if (userOpenId) this.lastInteractedUserOpenId = userOpenId
  }

  private saveMetadata(): void {
    try {
      writeJsonFileAtomic(getFeishuBotMetadataPath(this.botConfig.id), {
        lastInteractedUserOpenId: this.lastInteractedUserOpenId,
      })
    } catch (error) {
      console.error('[飞书 Bridge] 保存元数据失败:', redactSensitiveLogValue(error))
    }
  }

  /** 将扫码创建该 Bot 的当前组织用户设为 Session 镜像目标。 */
  setSessionMirrorUserOpenId(openId: string): void {
    this.setLastInteractedUserOpenId(openId)
  }

  private setLastInteractedUserOpenId(openId: string | null): void {
    const normalized = normalizeSessionMirrorUserOpenId(openId)
    if (!normalized || this.lastInteractedUserOpenId === normalized) return
    this.lastInteractedUserOpenId = normalized
    this.saveMetadata()
  }

  // ===== 状态查询 =====

  getStatus(): FeishuBridgeState {
    return { ...this.status }
  }

  listBindings(): FeishuChatBinding[] {
    return Array.from(this.chatBindings.values())
  }

  private getActiveBindingCount(): number {
    return Array.from(this.chatBindings.values()).filter((binding) => !binding.archived).length
  }

  private markBindingUsed(chatId: string): void {
    const binding = this.getScopedBinding(chatId)
    if (!binding) return

    const wasArchived = !!binding.archived
    const now = Date.now()
    const shouldPersistLastUsedAt = now - (binding.lastUsedAt ?? 0) > 60_000
    binding.lastUsedAt = now
    if (wasArchived) {
      binding.archived = false
      binding.archivedAt = undefined
      this.sessionToChat.set(binding.sessionId, chatId)
      this.updateStatus({ activeBindings: this.getActiveBindingCount() })
    }
    if (wasArchived || shouldPersistLastUsedAt) {
      this.saveBindings()
    }
  }

  /** 更新绑定的工作区/会话（从设置页调用） */
  updateBinding(input: FeishuUpdateBindingInput): FeishuChatBinding | null {
    const binding = this.getScopedBinding(input.chatId)
    if (!binding) return null

    if (input.workspaceId !== undefined) {
      binding.workspaceId = input.workspaceId
    }
    if (input.sessionId !== undefined) {
      // 清理旧反向索引，建立新的
      this.sessionToChat.delete(binding.sessionId)
      binding.sessionId = input.sessionId
      if (!binding.archived) {
        this.sessionToChat.set(input.sessionId, input.chatId)
      }
    }
    if (input.archived !== undefined) {
      binding.archived = input.archived
      binding.archivedAt = input.archived ? Date.now() : undefined
      if (input.archived) {
        this.sessionToChat.delete(binding.sessionId)
      } else {
        this.sessionToChat.set(binding.sessionId, input.chatId)
        binding.lastUsedAt ??= Date.now()
      }
      this.updateStatus({ activeBindings: this.getActiveBindingCount() })
    }

    this.saveBindings()
    return { ...binding }
  }

  /** 移除绑定（从设置页调用） */
  removeBinding(chatId: string): boolean {
    const binding = this.getScopedBinding(chatId)
    if (!binding) return false

    this.sessionToChat.delete(binding.sessionId)
    this.streamingTerminalHandledSessions.delete(binding.sessionId)
    this.chatBindings.delete(chatId)
    this.updateStatus({ activeBindings: this.getActiveBindingCount() })
    this.saveBindings()
    return true
  }

  /**
   * 为 Proma 桌面端会话准备飞书镜像群。
   *
   * 该群只包含用户与当前 Bot。用户在群里继续发送消息时，会通过
   * source=session-mirror 的绑定回到同一个 Proma session。
   */
  async ensureSessionMirror(session: AgentSessionMeta): Promise<void> {
    if (!this.client) return

    const existing = this.findBindingBySessionId(session.id)
    if (existing) return

    const userOpenId = this.resolveMirrorUserOpenId()
    if (!userOpenId) {
      console.warn('[飞书 Session 镜像] 缺少用户 open_id，无法创建镜像群。请先让用户在飞书里和该 Bot 互动一次。')
      return
    }

    const appSettings = getSettings()
    const workspaceId = session.workspaceId ?? this.botConfig.defaultWorkspaceId ?? appSettings.agentWorkspaceId
    const channelId = session.channelId ?? this.botConfig.defaultChannelId ?? appSettings.agentChannelId
    if (!workspaceId || !channelId) {
      console.warn('[飞书 Session 镜像] 缺少 workspaceId 或 channelId，跳过镜像群创建', {
        sessionId: session.id,
        workspaceId,
        channelId,
      })
      return
    }

    const groupName = buildSessionMirrorGroupName(session)
    const chatId = await this.createSessionMirrorGroup(userOpenId, groupName)
    if (!chatId) return

    const binding: FeishuChatBinding = {
      chatId,
      botId: this.botConfig.id,
      userId: userOpenId,
      sessionId: session.id,
      workspaceId,
      channelId,
      modelId: this.botConfig.defaultModelId ?? appSettings.agentModelId ?? undefined,
      source: 'session-mirror',
      chatType: 'group',
      groupName,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    }

    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(session.id, chatId)
    this.updateStatus({ activeBindings: this.getActiveBindingCount() })
    this.saveBindings()
    console.log(`[飞书 Session 镜像] 已创建群: session=${session.id.slice(0, 8)}, chat=${chatId}`)
  }

  /** Agent 运行前为桌面 Session 镜像打开流式卡片。 */
  async startSessionMirrorRun(session: AgentSessionMeta): Promise<void> {
    if (!this.client) return
    await this.ensureSessionMirror(session)

    const binding = this.findBindingBySessionId(session.id)
    if (!binding || binding.source !== 'session-mirror') return
    if (this.streamingCards.has(session.id)) return

    const initialState = createInitialState()
    this.streamingRunStates.set(session.id, initialState)

    try {
      const cardStream = await CardStream.open(
        this.client,
        binding.chatId,
        renderRunCard(initialState, {
          header: `${binding.groupName ?? buildSessionMirrorGroupName(session)} · Agent 处理中`,
          stopHint: '在群里发送 `/stop` 可终止当前任务',
        }),
      )
      this.streamingCards.set(session.id, cardStream)
      this.streamingCardsUsedSessions.add(session.id)
      this.lastUserMessageId.delete(binding.chatId)
    } catch (error) {
      this.streamingRunStates.delete(session.id)
      console.error('[飞书 Session 镜像] 流式卡片创建失败:', redactSensitiveLogValue(error))
    }
  }

  /** Best-effort desktop question + streaming answer for an opted-in regular Feishu binding. */
  async startBoundDesktopMirrorRun(session: AgentSessionMeta, userText: string): Promise<void> {
    const binding = this.findBindingBySessionId(session.id)
    if (!binding || binding.source === 'session-mirror' || binding.mirrorDesktopRuns !== true) return
    if (!this.client) throw new Error('飞书 Bot 尚未连接')
    await this.sendTextMessage(binding.chatId, `[Proma 桌面] ${userText}`)
    if (this.streamingCards.has(session.id)) return
    const initialState = createInitialState()
    this.streamingRunStates.set(session.id, initialState)
    try {
      const cardStream = await CardStream.open(
        this.client,
        binding.chatId,
        renderRunCard(initialState, {
          header: `${binding.groupName ?? session.title} · 桌面 Agent 处理中`,
          stopHint: '桌面会话运行中',
        }),
      )
      this.streamingCards.set(session.id, cardStream)
      this.streamingCardsUsedSessions.add(session.id)
    } catch (error) {
      this.streamingRunStates.delete(session.id)
      console.error('[飞书桌面同步] 流式卡片创建失败:', redactSensitiveLogValue(error))
      throw error
    }
  }

  stopSessionMirrorRun(sessionId: string): void {
    this.markStreamingInterrupted(sessionId)
  }

  // ===== 连接测试 =====

  async testConnection(appId: string, appSecret: string, domain?: FeishuBotConfig['domain']): Promise<FeishuTestResult> {
    try {
      const lark = await import('@larksuiteoapi/node-sdk')
      const client = new lark.Client({
        appId,
        appSecret,
        domain: normalizeFeishuDomain(domain) === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
        appType: lark.AppType.SelfBuild,
      })

      // 通过获取 tenant_access_token 来验证凭证
      const resp = await client.auth.tenantAccessToken.internal({
        data: {
          app_id: appId,
          app_secret: appSecret,
        },
      })

      if (resp.code === 0) {
        return {
          success: true,
          message: '连接成功',
          botName: `App ${appId.slice(0, 8)}...`,
        }
      }

      return {
        success: false,
        message: `飞书 API 错误: ${redactSensitiveLogText(resp.msg ?? '未知错误')} (code: ${resp.code})`,
      }
    } catch (error) {
      return {
        success: false,
        message: `连接失败: ${redactSensitiveLogText(error instanceof Error ? error.message : String(error))}`,
      }
    }
  }

  // ===== 飞书图片处理 =====

  /**
   * 从飞书下载图片
   *
   * 使用 im.messageResource.get API 获取消息中的图片资源。
   */
  private async downloadFeishuImage(messageId: string, imageKey: string): Promise<Buffer> {
    if (!this.client) throw new Error('飞书 Client 未初始化')

    const resp = await this.client.im.messageResource.get({
      path: { message_id: messageId, file_key: imageKey },
      params: { type: 'image' },
    })

    // Lark SDK 返回 { writeFile, getReadableStream, headers } 对象
    const stream = resp.getReadableStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  /**
   * 下载飞书消息中的文件资源
   */
  private async downloadFeishuFile(messageId: string, fileKey: string): Promise<Buffer> {
    if (!this.client) throw new Error('飞书 Client 未初始化')

    const resp = await this.client.im.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type: 'file' },
    })

    const stream = resp.getReadableStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  // ===== 飞书消息处理 =====

  private async handleFeishuMessage(data: Record<string, unknown>): Promise<void> {
    if (!this.client) return

    // 事件级去重（飞书网关超时重投时 event_id 相同）
    const eventId = data.event_id as string | undefined
    if (eventId && this.recentEventIds.has(eventId)) {
      console.log('[飞书 Bridge] 跳过重复事件 (event_id):', eventId)
      return
    }
    if (eventId) {
      this.addToDedup(this.recentEventIds, eventId)
    }

    // 解析消息
    const message = (data as { message?: Record<string, unknown> }).message
    if (!message) return

    const sender = (data as { sender?: Record<string, unknown> }).sender

    // 过滤非用户消息（Bot 自己发的消息 sender_type 不是 "user"）
    const senderType = (sender?.sender_type as string) ?? ''
    if (senderType !== 'user') {
      return
    }

    // 消息级去重（同一条消息被不同 event 包裹时 message_id 相同）
    const messageId = message.message_id as string
    if (messageId && this.recentMessageIds.has(messageId)) {
      console.log('[飞书 Bridge] 跳过重复消息 (message_id):', messageId)
      return
    }
    if (messageId) {
      this.addToDedup(this.recentMessageIds, messageId)
    }

    const chatId = message.chat_id as string
    const messageType = message.message_type as string
    const chatType = message.chat_type as string
    const userId = (sender?.sender_id as Record<string, unknown>)?.open_id as string ?? 'unknown'
    const mentions = message.mentions as FeishuMention[] | undefined

    // 早期 fast-path：如果该 chat 正在处理消息（含图片下载等耗时 IO），
    // 提前 return 避免无谓的资源下载。真正的并发保护在 line 711 的
    // processingChats.add/delete try/finally 块里。
    if (this.processingChats.has(chatId)) {
      console.log('[飞书 Bridge] 跳过重入消息 (chatId lock):', chatId)
      return
    }

    const existingBinding = this.getScopedBinding(chatId)
    const isSessionMirrorGroup = existingBinding?.source === 'session-mirror'

    if (chatType === 'group') {
      const isMentioned = await this.isBotMentioned(mentions)
      const groupInfo = isSessionMirrorGroup || isMentioned ? null : await this.getGroupInfo(chatId)
      const access = resolveGroupMessageAccess({
        isSessionMirrorGroup,
        isBotMentioned: isMentioned,
        groupInfo,
        senderOpenId: userId,
        botOpenId: this.botOpenId,
        binding: existingBinding,
      })

      if (!access.accepted) {
        console.log(
          `[飞书 Bridge] 群消息未触发 Agent（需 @Bot）——chatId=${chatId}, ` +
          `userCount=${groupInfo?.userCount ?? 'N/A'}, isMentioned=${isMentioned}, ` +
          `reason=${access.reason}。若这是仅你和 Bot 的群却仍要求 @，请确认已申请并发布 im:chat 权限。`,
        )
        return
      }

      if (access.reason === 'single-user-group') {
        console.log('[飞书 Bridge] 检测到单用户群聊，允许免 @ 续聊:', chatId)
      }
    }

    // 记录群聊最近用户消息 ID（用于 thread reply）
    if (chatType === 'group' && messageId) {
      this.lastUserMessageId.set(chatId, messageId)
    }

    // 记录最近交互用户，用于桌面 Session 镜像建群（持久化以跨进程重启）。
    if (userId && userId !== 'unknown') {
      this.setLastInteractedUserOpenId(userId)
    }

    // 仅处理文本、图片、富文本和文件消息
    const supportedTypes = new Set(['text', 'image', 'post', 'file'])
    if (!supportedTypes.has(messageType)) {
      console.log(`[飞书 Bridge] 不支持的消息类型: ${messageType}`)
      await this.sendTextMessage(chatId, '目前仅支持文本、图片和文件消息。')
      return
    }

    // 解析消息内容
    let text = ''
    const imageAttachments: FeishuImageAttachment[] = []
    const fileAttachments: FeishuFileAttachment[] = []

    if (messageType === 'text') {
      const content = JSON.parse(message.content as string) as { text?: string }
      text = content.text?.trim() ?? ''
      // 去除 @Bot 的占位符（如 @_user_1）
      text = text.replace(/@_user_\d+/g, '').trim()
    } else if (messageType === 'post') {
      // 富文本消息：提取文本和图片
      const content = JSON.parse(message.content as string) as {
        title?: string
        content?: Array<Array<{ tag: string; text?: string; image_key?: string }>>
      }
      const textParts: string[] = []
      if (content.title) textParts.push(content.title)
      for (const line of content.content ?? []) {
        for (const node of line) {
          if (node.tag === 'text' && node.text) {
            textParts.push(node.text)
          } else if (node.tag === 'img' && node.image_key) {
            try {
              const imageData = await this.downloadFeishuImage(messageId, node.image_key)
              const mediaType = inferImageMediaTypeShared(imageData)
              imageAttachments.push({ imageKey: node.image_key, data: imageData, mediaType })
            } catch (error) {
              console.error('[飞书 Bridge] 下载富文本图片失败:', redactSensitiveLogValue(error))
            }
          }
        }
      }
      text = textParts.join(' ').replace(/@_user_\d+/g, '').trim()
    } else if (messageType === 'image') {
      const content = JSON.parse(message.content as string) as { image_key?: string }
      if (content.image_key) {
        try {
          const imageData = await this.downloadFeishuImage(messageId, content.image_key)
          const mediaType = inferImageMediaTypeShared(imageData)
          if (imageData.length > 10 * 1024 * 1024) {
            console.warn(`[飞书 Bridge] 图片较大: ${(imageData.length / 1024 / 1024).toFixed(1)}MB`)
          }
          imageAttachments.push({ imageKey: content.image_key, data: imageData, mediaType })
        } catch (error) {
          console.error('[飞书 Bridge] 下载图片失败:', redactSensitiveLogValue(error))
          await this.sendCardMessage(chatId, buildErrorCard('图片下载失败，请重试。'))
          return
        }
      }
    } else if (messageType === 'file') {
      const content = JSON.parse(message.content as string) as { file_key?: string; file_name?: string }
      if (content.file_key) {
        try {
          const fileData = await this.downloadFeishuFile(messageId, content.file_key)
          const fileName = content.file_name || `feishu-${content.file_key}`
          if (fileData.length > 50 * 1024 * 1024) {
            await this.sendTextMessage(chatId, '文件过大（超过 50MB），暂不支持处理。')
            return
          }
          fileAttachments.push({ fileKey: content.file_key, fileName, data: fileData })
        } catch (error) {
          console.error('[飞书 Bridge] 下载文件失败:', redactSensitiveLogValue(error))
          await this.sendCardMessage(chatId, buildErrorCard('文件下载失败，请重试。'))
          return
        }
      }
    }

    const hasAttachments = imageAttachments.length > 0 || fileAttachments.length > 0
    if (!text && !hasAttachments) return
    this.markBindingUsed(chatId)

    // 纯附件消息（无文本）：暂存，等待后续文本一起触发 Agent
    if (!text && hasAttachments) {
      if (imageAttachments.length > 0) {
        const existing = this.pendingImages.get(chatId) ?? []
        existing.push(...imageAttachments)
        this.pendingImages.set(chatId, existing)
      }
      if (fileAttachments.length > 0) {
        const existing = this.pendingFiles.get(chatId) ?? []
        existing.push(...fileAttachments)
        this.pendingFiles.set(chatId, existing)
      }
      const parts: string[] = []
      const imgCount = this.pendingImages.get(chatId)?.length ?? 0
      const fileCount = this.pendingFiles.get(chatId)?.length ?? 0
      if (imgCount > 0) parts.push(`${imgCount} 张图片`)
      if (fileCount > 0) parts.push(`${fileCount} 个文件`)
      await this.sendTextMessage(chatId, `已收到${parts.join('和')}，请继续发送文字消息来触发处理。`)
      return
    }

    // 文本消息到达时，合并暂存的图片和文件
    if (text && this.pendingImages.has(chatId)) {
      const pending = this.pendingImages.get(chatId)!
      imageAttachments.unshift(...pending)
      this.pendingImages.delete(chatId)
    }
    if (text && this.pendingFiles.has(chatId)) {
      const pending = this.pendingFiles.get(chatId)!
      fileAttachments.unshift(...pending)
      this.pendingFiles.delete(chatId)
    }

    // 获取群聊上下文
    let groupName: string | undefined
    let senderName: string | undefined
    if (chatType === 'group') {
      const [groupInfo, userName] = await Promise.all([
        this.getGroupInfo(chatId),
        this.getUserName(userId),
      ])
      groupName = groupInfo?.name
      senderName = userName
    }

    // 构建消息上下文
    const msgCtx: FeishuMessageContext = {
      chatId,
      senderOpenId: userId,
      senderName,
      messageId,
      chatType: chatType as 'p2p' | 'group',
      groupName,
    }

    // 加锁：防止同一聊天的消息并发处理（飞书 SDK 回调不 await，多条消息可能同时执行）
    if (this.processingChats.has(chatId)) return
    this.processingChats.add(chatId)
    try {
      // 命令路由：命令跳过防抖立即执行；同时取消该 scope 累积的普通消息
      if (text.startsWith('/')) {
        this.cancelQueuedMessages(this.resolveScope(chatId))
        await this.handleCommand(msgCtx, text)
        return
      }

      // 普通消息：push 到防抖队列，600ms quiet window 后合并 batch 触发 Agent
      // 取出用户长按"回复"指向的消息 id（用于 PromptBuilder 拉取被引消息）
      const parentMessageId = (message.parent_id as string | undefined) || undefined

      const scope = this.resolveScope(chatId)
      const queued = this.messageQueue.push(scope, {
        msgCtx,
        text,
        imageAttachments,
        fileAttachments,
        parentMessageId,
      })
      console.log(`[飞书 Bridge] 消息入队: scope=${scope}, 队列长度=${queued}`)
    } finally {
      this.processingChats.delete(chatId)
    }
  }

  /**
   * 解析飞书 scope（与 ScopedQueue + RunCoordinator 共享 scope 语义）。
   * 当前飞书桥不区分话题群 thread，全部按 chatId 处理；未来若支持话题群
   * 再扩展为 `chatId:threadId`。
   */
  private resolveScope(chatId: string): string {
    return chatId
  }

  /**
   * ScopedQueue.onFlush 回调：把 batch 内多条消息合并为单次 Agent 调用。
   * 这里执行：
   *   1. 申请并发槽位（runCoordinator.acquire）
   *   2. 在 messageQueue 上 block 该 scope（run 期间新消息只累积不 flush）
   *   3. 合并 batch 的 text / attachments / parentMessageId
   *   4. 调用原有的 handleUserMessage 走完所有现有流程
   *   5. finally 释放槽位 + unblock 队列（重新 arm quiet window）
   *
   * fire-and-forget：onFlush 不能阻塞 ScopedQueue 的内部 timer。
   */
  private flushMessageBatch(scope: string, batch: QueuedFeishuMessage[]): void {
    if (batch.length === 0) return
    void this.runMergedBatch(scope, batch).catch((error) => {
      console.error('[飞书 Bridge] flushMessageBatch 异常', { scope, err: error })
    })
  }

  private async runMergedBatch(scope: string, fullBatch: QueuedFeishuMessage[]): Promise<void> {
    // 个人版：卡片按钮点击单独运行一次，不与普通消息合并；整批共用一次槽位与 block，顺序不变
    const chatId = fullBatch[0]!.msgCtx.chatId
    const release = await this.runCoordinator.acquire(scope, chatId)
    this.messageQueue.block(scope)
    try {
      const groups = splitCardActionBatch(fullBatch)
      // 剩余分组只在“未被命令取消、绑定会话/工作区未变”时继续运行（卡片点击记录已写，不重写）
      const generation = this.scopeCancelGeneration.get(scope) ?? 0
      let bindingKey = this.bindingKeyForBatch(chatId)
      for (let i = 0; i < groups.length; i++) {
        if (i > 0) {
          const reason = !this.client
            ? 'bridge-stopped'
            : (this.scopeCancelGeneration.get(scope) ?? 0) !== generation
              ? 'cancelled-by-command'
              : bindingKey !== null && this.bindingKeyForBatch(chatId) !== bindingKey
                ? 'binding-changed'
                : null
          if (reason) {
            const dropped = groups.slice(i).reduce((n, g) => n + g.length, 0)
            console.log(`[飞书 Bridge] 丢弃剩余分组: scope=${scope}, reason=${reason}, 消息数=${dropped}`)
            break
          }
        }
        await this.runMergedGroup(scope, groups[i]!)
        // 首组可能自动新建会话：以首组结束时的绑定作为后续比较基准
        bindingKey ??= this.bindingKeyForBatch(chatId)
      }
    } finally {
      release()
      this.messageQueue.unblock(scope)
    }
  }

  /** 取消 scope 内累积的普通消息，并让正在运行的批次放弃剩余分组 */
  private cancelQueuedMessages(scope: string): void {
    this.messageQueue.cancel(scope)
    this.scopeCancelGeneration.set(scope, (this.scopeCancelGeneration.get(scope) ?? 0) + 1)
  }

  /**
   * 绑定的 sessionId；无绑定返回 null。
   * 不含 workspaceId：首组运行时 handleUserMessage 可能把绑定的 workspaceId 自动校准为会话实际项目，
   * 那不是外部切换，不应让后续分组被丢弃。/switch、/workspace、/stop 等切换另由 scopeCancelGeneration 覆盖。
   */
  private bindingKeyForBatch(chatId: string): string | null {
    const binding = this.getScopedBinding(chatId)
    return binding ? binding.sessionId : null
  }

  private async runMergedGroup(scope: string, batch: QueuedFeishuMessage[]): Promise<void> {
    const last = batch[batch.length - 1]!

    // 合并：text 用空行拼接；attachments 数组连接；parentMessageId 取最新一条
    const mergedText = batch
      .map((m) => m.text.trim())
      .filter((t) => t.length > 0)
      .join('\n\n')
    const mergedImages = batch.flatMap((m) => m.imageAttachments)
    const mergedFiles = batch.flatMap((m) => m.fileAttachments)
    const parentMessageId = [...batch].reverse().find((m) => m.parentMessageId)?.parentMessageId
    // 每条消息引用的附件都要下载，避免合并后只剩最后一条引用
    const quotedParentIds = [...new Set(batch.map((m) => m.parentMessageId).filter((id): id is string => !!id))]

    // batch 内的 msgCtx 取最新一条（messageId 用于 thread reply，senderName 等也用最新值）
    const msgCtx: BridgeMessageContext = { ...last.msgCtx }

    if (batch.length > 1) {
      console.log(`[飞书 Bridge] 合并 batch: scope=${scope}, 消息数=${batch.length}, textChars=${mergedText.length}`)
    }

    // 全局并发槽位（跨 chat）+ per-scope 串行（block/unblock）由 runMergedBatch 持有
    await this.handleUserMessage(msgCtx, mergedText, mergedImages, mergedFiles, parentMessageId, quotedParentIds)
  }

  // ===== 个人版：卡片按钮点击转发 =====

  /** cardAction 回调入口：同步校验 + 记录后立即返回，投递在后台进行 */
  private handleCardAction(evt: import('@larksuiteoapi/node-sdk').CardActionEvent): void {
    const relay = this.cardActionRelay
    if (!relay) return
    try {
      const raw = (evt.raw && typeof evt.raw === 'object' ? evt.raw : {}) as { event_id?: unknown; app_id?: unknown }
      relay.handle({
        messageId: evt.messageId,
        chatId: evt.chatId,
        operatorOpenId: evt.operator?.openId ?? '',
        value: evt.action?.value,
        eventId: typeof raw.event_id === 'string' ? raw.event_id : null,
        eventAppId: typeof raw.app_id === 'string' ? raw.app_id : null,
      })
    } catch (error) {
      console.error('[飞书 Bridge] 处理卡片按钮点击异常:', redactSensitiveLogValue(error))
    }
  }

  /**
   * 把一次可信点击当作「点击人在该会话里发了一条文本」送入普通消息链路。
   * 群聊视为已 @Bot，仍经 resolveGroupMessageAccess；`/` 开头走 handleCommand（含受限工作区白名单）。
   * 聊天仍被占用时返回 busy，由 CardActionRelay 继续等待。
   */
  private async deliverCardActionClick(click: RelayedCardClick): Promise<CardClickDeliveryResult> {
    if (!this.client) return 'delivered'
    const { chatId, operatorOpenId: userId } = click
    const binding = this.getScopedBinding(chatId)
    if (!binding) return 'delivered'
    // 旧绑定可能没有 chatType，按群聊处理（更严格）
    const chatType: 'p2p' | 'group' = binding.chatType === 'p2p' ? 'p2p' : 'group'

    let groupName: string | undefined
    let senderName: string | undefined
    if (chatType === 'group') {
      const access = resolveGroupMessageAccess({
        isSessionMirrorGroup: binding.source === 'session-mirror',
        isBotMentioned: true,
        groupInfo: null,
        senderOpenId: userId,
        botOpenId: this.botOpenId,
        binding,
      })
      if (!access.accepted) return 'delivered'
      const [groupInfo, userName] = await Promise.all([
        this.getGroupInfo(chatId),
        this.getUserName(userId),
      ])
      groupName = groupInfo?.name
      senderName = userName
    }

    // 与普通消息共用 chatId 锁；异步查询之后重新检查，被占用则交回等待而不是丢弃
    if (this.processingChats.has(chatId)) return 'busy'
    if (!this.client) return 'delivered'
    this.processingChats.add(chatId)
    try {
      // 回复锚点使用卡片的真实 messageId
      if (chatType === 'group') this.lastUserMessageId.set(chatId, click.cardMessageId)
      this.setLastInteractedUserOpenId(userId)
      this.markBindingUsed(chatId)

      const msgCtx: BridgeMessageContext = {
        chatId,
        senderOpenId: userId,
        senderName,
        messageId: click.cardMessageId,
        chatType,
        groupName,
        messageSource: 'card_action',
      }
      const scope = this.resolveScope(chatId)
      console.log(`[飞书 Bridge] 卡片按钮点击已转发: scope=${scope}, eventId=${click.eventId ?? 'null'}`)
      if (click.text.startsWith('/')) {
        this.cancelQueuedMessages(scope)
        await this.handleCommand(msgCtx, click.text)
        return 'delivered'
      }
      this.messageQueue.push(scope, { msgCtx, text: click.text, imageAttachments: [], fileAttachments: [] })
      return 'delivered'
    } finally {
      this.processingChats.delete(chatId)
    }
  }

  private async handleCommand(msgCtx: FeishuMessageContext, text: string): Promise<void> {
    const { chatId } = msgCtx
    const [command, ...args] = text.split(/\s+/)
    const arg = args.join(' ').trim()
    // Also covers bots whose old binding points at an unrestricted workspace.
    this.getScopedBinding(chatId)
    const confinedId = this.confinedWorkspaceId(chatId)
    if (confinedId && !isConfinedBridgeCommandAllowed(command ?? '')) {
      await this.sendMessage(chatId, CONFINED_BRIDGE_DENIED)
      return
    }
    if (confinedId && ['/help', '/h'].includes(command?.toLowerCase() ?? '')) {
      await this.sendMessage(chatId, CONFINED_HELP)
      return
    }

    switch (command?.toLowerCase()) {
      case '/help':
      case '/h':
        await this.sendCardMessage(chatId, buildHelpCard())
        break

      case '/new':
      case '/n':
        await this.createNewSession(msgCtx, arg || undefined)
        break

      case '/list':
      case '/ls':
        await this.handleListCommand(msgCtx)
        break

      case '/stop':
      case '/s':
        await this.handleStopCommand(msgCtx)
        break

      case '/switch':
      case '/sw': {
        if (!arg) {
          await this.sendMessage(chatId, '用法: /switch <序号>（先用 /list 查看）')
          return
        }
        await this.handleSwitchCommand(msgCtx, arg)
        break
      }

      case '/workspace':
      case '/ws': {
        await this.handleWorkspaceCommand(msgCtx, arg || undefined)
        break
      }

      case '/now':
        await this.handleNowCommand(msgCtx)
        break

      case '/mirror':
        await this.handleMirrorCommand(msgCtx, arg)
        break

      case '/model':
      case '/m':
        await this.handleModelCommand(msgCtx, arg)
        break

      default:
        await this.sendMessage(chatId, `未知命令: ${command}。输入 /help 查看帮助。`)
    }
  }

  private async handleMirrorCommand(msgCtx: FeishuMessageContext, arg: string): Promise<void> {
    const binding = this.getScopedBinding(msgCtx.chatId)
    if (!binding || binding.source === 'session-mirror') {
      await this.sendMessage(msgCtx.chatId, '当前聊天没有可设置桌面同步的飞书绑定。')
      return
    }
    const mode = arg.trim().toLowerCase()
    if (mode !== '' && mode !== 'on' && mode !== 'off') {
      await this.sendMessage(msgCtx.chatId, '用法：/mirror [on|off]')
      return
    }
    if (mode === '') {
      await this.sendMessage(msgCtx.chatId, `桌面消息与回答同步：${binding.mirrorDesktopRuns === true ? '已开启' : '已关闭'}`)
      return
    }
    if (!canToggleDesktopMirror(binding, msgCtx.senderOpenId)) {
      await this.sendMessage(msgCtx.chatId, '只有绑定用户可以更改桌面同步设置。')
      return
    }
    binding.mirrorDesktopRuns = mode === 'on'
    this.saveBindings()
    await this.sendMessage(msgCtx.chatId, `桌面消息与回答同步已${binding.mirrorDesktopRuns ? '开启' : '关闭'}。`)
  }

  // ===== 会话管理 =====

  private async createNewSession(
    msgCtx: FeishuMessageContext,
    title?: string,
    overrideWorkspaceId?: string,
  ): Promise<void> {
    const { chatId } = msgCtx
    const appSettings = getSettings()

    const workspaceId = this.confinedWorkspaceId(chatId) ?? overrideWorkspaceId ?? this.effectiveDefaultWorkspaceId()

    if (!workspaceId) {
      await this.sendMessage(chatId, '请先在 Proma 设置中创建项目。')
      return
    }

    // 渠道/模型：Bot 配置 > 应用设置
    const channelId = this.botConfig.defaultChannelId ?? appSettings.agentChannelId
    if (!channelId) {
      await this.sendMessage(chatId, '请先在 Proma Agent 设置中选择渠道。')
      return
    }

    // 创建会话（使用默认标题，首次对话完成后会自动生成标题）
    const session = await createAgentSession(title, channelId, workspaceId, undefined, undefined, undefined, undefined, { confinedOrigin: true })

    // 绑定
    const binding: FeishuChatBinding = {
      chatId,
      botId: this.botConfig.id,
      userId: msgCtx.senderOpenId,
      sessionId: session.id,
      workspaceId,
      channelId,
      modelId: this.botConfig.defaultModelId ?? appSettings.agentModelId ?? undefined,
      source: 'feishu',
      chatType: msgCtx.chatType,
      groupName: msgCtx.groupName,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    }
    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(session.id, chatId)
    this.updateStatus({ activeBindings: this.getActiveBindingCount() })
    this.saveBindings()

    // 通知渲染进程刷新会话列表（复用 TITLE_UPDATED 通道触发列表刷新）
    const mainWindow = getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
        sessionId: session.id,
        title: session.title,
      })
    }

    await this.sendMessage(chatId, `已创建会话 (${session.id.slice(0, 8)})`)
  }

  private findBindingBySessionId(sessionId: string): FeishuChatBinding | undefined {
    const chatId = this.sessionToChat.get(sessionId)
    if (chatId) return this.getScopedBinding(chatId)
    return Array.from(this.chatBindings.values()).find((binding) => binding.sessionId === sessionId)
  }

  private resolveMirrorUserOpenId(): string | null {
    if (this.lastInteractedUserOpenId && this.lastInteractedUserOpenId !== 'unknown') {
      return this.lastInteractedUserOpenId
    }
    for (const binding of this.chatBindings.values()) {
      if (binding.userId && binding.userId !== 'unknown') return binding.userId
    }
    return null
  }

  private async createSessionMirrorGroup(userOpenId: string, name: string): Promise<string | null> {
    if (!this.client) return null

    try {
      const resp = await this.client.im.chat.create({
        data: {
          name,
          chat_mode: 'group',
          chat_type: 'private',
          user_id_list: [userOpenId],
        },
        params: { user_id_type: 'open_id' },
      })

      if (resp.code && resp.code !== 0) {
        console.error('[飞书 Session 镜像] 创建群返回非 0 code:', resp.code, resp.msg)
        return null
      }

      const chatId = resp.data?.chat_id
      if (!chatId) {
        console.error('[飞书 Session 镜像] 创建群未返回 chat_id:', JSON.stringify(redactSensitiveLogValue(resp)).slice(0, 300))
        return null
      }
      return chatId
    } catch (error) {
      console.error('[飞书 Session 镜像] 创建群失败:', redactSensitiveLogValue(error))
      return null
    }
  }

  private updateSessionMirrorGroupName(sessionId: string, title: string): void {
    const binding = this.findBindingBySessionId(sessionId)
    if (!binding || binding.source !== 'session-mirror') return

    const nextName = buildSessionMirrorGroupName({ id: sessionId, title })
    if (binding.groupName === nextName) return

    void this.renameSessionMirrorGroup(binding.chatId, nextName)
      .then((updated) => {
        if (!updated) return
        binding.groupName = nextName
        this.saveBindings()
      })
      .catch((error) => {
        console.error('[飞书 Session 镜像] 更新群名失败:', redactSensitiveLogValue(error))
      })
  }

  private async renameSessionMirrorGroup(chatId: string, name: string): Promise<boolean> {
    if (!this.client) return false

    try {
      const resp = await this.client.im.chat.update({
        path: { chat_id: chatId },
        data: { name },
      })

      if (resp.code && resp.code !== 0) {
        console.warn('[飞书 Session 镜像] 更新群名返回非 0 code:', resp.code, resp.msg)
        return false
      }
      return true
    } catch (error) {
      console.error('[飞书 Session 镜像] 调用更新群名接口失败:', redactSensitiveLogValue(error))
      return false
    }
  }

  private async handleListCommand(msgCtx: FeishuMessageContext): Promise<void> {
    const { chatId } = msgCtx
    const confinedId = this.confinedWorkspaceId(chatId)
    const sessions = listAgentSessions().filter((session) => !confinedId || (session.workspaceId === confinedId && session.confinedOrigin === true))
    const workspaces = listAgentWorkspacesByUpdatedAt().filter((ws) => !confinedId || ws.id === confinedId)
    const binding = this.getScopedBinding(chatId)
    const currentWorkspaceId = binding?.workspaceId

    // 每个工作区最多展示最近 5 个会话
    const MAX_SESSIONS_PER_WS = 5

    // 为所有会话建立全局序号映射（序号 = 全局排序位置，从 1 开始）
    const sessionIndexMap = new Map<string, number>()
    sessions.forEach((s, i) => sessionIndexMap.set(s.id, i + 1))

    // 按工作区分组
    const wsItems: WorkspaceListItem[] = workspaces.map((ws) => {
      const wsSessions = sessions
        .filter((s) => s.workspaceId === ws.id)
        .slice(0, MAX_SESSIONS_PER_WS)
        .map((s) => ({
          id: s.id,
          title: s.title,
          active: binding?.sessionId === s.id,
          index: sessionIndexMap.get(s.id) ?? 0,
        }))

      return { id: ws.id, name: ws.name, sessions: wsSessions }
    })

    // 未归属工作区的会话
    const orphanSessions = sessions
      .filter((s) => !s.workspaceId || !workspaces.some((w) => w.id === s.workspaceId))
      .slice(0, MAX_SESSIONS_PER_WS)
      .map((s) => ({
        id: s.id,
        title: s.title,
        active: binding?.sessionId === s.id,
        index: sessionIndexMap.get(s.id) ?? 0,
      }))

    if (orphanSessions.length > 0) {
      wsItems.push({ id: '', name: '未分配项目', sessions: orphanSessions })
    }

    await this.sendCardMessage(chatId, buildSessionListCard(wsItems, currentWorkspaceId))
  }

  private async handleStopCommand(msgCtx: FeishuMessageContext): Promise<void> {
    const { chatId } = msgCtx
    const binding = this.getScopedBinding(chatId)
    if (!binding) {
      await this.sendMessage(chatId, '当前没有绑定的会话。')
      return
    }

    stopAgent(binding.sessionId)
    this.markStreamingInterrupted(binding.sessionId)
    await this.sendMessage(chatId, '已停止 Agent')
  }

  private async handleSwitchCommand(msgCtx: FeishuMessageContext, arg: string): Promise<void> {
    const { chatId } = msgCtx
    const confinedId = this.confinedWorkspaceId(chatId)
    const sessions = listAgentSessions().filter((session) => !confinedId || (session.workspaceId === confinedId && session.confinedOrigin === true))

    // 支持序号（如 /switch 1）和 ID 前缀两种方式
    const index = Number(arg)
    const match = Number.isInteger(index) && index >= 1 && index <= sessions.length
      ? sessions[index - 1]
      : sessions.find((s) => s.id.startsWith(arg))

    if (!match) {
      await this.sendMessage(chatId, `未找到会话。使用 /list 查看可用会话。`)
      return
    }

    // 清理旧绑定的反向索引
    const oldBinding = this.getScopedBinding(chatId)
    if (oldBinding) {
      this.sessionToChat.delete(oldBinding.sessionId)
    }

    const appSettings = getSettings()
    const binding: FeishuChatBinding = {
      chatId,
      botId: this.botConfig.id,
      userId: msgCtx.senderOpenId,
      sessionId: match.id,
      workspaceId: match.workspaceId ?? this.effectiveDefaultWorkspaceId() ?? '',
      channelId: match.channelId ?? appSettings.agentChannelId ?? '',
      modelId: this.botConfig.defaultModelId ?? appSettings.agentModelId ?? undefined,
      source: 'feishu',
      chatType: msgCtx.chatType,
      groupName: msgCtx.groupName,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    }
    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(match.id, chatId)
    this.updateStatus({ activeBindings: this.getActiveBindingCount() })
    this.saveBindings()

    await this.sendMessage(chatId, `已切换到会话: ${match.title} (${match.id.slice(0, 8)})`)
  }

  private async handleWorkspaceCommand(msgCtx: FeishuMessageContext, arg?: string): Promise<void> {
    const { chatId } = msgCtx
    const workspaces = listAgentWorkspacesByUpdatedAt()
    const binding = this.getScopedBinding(chatId)
    const currentWorkspaceId = binding?.workspaceId

    // 无参数 → 列出所有工作区供选择
    if (!arg) {
      const items = workspaces.map((w, i) => ({
        index: i + 1,
        name: w.name,
        isCurrent: w.id === currentWorkspaceId,
      }))
      await this.sendCardMessage(chatId, buildWorkspaceListCard(items))
      return
    }

    // 支持序号（如 /workspace 1）和名称两种方式
    const index = Number(arg)
    const match = Number.isInteger(index) && index >= 1 && index <= workspaces.length
      ? workspaces[index - 1]
      : workspaces.find(
          (w) => w.name.toLowerCase() === arg.toLowerCase() || w.slug === arg.toLowerCase(),
        )

    if (!match) {
      const available = workspaces.map((w, i) => `${i + 1}. ${w.name}`).join(', ')
      await this.sendMessage(chatId, `未找到项目 "${arg}"。可用: ${available}`)
      return
    }

    // 清理旧绑定（切换工作区后需要用户选择或新建会话）
    if (binding) {
      this.sessionToChat.delete(binding.sessionId)
      this.chatBindings.delete(chatId)
      this.updateStatus({ activeBindings: this.getActiveBindingCount() })
      this.saveBindings()
    }

    // 更新 Bot 配置的默认工作区（下次自动创建会话时使用）
    const { saveFeishuBotConfig } = await import('./feishu-config')
    saveFeishuBotConfig({
      id: this.botConfig.id,
      name: this.botConfig.name,
      enabled: this.botConfig.enabled,
      appId: this.botConfig.appId,
      appSecret: '', // 空字符串表示不修改
      defaultWorkspaceId: match.id,
      defaultChannelId: this.botConfig.defaultChannelId,
      defaultModelId: this.botConfig.defaultModelId,
    })
    // 同步更新内存中的 botConfig，避免后续读到旧快照
    this.botConfig = { ...this.botConfig, defaultWorkspaceId: match.id }

    // 列出该工作区下最近 10 条会话（序号为全局排序位置）
    const sessions = listAgentSessions()
    const recentSessions = sessions
      .filter((s) => s.workspaceId === match.id)
      .slice(0, 10)
      .map((s) => ({
        id: s.id,
        title: s.title,
        index: sessions.indexOf(s) + 1,
      }))

    await this.sendCardMessage(chatId, buildWorkspaceSwitchedCard(match.name, recentSessions))
  }

  private async handleNowCommand(msgCtx: FeishuMessageContext): Promise<void> {
    const { chatId } = msgCtx
    const binding = this.getScopedBinding(chatId)

    const lines: string[] = []

    // 会话信息
    if (binding) {
      const session = getAgentSessionMeta(binding.sessionId)
      lines.push(`**会话**: ${session?.title ?? '未知'} (\`${binding.sessionId.slice(0, 8)}\`)`)

      // 模型信息按 session meta > binding > Bot 默认 > 应用设置解析。
      const nowSettings = getSettings()
      const selection = resolveBridgeModelSelection([
        session ? { channelId: session.channelId, modelId: session.modelId } : undefined,
        { channelId: binding.channelId, modelId: binding.modelId },
        { channelId: this.botConfig.defaultChannelId, modelId: this.botConfig.defaultModelId },
        { channelId: nowSettings.agentChannelId, modelId: nowSettings.agentModelId },
      ], listSwitchableChannels())
      if (selection.sourceIndex > 0 && session && (session.channelId || session.modelId)) {
        console.warn('[飞书 Bridge] 会话模型选择不可用，已回退到下一优先级')
      }
      const modelInfo = describeBindingModel(selection.channelId, selection.modelId)
      lines.push(`**模型**: ${modelInfo.channelName} / ${modelInfo.modelName}${modelInfo.valid ? '' : '（已失效）'}`)
      if (binding.source !== 'session-mirror') {
        lines.push(`**桌面同步**: ${binding.mirrorDesktopRuns === true ? '已开启' : '已关闭'}（/mirror on|off）`)
      }
    } else {
      lines.push('**会话**: 未绑定（发送消息将自动创建）')
    }

    // 工作区信息
    const workspaceId = binding?.workspaceId
    const workspace = workspaceId ? getAgentWorkspace(workspaceId) : undefined
    if (workspace) {
      lines.push(`**项目**: ${workspace.name} (\`${workspace.slug}\`)`)

      // MCP Servers
      const capabilities = getWorkspaceCapabilities(workspace.slug)
      if (capabilities.mcpServers.length > 0) {
        lines.push('')
        lines.push('**MCP Servers**:')
        for (const mcp of capabilities.mcpServers) {
          const status = mcp.enabled !== false ? '启用' : '停用'
          lines.push(`  ${status} ${mcp.name}`)
        }
      } else {
        lines.push('**MCP Servers**: 无')
      }

      // Skills
      if (capabilities.skills.length > 0) {
        lines.push('')
        lines.push('**Skills**:')
        for (const skill of capabilities.skills) {
          const status = skill.enabled !== false ? '启用' : '停用'
          lines.push(`  ${status} ${skill.name}`)
        }
      } else {
        lines.push('**Skills**: 无')
      }

      // 项目根目录文件列表（递归，体现文件夹-文件层级）
      const projectRoot = getProjectFilesPath(workspace.slug)
      try {
        const treeLines = buildFileTree(projectRoot, { dirIcon: '', fileIcon: '' })
        if (treeLines.length > 0) {
          lines.push('')
          lines.push(`**项目文件**（项目根目录: \`${projectRoot}\`）:`)
          for (const l of treeLines) {
            lines.push(`  ${l}`)
          }
        }
      } catch {
        // 目录不存在或无法读取，忽略
      }

      // 会话文件（体现文件夹-文件层级）
      if (binding) {
        try {
          const treeLines = buildSessionFileTree(workspace.slug, binding.sessionId, {
            dirIcon: '',
            fileIcon: '',
          })
          if (treeLines.length > 0) {
            lines.push('')
            lines.push('**会话文件**:')
            for (const l of treeLines) {
              lines.push(`  ${l}`)
            }
          }
        } catch {
          // 忽略
        }
      }
    } else {
      lines.push('**项目**: 未设置')
    }

    const card: Record<string, unknown> = {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: '当前状态' },
        template: 'blue',
      },
      elements: [
        { tag: 'markdown', content: lines.join('\n') },
      ],
    }
    await this.sendCardMessage(chatId, card)
  }

  /**
   * /model 命令：罗列渠道 / 罗列模型 / 切换模型（per-chat）
   * - /model            列出可用渠道
   * - /model <渠道序号>  列出该渠道下的模型
   * - /model <渠道> <模型> 切换到该渠道的该模型
   */
  private async handleModelCommand(msgCtx: FeishuMessageContext, arg: string): Promise<void> {
    const { chatId } = msgCtx
    const channels = listSwitchableChannels()
    if (channels.length === 0) {
      await this.sendMessage(
        chatId,
        '暂无可用渠道。请先在 Proma 设置中配置并启用渠道（需填入 API Key 且至少启用一个模型）。',
      )
      return
    }

    const parts = arg.split(/\s+/).filter(Boolean)
    const binding = this.getScopedBinding(chatId)

    // /model — 列出渠道
    if (parts.length === 0) {
      const items = channels.map((c, i) => ({
        index: i + 1,
        name: c.name,
        modelCount: getEnabledModels(c).length,
        isCurrent: binding?.channelId === c.id,
      }))
      await this.sendCardMessage(chatId, buildChannelListCard(items))
      return
    }

    // 解析渠道
    const channelIdx = Number(parts[0])
    const channel = resolveChannelByIndex(channelIdx)
    if (!channel) {
      await this.sendMessage(chatId, `未找到渠道 "${parts[0]}"。使用 /model 查看可用渠道。`)
      return
    }

    const models = getEnabledModels(channel)

    // /model <渠道> — 列出该渠道模型
    if (parts.length === 1) {
      const items = models.map((m, i) => ({
        index: i + 1,
        name: m.name,
        isCurrent: binding?.channelId === channel.id && binding?.modelId === m.id,
      }))
      await this.sendCardMessage(chatId, buildModelListCard(channel.name, channelIdx, items))
      return
    }

    // /model <渠道> <模型> — 切换
    const modelIdx = Number(parts[1])
    const model = resolveModelByIndex(channel, modelIdx)
    if (!model) {
      await this.sendMessage(
        chatId,
        `未找到模型 "${parts[1]}"。使用 /model ${channelIdx} 查看该渠道的模型。`,
      )
      return
    }

    // 切换需要一个 binding 承载；没有则自动创建
    let targetBinding = binding
    if (!targetBinding) {
      await this.createNewSession(msgCtx)
      targetBinding = this.getScopedBinding(chatId)
      if (!targetBinding) {
        await this.sendMessage(chatId, '请先发送一条消息创建会话，或在 Proma 设置中选择 Agent 渠道。')
        return
      }
    }

    targetBinding.channelId = channel.id
    targetBinding.modelId = model.id
    updateAgentSessionMeta(targetBinding.sessionId, { channelId: channel.id, modelId: model.id })
    this.saveBindings()

    await this.sendCardMessage(chatId, buildModelSwitchedCard(channel.name, model.name))
  }

  // ===== 用户消息处理 =====

  private async handleUserMessage(
    msgCtx: BridgeMessageContext,
    text: string,
    imageAttachments: FeishuImageAttachment[] = [],
    fileAttachments: FeishuFileAttachment[] = [],
    parentMessageId?: string,
    quotedParentIds: string[] = [],
  ): Promise<void> {
    const { chatId } = msgCtx
    let binding = this.getScopedBinding(chatId)

    // 自动创建会话
    if (!binding) {
      await this.createNewSession(msgCtx)
      binding = this.getScopedBinding(chatId)
      if (!binding) return
    }

    // 注：之前在此处有 isAgentSessionActive silent skip 兜底，会在
    // 时序"onComplete 触发但 orchestrator finally 还没清 activeSessions"
    // 间隙下吃掉合法 batch（实测重现：第 1 条任务跑完后第 2 条丢失）。
    // 当前架构靠 RunCoordinator 的 per-scope 串行 + ScopedQueue.block/unblock
    // + finishedPromise 三层保证不会真正并发，移除此兜底以避免误丢消息。

    const session = getAgentSessionMeta(binding.sessionId)
    if (!session?.workspaceId) {
      console.error(`[飞书 Bridge] 绑定会话缺少有效项目: sessionId=${binding.sessionId}`)
      await this.sendCardMessage(chatId, buildErrorCard('当前会话项目不可用，请在 Proma 中重新选择会话。'))
      return
    }
    if (binding.workspaceId !== session.workspaceId) {
      binding.workspaceId = session.workspaceId
      this.saveBindings()
    }

    // 拉取被引用消息（用户长按"回复"触发；parent_id 由 handleFeishuMessage 透传）
    let quoted: QuotedMessage | undefined
    if (parentMessageId && this.client) {
      quoted = await fetchQuotedMessage(this.client, parentMessageId)
      if (quoted) {
        console.log(`[飞书 Bridge] 引用消息已注入: type=${quoted.contentType}, chars=${quoted.content.length}`)
      }
    }

    // 被引用的是同一会话里的文件/图片消息时，下载它作为附件。
    // 典型场景：群里先发文件（未 @Bot，Bridge 收不到），再回复该文件并 @Bot。
    // 合并 batch 时每条消息的引用都要下载（quotedParentIds），引用块只展示最新一条。
    imageAttachments = [...imageAttachments]
    fileAttachments = [...fileAttachments]
    const quotedFailures: string[] = []
    const quotedList: QuotedMessage[] = quoted ? [quoted] : []
    if (this.client) {
      for (const id of quotedParentIds) {
        if (id === parentMessageId) continue
        const extra = await fetchQuotedMessage(this.client, id)
        if (extra) quotedList.push(extra)
      }
    }
    for (const q of quotedList) {
      const ref = resolveQuotedAttachment(q, chatId)
      if (ref?.kind === 'file') {
        if (fileAttachments.some((f) => f.fileKey === ref.fileKey)) continue
        try {
          const data = await this.downloadFeishuFile(ref.messageId, ref.fileKey)
          if (data.length > 50 * 1024 * 1024) {
            quotedFailures.push(`引用的文件「${ref.fileName}」超过 50MB，未读取`)
            continue
          }
          const fileName = uniqueAttachmentFileName(ref.fileName, ref.fileKey, fileAttachments.map((f) => f.fileName))
          fileAttachments.push({ fileKey: ref.fileKey, fileName, data })
          console.log(`[飞书 Bridge] 已下载引用文件: bytes=${data.length}`)
        } catch (error) {
          console.error('[飞书 Bridge] 下载引用文件失败:', redactSensitiveLogValue(error))
          quotedFailures.push(`引用的文件「${ref.fileName}」下载失败`)
        }
      } else if (ref?.kind === 'image') {
        if (imageAttachments.some((i) => i.imageKey === ref.imageKey)) continue
        try {
          const data = await this.downloadFeishuImage(ref.messageId, ref.imageKey)
          imageAttachments.push({ imageKey: ref.imageKey, data, mediaType: inferImageMediaTypeShared(data) })
          console.log(`[飞书 Bridge] 已下载引用图片: bytes=${data.length}`)
        } catch (error) {
          console.error('[飞书 Bridge] 下载引用图片失败:', redactSensitiveLogValue(error))
          quotedFailures.push('引用的图片下载失败')
        }
      }
    }
    if (quotedFailures.length > 0) {
      await this.sendTextMessage(chatId, `${quotedFailures.join('；')}。本次将在缺少该附件的情况下继续处理，可重新发送文件后 @我。`)
    }

    // 保存飞书图片和文件到会话所属项目的工作目录，构建文件引用
    const attachedRefs: string[] = []
    const workspace = getAgentWorkspace(session.workspaceId)

    // 诊断：附件应保存但 workspace 为空时立即报错（用户能在 Console 看到）
    const hasAnyAttachment = imageAttachments.length > 0 || fileAttachments.length > 0
    if (hasAnyAttachment && !workspace) {
      console.error(`[飞书 Bridge] 附件保存失败：binding.workspaceId=${binding.workspaceId} 找不到对应工作区！图片数=${imageAttachments.length}, 文件数=${fileAttachments.length}`)
    }
    if (hasAnyAttachment && workspace) {
      console.log(`[飞书 Bridge] 准备保存附件：工作区=${workspace.slug}, sessionId=${binding.sessionId.slice(-8)}, 图片数=${imageAttachments.length}, 文件数=${fileAttachments.length}`)
    }

    if (workspace) {
      for (const img of imageAttachments) {
        try {
          const savedPath = saveImageToSessionShared(
            workspace.slug, binding.sessionId, `feishu-${img.imageKey}`, img.mediaType, img.data,
          )
          attachedRefs.push(`- feishu-${img.imageKey}.${inferExtension(img.mediaType)}: ${savedPath}`)
          console.log(`[飞书 Bridge] 已保存图片: ${savedPath}`)
        } catch (err) {
          console.error(`[飞书 Bridge] 图片保存失败 imageKey=${img.imageKey}:`, redactSensitiveLogValue(err))
        }
      }
      for (const file of fileAttachments) {
        try {
          const savedPath = saveFileToSessionShared(
            workspace.slug, binding.sessionId, file.fileName, file.data,
          )
          attachedRefs.push(`- ${file.fileName}: ${savedPath}`)
          console.log(`[飞书 Bridge] 已保存文件: ${savedPath}`)
        } catch (err) {
          console.error(`[飞书 Bridge] 文件保存失败 fileName=${file.fileName}:`, redactSensitiveLogValue(err))
        }
      }
    }
    const fileReferences = attachedRefs.length > 0
      ? `<attached_files>\n${attachedRefs.join('\n')}\n</attached_files>\n\n`
      : ''

    // 初始化缓冲（保留供桌面通知/降级路径使用）
    this.sessionBuffers.set(binding.sessionId, {
      text: '',
      toolSummaries: new Map(),
      startedAt: Date.now(),
    })

    // 初始化流式卡片：发送一张"思考中"骨架卡，后续 handleAgentPayload 持续 update
    const prefix = this.resolveContextPrefix(chatId)
    const headerTitle = prefix ? `${prefix.trim()} · Agent 处理中` : 'Agent 处理中'
    const initialState = createInitialState()
    this.streamingRunStates.set(binding.sessionId, initialState)
    try {
      const cardStream = await CardStream.open(
        this.client!,
        chatId,
        renderRunCard(initialState, {
          header: headerTitle,
          // 终止按钮未实现：cardAction 仅在飞书后台开启「长连接接收回调」后经长连接到达，
          // 且只转发 value.proma_relay === 1 的按钮；这里仍用文本提示用户用 /stop 命令终止
          stopHint: '发送 `/stop` 可终止当前任务',
        }),
        {
          replyToMessageId: msgCtx.chatType === 'group' ? msgCtx.messageId : undefined,
        },
      )
      this.streamingCards.set(binding.sessionId, cardStream)
      this.streamingCardsUsedSessions.add(binding.sessionId)
    } catch (error) {
      console.error(`[飞书 Bridge] 流式卡片创建失败，降级为文本进度提示: ${summarizeBridgeError(error)}`, redactSensitiveLogValue(error))
      // 降级：保留原"处理中..."提示，最终走 sendAgentReply 兜底
      await this.sendMessage(chatId, `${prefix}Agent 处理中...`)
    }

    // 构建消息：附件引用 + 文本
    const userText = text || (hasAnyAttachment ? '请查看上面附加的文件。' : '')

    // 群聊上下文 + 历史摘要（保留原 Phase 1 逻辑，作为 group_extra 块）
    let groupExtraBlock: string | undefined
    if (msgCtx.chatType === 'group') {
      const contextParts: string[] = []
      if (msgCtx.groupName) contextParts.push(`[群聊: ${msgCtx.groupName}]`)
      if (msgCtx.senderName) contextParts.push(`[发送者: ${msgCtx.senderName}]`)

      const groupInfo = this.groupInfoCache.get(chatId)
      if (groupInfo?.members && groupInfo.members.length > 0) {
        const membersExceptBot = groupInfo.members.filter((m) => m.openId !== this.botOpenId)
        const memberList = membersExceptBot.map((m) => `${m.name}(${m.openId})`).join(', ')
        contextParts.push(`[群成员: ${memberList}]`)
        contextParts.push('[提示: 如需 @某人，请直接使用 @姓名 格式，如 @Alice，系统会自动转换为飞书 @mention]')
      }

      const chatHistory = workspace?.externalAccess === 'confined' && !isConfinedGroupHistoryAllowed(getAgentWorkspacePath(workspace.slug))
        ? [] : await this.fetchChatHistory(chatId)
      const historyContext = this.formatChatHistoryContext(chatHistory)

      const parts: string[] = []
      if (contextParts.length > 0) parts.push(contextParts.join(' '))
      if (historyContext) parts.push(historyContext)
      groupExtraBlock = parts.length > 0 ? parts.join('\n') : undefined
    }

    const bridgeContext: BridgeContext = {
      chatId: msgCtx.chatId,
      chatType: msgCtx.chatType,
      senderOpenId: msgCtx.senderOpenId,
      senderName: msgCtx.senderName,
      ...(msgCtx.messageSource === 'card_action'
        ? { messageSource: 'card_action' as const, cardMessageId: msgCtx.messageId }
        : {}),
    }

    const agentMessage = buildAgentUserMessage({
      userText,
      context: bridgeContext,
      quoted,
      attachedFilesBlock: fileReferences.trim() || undefined,
      groupExtraBlock,
    })

    // 群聊时注入绑定 chatId 的 Pi read-only tool，模型无法通过参数跨群读取历史。
    const piCustomTools = msgCtx.chatType === 'group'
      ? [this.buildPiFeishuChatHistoryTool(chatId)]
      : undefined

    // 会话选择优先；无效/已停用选择自动回退，且日志不包含渠道凭据。
    const latestSettings = getSettings()
    const selection = resolveBridgeModelSelection([
      { channelId: session.channelId, modelId: session.modelId },
      { channelId: binding.channelId, modelId: binding.modelId },
      { channelId: this.botConfig.defaultChannelId, modelId: this.botConfig.defaultModelId },
      { channelId: latestSettings.agentChannelId, modelId: latestSettings.agentModelId },
    ], listSwitchableChannels())
    if (selection.sourceIndex > 0 && (session.channelId || session.modelId)) {
      console.warn('[飞书 Bridge] 会话模型选择不可用，已回退到下一优先级')
    }
    const channelId = selection.channelId || ''
    const modelId = selection.modelId

    const input: AgentSendInput = {
      sessionId: binding.sessionId,
      userMessage: agentMessage,
      channelId,
      modelId,
      workspaceId: session.workspaceId,
      permissionModeOverride: 'bypassPermissions',
    }

    // 直接 await runAgentHeadless 的 Promise——它会在 orchestrator.sendMessage
    // 完整 await 结束（包含 finally { activeSessions.delete }）后才 resolve。
    // 这是消除并发守卫竞态的核心：上层 runMergedBatch 看到本 Promise resolve
    // 时，orchestrator 已经清理干净，下一个 batch 立刻调 sendMessage 不会撞守卫。
    try {
      await runAgentHeadless(input, {
        source: 'feishu',
        onError: (error) => {
          const errPrefix = this.resolveContextPrefix(chatId)
          // 优先把错误显示到流式卡上；没有流式卡才发独立错误卡
          if (this.streamingCards.has(binding!.sessionId)) {
            this.markStreamingError(binding!.sessionId, error)
          } else {
            this.sendCardMessage(chatId, buildErrorCard(`${errPrefix}${error}`)).catch((sendError) => console.error('[飞书 Bridge] 发送错误卡片失败:', redactSensitiveLogValue(sendError)))
          }
          this.sessionBuffers.delete(binding!.sessionId)
          this.streamingCardsUsedSessions.delete(binding!.sessionId)
        },
        onComplete: () => {
          // complete 事件由 EventBus listener 处理
        },
        onTitleUpdated: (_title) => {
          // 标题更新可选通知
        },
      }, piCustomTools ? { piCustomTools } : undefined)
    } catch (error) {
      console.error('[飞书 Bridge] Agent 运行异常:', redactSensitiveLogValue(error))
    }
  }

  // ===== EventBus 事件处理 =====

  private handleAgentPayload(sessionId: string, payload: AgentStreamPayload): void {
    // 对于飞书发起的会话，缓冲由 handleUserMessage 初始化
    // 对于桌面发起的会话，complete 事件时检查是否需要通知
    const buffer = this.sessionBuffers.get(sessionId)

    // 流式卡片更新（飞书发起的会话才有）
    const runState = this.streamingRunStates.get(sessionId)
    const cardStream = this.streamingCards.get(sessionId)
    if (runState && cardStream) {
      const nextState = reduceRunState(runState, payload)
      if (nextState !== runState) {
        this.streamingRunStates.set(sessionId, nextState)
        const header = this.resolveContextPrefix(this.sessionToChat.get(sessionId) ?? '')
        const headerTitle = (header ? `${header.trim()} · ` : '') +
          (nextState.terminal === 'running' ? 'Agent 处理中' : 'Agent 已完成')
        const card = renderRunCard(nextState, {
          header: headerTitle,
          stopHint: nextState.terminal === 'running' ? '发送 `/stop` 可终止当前任务' : undefined,
        })
        if (nextState.terminal === 'running') {
          cardStream.update(card)
        } else {
          // 终态：强制 flush 然后 close
          void cardStream.flush(card).then(() => cardStream.close()).catch((err) => {
            console.error('[飞书 Bridge] 流式卡片终态刷新失败:', redactSensitiveLogValue(err))
          })
          this.streamingRunStates.delete(sessionId)
          this.streamingCards.delete(sessionId)
        }
      }
    }

    if (buffer && payload.kind === 'sdk_message') {
      const msg = payload.message
      // 从 assistant 消息中提取文本与工具使用摘要
      if (msg.type === 'assistant' && !isPartialSDKMessage(msg)) {
        const aMsg = msg as SDKAssistantMessage
        buffer.text += extractFinalAssistantText(msg)
        for (const block of aMsg.message?.content ?? []) {
          if (block.type === 'tool_use') {
            const tb = block as { name?: unknown }
            if (typeof tb.name === 'string') {
              accumulateToolStart(buffer.toolSummaries, tb.name)
            }
          }
        }
      }
      // 从 user tool_result 中检测错误（暂未精细处理，预留扩展点）
      if (msg.type === 'user') {
        const uMsg = msg as SDKUserMessage
        for (const block of uMsg.message?.content ?? []) {
          if (block.type === 'tool_result') {
            // 标记工具有错误（简化处理：无法确定具体工具名）
          }
        }
      }
    }

    // result 路由要放在 buffer 守卫外：桌面发起且未启用 Session 镜像时
    // 没有任何状态需要清理，直接 no-op；启用镜像时由流式卡分支兜住。
    if (payload.kind === 'sdk_message' && payload.message.type === 'result') {
      if (buffer) {
        this.handleFeishuSessionComplete(sessionId)
      } else if (this.streamingTerminalHandledSessions.has(sessionId)) {
        this.streamingTerminalHandledSessions.delete(sessionId)
      } else if (this.streamingCardsUsedSessions.has(sessionId)) {
        // 桌面 Session 镜像已经在流式卡片里完成终态展示，避免重复处理。
        this.streamingCardsUsedSessions.delete(sessionId)
      }
      return
    }

    // SDK assistant 帧偶尔会带顶层 error 字段（非 result 路径）
    // 流式卡场景下 reducer 已转 error 终态；降级路径需要这里补发独立错误卡
    if (payload.kind === 'sdk_message' && payload.message.type === 'assistant') {
      const aMsg = payload.message as SDKAssistantMessage
      if (aMsg.error?.message) {
        const chatId = this.sessionToChat.get(sessionId)
        if (chatId && !this.streamingCardsUsedSessions.has(sessionId)) {
          const prefix = this.resolveContextPrefix(chatId)
          this.sendCardMessage(chatId, buildErrorCard(`${prefix}${aMsg.error.message}`)).catch((sendError) => console.error('[飞书 Bridge] 发送错误卡片失败:', redactSensitiveLogValue(sendError)))
        }
        this.sessionBuffers.delete(sessionId)
        // 流式卡片同步标记 error（若用过流式卡）
        this.markStreamingError(sessionId, aMsg.error.message)
      }
    }

    if (payload.kind === 'proma_event' && payload.event.type === 'title_updated') {
      this.updateSessionMirrorGroupName(sessionId, payload.event.title)
    }
  }

  /** 给流式卡片打上 error 终态，立即 flush + close。 */
  private markStreamingError(sessionId: string, message: string): void {
    const runState = this.streamingRunStates.get(sessionId)
    const cardStream = this.streamingCards.get(sessionId)
    if (!runState || !cardStream) return
    const nextState = markError(runState, message)
    const header = this.resolveContextPrefix(this.sessionToChat.get(sessionId) ?? '')
    const headerTitle = (header ? `${header.trim()} · ` : '') + 'Agent 出错'
    void cardStream
      .flush(renderRunCard(nextState, { header: headerTitle }))
      .then(() => cardStream.close())
      .catch((err) => console.error('[飞书 Bridge] error 终态刷新失败:', redactSensitiveLogValue(err)))
    this.streamingRunStates.delete(sessionId)
    this.streamingCards.delete(sessionId)
  }

  /** 给流式卡片打上 interrupted 终态。用于用户主动 /stop 或终止按钮触发。 */
  private markStreamingInterrupted(sessionId: string): void {
    const runState = this.streamingRunStates.get(sessionId)
    const cardStream = this.streamingCards.get(sessionId)
    if (!runState || !cardStream) return
    const nextState = markInterrupted(runState)
    const header = this.resolveContextPrefix(this.sessionToChat.get(sessionId) ?? '')
    const headerTitle = (header ? `${header.trim()} · ` : '') + 'Agent 已中断'
    void cardStream
      .flush(renderRunCard(nextState, { header: headerTitle }))
      .then(() => cardStream.close())
      .catch((err) => console.error('[飞书 Bridge] interrupted 终态刷新失败:', redactSensitiveLogValue(err)))
    this.streamingRunStates.delete(sessionId)
    this.streamingCards.delete(sessionId)
    // stop 后 Agent 仍可能推 result，需清掉 buffer 与 used 标志避免后续触发 sendAgentReply
    this.sessionBuffers.delete(sessionId)
    this.streamingCardsUsedSessions.delete(sessionId)
    this.markTerminalHandled(sessionId)
  }

  /** 懒回收的 5 分钟兜底（防御 Agent 异常退出导致 result 不到达）。 */
  private static readonly TERMINAL_HANDLED_TTL_MS = 5 * 60 * 1000

  private markTerminalHandled(sessionId: string): void {
    const now = Date.now()
    for (const [sid, ts] of this.streamingTerminalHandledSessions) {
      if (now - ts > FeishuBridge.TERMINAL_HANDLED_TTL_MS) {
        this.streamingTerminalHandledSessions.delete(sid)
      }
    }
    this.streamingTerminalHandledSessions.set(sessionId, now)
  }

  /** 飞书发起的会话完成：发送完整回复到飞书 */
  private handleFeishuSessionComplete(sessionId: string): void {
    const buffer = this.sessionBuffers.get(sessionId)
    if (!buffer) return

    const usedStreamingCard = this.streamingCardsUsedSessions.has(sessionId)
    this.streamingCardsUsedSessions.delete(sessionId)

    const duration = (Date.now() - buffer.startedAt) / 1000
    const toolSummaries = Array.from(buffer.toolSummaries.values())
    const result: FormattedAgentResult = {
      text: buffer.text,
      toolSummaries,
      duration,
    }

    const chatId = this.sessionToChat.get(sessionId)
    // 用过流式卡时跳过 sendAgentReply：流式卡已经把完整内容呈现给用户
    if (chatId && !usedStreamingCard) {
      this.sendAgentReply(chatId, result).catch((sendError) => console.error('[飞书 Bridge] 发送 Agent 回复失败:', redactSensitiveLogValue(sendError)))
    }

    this.sessionBuffers.delete(sessionId)
  }

  private async sendAgentReply(chatId: string, result: FormattedAgentResult): Promise<void> {
    const subtitle = this.resolveContextSubtitle(chatId)

    if (!result.text.trim()) {
      await this.sendMessage(chatId, `${subtitle ? `${subtitle} | ` : ''}Agent 已完成（无文本输出）`)
      return
    }

    // 群聊时，将 @Name 转换为飞书 <at> 标签
    const binding = this.getScopedBinding(chatId)
    const processedResult: FormattedAgentResult = {
      ...result,
      text: binding?.chatType === 'group'
        ? this.convertMentionsToAtTags(result.text, chatId)
        : result.text,
    }

    const chunks = splitLongContent(processedResult.text)

    if (chunks.length === 1) {
      // 单条卡片
      await this.sendCardMessage(chatId, buildAgentReplyCard(processedResult, subtitle))
    } else {
      // 多条消息
      for (let i = 0; i < chunks.length; i++) {
        const chunkResult: FormattedAgentResult = {
          text: chunks[i]!,
          toolSummaries: i === chunks.length - 1 ? processedResult.toolSummaries : [],
          duration: i === chunks.length - 1 ? processedResult.duration : 0,
        }
        await this.sendCardMessage(chatId, buildAgentReplyCard(chunkResult, subtitle))
      }
    }
  }

  /**
   * 将 Agent 文本中的 @Name 转换为飞书卡片 markdown 的 <at id=open_id>Name</at> 格式
   *
   * 匹配规则：@Name 中的 Name 必须与群成员缓存中的某个成员名称完全匹配。
   */
  private convertMentionsToAtTags(text: string, chatId: string): string {
    const groupInfo = this.groupInfoCache.get(chatId)
    if (!groupInfo?.members || groupInfo.members.length === 0) return text

    // 构建 name → openId 映射（排除 Bot 自身）
    const nameToId = new Map<string, string>()
    for (const m of groupInfo.members) {
      if (m.openId !== this.botOpenId) {
        nameToId.set(m.name, m.openId)
      }
    }
    if (nameToId.size === 0) return text

    // 按名称长度降序排列，避免短名称先匹配导致长名称被截断
    const names = Array.from(nameToId.keys()).sort((a, b) => b.length - a.length)
    // 构建正则：匹配 @Name（Name 为群成员名称）
    const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    const pattern = new RegExp(`@(${escaped.join('|')})(?![\\w])`, 'g')

    return text.replace(pattern, (_, name: string) => {
      const openId = nameToId.get(name)
      return openId ? `<at id=${openId}>${name}</at>` : `@${name}`
    })
  }

  // ===== 飞书 API =====

  /** 向去重集合添加 ID，保持集合大小不超过上限 */
  private addToDedup(set: Set<string>, id: string): void {
    set.add(id)
    if (set.size > FeishuBridge.DEDUP_MAX) {
      const first = set.values().next().value as string
      set.delete(first)
    }
  }

  // ===== 群聊辅助方法 =====

  /**
   * 从 mention.id 中提取 open_id
   *
   * 飞书事件中 mention.id 可能是字符串（如 "all"）或对象 { open_id, union_id, user_id }。
   */
  private extractMentionOpenId(mention: FeishuMention): string | null {
    const { id } = mention
    if (typeof id === 'string') return id
    if (typeof id === 'object' && id !== null) return id.open_id ?? null
    return null
  }

  /**
   * 检测消息的 mentions 列表中是否包含 @Bot
   *
   * 优先用 botOpenId 精确匹配；未获取时尝试重新获取。
   * 飞书群聊 @所有人 时 mention.id 为 "all"，直接排除。
   */
  private async isBotMentioned(mentions: FeishuMention[] | undefined): Promise<boolean> {
    if (!mentions || mentions.length === 0) return false

    // 提取所有 mention 的 open_id，排除 @所有人
    const mentionIds = mentions
      .map((m) => ({ name: m.name, openId: this.extractMentionOpenId(m) }))
      .filter((m) => m.openId && m.openId !== 'all')
    if (mentionIds.length === 0) return false

    // 如果 botOpenId 未获取，尝试重新获取
    if (!this.botOpenId && this.client) {
      try {
        const botInfoResp = await this.client.request<{
          bot?: { open_id?: string }
          data?: { bot?: { open_id?: string } }
        }>({
          method: 'GET',
          url: `${getFeishuApiBaseUrl(this.botConfig.domain)}/open-apis/bot/v3/info/`,
        })
        this.botOpenId = botInfoResp?.bot?.open_id ?? botInfoResp?.data?.bot?.open_id ?? null
        if (this.botOpenId) {
          console.log(`[飞书 Bridge] 延迟获取 Bot open_id 成功: ${this.botOpenId}`)
        }
      } catch (error) {
        console.warn('[飞书 Bridge] 延迟获取 Bot info 失败:', redactSensitiveLogValue(error))
      }
    }

    if (this.botOpenId) {
      const matched = mentionIds.some((m) => m.openId === this.botOpenId)
      if (!matched) {
        console.log(`[飞书 Bridge] @Bot 未匹配 — botOpenId=${this.botOpenId}, mentions=[${mentionIds.map((m) => `${m.name}(${m.openId})`).join(', ')}]`)
      }
      return matched
    }

    // botOpenId 仍未获取：拒绝，避免 @其他人误触发
    console.warn(`[飞书 Bridge] botOpenId 未获取，无法精确匹配，跳过消息（mentions: ${mentionIds.map((m) => `${m.name}(${m.openId})`).join(', ')}）`)
    return false
  }

  /**
   * 获取群聊信息（带缓存，TTL 1 小时）
   */
  private async getGroupInfo(chatId: string): Promise<FeishuGroupInfo | null> {
    const cached = this.groupInfoCache.get(chatId)
    if (cached && Date.now() - cached.cachedAt < FeishuBridge.GROUP_CACHE_TTL) {
      return cached
    }

    if (!this.client) return null

    try {
      const [chatResp, members] = await Promise.all([
        this.client.im.chat.get({ path: { chat_id: chatId } }),
        this.fetchGroupMembers(chatId),
      ])
      const name = chatResp?.data?.name ?? '未知群组'
      const description = chatResp?.data?.description

      // user_count 是飞书侧权威的真人数量（不含机器人），免 @ 续聊判定优先用它。
      // chat.get 需要 im:chat 权限；拿不到时记日志提示，判定会回退到成员列表。
      const rawUserCount = chatResp?.data?.user_count
      const userCount = rawUserCount != null ? Number(rawUserCount) : undefined
      const normalizedUserCount = Number.isFinite(userCount) ? userCount : undefined
      if (normalizedUserCount === undefined) {
        console.warn(
          `[飞书 Bridge] chat.get 未返回 user_count（chatId=${chatId}）——` +
          `请确认已申请并发布 im:chat 权限（读取群基础信息），否则「仅你和 Bot 的群」无法免 @ 续聊。`,
        )
      }

      const info: FeishuGroupInfo = {
        chatId, name, description, members, userCount: normalizedUserCount, cachedAt: Date.now(),
      }
      this.groupInfoCache.set(chatId, info)

      // 同时填充 userNameCache
      for (const m of members) {
        this.userNameCache.set(m.openId, m.name)
      }

      return info
    } catch (error) {
      console.warn('[飞书 Bridge] 获取群聊信息失败:', redactSensitiveLogValue(error))
      return null
    }
  }

  /**
   * 拉取群成员列表（最多 100 人，不含机器人）
   */
  private async fetchGroupMembers(chatId: string): Promise<FeishuGroupMember[]> {
    if (!this.client) return []

    try {
      const resp = await this.client.im.chatMembers.get({
        path: { chat_id: chatId },
        params: { member_id_type: 'open_id', page_size: 100 },
      })
      const items = resp?.data?.items ?? []
      return items
        .filter((item) => item.member_id && item.name)
        .map((item) => ({ openId: item.member_id!, name: item.name! }))
    } catch (error) {
      console.warn('[飞书 Bridge] 获取群成员列表失败:', redactSensitiveLogValue(error))
      return []
    }
  }

  /**
   * 获取用户显示名称（带缓存）
   *
   * 失败时回退返回 open_id 前 8 位。
   */
  private async getUserName(openId: string): Promise<string> {
    const cached = this.userNameCache.get(openId)
    if (cached) return cached

    if (!this.client) return openId.slice(0, 8)

    try {
      const resp = await this.client.contact.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      })
      const name = resp?.data?.user?.name
      if (name) {
        this.userNameCache.set(openId, name)
        return name
      }
    } catch (error) {
      console.warn(`[飞书 Bridge] 获取用户信息失败: ${summarizeBridgeError(error)}`, redactSensitiveLogValue(error))
    }

    return openId.slice(0, 8)
  }

  // ===== 群聊消息历史 =====

  /** 默认拉取的群聊历史消息数量 */
  private static readonly DEFAULT_HISTORY_COUNT = 20

  /**
   * 获取聊天历史消息
   *
   * 调用 `im/v1/messages` 接口，按时间倒序拉取指定数量的消息。
   * 需要 `im:message.group_msg` 权限。
   */
  private async fetchChatHistory(
    chatId: string,
    options?: {
      pageSize?: number
      beforeTimestamp?: number
    },
  ): Promise<FeishuChatMessage[]> {
    if (!this.client) return []

    try {
      const pageSize = Math.min(options?.pageSize ?? FeishuBridge.DEFAULT_HISTORY_COUNT, 50)
      const endTime = options?.beforeTimestamp
        ? Math.floor(options.beforeTimestamp / 1000).toString()
        : undefined

      const resp = await this.client.im.message.list({
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          page_size: pageSize,
          ...(endTime && { end_time: endTime }),
        },
      })

      if (resp.code !== 0) {
        console.warn('[飞书 Bridge] 获取聊天历史失败:', resp.msg)
        return []
      }

      const items = resp.data?.items ?? []
      const messages: FeishuChatMessage[] = []

      for (const item of items) {
        // 跳过已删除的消息
        if (item.deleted) continue

        const senderId = item.sender?.id ?? 'unknown'
        const senderType = (item.sender?.sender_type ?? 'unknown') as FeishuChatMessage['senderType']
        const msgType = item.msg_type ?? 'unknown'
        const createTime = Number(item.create_time ?? 0)

        // 解析消息内容
        const content = this.parseChatMessageContent(msgType, item.body?.content)

        messages.push({
          messageId: item.message_id ?? '',
          senderId,
          senderType,
          msgType,
          content,
          createTime,
        })
      }

      // 按时间正序返回（API 返回的是倒序）
      messages.reverse()

      // 异步解析发送者名称（不阻塞返回）
      await this.resolveMessageSenderNames(messages)

      return messages
    } catch (error) {
      console.warn('[飞书 Bridge] 获取聊天历史异常:', redactSensitiveLogValue(error))
      return []
    }
  }

  /**
   * 解析消息内容为可读文本
   */
  private parseChatMessageContent(msgType: string, rawContent?: string): string {
    if (!rawContent) return '[空消息]'

    try {
      switch (msgType) {
        case 'text': {
          const parsed = JSON.parse(rawContent) as { text?: string }
          return parsed.text ?? ''
        }
        case 'post': {
          // 富文本消息，提取纯文本
          const parsed = JSON.parse(rawContent) as {
            title?: string
            content?: Array<Array<{ tag: string; text?: string }>>
          }
          const parts: string[] = []
          if (parsed.title) parts.push(parsed.title)
          for (const line of parsed.content ?? []) {
            const lineText = line
              .filter((el) => el.tag === 'text' && el.text)
              .map((el) => el.text)
              .join('')
            if (lineText) parts.push(lineText)
          }
          return parts.join('\n') || '[富文本消息]'
        }
        case 'interactive':
          return '[交互卡片]'
        case 'image':
          return '[图片]'
        case 'file':
          return '[文件]'
        case 'audio':
          return '[语音]'
        case 'media':
          return '[视频]'
        case 'sticker':
          return '[表情]'
        case 'share_chat':
          return '[群名片]'
        case 'share_user':
          return '[个人名片]'
        default:
          return `[${msgType}]`
      }
    } catch {
      return `[${msgType}]`
    }
  }

  /**
   * 批量解析消息发送者名称
   */
  private async resolveMessageSenderNames(messages: FeishuChatMessage[]): Promise<void> {
    const uniqueUserIds = new Set<string>()
    for (const msg of messages) {
      if (msg.senderType === 'user' && !this.userNameCache.has(msg.senderId)) {
        uniqueUserIds.add(msg.senderId)
      }
    }

    // 并发获取用户名称（最多 10 个并发）
    const userIds = Array.from(uniqueUserIds).slice(0, 10)
    await Promise.allSettled(userIds.map((id) => this.getUserName(id)))

    // 回填名称
    for (const msg of messages) {
      if (msg.senderType === 'user') {
        msg.senderName = this.userNameCache.get(msg.senderId)
      } else if (msg.senderType === 'app') {
        msg.senderName = 'Bot'
      }
    }
  }

  /**
   * 将消息历史格式化为 Agent 可读的上下文文本
   */
  private formatChatHistoryContext(messages: FeishuChatMessage[]): string {
    if (messages.length === 0) return ''

    const lines = messages.map((msg) => {
      const time = new Date(msg.createTime).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
      })
      const sender = msg.senderName ?? msg.senderId.slice(0, 8)
      const role = msg.senderType === 'app' ? 'Bot' : sender
      return `[${time}] ${role}: ${msg.content}`
    })

    return [
      '--- 群聊历史消息（最近） ---',
      ...lines,
      '--- 历史消息结束 ---',
    ].join('\n')
  }

  /**
   * 构建绑定到当前群 chatId 的 Pi read-only custom tool。chatId 不暴露为模型参数，
   * 避免任意 tool call 越权读取其他群聊。
   */
  private buildPiFeishuChatHistoryTool(chatId: string): ToolDefinition {
    return {
      name: 'mcp__feishu_chat__fetch_group_chat_history',
      label: '读取飞书群聊历史',
      description: '获取当前飞书群聊的更多历史消息。当需要补充群聊上下文时使用；返回发送者、时间和内容。',
      promptSnippet: 'Feishu group history: use only when more context from the current group is necessary.',
      parameters: Type.Object({
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: '要获取的消息数量，默认 20，最多 50。' })),
        before_timestamp: Type.Optional(Type.Number({ description: '获取此 Unix 毫秒时间戳之前的消息，用于向前翻页。' })),
      }),
      execute: async (_toolCallId, args): Promise<AgentToolResult<unknown>> => {
        const input = args && typeof args === 'object' ? args as Record<string, unknown> : {}
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        const beforeTimestamp = typeof input.before_timestamp === 'number' ? input.before_timestamp : undefined
        const messages = await this.fetchChatHistory(chatId, { pageSize: limit, beforeTimestamp })
        if (messages.length === 0) {
          return {
            content: [{ type: 'text', text: '没有更多历史消息。' }],
            details: { count: 0 },
          } as AgentToolResult<unknown>
        }

        const oldestTimestamp = messages[0]?.createTime
        const formatted = this.formatChatHistoryContext(messages)
        return {
          content: [{
            type: 'text',
            text: `${formatted}${oldestTimestamp ? `\n\n（如需更早的消息，使用 before_timestamp: ${oldestTimestamp}）` : ''}`,
          }],
          details: { count: messages.length, oldestTimestamp },
        } as AgentToolResult<unknown>
      },
    } as ToolDefinition
  }

  /**
   * 解析消息上下文前缀：[工作区名称]->[会话名称]：
   *
   * 用于在每条回复的飞书消息开头标注来源，方便用户区分。
   */
  private resolveContextPrefix(chatId: string): string {
    const binding = this.getScopedBinding(chatId)
    if (!binding) return ''

    const workspace = binding.workspaceId ? getAgentWorkspace(binding.workspaceId) : undefined
    const session = getAgentSessionMeta(binding.sessionId)

    const wsName = workspace?.name ?? '默认项目'
    const sessName = session?.title ?? binding.sessionId.slice(0, 8)

    return `[${wsName}]->[${sessName}]：`
  }

  /** 获取卡片 header subtitle 用的上下文描述 */
  private resolveContextSubtitle(chatId: string): string {
    const binding = this.getScopedBinding(chatId)
    if (!binding) return ''

    const workspace = binding.workspaceId ? getAgentWorkspace(binding.workspaceId) : undefined
    const session = getAgentSessionMeta(binding.sessionId)

    const wsName = workspace?.name ?? '默认项目'
    const sessName = session?.title ?? binding.sessionId.slice(0, 8)

    return `${wsName} · ${sessName}`
  }

  private async sendTextMessage(chatId: string, text: string): Promise<void> {
    if (!this.client) return

    try {
      const resp = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      })
      // 将 Bot 发出的消息 ID 加入去重集合，防止回环
      const sentId = (resp?.data as Record<string, unknown>)?.message_id as string | undefined
      if (sentId) this.addToDedup(this.recentMessageIds, sentId)
    } catch (error) {
      console.error('[飞书 Bridge] 发送文本消息失败:', redactSensitiveLogValue(error))
    }
  }

  private async sendCard(chatId: string, card: Record<string, unknown>): Promise<void> {
    if (!this.client) return

    try {
      const resp = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      })
      // 将 Bot 发出的消息 ID 加入去重集合，防止回环
      const sentId = (resp?.data as Record<string, unknown>)?.message_id as string | undefined
      if (sentId) this.addToDedup(this.recentMessageIds, sentId)
    } catch (error) {
      console.error('[飞书 Bridge] 发送卡片消息失败:', redactSensitiveLogValue(error))
    }
  }

  /** 主动向指定飞书聊天发送卡片，不绑定上一条用户消息线程。 */
  async sendCardToChat(chatId: string, card: Record<string, unknown>): Promise<void> {
    await this.sendCard(chatId, card)
  }

  // ===== 群聊 Thread Reply =====

  /** 回复指定消息（文本，群聊线程回复） */
  private async replyTextMessage(messageId: string, text: string): Promise<void> {
    if (!this.client) return

    try {
      const resp = await this.client.im.message.reply({
        path: { message_id: messageId },
        data: {
          content: JSON.stringify({ text }),
          msg_type: 'text',
        },
      })
      const sentId = (resp?.data as Record<string, unknown>)?.message_id as string | undefined
      if (sentId) this.addToDedup(this.recentMessageIds, sentId)
    } catch (error) {
      console.error('[飞书 Bridge] 回复文本消息失败:', redactSensitiveLogValue(error))
    }
  }

  /** 回复指定消息（卡片，群聊线程回复） */
  private async replyCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (!this.client) return

    try {
      const resp = await this.client.im.message.reply({
        path: { message_id: messageId },
        data: {
          content: JSON.stringify(card),
          msg_type: 'interactive',
        },
      })
      const sentId = (resp?.data as Record<string, unknown>)?.message_id as string | undefined
      if (sentId) this.addToDedup(this.recentMessageIds, sentId)
    } catch (error) {
      console.error('[飞书 Bridge] 回复卡片消息失败:', redactSensitiveLogValue(error))
    }
  }

  /**
   * 发送文本消息到聊天（自动选择回复或新建）
   *
   * 群聊时使用 reply（线程回复），单聊时使用 create。
   */
  private async sendMessage(chatId: string, text: string): Promise<void> {
    const binding = this.getScopedBinding(chatId)
    const replyToId = binding?.chatType === 'group'
      ? this.lastUserMessageId.get(chatId)
      : undefined

    if (replyToId) {
      await this.replyTextMessage(replyToId, text)
    } else {
      await this.sendTextMessage(chatId, text)
    }
  }

  /**
   * 发送卡片消息到聊天（自动选择回复或新建）
   */
  private async sendCardMessage(chatId: string, card: Record<string, unknown>): Promise<void> {
    const binding = this.getScopedBinding(chatId)
    const replyToId = binding?.chatType === 'group'
      ? this.lastUserMessageId.get(chatId)
      : undefined

    if (replyToId) {
      await this.replyCard(replyToId, card)
    } else {
      await this.sendCard(chatId, card)
    }
  }

  // ===== 状态更新与广播 =====

  private updateStatus(partial: Partial<FeishuBridgeState>): void {
    this.status = { ...this.status, ...partial }

    // 广播到渲染进程（包含 botId 和 botName）
    const mainWindow = getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(FEISHU_IPC_CHANNELS.STATUS_CHANGED, {
        ...this.status,
        botId: this.botConfig.id,
        botName: this.botConfig.name,
      })
    }
  }
}

// ===== 导出类（由 FeishuBridgeManager 创建实例） =====

export { FeishuBridge }
