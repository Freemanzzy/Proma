/**
 * 飞书卡片按钮点击转发（个人版）。
 *
 * 飞书后台开启「长连接接收回调」并订阅 `card.action.trigger` 后，按钮点击经
 * LarkChannel 的 `cardAction` 事件到达。本模块只处理约定格式的按钮：
 *
 *   action.value = { proma_relay: 1, text: '<1–100 字、无控制字符>', ...其他字段 }
 *
 * 处理顺序：
 * 1. 校验 value、chatId（oc_）、卡片 messageId（om_）、点击人 openId（ou_）、事件 app_id，
 *    以及该聊天是否已有本 Bot 的绑定会话；任何一项不符即忽略（不记录、不转发）。
 * 2. 按 eventId 去重（内存 + 记录文件尾部），重投只记一次。
 * 3. 先追加一行可信点击记录到 `<recordDir>/<appId>.jsonl`（目录 0700、文件 0600、
 *    O_APPEND|O_NOFOLLOW）；写入失败则不转发。
 * 4. 异步转发：聊天正在处理其他消息时等待空闲（默认最多 120 秒），超时给聊天发一条
 *    可见提示。`handle()` 本身只做同步校验与记录，立即返回，不阻塞飞书回调应答。
 *
 * 通用能力：不包含任何具体业务（按钮文案、下游流程）的假设。
 */

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

export const CARD_RELAY_MAX_TEXT_CHARS = 100
export const CARD_RELAY_MAX_VALUE_BYTES = 2048
export const CARD_RELAY_DEFAULT_WAIT_MS = 120_000
export const CARD_RELAY_DEFAULT_POLL_MS = 250
/** 去重时回读记录文件尾部的最大字节数 */
const RECORD_TAIL_SCAN_BYTES = 256 * 1024
const SEEN_EVENT_MAX = 1000

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]+$/
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]+$/
const APP_ID_RE = /^[A-Za-z0-9_-]+$/
// C0/C1 控制字符与行/段分隔符
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/

/** 进入转发模块的点击（字段取自飞书事件，不由下游构造） */
export interface CardActionRelayInput {
  /** 卡片消息 ID（open_message_id） */
  messageId: string
  /** 会话 ID（open_chat_id） */
  chatId: string
  /** 点击人 open_id */
  operatorOpenId: string
  /** 按钮 value 原值 */
  value: unknown
  /** 事件 ID（header.event_id）；缺失为 null */
  eventId: string | null
  /** 事件 header.app_id；存在时必须等于本 Bot 的 appId */
  eventAppId?: string | null
}

/** 可信点击记录：字段与顺序是下游契约，不得增减 */
export interface CardActionRecord {
  ts: number
  at: string
  appId: string
  chatId: string
  cardMessageId: string
  operatorOpenId: string
  value: Record<string, unknown>
  eventId: string | null
}

/** 转发给消息链路的点击 */
export interface RelayedCardClick {
  chatId: string
  cardMessageId: string
  operatorOpenId: string
  /** value.text 去除首尾空白后的文本 */
  text: string
  eventId: string | null
}

/**
 * 投递结果：
 * - `delivered`：已交给消息链路（或链路判定无需处理，例如 Bridge 已停止）
 * - `busy`：聊天仍被占用，需要继续等待后重试
 */
export type CardClickDeliveryResult = 'delivered' | 'busy'

export interface CardActionRelayDeps {
  appId: string
  /** 记录目录，如 `~/.proma/feishu-card-actions` */
  recordDir: string
  /** 该聊天是否有本 Bot 的有效绑定会话（含受限工作区规则） */
  hasBinding(chatId: string): boolean
  /** 该聊天是否正在处理其他消息 */
  isBusy(chatId: string): boolean
  /** 投递到消息链路；返回 busy 时由本模块继续等待 */
  deliver(click: RelayedCardClick): Promise<CardClickDeliveryResult>
  /** 给聊天发可见提示（等待超时时使用） */
  notify(chatId: string, text: string): Promise<void>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitTimeoutMs?: number
  pollIntervalMs?: number
}

