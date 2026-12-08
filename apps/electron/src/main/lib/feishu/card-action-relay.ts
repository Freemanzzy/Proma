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
 * 2. 按 eventId 去重：持久化事件索引 `<recordDir>/<appId>.events.json`（保留 72 小时、
 *    原子写），重投与进程重启后的重投都只记一次。索引或目录不可信时不判重。
 * 3. 先追加一行可信点击记录到 `<recordDir>/<appId>.jsonl`：目录须为本用户、组/其他不可写的
 *    普通目录（否则不记录、不转发）；文件以 O_APPEND|O_NOFOLLOW|O_NONBLOCK 打开并立即
 *    fstat，不可信（非普通文件、多硬链接、非本用户、组/其他可写）时改名隔离后新建 0600 文件。
 *    写入失败则不转发。
 * 4. 异步转发：聊天正在处理其他消息时等待空闲（默认最多 120 秒），超时给聊天发一条
 *    可见提示。`handle()` 本身只做同步校验与记录，立即返回，不阻塞飞书回调应答。
 *
 * 通用能力：不包含任何具体业务（按钮文案、下游流程）的假设。
 */

import { randomBytes } from 'node:crypto'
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
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs'
import { basename, join } from 'node:path'

export const CARD_RELAY_MAX_TEXT_CHARS = 100
export const CARD_RELAY_MAX_VALUE_BYTES = 2048
export const CARD_RELAY_DEFAULT_WAIT_MS = 120_000
export const CARD_RELAY_DEFAULT_POLL_MS = 250
/** 事件索引保留期：72 小时（契约要求至少 48 小时，覆盖飞书重投窗口） */
export const CARD_RELAY_EVENT_RETENTION_MS = 72 * 3600_000
/** 事件索引文件读取上限，超过视为不可信 */
const EVENT_INDEX_MAX_BYTES = 8 * 1024 * 1024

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

