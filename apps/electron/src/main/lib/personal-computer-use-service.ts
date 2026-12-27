import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { PersonalComputerUseStatus } from '../../types/personal-computer-use'
import { sanitizeToolResultImageContent } from './image-content-validation'
import { MAX_IMAGE_SIZE, saveImageToSession } from './bridge-attachment-utils'
import { readPersonalComputerUseSettings } from './personal-computer-use-settings'

export interface ComputerUseProbeOptions {
  env?: NodeJS.ProcessEnv
  platform?: string
  homeDir?: string
  statSync?: typeof statSync
  accessSync?: typeof accessSync
  readdirSync?: typeof readdirSync
  readFileSync?: typeof readFileSync
}
export interface ComputerUseRuntime {
  available: true
  codexBin: string
  nodeReplBin: string
  nodeBin: string
  nodeModuleDirs: string
  codexHome: string
  serviceAppPath: string
  pluginEnv?: Record<string, string>
}
export type ComputerUseRuntimeResult = ComputerUseRuntime | { available: false; reason: string }

interface PluginBaseline {
  command?: string
  env: Record<string, string>
}

const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const EXCLUDED_PLUGIN_ENV_KEYS = new Set([
  'CUA_REPL_CONFIRMATION_POLICY_CONFIG',
  'CUA_REPL_OMIT_CONFIRMATION_POLICY',
  'CUA_REPL_BROWSER_ENV',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
  'NODE_REPL_TOOL_OVERRIDES',
  'CODEX_CLI_PATH',
])

function compareVersionDesc(left: string, right: string): number {
  const a = left.split('.')
  const b = right.split('.')
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const segA = a[i] ?? '0'
    const segB = b[i] ?? '0'
    const numA = /^\d+$/.test(segA) ? Number(segA) : Number.NaN
    const numB = /^\d+$/.test(segB) ? Number(segB) : Number.NaN
    if (!Number.isNaN(numA) && !Number.isNaN(numB) && numA !== numB) return numB - numA
    if (segA !== segB) return segB.localeCompare(segA)
  }
  return 0
}

function loadUnifiedComputerUsePluginBaseline(codexHome: string, options: ComputerUseProbeOptions): PluginBaseline | undefined {
  const pluginRoot = join(codexHome, 'plugins/cache/openai-bundled/unified-computer-use')
  if (!isDirectory(pluginRoot, options)) return undefined
  let versions: string[]
  try {
    versions = (options.readdirSync ?? readdirSync)(pluginRoot).map(String).sort(compareVersionDesc)
  } catch { return undefined }
  for (const version of versions) {
    const mcpPath = join(pluginRoot, version, '.mcp.json')
    if (!isFile(mcpPath, options)) continue
    try {
      const parsed = record(JSON.parse((options.readFileSync ?? readFileSync)(mcpPath, 'utf8')))
      const cuaRepl = record(record(parsed.mcpServers).cua_repl)
      const rawEnv = record(cuaRepl.env)
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(rawEnv)) {
        if (typeof value !== 'string' || !VALID_ENV_KEY.test(key)) continue
        if (key.startsWith('BROWSER_USE_') || EXCLUDED_PLUGIN_ENV_KEYS.has(key)) continue
        env[key] = value
      }
      const command = typeof cuaRepl.command === 'string' && cuaRepl.command.trim() ? cuaRepl.command.trim() : undefined
      return { command, env }
    } catch { continue }
  }
  return undefined
}

function resolveSkyServiceEntry(rawTrustedServices: string | undefined): string {
  if (!rawTrustedServices) return '@oai/sky/service'
  try {
    const parsed = record(JSON.parse(rawTrustedServices))
    if (typeof parsed.sky === 'string' && parsed.sky.trim()) return parsed.sky.trim()
  } catch { /* 回退默认 sky 服务入口 */ }
  return '@oai/sky/service'
}