export type CardActionHandleStatus = 'ignored' | 'duplicate' | 'record-failed' | 'accepted'

export interface CardActionHandleResult {
  status: CardActionHandleStatus
  /** accepted 时为后台投递的 Promise（不会 reject）；调用方无需等待 */
  delivery?: Promise<'delivered' | 'timeout' | 'failed'>
}

/** 校验按钮 value；不符合约定返回 null */
export function parseRelayValue(value: unknown): { value: Record<string, unknown>; text: string } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  const obj = value as Record<string, unknown>
  if (obj.proma_relay !== 1) return null
  const text = obj.text
  if (typeof text !== 'string') return null
  if (CONTROL_CHAR_RE.test(text)) return null
  const chars = [...text].length
  if (chars < 1 || chars > CARD_RELAY_MAX_TEXT_CHARS) return null
  const trimmed = text.trim()
  if (!trimmed) return null
  let serialized: string
  try {
    serialized = JSON.stringify(obj)
  } catch {
    return null
  }
  if (Buffer.byteLength(serialized, 'utf8') > CARD_RELAY_MAX_VALUE_BYTES) return null
  return { value: obj, text: trimmed }
}

export function isValidCardRelayAppId(appId: string): boolean {
  return APP_ID_RE.test(appId)
}

export function cardActionRecordPath(recordDir: string, appId: string): string {
  if (!isValidCardRelayAppId(appId)) throw new Error('appId 不适合作为文件名')
  return join(recordDir, `${appId}.jsonl`)
}

/** 确保记录目录存在、不是符号链接且权限为 0700 */
function ensureRecordDir(recordDir: string): void {
  mkdirSync(recordDir, { recursive: true, mode: 0o700 })
  const st = lstatSync(recordDir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('卡片点击记录目录不是普通目录')
  }
  if ((st.mode & 0o777) !== 0o700) chmodSync(recordDir, 0o700)
}

/** 追加一行记录：O_APPEND|O_CREAT|O_NOFOLLOW，文件 0600，单链接普通文件 */
export function appendCardActionRecord(recordDir: string, record: CardActionRecord): void {
  ensureRecordDir(recordDir)
  const file = cardActionRecordPath(recordDir, record.appId)
  const fd = openSync(
    file,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
    0o600,
  )
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1) throw new Error('卡片点击记录文件不是单链接普通文件')
    if ((st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
    const buf = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** 在记录文件尾部（最多 256KB）查找 eventId；文件不存在返回 false */
export function hasRecordedEventId(recordDir: string, appId: string, eventId: string): boolean {
  let fd: number
  try {
    fd = openSync(cardActionRecordPath(recordDir, appId), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return false
    const length = Math.min(st.size, RECORD_TAIL_SCAN_BYTES)
    if (length === 0) return false
    const buf = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, st.size - length + read)
      if (n === 0) break
      read += n
    }
    const lines = buf.subarray(0, read).toString('utf8').split('\n')
    // 从中间开始读取时第一行可能不完整，解析失败直接跳过
    for (const line of lines) {
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as { eventId?: unknown }
        if (parsed.eventId === eventId) return true
      } catch {
        // 忽略不完整或损坏的行
      }
    }
    return false
  } finally {
    closeSync(fd)
  }
}

export function buildCardActionTimeoutNotice(text: string): string {
  return `会话正忙，按钮「${text}」暂未送达，已放弃本次转发。请稍后直接发送文字「${text}」继续。`
}

export class CardActionRelay {
  private readonly seenEventIds = new Set<string>()

  constructor(private readonly deps: CardActionRelayDeps) {}