export function cardActionEventIndexPath(recordDir: string, appId: string): string {
  if (!isValidCardRelayAppId(appId)) throw new Error('appId 不适合作为文件名')
  return join(recordDir, `${appId}.events.json`)
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/** 属主与写权限检查：返回不可信原因，可信返回 null */
function ownerOrModeProblem(st: Stats): string | null {
  const uid = currentUid()
  if (uid !== null && st.uid !== uid) return '属主不是当前用户'
  // Windows 上权限位是合成值（常见 0o777），无法据此判断他人可写；个人版只发 macOS，此处仅避免误拒
  if (process.platform !== 'win32' && (st.mode & 0o022) !== 0) return '组或其他用户可写'
  return null
}

/**
 * 校验记录目录：必须是本用户的普通目录（非符号链接）且组/其他不可写。
 * 可信时把权限收紧到 0700（此时只会去掉读/执行位）。
 * @returns 目录存在且可信返回 true；不存在且 create=false 返回 false；不可信抛出
 */
export function verifyRecordDir(recordDir: string, create: boolean): boolean {
  let st: Stats
  try {
    st = lstatSync(recordDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!create) return false
    mkdirSync(recordDir, { recursive: true, mode: 0o700 })
    st = lstatSync(recordDir)
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('卡片点击记录目录不是普通目录')
  const problem = ownerOrModeProblem(st)
  if (problem) throw new Error(`卡片点击记录目录不可信：${problem}`)
  if ((st.mode & 0o777) !== 0o700) chmodSync(recordDir, 0o700)
  return true
}

type OpenedFile = { fd: number; st: Stats } | { untrusted: string }

/**
 * 以 O_NOFOLLOW|O_NONBLOCK 打开并立即 fstat：必须是单链接、本用户、组/其他不可写的普通文件。
 * FIFO、符号链接、套接字、目录等在打开阶段或 fstat 阶段被判为不可信，不会阻塞主进程。
 * ENOENT 等其他错误原样抛出。
 */
function openTrustedRegularFile(path: string, flags: number, mode?: number): OpenedFile {
  let fd: number
  try {
    fd = openSync(path, flags | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK, mode)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'ENXIO' || code === 'EISDIR' || code === 'EOPNOTSUPP' || code === 'ENOTSUP') {
      return { untrusted: `无法作为普通文件打开（${code}）` }
    }
    throw error
  }
  let st: Stats
  try {
    st = fstatSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
  const problem = !st.isFile() ? '不是普通文件' : st.nlink !== 1 ? '存在多个硬链接' : ownerOrModeProblem(st)
  if (problem) {
    closeSync(fd)
    return { untrusted: problem }
  }
  return { fd, st }
}

/** 把不可信的文件（或符号链接/FIFO 本身）改名为 `<name>.untrusted-<ts>`，返回新路径 */
function quarantineFile(path: string, ts: number): string {
  for (let i = 0; i < 100; i++) {
    const target = `${path}.untrusted-${ts}${i === 0 ? '' : `-${i}`}`
    try {
      lstatSync(target)
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    renameSync(path, target)
    return target
  }
  throw new Error('无法为不可信记录文件找到隔离文件名')
}

function writeAll(fd: number, buf: Buffer): void {
  let offset = 0
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset)
  }
}

/**
 * 追加一行记录。目录不可信时抛出（不记录、不转发）；已存在的记录文件不可信时
 * 改名隔离，再以 O_EXCL 新建 0600 文件，绝不在不可信文件上继续追加。
 */
export function appendCardActionRecord(recordDir: string, record: CardActionRecord): void {
  verifyRecordDir(recordDir, true)
  const file = cardActionRecordPath(recordDir, record.appId)
  const appendFlags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT
  let opened = openTrustedRegularFile(file, appendFlags, 0o600)
  if ('untrusted' in opened) {
    const moved = quarantineFile(file, record.ts)
    console.warn(`[飞书 Bridge] 卡片点击记录文件不可信（${opened.untrusted}），已隔离为 ${basename(moved)} 并新建`)
    opened = openTrustedRegularFile(file, appendFlags | fsConstants.O_EXCL, 0o600)
    if ('untrusted' in opened) throw new Error(`新建卡片点击记录文件仍不可信：${opened.untrusted}`)
  }
  const { fd, st } = opened
  try {
    if ((st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
    writeAll(fd, Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

interface EventIndexFile {
  version: 1
  /** eventId → 首次记录时间（毫秒） */
  events: Record<string, number>
}

export interface EventIndexReadResult {
  events: Map<string, number>
  /** 目录或索引文件不可信、超限或损坏时为 false（此时 events 为空，不能据此判重） */
  trusted: boolean
}

/** 读取事件索引。不存在视为空；不可信或损坏返回空且 trusted=false，从不判为重复 */
export function readCardActionEventIndex(recordDir: string, appId: string): EventIndexReadResult {
  const empty = (trusted: boolean): EventIndexReadResult => ({ events: new Map(), trusted })
  try {
    if (!verifyRecordDir(recordDir, false)) return empty(true)
  } catch {
    return empty(false)
  }
  let opened: OpenedFile
  try {
    opened = openTrustedRegularFile(cardActionEventIndexPath(recordDir, appId), fsConstants.O_RDONLY)
  } catch (error) {
    return empty((error as NodeJS.ErrnoException).code === 'ENOENT')
  }
  if ('untrusted' in opened) return empty(false)
  const { fd, st } = opened
  try {
    if (st.size > EVENT_INDEX_MAX_BYTES) return empty(false)
    const buf = Buffer.alloc(st.size)
    let read = 0
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read)
      if (n === 0) break
      read += n
    }
    const parsed = JSON.parse(buf.subarray(0, read).toString('utf8')) as Partial<EventIndexFile>
    if (parsed?.version !== 1 || typeof parsed.events !== 'object' || parsed.events === null || Array.isArray(parsed.events)) {
      return empty(false)
    }
    const events = new Map<string, number>()
    for (const [id, ts] of Object.entries(parsed.events)) {
      if (typeof ts === 'number' && Number.isFinite(ts)) events.set(id, ts)
    }
    return { events, trusted: true }
  } catch {
    return empty(false)
  } finally {
    closeSync(fd)
  }
}

/** 删除超过保留期的事件（原地修改） */
export function pruneCardActionEvents(events: Map<string, number>, now: number): void {
  for (const [id, ts] of events) {
    if (now - ts > CARD_RELAY_EVENT_RETENTION_MS) events.delete(id)
  }
}

/** 原子写事件索引：O_EXCL 新建随机临时文件（0600），fsync 后 rename 覆盖目标名 */
export function writeCardActionEventIndex(recordDir: string, appId: string, events: Map<string, number>): void {
  verifyRecordDir(recordDir, true)
  const target = cardActionEventIndexPath(recordDir, appId)
  const content: EventIndexFile = { version: 1, events: Object.fromEntries(events) }
  const tmp = join(recordDir, `.${appId}.events.json.${randomBytes(12).toString('hex')}.tmp`)
  const fd = openSync(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    0o600,
  )
  let renamed = false
  try {
    try {
      fchmodSync(fd, 0o600)
      writeAll(fd, Buffer.from(JSON.stringify(content), 'utf8'))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, target)
    renamed = true
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp) } catch { /* 尽力清理 */ }
    }
  }
}

export function buildCardActionTimeoutNotice(text: string): string {
  return `会话正忙，按钮「${text}」暂未送达，已放弃本次转发。请稍后直接发送文字「${text}」继续。`
}

export class CardActionRelay {
  /** eventId → 首次记录时间；首次使用时从持久化事件索引加载 */
  private events: Map<string, number> | null = null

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

    const ts = (this.deps.now ?? Date.now)()
    const events = this.loadEvents()
    if (eventId && events.has(eventId)) return { status: 'duplicate' }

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
    if (eventId) this.rememberEvent(eventId, ts)

    const click: RelayedCardClick = {
      chatId: input.chatId,
      cardMessageId: input.messageId,
      operatorOpenId: input.operatorOpenId,
      text: parsed.text,
      eventId,
    }
    return { status: 'accepted', delivery: this.deliverWhenIdle(click) }
  }

  private loadEvents(): Map<string, number> {
    if (this.events) return this.events
    const result = readCardActionEventIndex(this.deps.recordDir, this.deps.appId)
    if (!result.trusted) {
      // 不可信或损坏的索引不能用来判重；下次写入会以新文件原子替换
      console.warn('[飞书 Bridge] 卡片点击事件索引不可信或损坏，按空索引处理')
    }
    this.events = result.events
    return this.events
  }

  /** 记录已写入后登记 eventId 并持久化索引；索引写失败只影响重启后的去重 */
  private rememberEvent(eventId: string, ts: number): void {
    const events = this.loadEvents()
    events.set(eventId, ts)
    pruneCardActionEvents(events, ts)
    try {
      writeCardActionEventIndex(this.deps.recordDir, this.deps.appId, events)
    } catch (error) {
      console.error('[飞书 Bridge] 写入卡片点击事件索引失败（本进程内仍去重）:', (error as Error).message)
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
