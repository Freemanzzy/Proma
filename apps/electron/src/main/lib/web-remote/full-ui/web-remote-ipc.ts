import { createHash, randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import WebSocket from 'ws'
import { deflateRawSync } from 'node:zlib'
import { recordPersonalInfo } from '../../personal-log-writer'
import { getMainWindow } from '../../main-window-store'
import type { WebRemoteConfig } from '../web-remote-auth'
import { decodeWebRemoteValue, encodeWebRemoteValue } from './serialization'
import { WebRemoteRegistrationTable } from './registration-table'
import { getWebRemoteChannelPolicy, getDeclaredWebRemoteChannels, type WebRemoteChannelPolicyEntry } from './channel-policy'
import { readWebRemoteHistoryMedia, selectWebRemoteHistoryWindow } from './sdk-history-window'
import { executeRemoteTerminal, REMOTE_TERMINAL_CALLS, REMOTE_TERMINAL_EVENTS, REMOTE_TERMINAL_RESYNC, remoteTerminalSession, remoteTerminalWorkspaceAllowed } from '../../personal-remote-terminal'
import { getPersonalSessionUsage } from '../../personal-session-usage'
import { searchPersonalSessionsFts } from '../../personal-search-index'
import { loadPersonalProjectGraph, readPersonalT3WatchSnapshot } from '../../personal-project-graph'
import { getPersonalControlPlaneState, updatePersonalControlPlaneState, validateNodeKey } from '../../personal-control-plane-store'
import {
  PERSONAL_CONTROL_PLANE_CHANNELS,
  type PersonalControlPlaneState,
  type PersonalControlPlaneUpdateInput,
  type PersonalProjectGraphRequest,
  type PersonalSearchQuery,
  type PersonalT3WatchItem,
} from '../../../../types/personal-control-plane'
import { PERSONAL_ROUTING_CHANNELS } from '../../../../types/personal-workspace-routing'

const REQUEST_TIMEOUT_MS = 30_000
const AGENT_SEND_ACCEPT_WINDOW_MS = 1_500
export const EVENT_BACKPRESSURE_BYTES = 1_000_000
export const EVENT_RESYNC_LOW_WATER_BYTES = 256 * 1024
const EVENT_RESYNC_POLL_MS = 100
const CONFIRM_TTL_MS = 60_000
const WEB_REMOTE_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const SENSITIVE_KEY = /(?:api.?key|token|secret|password|credential|authorization|private.?key|refresh|cookie|encrypted|decrypted)/i
const HEAVY_SESSION_BASELINE = process.env.NODE_ENV !== 'production' && process.env.PROMA_WEB_REMOTE_HEAVY_SESSION_BASELINE === '1'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type EventHandler = (event: IpcMainEvent, ...args: unknown[]) => void

interface IpcClientMetrics {
  connectionId: string
  deviceId: string
  startedAt: number
  byChannel: Record<string, { calls: number; responseUtf8Bytes: number; appFramingBytes: number; base64PayloadBytes: number; appSentBytes: number; estimatedDeflateRawBytes: number; elapsedMs: number; chunks: number; bufferedAmountPeak: number }>
  bufferedAmountPeak: number
  eventBytesByChannel: Record<string, number>
  streamCompleteCount: number
  backpressureDroppedEvents: number
  resyncCount: number
}

interface IpcClient {
  ws: WebSocket
  deviceId: string
  connectionId: string
  confirmations: Map<string, { token: string; expiresAt: number }>
  needsResync: boolean
  dirtyTerminalIds: Set<string>
  resyncTimer?: ReturnType<typeof setTimeout>
  metrics: IpcClientMetrics
}

export interface WebRemoteMetricsSnapshot {
  generatedAt: string
  /** Snapshots are keyed by unique connectionId; each value retains its authenticated deviceId. */
  devices: Record<string, IpcClientMetrics>
}

export interface WebRemoteIpcConnectionSource {
  src: 'shim' | 'other'
  page?: string
}

const remoteMetrics: WebRemoteMetricsSnapshot = { generatedAt: new Date().toISOString(), devices: {} }

export function getWebRemoteMetricsSnapshot(): WebRemoteMetricsSnapshot {
  return JSON.parse(JSON.stringify(remoteMetrics)) as WebRemoteMetricsSnapshot
}

export function slimWebRemoteSessionMeta(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const meta = { ...(item as Record<string, unknown>) }
    delete meta.delegationGoal
    delete meta.piSessionFile
    delete meta.piEntryBindings
    return meta
  })
}

interface BridgeMessage {
  type?: string
  id?: string
  channel?: string
  args?: unknown[]
  confirmToken?: string
}

export interface WebRemoteAccessError {
  denied: true
  channel: string
  reason?: string
}

export interface WebRemoteConfirmError {
  needsConfirm: true
  channel: string
  summary: string
  token: string
}

let activeBridge: WebRemoteIpcBridge | null = null

function fakeEvent(sender: WebContents): IpcMainEvent & IpcMainInvokeEvent {
  return {
    sender,
    senderFrame: null,
    processId: 0,
    frameId: 0,
    returnValue: undefined,
    preventDefault() {},
    reply() {},
    ports: [],
  } as unknown as IpcMainEvent & IpcMainInvokeEvent
}

/** Validation hook installed before registerIpcHandlers(). */
export interface IpcMainCaptureTarget {
  handle(channel: string, listener: InvokeHandler): void
  on(channel: string, listener: EventHandler): unknown
}

export interface WebRemotePathRoot { path: string; exact?: boolean }

export interface WebRemoteScopeResolvers {
  getSessionMeta(sessionId: string): { workspaceId?: string } | undefined
  getSessionMoveWorkspaceIds?(sessionId: string): Array<string | undefined>
  getTerminalSessionId?(terminalId: string): string | undefined
  getInteractionSessionId?(requestId: string): string | undefined
  listWorkspaces(): Array<{ id: string; slug: string; externalAccess?: string }>
  getPathRoots?(args: unknown[]): WebRemotePathRoot[] | Promise<WebRemotePathRoot[]>
}

const EMPTY_SCOPE_RESOLVERS: WebRemoteScopeResolvers = { getSessionMeta: () => undefined, listWorkspaces: () => [], getPathRoots: () => [] }
const SLIM_SESSION_LIST_CHANNELS = new Set(['agent:list-sessions', 'agent:list-active-sessions', 'agent:list-archived-sessions'])