  /** 同步完成校验、去重与记录后立即返回；投递在后台进行 */
  handle(input: CardActionRelayInput): CardActionHandleResult {
    const parsed = parseRelayValue(input.value)
    if (!parsed) return { status: 'ignored' }
    const { appId } = this.deps
    if (!isValidCardRelayAppId(appId)) return { status: 'ignored' }
    if (input.eventAppId != null && input.eventAppId !== appId) return { status: 'ignored' }
    if (!CHAT_ID_RE.test(input.chatId)) return { status: 'ignored' }
    if (!MESSAGE_ID_RE.test(input.messageId)) return { status: 'ignored' }
    if (!OPEN_ID_RE.test(input.operatorOpenId)) return { status: 'ignored' }
    const eventId = typeof input.eventId === 'string' && input.eventId ? input.eventId : null
    if (!this.deps.hasBinding(input.chatId)) return { status: 'ignored' }

    if (eventId) {
      if (this.seenEventIds.has(eventId)) return { status: 'duplicate' }
      try {
        if (hasRecordedEventId(this.deps.recordDir, appId, eventId)) {
          this.rememberEvent(eventId)
          return { status: 'duplicate' }
        }
      } catch (error) {
        console.error('[飞书 Bridge] 读取卡片点击记录失败，本次不转发:', (error as Error).message)
        return { status: 'record-failed' }
      }
    }

    const ts = (this.deps.now ?? Date.now)()
    const record: CardActionRecord = {
      ts,
      at: new Date(ts).toISOString(),
      appId,
      chatId: input.chatId,
      cardMessageId: input.messageId,
      operatorOpenId: input.operatorOpenId,
      value: parsed.value,
      eventId,
    }
    try {
      appendCardActionRecord(this.deps.recordDir, record)
    } catch (error) {
      console.error('[飞书 Bridge] 写入卡片点击记录失败，本次不转发:', (error as Error).message)
      return { status: 'record-failed' }
    }
    if (eventId) this.rememberEvent(eventId)

    const click: RelayedCardClick = {
      chatId: input.chatId,
      cardMessageId: input.messageId,
      operatorOpenId: input.operatorOpenId,
      text: parsed.text,
      eventId,
    }
    return { status: 'accepted', delivery: this.deliverWhenIdle(click) }
  }

  private rememberEvent(eventId: string): void {
    this.seenEventIds.add(eventId)
    if (this.seenEventIds.size > SEEN_EVENT_MAX) {
      const oldest = this.seenEventIds.values().next().value
      if (oldest !== undefined) this.seenEventIds.delete(oldest)
    }
  }

  private async deliverWhenIdle(click: RelayedCardClick): Promise<'delivered' | 'timeout' | 'failed'> {
    const now = this.deps.now ?? Date.now
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const deadline = now() + (this.deps.waitTimeoutMs ?? CARD_RELAY_DEFAULT_WAIT_MS)
    const poll = this.deps.pollIntervalMs ?? CARD_RELAY_DEFAULT_POLL_MS
    try {
      for (;;) {
        if (!this.deps.isBusy(click.chatId)) {
          const result = await this.deps.deliver(click)
          if (result === 'delivered') return 'delivered'
        }
        if (now() >= deadline) break
        await sleep(poll)
      }
      console.warn(`[飞书 Bridge] 卡片点击等待空闲超时，未转发: chatId=${click.chatId}, eventId=${click.eventId ?? 'null'}`)
      await this.deps.notify(click.chatId, buildCardActionTimeoutNotice(click.text)).catch(() => {})
      return 'timeout'
    } catch (error) {
      console.error('[飞书 Bridge] 卡片点击转发失败:', (error as Error).message)
      return 'failed'
    }
  }
}

/**
 * 把防抖队列的 batch 拆成若干次运行：卡片点击各自单独一次，相邻的普通消息仍合并。
 * 避免按钮文本与手打文本被拼成一条、来源标记（message_source）失真。顺序保持不变。
 */
export function splitCardActionBatch<T extends { msgCtx: { messageSource?: string } }>(batch: T[]): T[][] {
  const groups: T[][] = []
  let current: T[] = []
  for (const item of batch) {
    if (item.msgCtx.messageSource === 'card_action') {
      if (current.length > 0) groups.push(current)
      groups.push([item])
      current = []
    } else {
      current.push(item)
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}