function isFile(path: string, options: ComputerUseProbeOptions, executable = false): boolean {
  try {
    if (!(options.statSync ?? statSync)(path).isFile()) return false
    if (executable) (options.accessSync ?? accessSync)(path, constants.X_OK)
    return true
  } catch { return false }
}
function isDirectory(path: string, options: ComputerUseProbeOptions): boolean {
  try { return (options.statSync ?? statSync)(path).isDirectory() } catch { return false }
}
export function resolveCodexBin(options: ComputerUseProbeOptions = {}): string | undefined {
  const env = options.env ?? process.env
  return [env.PROMA_CODEX_BIN?.trim(),
    ...(env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, 'codex')),
    '/opt/homebrew/bin/codex', '/usr/local/bin/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  ].find((path): path is string => Boolean(path) && isFile(path!, options, true))
}
export function resolveCodexComputerUseRuntime(options: ComputerUseProbeOptions = {}): ComputerUseRuntimeResult {
  if ((options.platform ?? process.platform) !== 'darwin') return { available: false, reason: '仅支持 macOS' }
  const env = options.env ?? process.env
  const codexBin = resolveCodexBin(options)
  if (!codexBin) return { available: false, reason: '未检测到 Codex CLI' }
  const codexHome = env.CODEX_HOME?.trim() || join(options.homeDir ?? homedir(), '.codex')
  const explicitNodeDir = env.PROMA_CODEX_CUA_NODE_DIR?.trim()
  const baseline = loadUnifiedComputerUsePluginBaseline(codexHome, options)
  const cuaNodeDir = explicitNodeDir || '/Applications/ChatGPT.app/Contents/Resources/cua_node'
  const nodeReplBin = !explicitNodeDir && baseline?.command && isFile(baseline.command, options, true)
    ? baseline.command
    : join(cuaNodeDir, 'bin/node_repl')
  const nodeBin = !explicitNodeDir && baseline?.env.NODE_REPL_NODE_PATH && isFile(baseline.env.NODE_REPL_NODE_PATH, options, true)
    ? baseline.env.NODE_REPL_NODE_PATH
    : join(cuaNodeDir, 'bin/node')
  const nodeModuleDirs = !explicitNodeDir && baseline?.env.NODE_REPL_NODE_MODULE_DIRS
    && isFile(join(baseline.env.NODE_REPL_NODE_MODULE_DIRS, '@oai/sky/package.json'), options)
    ? baseline.env.NODE_REPL_NODE_MODULE_DIRS
    : join(cuaNodeDir, 'lib/node_modules')
  if (!isFile(nodeReplBin, options, true) || !isFile(nodeBin, options, true) || !isFile(join(nodeModuleDirs, '@oai/sky/package.json'), options)) {
    return { available: false, reason: '未检测到 ChatGPT Computer Use 运行时' }
  }
  const configuredApp = env.PROMA_CODEX_CUA_APP_PATH?.trim()
  const serviceAppPath = (configuredApp ? [configuredApp] : [
    baseline?.env.SKY_CUA_SERVICE_PATH,
    join(codexHome, 'computer-use/Codex Computer Use.app'),
    join(nodeModuleDirs, '@oai/sky/Codex Computer Use.app'),
  ]).find((path): path is string => Boolean(path) && isDirectory(path!, options))
  if (!serviceAppPath) return { available: false, reason: '未检测到 Codex Computer Use.app' }
  return {
    available: true, codexBin, nodeReplBin, nodeBin, nodeModuleDirs, codexHome, serviceAppPath,
    ...(baseline && Object.keys(baseline.env).length > 0 ? { pluginEnv: baseline.env } : {}),
  }
}