export function installWebRemoteIpcCapture(ipcMain: IpcMainCaptureTarget, config: WebRemoteConfig = {}, resolvers: WebRemoteScopeResolvers = EMPTY_SCOPE_RESOLVERS): WebRemoteIpcBridge {
  if (activeBridge) return activeBridge
  const bridge = new WebRemoteIpcBridge(config, resolvers)
  if (resolvers.getSessionMeta !== EMPTY_SCOPE_RESOLVERS.getSessionMeta) {
    bridge.registerInvoke('web-remote:get-session-entry-bindings', async (_event, input) => {
      const request = input as { sessionId?: unknown } | undefined
      if (!request || typeof request.sessionId !== 'string' || !request.sessionId) throw new Error('会话参数无效')
      const { getAgentSessionPiEntryBindings } = await import('../../agent-session-manager')
      const bindings = getAgentSessionPiEntryBindings(request.sessionId)
      return bindings && typeof bindings === 'object'
        ? Object.fromEntries(Object.keys(bindings).map((messageId) => [messageId, true]))
        : {}
    })
    bridge.registerInvoke('web-remote:get-history-media', async (_event, input) => {
      if (!input || typeof input !== 'object') throw new Error('历史媒体参数无效')
      const request = input as { sessionId?: unknown; uuid?: unknown; index?: unknown; messageHash?: unknown; path?: unknown; kind?: unknown; hash?: unknown }
      if (typeof request.sessionId !== 'string' || typeof request.messageHash !== 'string' || !Array.isArray(request.path) || (request.kind !== 'media' && request.kind !== 'text')) throw new Error('历史媒体参数不完整')
      if (request.path.length > 64 || request.path.some((part) => typeof part === 'string' ? part.length > 256 : !Number.isInteger(part) || part < 0)) throw new Error('历史媒体路径无效')
      const { getAgentSessionSDKMessages } = await import('../../agent-session-manager')
      return readWebRemoteHistoryMedia(getAgentSessionSDKMessages(request.sessionId), {
        sessionId: request.sessionId, uuid: typeof request.uuid === 'string' ? request.uuid : undefined,
        index: typeof request.index === 'number' ? request.index : undefined, messageHash: request.messageHash,
        path: request.path as Array<string | number>, kind: request.kind, hash: typeof request.hash === 'string' ? request.hash : undefined,
      })
    })
  }
  const target = ipcMain as unknown as IpcMainCaptureTarget
  const originalHandle = target.handle.bind(ipcMain)
  const originalOn = target.on.bind(ipcMain)
  target.handle = (channel, listener) => {
    bridge.registerInvoke(channel, listener)
    return originalHandle(channel, listener)
  }
  target.on = (channel, listener) => {
    bridge.registerEvent(channel, listener)
    return originalOn(channel, listener)
  }
  activeBridge = bridge
  return bridge
}

export function getWebRemoteIpcBridge(): WebRemoteIpcBridge | null { return activeBridge }

function walkValues(value: unknown, visitor: (value: unknown, key?: string) => void, key?: string): void {
  visitor(value, key)
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) { for (const item of value) walkValues(item, visitor); return }
  for (const [childKey, child] of Object.entries(value)) walkValues(child, visitor, childKey)
}

function stringByKeys(args: unknown[], keys: string[]): string | undefined {
  let found: string | undefined
  walkValues(args, (value, key) => { if (!found && key && keys.includes(key) && typeof value === 'string' && value.trim()) found = value })
  return found
}

function resolveSessionId(args: unknown[], resolvers: WebRemoteScopeResolvers): string | undefined {
  const explicit = stringByKeys(args, ['sessionId', 'conversationId', 'agentSessionId'])
  if (explicit) return explicit
  const requestId = stringByKeys(args, ['requestId'])
  if (requestId && resolvers.getInteractionSessionId) {
    const sessionId = resolvers.getInteractionSessionId(requestId)
    if (sessionId) return sessionId
  }
  for (const arg of args) {
    if (typeof arg === 'string' && resolvers.getSessionMeta(arg)) return arg
  }
  return undefined
}

function resolveWorkspaceId(args: unknown[], resolvers: WebRemoteScopeResolvers): string | undefined {
  const workspaces = resolvers.listWorkspaces()
  const bySlug = new Map(workspaces.map((workspace) => [workspace.slug, workspace.id]))
  const explicitId = stringByKeys(args, ['workspaceId'])
  if (explicitId) return explicitId
  const slug = stringByKeys(args, ['workspaceSlug', 'slug'])
  if (slug && bySlug.has(slug)) return bySlug.get(slug)
  for (const arg of args) {
    if (typeof arg === 'string') {
      if (workspaces.some((workspace) => workspace.id === arg)) return arg
      if (bySlug.has(arg)) return bySlug.get(arg)
    }
  }
  const sessionId = resolveSessionId(args, resolvers)
  const session = sessionId ? resolvers.getSessionMeta(sessionId) : undefined
  return session?.workspaceId
}

function redactSensitive(value: unknown, key?: string): unknown {
  if (key && SENSITIVE_KEY.test(key)) return undefined
  if (Array.isArray(value)) return value.map((item) => redactSensitive(item)).filter((item) => item !== undefined)
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const [childKey, child] of Object.entries(value)) {
    const next = redactSensitive(child, childKey)
    if (next !== undefined) output[childKey] = next
  }
  return output
}

function redactMcpConfig(value: unknown, parentKey?: string): unknown {
  if (parentKey && /^(env|headers)$/i.test(parentKey) && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).map((key) => [key, '[REDACTED]']))
  }
  if (parentKey && SENSITIVE_KEY.test(parentKey)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map((item) => redactMcpConfig(item, parentKey))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactMcpConfig(child, key)]))
}

const FILE_SCOPE_CHANNELS = new Set([
  'agent:list-directory', 'file:exists-batch', 'file:office-to-html', 'file:prepare-pdf-preview', 'file:read-binary-base64',
  'file:resolve-and-read', 'file:resolve-html-preview-path', 'file:resolve-markdown-media', 'file:resolve-path', 'file:write-text',
])

function fileTargets(channel: string, args: unknown[]): string[] {
  if (channel === 'file:exists-batch' && Array.isArray(args[0])) return args[0].filter((item): item is string => typeof item === 'string')
  if (typeof args[0] === 'string') return [args[0]]
  return []
}

function pathWithin(root: string, target: string, exact = false): boolean {
  const rel = relative(root, target)
  return exact ? rel === '' : rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function pathScopeAllowed(channel: string, args: unknown[], resolvers: WebRemoteScopeResolvers): Promise<boolean> {
  if (!FILE_SCOPE_CHANNELS.has(channel)) return true
  const rawRoots = await resolvers.getPathRoots?.(args) ?? []
  if (rawRoots.length === 0) return false
  const roots = await Promise.all(rawRoots.map(async (root) => {
    try { return { ...root, path: await realpath(resolve(root.path)) } } catch { return { ...root, path: resolve(root.path) } }
  }))
  const targets = fileTargets(channel, args)
  if (targets.length === 0) return false
  for (const rawTarget of targets) {
    if (!isAbsolute(rawTarget)) {
      if (channel === 'agent:list-directory') return false
      continue
    }
    let target: string
    try { target = await realpath(rawTarget) } catch {
      try { target = await realpath(dirname(rawTarget)) } catch { return false }
    }
    if (!roots.some((root) => pathWithin(root.path, target, root.exact))) return false
  }
  return true
}

function summarize(channel: string): string {
  const labels: Record<string, string> = {
    'automation:run-now': '确认立即运行定时任务',
    'agent:delete-session': '确认删除会话',
    'agent:delete-workspace': '确认删除工作区',
    'planning:delete-todo': '确认删除 Todo',
    'planning:delete-calendar-event': '确认删除日程',
    'planning:delete-group': '确认删除分组',
    'planning:delete-tag': '确认删除标签',
    'planning:delete-reminder': '确认删除提醒',
    'agent:personal-write-global-agents-md': '确认修改全局指令 GLOBAL_AGENTS.md（影响全部非受限工作区）',
  }
  return labels[channel] ?? `确认执行远程操作：${channel}`
}

export const WEB_REMOTE_EVENT_CHANNEL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'agent:stream:event': 'se',
  'agent:stream:complete': 'sc',
  'agent:stream:error': 'sx',
  'agent:session-metadata-changed': 'smc',
  'chat:stream:chunk': 'cc',
  'chat:stream:complete': 'ccmp',
  'chat:stream:error': 'cx',
})

export function serializeBackpressureMetricsSummary(
  connectionId: string,
  metrics: Pick<IpcClientMetrics, 'bufferedAmountPeak' | 'backpressureDroppedEvents' | 'resyncCount' | 'streamCompleteCount' | 'eventBytesByChannel'>,
): string {
  const eventBytesTop2 = Object.entries(metrics.eventBytesByChannel)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([channel, bytes]) => [WEB_REMOTE_EVENT_CHANNEL_ALIASES[channel] ?? channel, bytes])
  return JSON.stringify({
    connectionId,
    bufferedAmountPeak: metrics.bufferedAmountPeak,
    backpressureDroppedEvents: metrics.backpressureDroppedEvents,
    resyncCount: metrics.resyncCount,
    scN: metrics.streamCompleteCount,
    v: 2,
    eventBytesTop2,
  })
}

export function isReconstructibleStreamDelta(channel: string, value: unknown): boolean {
  if (channel === 'chat:stream:chunk') return true
  if (channel !== 'agent:stream:event' || !value || typeof value !== 'object') return false
  const record = value as { payload?: { kind?: unknown } | null; event?: { type?: unknown } | null }
  return record.payload?.kind === 'sdk_delta' || record.event?.type === 'text_delta'
}

export function splitUtf8BufferAtBoundaries(bytes: Buffer, maxBytes: number): Buffer[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 4) throw new Error('UTF-8 chunk size must be at least four bytes')
  const chunks: Buffer[] = []
  for (let offset = 0; offset < bytes.byteLength;) {
    let end = Math.min(offset + maxBytes, bytes.byteLength)
    if (end < bytes.byteLength) while (end > offset && (bytes[end]! & 0xc0) === 0x80) end--
    if (end === offset) throw new Error('UTF-8 character exceeds chunk size')
    chunks.push(bytes.subarray(offset, end))
    offset = end
  }
  return chunks
}

export async function waitForAgentSendAcceptance<T>(operation: () => T | Promise<T>, acceptWindowMs = AGENT_SEND_ACCEPT_WINDOW_MS): Promise<T | { accepted: true }> {
  let timedOut = false
  const operationResult = Promise.resolve().then(operation).then(
    (value) => ({ kind: 'result' as const, value }),
    (error: unknown) => {
      if (timedOut) console.warn('[Web Remote full-ui] agent:send-message accepted; later execution failed:', error instanceof Error ? error.message : String(error))
      return { kind: 'error' as const, error }
    },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ kind: 'accepted' }>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve({ kind: 'accepted' }) }, acceptWindowMs)
  })
  const result = await Promise.race([operationResult, timeout])
  if (timer) clearTimeout(timer)
  if (result.kind === 'accepted') return { accepted: true }
  if (result.kind === 'error') throw result.error
  return result.value
}

export interface WebRemoteControlPlaneDeps {
  readT3WatchSnapshot?: typeof readPersonalT3WatchSnapshot
  loadProjectGraph?: typeof loadPersonalProjectGraph
  getControlPlaneState?: typeof getPersonalControlPlaneState
  updateControlPlaneState?: typeof updatePersonalControlPlaneState
}

const VALID_KEY_CONTROL_PLANE_ACTIONS = new Set(['dismiss-review', 'restore-review', 'toggle-pin-session'])
const VALID_NODE_LINK_CONTROL_PLANE_ACTIONS = new Set(['link-node-session', 'unlink-node-session'])

export class WebRemoteIpcBridge {
  private readonly invokeHandlers = new WebRemoteRegistrationTable<InvokeHandler>()
  private readonly eventHandlers = new WebRemoteRegistrationTable<EventHandler>()
  private readonly clients = new Set<IpcClient>()
  private wrappedContents?: WebContents
  private originalSend?: WebContents['send']
  private loggedUnknown = new Set<string>()

  constructor(
    private readonly config: WebRemoteConfig = {},
    private readonly resolvers: WebRemoteScopeResolvers = EMPTY_SCOPE_RESOLVERS,
    private readonly controlPlaneDeps: WebRemoteControlPlaneDeps = {},
  ) {}

  registerInvoke(channel: string, handler: InvokeHandler): void { this.invokeHandlers.set(channel, handler) }
  registerEvent(channel: string, handler: EventHandler): void { this.eventHandlers.set(channel, handler) }
  getRegistrationCounts(): { invoke: number; event: number } { return { invoke: this.invokeHandlers.size, event: this.eventHandlers.size } }
  getMetricsSnapshot(): WebRemoteMetricsSnapshot { return getWebRemoteMetricsSnapshot() }

  getUnclassifiedRegisteredChannels(): string[] {
    const known = new Set(getDeclaredWebRemoteChannels())
    return [...new Set([...this.invokeHandlersKeys(), ...this.eventHandlersKeys()].filter((channel) => !known.has(channel) || !getWebRemoteChannelPolicy(channel)))].sort()
  }

  reportCoverage(): void {
    const missing = this.getUnclassifiedRegisteredChannels()
    if (missing.length > 0) console.warn(`[Web Remote] full-ui 未分级通道 ${missing.length}: ${missing.join(', ')}`)
    else console.log(`[Web Remote] full-ui 分级覆盖率 100%（invoke=${this.invokeHandlers.size}, event=${this.eventHandlers.size}）`)
  }

  private *invokeHandlersKeys(): Iterable<string> { yield* this.invokeHandlers.keys() }
  private *eventHandlersKeys(): Iterable<string> { yield* this.eventHandlers.keys() }

  attachWebSocket(ws: WebSocket, deviceId: string, source: WebRemoteIpcConnectionSource = { src: 'other' }): string {
    const connectionId = randomBytes(12).toString('hex')
    const metrics: IpcClientMetrics = {
      connectionId, deviceId, startedAt: Date.now(), byChannel: {}, bufferedAmountPeak: 0,
      eventBytesByChannel: {}, streamCompleteCount: 0, backpressureDroppedEvents: 0, resyncCount: 0,
    }
    const client: IpcClient = { ws, deviceId, connectionId, confirmations: new Map(), needsResync: false, dirtyTerminalIds: new Set(), metrics }
    this.clients.add(client)
    remoteMetrics.devices[connectionId] = metrics
    const deviceTag = createHash('sha256').update(deviceId).digest('hex').slice(0, 10)
    recordPersonalInfo('Web Remote 计量', JSON.stringify({ v: 2, connectionId, d: deviceTag, src: source.src, ...(source.page ? { page: source.page } : {}), event: 'open' }))
    const flushMetrics = () => {
      const channels = Object.entries(metrics.byChannel)
      const hasEventBytes = Object.keys(metrics.eventBytesByChannel).length > 0
      if (channels.length === 0 && !hasEventBytes && metrics.streamCompleteCount === 0 && metrics.backpressureDroppedEvents === 0 && metrics.resyncCount === 0 && metrics.bufferedAmountPeak === 0) return
      const windowId = randomBytes(6).toString('hex')
      for (const [channel, metric] of channels) {
        recordPersonalInfo('Web Remote 计量', JSON.stringify({ v: 2, w: windowId, d: deviceTag, connectionId, c: channel, n: metric.calls, ms: metric.elapsedMs }))
        recordPersonalInfo('Web Remote 计量', JSON.stringify({ v: 2, w: windowId, d: deviceTag, connectionId, c: channel, responseUtf8: metric.responseUtf8Bytes, appFraming: metric.appFramingBytes, base64: metric.base64PayloadBytes, appSent: metric.appSentBytes }))
        recordPersonalInfo('Web Remote 计量', JSON.stringify({ v: 2, w: windowId, d: deviceTag, connectionId, c: channel, estimatedDeflateRaw: metric.estimatedDeflateRawBytes, wireBytes: null, chunks: metric.chunks, bufferedPeak: metric.bufferedAmountPeak }))
      }
      recordPersonalInfo('Web Remote 计量', serializeBackpressureMetricsSummary(connectionId, metrics))
      metrics.startedAt = Date.now()
      metrics.byChannel = {}
      metrics.bufferedAmountPeak = 0
      metrics.eventBytesByChannel = {}
      metrics.streamCompleteCount = 0
      metrics.backpressureDroppedEvents = 0
      metrics.resyncCount = 0
    }
    const metricsTimer = setInterval(flushMetrics, 30_000)
    metricsTimer.unref?.()
    ws.once('close', (code: number, reason: Buffer) => {
      flushMetrics()
      clearInterval(metricsTimer)
      if (client.resyncTimer) clearTimeout(client.resyncTimer)
      delete remoteMetrics.devices[connectionId]
      recordPersonalInfo('Web Remote 计量', JSON.stringify({ deviceId, connectionId, event: 'close', code, reason: reason.toString().slice(0, 120) }))
    })
    this.ensureWrapped()
    this.sendForClient(client, JSON.stringify({ type: 'ready' }))
    ws.on('message', (raw) => { void this.handleMessage(client, raw.toString()) })
    const remove = () => {
      this.clients.delete(client)
      clearInterval(metricsTimer)
      if (client.resyncTimer) clearTimeout(client.resyncTimer)
      client.resyncTimer = undefined
      client.dirtyTerminalIds.clear()
    }
    ws.once('close', remove)
    ws.once('error', remove)
    return connectionId
  }