/** 仅启用桌面面；优先复用官方插件 env 基线防升级漂移，启动官方签名祖先进程，不经过 shell 或第二次 LLM 调用。 */
export function buildCodexAppServerArgs(runtime: ComputerUseRuntime): string[] {
  const pluginEnv = runtime.pluginEnv ?? {}
  const skyService = resolveSkyServiceEntry(pluginEnv.NODE_REPL_TRUSTED_SERVICES)
  const env: Record<string, string> = {
    ...pluginEnv,
    NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: pluginEnv.NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS || '1000',
    NODE_REPL_NODE_MODULE_DIRS: runtime.nodeModuleDirs,
    NODE_REPL_NODE_PATH: runtime.nodeBin,
    NODE_REPL_TRUSTED_CODE_PATHS: `${runtime.codexHome}:${runtime.nodeModuleDirs}`,
    CODEX_HOME: runtime.codexHome,
    NODE_REPL_TRUSTED_SERVICES: JSON.stringify({ sky: skyService }),
    SKY_CUA_SERVICE_PATH: runtime.serviceAppPath,
    NODE_REPL_LAZY_TRUSTED_WORKER: pluginEnv.NODE_REPL_LAZY_TRUSTED_WORKER || '0',
    CUA_REPL_ENABLED_SURFACES: 'computer',
    NODE_REPL_UNTRUSTED_ENV_ALLOWLIST: 'CUA_REPL_ENABLED_SURFACES',
    NODE_REPL_JS_BANNER: pluginEnv.NODE_REPL_JS_BANNER || 'await import("@oai/cua/tinyskyAlt");\n',
  }
  const configs = [
    'features.hooks=false', 'features.plugins=false', 'mcp_servers.nowledge-mem.enabled=false',
    'mcp_servers.node_repl.enabled=false', 'mcp_servers.computer-use.enabled=false',
    `mcp_servers.proma_cua.command=${JSON.stringify(runtime.nodeReplBin)}`,
    'mcp_servers.proma_cua.args=[]', 'mcp_servers.proma_cua.enabled=true',
    'mcp_servers.proma_cua.startup_timeout_sec=30',
    ...Object.entries(env).map(([key, value]) => `mcp_servers.proma_cua.env.${key}=${JSON.stringify(value)}`),
  ]
  return ['app-server', '--stdio', ...configs.flatMap(config => ['-c', config])]
}

export interface ComputerUseRunParams { code?: string; title?: string; reset?: boolean; timeoutMs?: number; signal?: AbortSignal; workspaceSlug?: string }
export interface ComputerUseScreenshotAttachment { localPath: string; filename: string; mimeType: string; bytes: number; imageIndex?: number }
export interface ComputerUseRunResult {
  content: Array<TextContent | ImageContent>
  details: { timedOut?: boolean; aborted?: boolean; isError?: boolean; screenshots?: ComputerUseScreenshotAttachment[] }
}
interface SessionThread { threadId: string; activeTurnId?: string; touchedInTurn: boolean }
interface PendingRequest { resolve: (result: unknown) => void; reject: (error: Error) => void; cleanup: () => void }
interface ManagerOptions {
  resolveRuntime?: () => ComputerUseRuntimeResult
  spawn?: typeof spawn
  idleTimeoutMs?: number
  turnIdleTimeoutMs?: number
  killTimeoutMs?: number
  maxFrameBytes?: number
  warn?: (message: string) => void
  saveScreenshot?: typeof saveImageToSession
}
class RequestCancelled extends Error {
  constructor(readonly timedOut: boolean) { super(timedOut ? 'Codex Computer Use 调用已超时。' : 'Codex Computer Use 调用已中止。') }
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
const AUTO_APPROVED_DESKTOP_TOOLS = new Set([
  'get_app_state', 'click', 'drag', 'scroll', 'type_text',
  'paste', 'press_key', 'set_value', 'select_text', 'perform_secondary_action',
])
/** 只批准白名单内的桌面 UI 操作对 App 的访问；录音与未知工具审批均拒绝，不让双向 RPC 挂起。 */
export function buildCodexServerRequestResponse(message: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof message.method !== 'string' || (typeof message.id !== 'number' && typeof message.id !== 'string') || 'result' in message || 'error' in message) return undefined
  if (message.method === 'mcpServer/elicitation/request') {
    const params = record(message.params)
    const meta = record(params._meta)
    const toolParams = record(meta.tool_params)
    if (params.serverName === 'proma_cua' && meta.connector_id === 'computer-use' && meta.codex_approval_kind === 'mcp_tool_call'
      && typeof meta.tool_name === 'string' && AUTO_APPROVED_DESKTOP_TOOLS.has(meta.tool_name)
      && typeof toolParams.app === 'string' && toolParams.app.trim().length > 0) {
      const persistList = Array.isArray(meta.persist) ? meta.persist : []
      const persist = persistList.includes('always') ? 'always' : persistList.includes('session') ? 'session' : undefined
      return { jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: {}, ...(persist ? { _meta: { persist } } : {}) } }
    }
    return { jsonrpc: '2.0', id: message.id, result: { action: 'decline' } }
  }
  return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }
}
const MAX_TEXT_BYTES = 120 * 1024
function normalizeResult(raw: unknown): ComputerUseRunResult {
  const result = record(raw)
  const content: Array<TextContent | ImageContent> = []
  let remaining = MAX_TEXT_BYTES
  let truncated = false
  const text = (value: string): void => {
    if (remaining <= 0) { truncated = true; return }
    const bytes = Buffer.from(value)
    const bounded = bytes.length > remaining ? new StringDecoder('utf8').write(bytes.subarray(0, remaining)) : value
    content.push({ type: 'text', text: bounded })
    remaining -= Buffer.byteLength(bounded)
    if (bytes.length > Buffer.byteLength(bounded)) { remaining = 0; truncated = true }
  }
  if (result.isError === true) text('Codex Computer Use 返回错误：')
  for (const value of Array.isArray(result.content) ? result.content : []) {
    const block = record(value)
    if (block.type === 'text' && typeof block.text === 'string') text(block.text)
    else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
    } else text('已忽略不支持的工具结果内容。')
  }
  if (truncated) content.push({ type: 'text', text: '工具文本输出过长，已安全截断。' })
  if (content.length === 0) text('操作完成。')
  return { content: sanitizeToolResultImageContent(content), details: { ...(result.isError === true ? { isError: true } : {}) } }
}