  private ensureWrapped(): void {
    const contents = getMainWindow()?.webContents
    if (!contents || contents === this.wrappedContents) return
    this.wrappedContents = contents
    this.originalSend = contents.send.bind(contents)
    const original = this.originalSend
    contents.send = ((channel: string, ...args: unknown[]) => {
      const result = original(channel, ...args)
      this.broadcast(channel, args.length <= 1 ? args[0] : args)
      return result
    }) as WebContents['send']
  }

  private policy(channel: string): WebRemoteChannelPolicyEntry | undefined {
    return getWebRemoteChannelPolicy(channel)
  }

  private deny(channel: string, reason: string): WebRemoteAccessError {
    return { denied: true, channel, reason }
  }

  private workspaceAllowed(workspaceId: string | undefined): boolean {
    if (!workspaceId) return false
    const workspace = this.resolvers.listWorkspaces().find((item) => item.id === workspaceId)
    if (!workspace) return false
    if (this.config.workspaceScope === 'all') return true
    const allowed = this.config.allowedWorkspaceIds
    return Array.isArray(allowed) && allowed.includes(workspaceId)
  }

  private sessionAllowed(sessionId: string | undefined): boolean {
    if (!sessionId) return false
    return this.workspaceAllowed(this.resolvers.getSessionMeta(sessionId)?.workspaceId)
  }

  private sanitizeRemoteT3Watches(watches: readonly PersonalT3WatchItem[]): PersonalT3WatchItem[] {
    return watches
      .filter((item) => !!item && typeof item === 'object' && this.sessionAllowed(item.parentSessionId))
      .map((item) => {
        const copy = { ...item }
        delete copy.worktreePath
        return copy
      })
  }

  private filterRemoteControlPlaneState(state: PersonalControlPlaneState): PersonalControlPlaneState {
    if (this.config.workspaceScope === 'all') return state
    const pinnedSessionIds = Array.isArray(state.pinnedSessionIds)
      ? state.pinnedSessionIds.filter((id) => typeof id === 'string' && this.sessionAllowed(id))
      : []
    const dismissedReviewKeys = state.dismissedReviewKeys && typeof state.dismissedReviewKeys === 'object'
      ? Object.fromEntries(Object.entries(state.dismissedReviewKeys).filter(([key]) => this.sessionAllowed(key)))
      : {}
    const filtered: PersonalControlPlaneState = { ...state, pinnedSessionIds, dismissedReviewKeys }
    if (state.linkedNodeSessions && typeof state.linkedNodeSessions === 'object' && !Array.isArray(state.linkedNodeSessions)) {
      const bySlug = new Map(this.resolvers.listWorkspaces().map((item) => [item.slug, item.id]))
      const linkedNodeSessions: Record<string, string[]> = {}
      for (const [nodeKey, sessionIds] of Object.entries(state.linkedNodeSessions)) {
        try {
          validateNodeKey(nodeKey)
        } catch {
          continue
        }
        const workspaceSlug = nodeKey.split('::')[0]!
        const workspaceId = bySlug.get(workspaceSlug)
        if (!workspaceId || !this.workspaceAllowed(workspaceId)) continue
        if (!Array.isArray(sessionIds)) continue
        const allowedIds = sessionIds.filter((id) => typeof id === 'string' && this.sessionAllowed(id))
        if (allowedIds.length > 0) linkedNodeSessions[nodeKey] = allowedIds
      }
      if (Object.keys(linkedNodeSessions).length > 0) {
        filtered.linkedNodeSessions = linkedNodeSessions
      } else {
        delete filtered.linkedNodeSessions
      }
    }
    return filtered
  }

  private terminalAllowed(channel: string, args: unknown[]): boolean {
    const sessionId = remoteTerminalSession(channel, args, this.resolvers)
    return this.sessionAllowed(sessionId) && remoteTerminalWorkspaceAllowed(sessionId, this.resolvers)
  }

  private scopeAllowed(policy: WebRemoteChannelPolicyEntry, args: unknown[]): boolean {
    if (policy.scope === 'none') return true
    if (policy.scope === 'session') return this.sessionAllowed(resolveSessionId(args, this.resolvers))
    return this.workspaceAllowed(resolveWorkspaceId(args, this.resolvers))
  }

  private challenge(client: IpcClient, channel: string): WebRemoteConfirmError {
    const token = randomBytes(18).toString('base64url')
    client.confirmations.set(channel, { token, expiresAt: Date.now() + CONFIRM_TTL_MS })
    return { needsConfirm: true, channel, summary: summarize(channel), token }
  }

  private consumeConfirmation(client: IpcClient, channel: string, token: string | undefined): boolean {
    const pending = client.confirmations.get(channel)
    if (!pending || !token || pending.token !== token || pending.expiresAt < Date.now()) return false
    client.confirmations.delete(channel)
    return true
  }

  private validateRemoteAttachment(channel: string, args: unknown[]): WebRemoteAccessError | null {
    if (channel !== 'agent:save-files-to-session') return null
    const input = args[0] as { workspaceSlug?: unknown; sessionId?: unknown; files?: unknown } | undefined
    if (!input || typeof input.workspaceSlug !== 'string' || typeof input.sessionId !== 'string' || !Array.isArray(input.files)) {
      return this.deny(channel, '附件参数不完整')
    }
    const workspace = this.resolvers.listWorkspaces().find((item) => item.slug === input.workspaceSlug)
    const session = this.resolvers.getSessionMeta(input.sessionId)
    if (!workspace || !session || session.workspaceId !== workspace.id || !this.workspaceAllowed(workspace.id)) {
      return this.deny(channel, '会话或工作区不在当前设备授权范围内')
    }
    for (const file of input.files) {
      if (!file || typeof file !== 'object') return this.deny(channel, '附件参数无效')
      const entry = file as { filename?: unknown; data?: unknown }
      if (typeof entry.filename !== 'string' || !entry.filename.trim() || entry.filename === '.' || entry.filename === '..' || entry.filename.includes('/') || entry.filename.includes('\\') || /[\x00-\x1f\x7f]/.test(entry.filename)) {
        return this.deny(channel, '文件名不安全，已拒绝保存')
      }
      if (typeof entry.data !== 'string' || entry.data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(entry.data)) {
        return this.deny(channel, '附件数据格式无效')
      }
      const paddingAt = entry.data.indexOf('=')
      if (paddingAt >= 0 && !/^={1,2}$/.test(entry.data.slice(paddingAt))) return this.deny(channel, '附件数据格式无效')
      const bytes = Buffer.from(entry.data, 'base64').byteLength
      if (bytes > MAX_ATTACHMENT_BYTES) return this.deny(channel, '文件超过 100MB 附件上限')
      if (bytes > WEB_REMOTE_ATTACHMENT_MAX_BYTES) return this.deny(channel, '手机端单个附件不能超过 25MB，请压缩或拆分后重试')
    }
    return null
  }

  private async authorize(client: IpcClient, channel: string, policy: WebRemoteChannelPolicyEntry | undefined, args: unknown[], confirmToken?: string): Promise<WebRemoteAccessError | WebRemoteConfirmError | null> {
    if (!policy) {
      if (!this.loggedUnknown.has(channel)) { this.loggedUnknown.add(channel); console.warn(`[Web Remote] 未登记通道默认拒绝: ${channel}`) }
      return this.deny(channel, 'channel is not registered in the full-ui policy')
    }
    if (policy.level === 'denied') return this.deny(channel, policy.rationale)
    if (REMOTE_TERMINAL_CALLS.has(channel)) {
      if (!this.terminalAllowed(channel, args)) return this.deny(channel, '终端不在允许范围内')
    } else if (channel === 'agent:get-queued-messages-batch') {
      const sessionIds = args[0]
      if (!Array.isArray(sessionIds) || sessionIds.length > 200 || sessionIds.some((id) => typeof id !== 'string' || !id)) {
        return this.deny(channel, 'sessionIds must be an array of at most 200 non-empty strings')
      }
    } else if (!this.scopeAllowed(policy, args)) return this.deny(channel, 'session/workspace is outside the allowed scope or missing')
    if (channel === PERSONAL_ROUTING_CHANNELS.create) return this.deny(channel, '请在桌面端操作：新工作区尚未纳入手机授权范围。')
    if (channel === 'agent:move-session-to-workspace') {
      const target = stringByKeys(args, ['targetWorkspaceId'])
      const sessionId = resolveSessionId(args, this.resolvers)
      const sources = sessionId ? this.resolvers.getSessionMoveWorkspaceIds?.(sessionId) : undefined
      if (!this.sessionAllowed(sessionId) || !this.workspaceAllowed(target) || !sources?.length || sources.some(id => !this.workspaceAllowed(id))) return this.deny(channel, 'source, target or delegated workspace is outside the allowed scope')
    }
    if (!(await pathScopeAllowed(channel, args, this.resolvers))) return this.deny(channel, 'file path is outside the allowed workspace/session roots')
    if (policy.level === 'confirm' && !this.consumeConfirmation(client, channel, confirmToken)) return this.challenge(client, channel)
    return null
  }