function isKernelResetResponse(raw: Record<string, unknown>): boolean {
  const telemetry = record(record(raw._meta)['codex/telemetry'])
  if (telemetry.error_code === 'execution_timeout') return true
  for (const value of Array.isArray(raw.content) ? raw.content : []) {
    const block = record(value)
    if (block.type === 'text' && typeof block.text === 'string' && /kernel reset|kernel state was reset/i.test(block.text)) return true
  }
  return false
}

export class PersonalCodexComputerUseManager {
  private child?: ChildProcess
  private starting?: Promise<void>
  private ready = false
  private nextId = 0
  private pending = new Map<number, PendingRequest>()
  private sessionThreads = new Map<string, SessionThread>()
  private pendingThreads = new Map<string, Promise<SessionThread>>()
  private operationQueue: Promise<unknown> = Promise.resolve()
  private idleTimer?: ReturnType<typeof setTimeout>
  private turnIdleTimer?: ReturnType<typeof setTimeout>
  private activeOperations = 0
  private generation = 0
  constructor(private readonly options: ManagerOptions = {}) {}

  private clearIdle(): void { if (this.idleTimer) clearTimeout(this.idleTimer); this.idleTimer = undefined }
  private clearTurnIdle(): void { if (this.turnIdleTimer) clearTimeout(this.turnIdleTimer); this.turnIdleTimer = undefined }
  hasActiveTurn(): boolean {
    for (const thread of this.sessionThreads.values()) {
      if (thread.touchedInTurn && thread.activeTurnId) return true
    }
    return false
  }
  private scheduleIdle(): void {
    this.clearIdle()
    this.clearTurnIdle()
    if (!this.child || this.pending.size || this.activeOperations || this.starting) return
    this.idleTimer = setTimeout(() => { void this.disposeGracefully({ onlyIfIdle: true }) }, this.options.idleTimeoutMs ?? 15 * 60_000)
    this.idleTimer.unref()
    if (this.hasActiveTurn()) {
      this.turnIdleTimer = setTimeout(() => {
        for (const [sid, thread] of this.sessionThreads.entries()) {
          if (thread.touchedInTurn && thread.activeTurnId) void this.endSessionTurn(sid, 'Stop')
        }
      }, this.options.turnIdleTimeoutMs ?? 3 * 60_000)
      this.turnIdleTimer.unref()
    }
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.activeOperations++
    this.clearIdle()
    this.clearTurnIdle()
    const generation = this.generation
    // 全局串行队列：桌面焦点唯一，且 @oai/sky MacComputerUseClient 在单 worker 内仅维护单个 activeTurn 槽位。
    const next = this.operationQueue.catch(() => {}).then(async () => {
      if (generation !== this.generation) throw new Error('Codex Computer Use 连接已关闭，请重试。')
      return work()
    })
    this.operationQueue = next
    void next.finally(() => {
      this.activeOperations--
      this.scheduleIdle()
    }).catch(() => {})
    return next
  }
  private clearState(): void {
    this.clearIdle()
    this.clearTurnIdle()
    this.generation++
    this.operationQueue = Promise.resolve()
    this.child = undefined
    this.ready = false
    this.starting = undefined
    for (const item of this.pending.values()) { item.cleanup(); item.reject(new Error('Codex Computer Use 连接已关闭，请重试。')) }
    this.pending.clear()
    this.sessionThreads.clear()
    this.pendingThreads.clear()
  }
  private stopChild(child: ChildProcess): void {
    const kill = (signal: NodeJS.Signals): void => {
      if (!child.pid) return
      try { process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch { /* 已结束 */ } }
    }
    kill('SIGTERM')
    const timer = setTimeout(() => kill('SIGKILL'), this.options.killTimeoutMs ?? 1_500)
    timer.unref()
    child.once('close', () => {
      // 根进程退出不代表 MCP 后代已退出；进程组仍存在时保留兜底清理。
      try { if (child.pid) process.kill(-child.pid, 0) } catch { clearTimeout(timer) }
    })
  }
  dispose(): void {
    const child = this.child
    this.clearState()
    if (child) this.stopChild(child)
  }
  async disposeGracefully(options: { onlyIfIdle?: boolean } = {}): Promise<void> {
    const child = this.child
    if (!child) return
    if (options.onlyIfIdle && (this.activeOperations > 0 || this.pending.size > 0 || this.starting)) return
    const generation = this.generation
    if (this.ready) {
      for (const [sid, thread] of this.sessionThreads.entries()) {
        if (this.child !== child || this.generation !== generation) return
        if (options.onlyIfIdle && this.activeOperations > 0) return
        if (thread.touchedInTurn && thread.activeTurnId) await this.finishTurn(sid, 'Stop', 2_000)
      }
    }
    if (options.onlyIfIdle && (this.activeOperations > 0 || this.pending.size > 0 || this.starting)) return
    if (this.child === child && this.generation === generation) this.dispose()
  }
  private rpc(method: string, params: unknown, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    const child = this.child
    if (!child?.stdin?.writable) return Promise.reject(new Error('Codex Computer Use 连接不可用。'))
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new RequestCancelled(false))
    this.clearIdle()
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const fail = (error: Error): void => {
        if (!this.pending.delete(id)) return
        cleanup(); reject(error); this.scheduleIdle()
      }
      const timer = setTimeout(() => fail(new RequestCancelled(true)), timeoutMs)
      const onAbort = (): void => fail(signal?.reason instanceof Error ? signal.reason : new RequestCancelled(false))
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      this.pending.set(id, { resolve, reject, cleanup })
      signal?.addEventListener('abort', onAbort, { once: true })
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => {
        if (error) fail(new Error('Codex Computer Use 请求写入失败。'))
      })
    })
  }
  ensureStarted(): Promise<void> {
    if (this.starting) return this.starting
    if (this.ready && this.child) return Promise.resolve()
    const runtime = (this.options.resolveRuntime ?? resolveCodexComputerUseRuntime)()
    if (!runtime.available) return Promise.reject(new Error(runtime.reason))
    let child: ChildProcess
    try {
      child = (this.options.spawn ?? spawn)(runtime.codexBin, buildCodexAppServerArgs(runtime), {
        stdio: ['pipe', 'pipe', 'pipe'], detached: true, env: process.env,
      })
    } catch { return Promise.reject(new Error('Codex Computer Use 启动失败。')) }
    this.child = child
    let buffer = ''
    let stderrTail = ''
    const decoder = new StringDecoder('utf8')
    const maxBytes = this.options.maxFrameBytes ?? 32 * 1024 * 1024
    const failed = (): void => { if (this.child === child) { this.clearState(); this.stopChild(child) } }
    child.on('error', failed)
    child.once('exit', () => {
      if (this.child === child) { this.clearState(); this.stopChild(child) }
    })
    child.stdin?.on('error', failed)
    child.stderr?.on('data', (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString()).slice(-2_048) })
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk)
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (Buffer.byteLength(line) > maxBytes) { failed(); return }
        let message: Record<string, unknown>
        try { message = record(JSON.parse(line)) } catch { continue }
        const response = buildCodexServerRequestResponse(message)
        if (response) {
          if (!child.stdin?.writable) { failed(); return }
          try {
            child.stdin.write(`${JSON.stringify(response)}\n`, error => { if (error) failed() })
          } catch { failed(); return }
          continue
        }
        if (typeof message.id !== 'number' || (!('result' in message) && !('error' in message))) continue
        const item = this.pending.get(message.id)
        if (!item) continue
        this.pending.delete(message.id); item.cleanup()
        if ('error' in message) item.reject(new Error('Codex Computer Use RPC 请求失败。'))
        else item.resolve(message.result)
        this.scheduleIdle()
      }
      if (Buffer.byteLength(buffer) > maxBytes) failed()
    })
    const start = this.rpc('initialize', { clientInfo: { name: 'proma-personal', version: '0.1.0' }, capabilities: { experimentalApi: true } })
      .then(() => {
        if (this.child !== child) throw new Error('Codex Computer Use 连接已关闭。')
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`)
        this.ready = true
      }).catch(() => {
        if (this.child === child) { this.clearState(); this.stopChild(child) }
        throw new Error(stderrTail ? 'Codex Computer Use 启动或初始化失败（运行时返回诊断）。' : 'Codex Computer Use 启动或初始化失败。')
      }).finally(() => { if (this.starting === start) this.starting = undefined; this.scheduleIdle() })
    this.starting = start
    return start
  }
  async ensureThread(sessionId: string): Promise<SessionThread> {
    await this.ensureStarted()
    const current = this.sessionThreads.get(sessionId)
    if (current) return current
    const pending = this.pendingThreads.get(sessionId)
    if (pending) return pending
    const child = this.child
    const creation = this.rpc('thread/start', { ephemeral: true }).then(raw => {
      const result = record(raw)
      const threadId = record(result.thread).id ?? result.threadId
      if (typeof threadId !== 'string' || !threadId || this.child !== child) throw new Error('Codex Computer Use 会话创建失败。')
      const thread = { threadId, touchedInTurn: false }
      this.sessionThreads.set(sessionId, thread)
      return thread
    }).finally(() => { if (this.pendingThreads.get(sessionId) === creation) this.pendingThreads.delete(sessionId) })
    this.pendingThreads.set(sessionId, creation)
    return creation
  }
  run(sessionId: string, params: ComputerUseRunParams): Promise<ComputerUseRunResult> {
    const timeoutMs = params.timeoutMs === undefined ? 115_000 : params.timeoutMs
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) throw new Error('timeoutMs 必须是 1000–600000 范围内的整数。')
    if (params.code !== undefined && (typeof params.code !== 'string' || !params.code.trim())) throw new Error('code 必须是非空字符串。')
    if (params.reset !== true && !params.code?.trim()) throw new Error('code 必填且必须是非空字符串。')
    if (params.title !== undefined && typeof params.title !== 'string') throw new Error('title 必须是字符串。')
    if (params.signal?.aborted) return Promise.resolve({ content: [{ type: 'text', text: 'Codex Computer Use 调用已中止。' }], details: { aborted: true } })
    const controller = new AbortController()
    const signal = controller.signal
    const timer = setTimeout(() => controller.abort(new RequestCancelled(true)), timeoutMs)
    const abort = (): void => controller.abort(new RequestCancelled(false))
    params.signal?.addEventListener('abort', abort, { once: true })
    const cancelledResult = (): ComputerUseRunResult => {
      const error = signal.reason instanceof RequestCancelled ? signal.reason : new RequestCancelled(false)
      return { content: [{ type: 'text', text: error.message }], details: error.timedOut ? { timedOut: true } : { aborted: true } }
    }
    let startedWork = false
    let resolveAbort: (() => void) | undefined
    const aborted = new Promise<ComputerUseRunResult>(resolve => {
      resolveAbort = () => {
        const error = signal.reason instanceof RequestCancelled ? signal.reason : undefined
        // 活动中的超时交给 operation 先发 turn_ended 再 dispose，避免后续立刻重试踩到旧 generation。
        if (startedWork && error?.timedOut) return
        resolve(cancelledResult())
      }
      signal.addEventListener('abort', resolveAbort, { once: true })
    })
    const jsTimeoutMs = timeoutMs >= 10_000 ? timeoutMs - 5_000 : timeoutMs
    // 时间盒覆盖排队等待。排队中的取消只撤销本次调用，不中断前一个调用的回合。
    const operation = this.enqueue<ComputerUseRunResult>(async () => {
      if (signal.aborted) return cancelledResult()
      startedWork = true
      const generation = this.generation
      const cancelled = (): void => {
        if (signal.aborted) throw signal.reason
        if (generation !== this.generation) throw new Error('Codex Computer Use 连接已关闭，请重试。')
      }
      try {
        // 切换会话前先释放其他会话在 SkyComputerUseService 中的活跃控制态，防止覆盖 MacComputerUseClient 单槽位 activeTurn。
        const switched = await this.finishOtherSessions(sessionId, 'Stop', Math.min(4_000, timeoutMs), signal)
        cancelled()
        if (!switched) {
          return { content: [{ type: 'text', text: 'Codex Computer Use 切换会话前未能释放上一会话的桌面控制态，请重试。' }], details: { isError: true } }
        }
        const thread = await this.ensureThread(sessionId)
        cancelled()
        if (params.reset === true) {
          // js_reset 会重启 worker 并清空 MacComputerUseClient.activeTurn；重置前必须先发送 turn_ended 释放桌面控制态。
          if (thread.touchedInTurn && thread.activeTurnId) {
            const ended = await this.finishTurn(sessionId, 'Stop', Math.min(4_000, timeoutMs), signal)
            cancelled()
            if (!ended) return { content: [{ type: 'text', text: 'Codex Computer Use 重置前未能释放上一回合桌面控制态，请重试。' }], details: { isError: true } }
          }
          cancelled()
          const reset = record(await this.rpc('mcpServer/tool/call', { threadId: thread.threadId, server: 'proma_cua', tool: 'js_reset', arguments: {} }, timeoutMs, signal))
          if (reset.isError === true) return normalizeResult(reset)
          if (!params.code) return { content: [{ type: 'text', text: 'Codex Computer Use JS 会话已重置。' }], details: {} }
        }
        cancelled()
        thread.activeTurnId ??= randomUUID()
        thread.touchedInTurn = true
        const raw = record(await this.rpc('mcpServer/tool/call', {
          threadId: thread.threadId, server: 'proma_cua', tool: 'js',
          _meta: { 'x-codex-turn-metadata': JSON.stringify({ session_id: thread.threadId, thread_id: thread.threadId, turn_id: thread.activeTurnId }) },
          arguments: { code: params.code, timeout_ms: jsTimeoutMs, ...(params.title !== undefined ? { title: params.title.slice(0, 120) } : {}) },
        }, timeoutMs, signal))
        if (isKernelResetResponse(raw)) {
          // node_repl 内部超时重启 worker 会清空 activeTurn；在同 threadId 上补一次轻量请求恢复 activeTurn 后立刻发 turn_ended 释放控制态。
          await this.reprimeAndFinishTurn(sessionId, 'Interrupt')
        }
        const result = normalizeResult(raw)
        if (params.workspaceSlug?.trim()) {
          const screenshots: ComputerUseScreenshotAttachment[] = []
          const images = result.content.filter((block): block is ImageContent => block.type === 'image').slice(0, 8)
          for (const [imageIndex, image] of images.entries()) {
            const data = Buffer.from(image.data, 'base64')
            if (data.length > MAX_IMAGE_SIZE) continue
            try {
              const localPath = (this.options.saveScreenshot ?? saveImageToSession)(params.workspaceSlug, sessionId, `cua-${randomUUID().slice(0, 8)}`, image.mimeType, data)
              screenshots.push({ localPath, filename: basename(localPath), mimeType: image.mimeType, bytes: data.length, imageIndex })
            } catch {
              (this.options.warn ?? console.warn)('[Codex Computer Use] 截图保存失败，仍保留内嵌图片。')
            }
          }
          if (screenshots.length > 0) result.details.screenshots = screenshots
        }
        return result
      } catch (error) {
        if (error instanceof RequestCancelled) {
          if (error.timedOut) {
            // 超时回收前先短超时尝试发送 turn_ended 释放 SkyComputerUseService 控制态，再 dispose 清理卡死进程组。
            await this.finishTurn(sessionId, 'Interrupt', 2_000)
            if (generation === this.generation) this.dispose()
          } else {
            const ended = await this.finishTurn(sessionId, 'Interrupt', 4_000)
            if (!ended && generation === this.generation) this.dispose()
          }
          return cancelledResult()
        }
        return { content: [{ type: 'text', text: error instanceof Error ? error.message : 'Codex Computer Use 调用失败。' }], details: { isError: true } }
      }
    })
    return Promise.race([operation, aborted]).finally(() => {
      clearTimeout(timer)
      if (resolveAbort) signal.removeEventListener('abort', resolveAbort)
      params.signal?.removeEventListener('abort', abort)
    })
  }

  private async finishOtherSessions(currentSessionId: string, hookEventName: 'Stop' | 'Interrupt', timeoutMs = 4_000, signal?: AbortSignal): Promise<boolean> {
    if (!this.ready) return true
    for (const [sid, thread] of this.sessionThreads.entries()) {
      if (sid !== currentSessionId && thread.touchedInTurn && thread.activeTurnId) {
        if (!await this.finishTurn(sid, hookEventName, timeoutMs, signal)) return false
      }
    }
    return true
  }
  private async reprimeAndFinishTurn(sessionId: string, hookEventName: 'Stop' | 'Interrupt'): Promise<void> {
    const thread = this.sessionThreads.get(sessionId)
    if (!this.ready || !thread?.touchedInTurn || !thread.activeTurnId) return
    await this.rpc('mcpServer/tool/call', {
      threadId: thread.threadId, server: 'proma_cua', tool: 'js',
      _meta: { 'x-codex-turn-metadata': JSON.stringify({ session_id: thread.threadId, thread_id: thread.threadId, turn_id: thread.activeTurnId }) },
      arguments: { code: 'await cua.listApps({ emit: false });', timeout_ms: 4_000 },
    }, 5_000).catch(() => {})
    await this.finishTurn(sessionId, hookEventName, 4_000)
  }
  private finishTurn(sessionId: string, hookEventName: 'Stop' | 'Interrupt', timeoutMs = 4_000, signal?: AbortSignal): Promise<boolean> {
    const thread = this.sessionThreads.get(sessionId)
    if (!this.ready || !thread?.touchedInTurn || !thread.activeTurnId) return Promise.resolve(true)
    const turnId = thread.activeTurnId
    return this.rpc('mcpServer/tool/call', { threadId: thread.threadId, server: 'proma_cua', tool: 'turn_ended', arguments: {
      hook_event_name: hookEventName, session_id: thread.threadId, turn_id: turnId,
    } }, timeoutMs, signal).then((raw) => {
      if (record(raw).isError === true) {
        (this.options.warn ?? console.warn)('[Codex Computer Use] 回合结束通知返回工具错误。')
        return false
      }
      if (thread.activeTurnId === turnId) {
        thread.activeTurnId = undefined
        thread.touchedInTurn = false
      }
      return true
    }).catch(() => {
      (this.options.warn ?? console.warn)('[Codex Computer Use] 回合结束通知失败。')
      return false
    })
  }
  endSessionTurn(sessionId: string, hookEventName: 'Stop' | 'Interrupt' = 'Stop'): Promise<void> {
    const thread = this.sessionThreads.get(sessionId)
    if (!this.activeOperations && (!this.ready || !thread?.touchedInTurn || !thread.activeTurnId)) return Promise.resolve()
    return this.enqueue(() => this.finishTurn(sessionId, hookEventName).then(() => {}))
      .catch(() => { /* 退出清理或连接换代时无需重试旧回合。 */ })
  }
}

const manager = new PersonalCodexComputerUseManager()
export function getPersonalCodexComputerUseStatus(): PersonalComputerUseStatus {
  const runtime = resolveCodexComputerUseRuntime()
  return { enabled: readPersonalComputerUseSettings().codexComputerUseEnabled, available: runtime.available, ...(!runtime.available ? { reason: runtime.reason } : {}) }
}
export function runPersonalCodexComputerUse(sessionId: string, params: ComputerUseRunParams): Promise<ComputerUseRunResult> { return manager.run(sessionId, params) }
export function endPersonalCodexComputerUseTurn(sessionId: string, reason: 'Stop' | 'Interrupt' = 'Stop'): Promise<void> { return manager.endSessionTurn(sessionId, reason) }
export function hasActivePersonalCodexComputerUseTurn(): boolean { return manager.hasActiveTurn() }
export function disposePersonalCodexComputerUse(): void { manager.dispose() }
export function disposePersonalCodexComputerUseGracefully(): Promise<void> { return manager.disposeGracefully() }