  private filterResult(channel: string, value: unknown, args: unknown[]): unknown {
    if (channel === PERSONAL_ROUTING_CHANNELS.get && value && typeof value === 'object') {
      const suggestion = value as { targetWorkspaceId?: string; newWorkspace?: unknown; createdWorkspace?: unknown }
      const uncreated = suggestion.newWorkspace && !suggestion.createdWorkspace && !suggestion.targetWorkspaceId
      return this.sessionAllowed(resolveSessionId(args, this.resolvers)) && (uncreated || this.workspaceAllowed(suggestion.targetWorkspaceId)) ? value : null
    }
    if (channel === 'agent:get-queued-messages-batch') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
      const requested = new Set(args[0] as string[])
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([sessionId]) => requested.has(sessionId) && this.sessionAllowed(sessionId)))
    }
    let filtered = channel === 'settings:get' || channel === 'channel:list' ? redactSensitive(value) : channel === 'agent:get-mcp-config' ? redactMcpConfig(value) : value
    if (!HEAVY_SESSION_BASELINE && channel === 'agent:get-sdk-messages' && Array.isArray(value)) {
      const paging = args[1] && typeof args[1] === 'object' ? args[1] as { budgetBytes?: unknown; endIndex?: unknown; inlineImageBudgetBytes?: unknown } : {}
      const budget = typeof paging.budgetBytes === 'number' ? paging.budgetBytes : 2 * 1024 * 1024
      const inlineBudget = typeof paging.inlineImageBudgetBytes === 'number' ? paging.inlineImageBudgetBytes : 1024 * 1024
      const endIndex = typeof paging.endIndex === 'number' ? paging.endIndex : value.length
      filtered = { __webRemoteHistoryWindow: true, ...selectWebRemoteHistoryWindow(value, budget, endIndex, typeof args[0] === 'string' ? args[0] : '', inlineBudget) }
    }
    if (channel === 'agent:get-pending-requests' && filtered && typeof filtered === 'object') {
      const snapshot = filtered as { permissions?: unknown; askUsers?: unknown; exitPlans?: unknown }
      const filterRequests = (items: unknown): unknown => Array.isArray(items)
        ? items.filter((item) => item && typeof item === 'object' && this.sessionAllowed(typeof (item as { sessionId?: unknown }).sessionId === 'string' ? (item as { sessionId: string }).sessionId : undefined))
        : items
      filtered = { ...snapshot, permissions: filterRequests(snapshot.permissions), askUsers: filterRequests(snapshot.askUsers), exitPlans: filterRequests(snapshot.exitPlans) }
    }
    if (channel === 'agent:list-workspaces' && Array.isArray(filtered)) {
      filtered = filtered.filter((workspace) => workspace && typeof workspace === 'object' && this.workspaceAllowed((workspace as { id?: string }).id)).map((workspace) => {
        if (!workspace || typeof workspace !== 'object') return workspace
        const copy = { ...(workspace as Record<string, unknown>) }
        delete copy.projectRootPath
        return copy
      })
    }
    if (Array.isArray(filtered)) {
      filtered = filtered.filter((item) => {
        if (!item || typeof item !== 'object') return true
        const record = item as Record<string, unknown>
        const sessionId = typeof record.sessionId === 'string' ? record.sessionId : typeof record.conversationId === 'string' ? record.conversationId : undefined
        const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
        return (!sessionId || this.sessionAllowed(sessionId)) && (!workspaceId || this.workspaceAllowed(workspaceId))
      })
    }
    return filtered
  }

  private eventAllowed(channel: string, value: unknown): boolean {
    const policy = this.policy(channel)
    if (!policy || policy.level === 'denied') return false
    if (channel === REMOTE_TERMINAL_RESYNC) {
      const ids = (value as { terminalIds?: unknown } | null)?.terminalIds
      return Array.isArray(ids) && ids.length > 0 && ids.every(terminalId => typeof terminalId === 'string' && this.terminalAllowed('terminal:output', [{ terminalId }]))
    }
    if (REMOTE_TERMINAL_EVENTS.has(channel)) return this.terminalAllowed(channel, [value])
    if (channel === PERSONAL_ROUTING_CHANNELS.changed) {
      if (!value || typeof value !== 'object') return false
      const event = value as { sessionId?: string; suggestion?: { targetWorkspaceId?: string; newWorkspace?: unknown; createdWorkspace?: unknown } | null }
      const uncreated = event.suggestion?.newWorkspace && !event.suggestion.createdWorkspace && !event.suggestion.targetWorkspaceId
      return this.sessionAllowed(event.sessionId) && (!event.suggestion || !!uncreated || this.workspaceAllowed(event.suggestion.targetWorkspaceId))
    }
    if (channel === 'agent:session-metadata-changed') {
      if (!value || typeof value !== 'object') return false
      const change = value as { epoch?: unknown; sequence?: unknown; action?: unknown; workspaceId?: unknown; previousWorkspaceId?: unknown; session?: unknown }
      const session = change.session && typeof change.session === 'object' ? change.session as { id?: unknown } : undefined
      if (typeof change.epoch !== 'string' || !change.epoch || !Number.isSafeInteger(change.sequence)
        || (change.action !== 'upsert' && change.action !== 'remove')
        || typeof change.workspaceId !== 'string' || typeof session?.id !== 'string' || !session.id) return false
      return this.workspaceAllowed(change.workspaceId)
        || (change.action === 'upsert' && typeof change.previousWorkspaceId === 'string' && this.workspaceAllowed(change.previousWorkspaceId))
    }
    if (policy.scope === 'session') {
      const sessionId = resolveSessionId([value], this.resolvers)
      return this.sessionAllowed(sessionId)
    }
    if (policy.scope === 'workspace') return this.workspaceAllowed(resolveWorkspaceId([value], this.resolvers))
    return true
  }

  private bufferedAmount(client: IpcClient): number {
    const amount = (client.ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0
    client.metrics.bufferedAmountPeak = Math.max(client.metrics.bufferedAmountPeak, amount)
    return amount
  }

  private scheduleResync(client: IpcClient): void {
    if (client.resyncTimer || client.ws.readyState !== WebSocket.OPEN) return
    client.resyncTimer = setTimeout(() => {
      client.resyncTimer = undefined
      if (client.ws.readyState !== WebSocket.OPEN || (!client.needsResync && client.dirtyTerminalIds.size === 0)) return
      // Deleted terminals cannot recover. Temporarily restricted ones stay dirty,
      // so restoring access without a reconnect cannot silently lose skipped output.
      for (const terminalId of client.dirtyTerminalIds) {
        if (!this.resolvers.getTerminalSessionId?.(terminalId)) client.dirtyTerminalIds.delete(terminalId)
      }
      if (this.bufferedAmount(client) < EVENT_RESYNC_LOW_WATER_BYTES) {
        const terminalIds = [...client.dirtyTerminalIds].filter(terminalId => this.terminalAllowed('terminal:output', [{ terminalId }]))
        if (client.needsResync) {
          // Existing full resync already restores mounted terminals as well.
          this.sendForClient(client, JSON.stringify({ type: 'resync' }))
          client.metrics.resyncCount++
        } else {
          // Recheck live ownership, workspace scope and access immediately before sending.
          if (this.eventAllowed(REMOTE_TERMINAL_RESYNC, { terminalIds })) {
            this.sendForClient(client, JSON.stringify({ type: 'event', channel: REMOTE_TERMINAL_RESYNC, value: { terminalIds } }))
            client.metrics.resyncCount++
          }
        }
        client.needsResync = false
        for (const terminalId of terminalIds) client.dirtyTerminalIds.delete(terminalId)
        if (client.dirtyTerminalIds.size) this.scheduleResync(client)
        return
      }
      this.scheduleResync(client)
    }, EVENT_RESYNC_POLL_MS)
    client.resyncTimer.unref?.()
  }

  private broadcast(channel: string, value: unknown): void {
    if (!this.eventAllowed(channel, value)) {
      if (!this.loggedUnknown.has(channel) && !this.policy(channel)) { this.loggedUnknown.add(channel); console.warn(`[Web Remote] 未登记事件默认拒绝: ${channel}`) }
      return
    }
    let remoteValue = value
    if (channel === 'agent:stream:complete' && value && typeof value === 'object' && !Array.isArray(value)) {
      // STREAM_COMPLETE carries already-persisted messages for the local renderer's race-free finalization.
      // The mobile renderer refreshes the session history from its existing tail-history path, so do not
      // mirror the potentially multi-megabyte duplicate message list over every Web Remote connection.
      const { messages: _messages, ...mobileComplete } = value as Record<string, unknown>
      remoteValue = mobileComplete
    }
    if (channel === 'agent:session-metadata-changed' && value && typeof value === 'object') {
      const change = value as { epoch?: unknown; sequence?: unknown; action?: unknown; workspaceId?: unknown; previousWorkspaceId?: unknown; clearedFields?: unknown; session?: unknown }
      const currentWorkspaceAllowed = typeof change.workspaceId === 'string' && this.workspaceAllowed(change.workspaceId)
      const previousWorkspaceAllowed = typeof change.previousWorkspaceId === 'string' && this.workspaceAllowed(change.previousWorkspaceId)
      const rawSession = change.session && typeof change.session === 'object' ? change.session as Record<string, unknown> : {}
      if (!currentWorkspaceAllowed && previousWorkspaceAllowed && change.action === 'upsert') {
        // A move out of scope is observable only as removal from the previously allowed list.
        remoteValue = { epoch: change.epoch, sequence: change.sequence, action: 'remove', workspaceId: change.previousWorkspaceId, session: { id: rawSession.id } }
      } else if (currentWorkspaceAllowed && change.action === 'remove') {
        remoteValue = { epoch: change.epoch, sequence: change.sequence, action: 'remove', workspaceId: change.workspaceId, session: { id: rawSession.id } }
      } else if (currentWorkspaceAllowed && change.action === 'upsert') {
        const safeKeys = ['id', 'title', 'createdAt', 'updatedAt', 'workspaceId', 'channelId', 'modelId', 'pinned', 'starred', 'archived', 'isDraft', 'manualWorking', 'completedButUnconfirmed', 'stoppedByUser', 'parentSessionId', 'rootSessionId', 'sourceDelegationId', 'delegationStatus', 'sourceAutomationId']
        const session = Object.fromEntries(safeKeys.filter((key) => rawSession[key] !== undefined).map((key) => [key, rawSession[key]]))
        session.workspaceId = change.workspaceId
        const clearable = ['channelId', 'modelId', 'pinned', 'starred', 'archived', 'isDraft', 'manualWorking', 'completedButUnconfirmed', 'stoppedByUser', 'parentSessionId', 'rootSessionId', 'sourceDelegationId', 'delegationStatus', 'sourceAutomationId']
        const clearedFields = Array.isArray(change.clearedFields)
          ? change.clearedFields.filter((field): field is string => typeof field === 'string' && clearable.includes(field))
          : []
        remoteValue = { epoch: change.epoch, sequence: change.sequence, action: change.action, workspaceId: change.workspaceId, ...(clearedFields.length ? { clearedFields } : {}), session }
      } else return
    }
    let payload: unknown
    try { payload = encodeWebRemoteValue(remoteValue) } catch (error) {
      console.error('[Web Remote full-ui] 事件序列化失败:', channel, error instanceof Error ? error.message : String(error))
      payload = { __proma_web_remote_error: 'serialization_failed', channel }
    }
    const message = JSON.stringify({ type: 'event', channel, value: payload })
    const droppableDelta = isReconstructibleStreamDelta(channel, value)
    for (const client of this.clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue
      const bufferedAmount = this.bufferedAmount(client)
      const terminalId = channel === 'terminal:output' ? (value as { terminalId: string }).terminalId : undefined
      if (terminalId && (bufferedAmount > EVENT_BACKPRESSURE_BYTES || client.dirtyTerminalIds.has(terminalId))) {
        // Do not retain dropped contents. Keep pausing this terminal until its resync notice.
        client.dirtyTerminalIds.add(terminalId)
        client.metrics.backpressureDroppedEvents++
        this.scheduleResync(client)
        continue
      }
      if (droppableDelta && bufferedAmount > EVENT_BACKPRESSURE_BYTES) {
        client.metrics.backpressureDroppedEvents++
        client.needsResync = true
        this.scheduleResync(client)
        continue
      }
      this.sendForClient(client, message)
      client.metrics.eventBytesByChannel[channel] = (client.metrics.eventBytesByChannel[channel] ?? 0) + Buffer.byteLength(message, 'utf8')
      if (channel === 'agent:stream:complete') client.metrics.streamCompleteCount++
    }
  }

  private async handleMessage(client: IpcClient, raw: string): Promise<void> {
    let message: BridgeMessage
    try { message = JSON.parse(raw) as BridgeMessage } catch { this.send(client, { type: 'error', error: 'invalid json' }); return }
    const { type, id, channel } = message
    if ((type as string) === 'ping') { this.send(client, { type: 'pong', id }); return }
    if (!channel || (type !== 'invoke' && type !== 'send')) { this.send(client, { type: 'error', id, error: 'unsupported message' }); return }
    const args = Array.isArray(message.args) ? message.args.map(decodeWebRemoteValue) : []
    const attachmentError = this.validateRemoteAttachment(channel, args)
    if (attachmentError) { this.send(client, { type: 'response', id, ok: false, error: attachmentError }); return }
    const policy = this.policy(channel)
    const authorization = await this.authorize(client, channel, policy, args, message.confirmToken)
    if (authorization) { this.send(client, { type: 'response', id, ok: false, error: authorization }); return }
    if (REMOTE_TERMINAL_CALLS.has(channel)) {
      // Do not route through fakeEvent (desktop renderer identity), generic error handling,
      // request dedupe or IPC metrics. Recheck after authorize's asynchronous path checks.
      if (type !== 'invoke' || !this.terminalAllowed(channel, args)) {
        this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '终端不在允许范围内') }); return
      }
      try {
        const sessionId = remoteTerminalSession(channel, args, this.resolvers)!
        const value = await executeRemoteTerminal(channel, args, sessionId, () => this.terminalAllowed(channel, args))
        if (!this.terminalAllowed(channel, args)) throw new Error('scope changed')
        this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue(value) })
      } catch {
        this.send(client, { type: 'response', id, ok: false, error: { message: '终端操作失败，请刷新后确认状态；输入不会自动重发' } })
      }
      return
    }
    if (channel === 'agent:get-personal-session-usage') {
      const usageMetricStart = Date.now()
      const sessionId = args[0]
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,}$/.test(sessionId)) { this.send(client, { type: 'response', id, ok: false, error: 'Error: 会话 ID 无效' }); return }
      try {
        const value = await getPersonalSessionUsage(sessionId, { childAllowed: (childId) => this.sessionAllowed(childId) })
        const result = encodeWebRemoteValue(value)
        const response = JSON.stringify({ type: 'response', id, ok: true, value: result })
        const usageMetricBytes = Buffer.byteLength(response)
        const bufferedPeak = this.sendForClient(client, response)
        this.recordIpcMetric(client, channel, response, usageMetricBytes, Date.now() - usageMetricStart, bufferedPeak)
      } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      return
    }
    if (channel === PERSONAL_CONTROL_PLANE_CHANNELS.searchSessionsFts) {
      const raw = args[0] as PersonalSearchQuery | undefined
      const query: PersonalSearchQuery = raw && typeof raw === 'object' ? raw : { query: '' }
      const allowedWorkspaceIds = this.config.workspaceScope === 'all'
        ? null
        : (Array.isArray(this.config.allowedWorkspaceIds) ? [...this.config.allowedWorkspaceIds] : [])
      try {
        const value = await searchPersonalSessionsFts(query, { allowedWorkspaceIds })
        this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue(value) })
      } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      return
    }
    if (channel === PERSONAL_CONTROL_PLANE_CHANNELS.getT3WatchSnapshot) {
      try {
        const readSnapshot = this.controlPlaneDeps.readT3WatchSnapshot ?? readPersonalT3WatchSnapshot
        const snapshot = readSnapshot()
        const watches = Array.isArray(snapshot?.watches) ? this.sanitizeRemoteT3Watches(snapshot.watches) : []
        this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue({ ...snapshot, watches }) })
      } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      return
    }
    if (channel === PERSONAL_CONTROL_PLANE_CHANNELS.getProjectGraph) {
      const raw = args[0] as PersonalProjectGraphRequest | undefined
      const workspaceSlug = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.workspaceSlug === 'string'
        ? raw.workspaceSlug
        : ''
      if (!workspaceSlug.trim()) {
        this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '工作区 slug 无效') })
        return
      }
      const workspace = this.resolvers.listWorkspaces().find((item) => item.slug === workspaceSlug)
      if (!workspace || !this.workspaceAllowed(workspace.id)) {
        this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '工作区不在允许范围内或不存在') })
        return
      }
      try {
        const loadGraph = this.controlPlaneDeps.loadProjectGraph ?? loadPersonalProjectGraph
        const request: PersonalProjectGraphRequest = {
          workspaceSlug,
          ...(typeof raw?.refreshRemote === 'boolean' ? { refreshRemote: raw.refreshRemote } : {}),
        }
        const value = await loadGraph(request)
        if (!this.workspaceAllowed(workspace.id)) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '工作区权限已变更') })
          return
        }
        const sanitized = value.t3Watches === undefined
          ? value
          : { ...value, t3Watches: Array.isArray(value.t3Watches) ? this.sanitizeRemoteT3Watches(value.t3Watches) : [] }
        this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue(sanitized) })
      } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      return
    }
    if (channel === PERSONAL_CONTROL_PLANE_CHANNELS.getControlPlaneState) {
      try {
        const getState = this.controlPlaneDeps.getControlPlaneState ?? getPersonalControlPlaneState
        const value = this.filterRemoteControlPlaneState(getState())
        this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue(value) })
      } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      return
    }
    if (channel === PERSONAL_CONTROL_PLANE_CHANNELS.updateControlPlaneState) {
      const raw = args[0] as Record<string, unknown> | undefined
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.action !== 'string') {
        this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '控制面状态参数无效') })
        return
      }
      if (VALID_KEY_CONTROL_PLANE_ACTIONS.has(raw.action)) {
        if (typeof raw.key !== 'string' || !raw.key.trim()) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '控制面状态参数无效') })
          return
        }
        if (!this.sessionAllowed(raw.key)) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '会话不在当前设备授权范围内') })
          return
        }
        try {
          const updateState = this.controlPlaneDeps.updateControlPlaneState ?? updatePersonalControlPlaneState
          const input = { action: raw.action, key: raw.key } as PersonalControlPlaneUpdateInput
          const value = this.filterRemoteControlPlaneState(updateState(input))
          this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue(value) })
        } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
        return
      }
      if (VALID_NODE_LINK_CONTROL_PLANE_ACTIONS.has(raw.action)) {
        let nodeKey: string
        try {
          nodeKey = validateNodeKey(raw.nodeKey)
        } catch {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '控制面节点键无效') })
          return
        }
        const sessionId = raw.sessionId
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '控制面会话 ID 无效') })
          return
        }
        const workspaceSlug = nodeKey.split('::')[0]!
        const workspace = this.resolvers.listWorkspaces().find((item) => item.slug === workspaceSlug)
        if (!workspace || !this.workspaceAllowed(workspace.id)) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '工作区不在当前设备授权范围内或不存在') })
          return
        }
        if (!this.sessionAllowed(sessionId)) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '会话不在当前设备授权范围内') })
          return
        }
        const session = this.resolvers.getSessionMeta(sessionId)
        if (!session || session.workspaceId !== workspace.id) {
          this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '会话与目标工作区不匹配') })
          return
        }
        try {
          const updateState = this.controlPlaneDeps.updateControlPlaneState ?? updatePersonalControlPlaneState
          const input = { action: raw.action, nodeKey, sessionId } as PersonalControlPlaneUpdateInput
          const value = this.filterRemoteControlPlaneState(updateState(input))
          this.send(client, { type: 'response', id, ok: true, value: encodeWebRemoteValue(value) })
        } catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
        return
      }
      this.send(client, { type: 'response', id, ok: false, error: this.deny(channel, '控制面状态参数无效') })
      return
    }
    this.ensureWrapped()
    const sender = getMainWindow()?.webContents
    if (!sender) { this.send(client, { type: 'response', id, ok: false, error: 'main window unavailable' }); return }
    if (type === 'send') {
      const handler = this.eventHandlers.get(channel)
      if (!handler) { this.send(client, { type: 'response', id, ok: false, error: `unknown channel: ${channel}` }); return }
      try { handler(fakeEvent(sender), ...args); if (id) this.send(client, { type: 'response', id, ok: true, value: null }) }
      catch (error) { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      return
    }
    const handler = this.invokeHandlers.get(channel)
    if (!handler) { this.send(client, { type: 'response', id, ok: false, error: `unknown channel: ${channel}` }); return }
    const metricStart = Date.now()
    let metricRawBytes = 0
    try {
      const value = channel === 'agent:send-message'
        ? await waitForAgentSendAcceptance(() => handler(fakeEvent(sender), ...args))
        : await Promise.race([Promise.resolve(handler(fakeEvent(sender), ...args)), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('IPC 请求超时')), REQUEST_TIMEOUT_MS))])
      const result = encodeWebRemoteValue(this.filterResult(channel, SLIM_SESSION_LIST_CHANNELS.has(channel) ? slimWebRemoteSessionMeta(value) : value, args))
      const response = JSON.stringify({ type: 'response', id, ok: true, value: result })
      metricRawBytes = Buffer.byteLength(response)
      const bufferedPeak = this.sendForClient(client, response)
      this.recordIpcMetric(client, channel, response, metricRawBytes, Date.now() - metricStart, bufferedPeak)
    } catch (error) {
      try { this.send(client, { type: 'response', id, ok: false, error: serializeError(error) }) }
      catch (serializationError) { console.error('[Web Remote] 响应序列化失败:', serializationError) }
    }
  }

  private send(client: IpcClient, message: unknown): void { if (client.ws.readyState === WebSocket.OPEN) this.sendForClient(client, JSON.stringify(message)) }
  private sendForClient(client: IpcClient, message: string): number {
    const peak = this.sendRaw(client.ws, message)
    client.metrics.bufferedAmountPeak = Math.max(client.metrics.bufferedAmountPeak, peak)
    return peak
  }
  private recordIpcMetric(client: IpcClient, channel: string, message: string, rawBytes: number, elapsedMs: number, bufferedPeak: number): void {
    const bytes = Buffer.from(message, 'utf8')
    let chunkCount = 1
    let appSentBytes = bytes.byteLength
    let appFramingBytes = 0
    let base64PayloadBytes = 0
    if (bytes.byteLength > 256 * 1024) {
      appSentBytes = 0
      let requestId: string | undefined
      try { requestId = (JSON.parse(message) as { id?: string }).id } catch {}
      const chunks = splitUtf8BufferAtBoundaries(bytes, 180 * 1024)
      chunkCount = chunks.length
      for (let index = 0; index < chunkCount; index++) {
        const data = chunks[index]!.toString('utf8')
        const frame = JSON.stringify({ type: 'chunk', id: '000000000000000000000000', requestId, seq: index, total: chunkCount, data })
        const frameBytes = Buffer.byteLength(frame)
        const dataBytes = Buffer.byteLength(data)
        appFramingBytes += frameBytes - dataBytes
        appSentBytes += frameBytes
      }
    }
    const estimate = bytes.byteLength >= 16 * 1024 ? deflateRawSync(bytes).byteLength : bytes.byteLength
    const entry = client.metrics.byChannel[channel] ??= { calls: 0, responseUtf8Bytes: 0, appFramingBytes: 0, base64PayloadBytes: 0, appSentBytes: 0, estimatedDeflateRawBytes: 0, elapsedMs: 0, chunks: 0, bufferedAmountPeak: 0 }
    entry.calls++
    entry.responseUtf8Bytes += rawBytes
    entry.appFramingBytes += appFramingBytes
    entry.base64PayloadBytes += base64PayloadBytes
    entry.appSentBytes += appSentBytes
    entry.estimatedDeflateRawBytes += estimate
    entry.elapsedMs += elapsedMs
    entry.chunks += chunkCount
    entry.bufferedAmountPeak = Math.max(entry.bufferedAmountPeak, bufferedPeak)
  }
  private sendRaw(ws: WebSocket, message: string): number {
    const getBufferedAmount = () => (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0
    if (HEAVY_SESSION_BASELINE) { (ws as unknown as { send(data: string): void }).send(message); return getBufferedAmount() }
    const bytes = Buffer.from(message, 'utf8')
    const chunkBytes = 180 * 1024
    if (bytes.byteLength <= 256 * 1024) { (ws as unknown as { send(data: string): void }).send(message); return getBufferedAmount() }
    let requestId: string | undefined
    try { requestId = (JSON.parse(message) as { id?: string }).id } catch {}
    const transferId = randomBytes(12).toString('hex')
    const chunks = splitUtf8BufferAtBoundaries(bytes, chunkBytes)
    const total = chunks.length
    let bufferedPeak = getBufferedAmount()
    for (let seq = 0; seq < total; seq++) {
      const data = chunks[seq]!.toString('utf8')
      const frame = JSON.stringify({ type: 'chunk', id: transferId, requestId, seq, total, data })
      ;(ws as unknown as { send(data: string): void }).send(frame)
      bufferedPeak = Math.max(bufferedPeak, getBufferedAmount())
    }
    return bufferedPeak
  }
}

function serializeError(error: unknown): unknown {
  if (error && typeof error === 'object' && ('denied' in error || 'needsConfirm' in error)) return error
  return { message: error instanceof Error ? error.message : String(error) }
}
