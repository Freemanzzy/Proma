import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, screen, shell } from 'electron'
import { initializePersonalMainLog, recordPersonalMainFatal } from './lib/personal-main-log'
import { recordPersonalInfo } from './lib/personal-log-writer'
import { attachPersonalRendererDiagnostics } from './lib/personal-renderer-diagnostics'
import { join } from 'path'

// Personal packaged builds keep a bounded, secret-free main-process health log under app.getPath('logs').
initializePersonalMainLog()
import { pathToFileURL } from 'url'
import { existsSync } from 'fs'
import { registerWebRemoteAdminIpc } from './lib/web-remote/web-remote-admin-ipc'

// Dev 与正式版使用独立的 userData 目录，避免共享 Chromium SingletonLock 导致 dev 启动被静默退出
// 必须在任何会读取 userData 路径的模块加载之前执行
if (!app.isPackaged) {
  // 多个 worktree 可显式隔离开发实例，避免其中一个分支抢走另一分支的 Chromium SingletonLock。
  const instance = process.env.PROMA_DEV_INSTANCE?.replace(/[^a-zA-Z0-9_-]/g, '')
  if (instance) app.setName(`Proma-${instance}`)
  app.setPath('userData', join(app.getPath('appData'), instance ? `@proma/electron-dev-${instance}` : '@proma/electron-dev'))
}

// 单实例锁：防止重复启动同一个版本（dev/prod 因 userData 已隔离，互不影响）
//
// 失败的常见原因：用户升级新版本时旧版进程仍在后台运行（macOS 关闭窗口 = hide
// 不退出）。原先此处直接 process.exit(0)，没有任何用户可见反馈——如果旧进程
// 卡在启动期，second-instance 也唤不起窗口，用户表现就是"双击应用没反应"。
// 改为：留下 stderr 排查线索后正常退出，让 Electron 触发已存在实例的
// second-instance 事件，由主实例负责显示窗口。
if (!app.requestSingleInstanceLock()) {
  console.warn(
    '[启动] 已有 Proma 进程持有单实例锁，本次启动将退出。\n' +
      '  如果窗口未出现，可能旧进程已卡死。请运行 `killall Proma` 后重试。',
  )
  app.quit()
} else {
  // 主流程：正常启动（单实例锁已获取）
  registerProtocolsAndHandlers()
}

function registerProtocolsAndHandlers(): void {
  // 注册自定义协议方案为"特权"（必须在 app ready 之前）
  // 用于内联预览本地文件（renderer 用 iframe 加载 proma-file:// 资源）
  protocol.registerSchemesAsPrivileged([
    { scheme: 'proma-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  ])

  // 开发调试 CDP 仅在未打包且显式提供端口时启用，并强制绑定回环地址；打包构建永不开放此端口。
  const debugPort = process.env.PROMA_DEV_REMOTE_DEBUGGING_PORT
  if (!app.isPackaged && debugPort && /^(?:1024|[1-9][0-9]{3,4})$/.test(debugPort) && Number(debugPort) <= 65535) {
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
    app.commandLine.appendSwitch('remote-debugging-port', debugPort)
  }

  // Windows: 禁用 LCD 次像素抗锯齿（ClearType），改用灰度 AA。
  // ClearType 是为浅色背景+深色文字设计的，在深色代码块背景下会产生彩色边缘，导致文字模糊。
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('disable-lcd-text')
  }

  // Windows 等平台通过 second-instance 唤起已有主窗口。
  app.on('second-instance', () => {
    showAndFocusMainWindow()
  })
}



import { getSettings, updateSettings } from './lib/settings-service'
import { handlePromaFileRequest } from './lib/local-file-protocol'
import { cleanupSimulatorPreviewOnQuit } from './lib/simulator-preview-service'
import { cleanupUnusedDraftSessions } from './lib/personal-draft-cleanup'
import { flushAgentSessionsIndex } from './lib/agent-session-manager'

// 处理 EPIPE 错误：当 stdout/stderr 管道被关闭时（如 electronmon 重启），忽略写入错误
// 这在开发环境热重载时经常发生，不影响应用功能
process.stdout?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})
process.stderr?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})

// 清理本地环境中的 ANTHROPIC_* 变量，防止干扰应用的认证流程
// Electron 桌面应用通过渠道系统管理 API Key，不应受终端环境变量影响
// 注意：此操作必须在 initializeRuntime()（loadShellEnv）之前执行
for (const key of Object.keys(process.env)) {
  if (key.startsWith('ANTHROPIC_')) {
    delete process.env[key]
  }
}

import { createApplicationMenu } from './menu'
import { registerIpcHandlers } from './ipc'
import { createTray, destroyTray, getTray, setTrayFlash } from './tray'
import { initializeRuntime } from './lib/runtime-init'
import { getConfigDir, getConfigDirName, seedDefaultSkills } from './lib/config-paths'
import { getProjectFilesPath, getWorkspaceAttachedDirectories, getWorkspaceAttachedFiles, listAgentWorkspaces, upgradeDefaultSkillsInWorkspaces } from './lib/agent-workspace-manager'
import { hasActiveAgentSessions, stopAllAgents } from './lib/agent-service'
import { prepareWebRemoteFullUi, startWebRemoteIfEnabled, stopWebRemote } from './lib/web-remote/web-remote-service'
import { getTerminalSessionId, stopAllTerminals } from './lib/terminal-service'
import { disposePersonalCodexComputerUse, disposePersonalCodexComputerUseGracefully, hasActivePersonalCodexComputerUseTurn } from './lib/personal-computer-use-service'
import { disposePiMcpConnections } from './lib/adapters/pi-mcp-tools'
import { getAgentSessionMeta, getAgentSessionMoveWorkspaceIds, markRunningDelegationsAsInterrupted } from './lib/agent-session-manager'
import { permissionService } from './lib/agent-permission-service'
import { askUserService } from './lib/agent-ask-user-service'
import { exitPlanService } from './lib/agent-exit-plan-service'
import { stopAllGenerations } from './lib/chat-service'
import { configureUpdater, initAutoUpdater, cleanupUpdater } from './lib/updater/auto-updater'
import { startWorkspaceWatcher, stopWorkspaceWatcher } from './lib/workspace-watcher'
import { startChatToolsWatcher, stopChatToolsWatcher } from './lib/chat-tools-watcher'
import { getIsQuitting, setQuitting } from './lib/app-lifecycle'
import { getMainWindow as getStoredMainWindow, setMainWindow as setStoredMainWindow } from './lib/main-window-store'
import {
  registerBridge,
  startAllBridges,
  startBridgeSelfHealing,
  stopAllBridges,
  stopBridgeSelfHealing,
} from './lib/bridge-registry'
import { startScheduler, stopScheduler } from './lib/automation-scheduler'
import { ensurePersonalT3StopConnection } from './lib/personal-t3-stop-sync-service'
import { startPersonalT3AuthRenewal, stopPersonalT3AuthRenewal } from './lib/personal-t3-auth-renew-service'
import { startPersonalT3Watch, stopPersonalT3Watch } from './lib/personal-t3-watch-service'
import { startPersonalHealthCheck, stopPersonalHealthCheck } from './lib/personal-health-check'
import { startPersonalQuitWatchdog } from './lib/personal-quit-watchdog'
import { registerQuitUnloadGuard } from './lib/quit-unload-guard'
import { startPlanningReminderScheduler, stopPlanningReminderScheduler } from './lib/planning-reminder-scheduler'
import { startPlanningNativeSyncCoordinator, stopPlanningNativeSyncCoordinator } from './lib/planning-native-sync-coordinator'
import { feishuBridgeManager } from './lib/feishu-bridge-manager'
import { getFeishuMultiBotConfig } from './lib/feishu-config'
import { stopFeishuSyncSleepBlocker, syncFeishuSyncSleepBlocker } from './lib/feishu-sleep-blocker'
import {
  ensureWindowBoundsVisible,
  getPersistableMainWindowState,
  hideMacMainWindowAfterClose,
  normalizeWindowBoundsToVisibleArea,
  type WindowBounds,
} from './lib/main-window-lifecycle'
import { dingtalkBridgeManager } from './lib/dingtalk-bridge-manager'
import { getDingTalkMultiBotConfig } from './lib/dingtalk-config'
import { redactSensitiveLogValue } from './lib/bridge-log-redaction'
import { slackBridgeManager } from './lib/slack-bridge-manager'
import { getSlackConfig } from './lib/slack-config'
import { wechatBridge } from './lib/wechat-bridge'
import { getWeChatConfig } from './lib/wechat-config'
import { createQuickTaskWindow, toggleQuickTaskWindow, destroyQuickTaskWindow } from './lib/quick-task-window'
import { getAgentStatusHoverWindow, destroyAgentStatusHoverWindow } from './agent-status-hover-window'
import { disposeAgentIslandService } from './lib/agent-island-service'
import { disposeMacAgentIslandNativeHost } from './lib/mac-agent-island-native-host'
import { getWindowsAgentIslandSurface, processNotification, type SurfaceDeps } from './lib/windows-agent-island-surface'
import {
  createVoiceDictationWindow,
  toggleVoiceDictationWindow,
  destroyVoiceDictationWindow,
  shouldSuppressVoiceDictationActivate,
} from './lib/voice-dictation-window'
import { registerGlobalShortcut, unregisterAllGlobalShortcuts } from './lib/global-shortcut-service'
import { setPromaVersion } from '@proma/core'
import { canRecoverRenderer, RENDERER_RECOVERY_WINDOW_MS } from './lib/renderer-process-recovery'
import { TRAY_IPC_CHANNELS, WINDOWS_AGENT_ISLAND_IPC_CHANNELS } from '../types'

app.on('web-contents-created', (_event, contents) => {
  registerQuitUnloadGuard(contents, getIsQuitting)
})

// ===== Bridge 注册（新增 Bridge 只需在此添加一个 registerBridge 调用） =====

registerBridge({
  name: '飞书 BridgeManager',
  shouldAutoStart: () => {
    const config = getFeishuMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.appId && b.appSecret)
  },
  needsRecovery: () => {
    const config = getFeishuMultiBotConfig()
    const states = feishuBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.appId &&
      !!bot.appSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => feishuBridgeManager.startAll(),
  stop: () => feishuBridgeManager.stopAll(),
  recover: () => recoverEnabledFeishuBots(),
})

registerBridge({
  name: '钉钉 BridgeManager',
  // 个人版隐藏钉钉入口；保留 IPC/源码兼容旧数据，但禁止启动时连接。
  shouldAutoStart: () => false,
  needsRecovery: () => {
    const config = getDingTalkMultiBotConfig()
    const states = dingtalkBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.clientId &&
      !!bot.clientSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => dingtalkBridgeManager.startAll(),
  stop: () => dingtalkBridgeManager.stopAll(),
  recover: () => recoverEnabledDingTalkBots(),
})

registerBridge({
  name: 'Slack BridgeManager',
  // 个人版隐藏 Slack 入口；保留 IPC/源码兼容旧数据，但禁止启动时连接。
  shouldAutoStart: () => false,
  needsRecovery: () => {
    const config = getSlackConfig()
    const states = slackBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled && !!bot.botToken && !!bot.appToken && states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => slackBridgeManager.startAll(),
  stop: () => slackBridgeManager.stopAll(),
  recover: () => recoverEnabledSlackBots(),
})

registerBridge({
  name: '微信 Bridge',
  shouldAutoStart: () => {
    const config = getWeChatConfig()
    return !!(config.enabled && config.credentials)
  },
  needsRecovery: () => wechatBridge.getStatus().status === 'error',
  start: () => wechatBridge.start(),
  stop: () => wechatBridge.stop(),
})

async function recoverEnabledFeishuBots(): Promise<void> {
  const config = getFeishuMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.appId || !bot.appSecret) continue
    try {
      await feishuBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[飞书 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个飞书 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledDingTalkBots(): Promise<void> {
  const config = getDingTalkMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.clientId || !bot.clientSecret) continue
    try {
      await dingtalkBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[钉钉 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个钉钉 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledSlackBots(): Promise<void> {
  const config = getSlackConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.botToken || !bot.appToken) continue
    try {
      await slackBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[Slack BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, redactSensitiveLogValue(error))
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个 Slack Bot 自愈恢复失败`)
  }
}

let mainWindow: BrowserWindow | null = null
let startupSplashWindow: BrowserWindow | null = null

const DEFAULT_MAIN_WINDOW_WIDTH = 1400
const DEFAULT_MAIN_WINDOW_HEIGHT = 900
const MIN_MAIN_WINDOW_WIDTH = 800
const MIN_MAIN_WINDOW_HEIGHT = 600

function getVisibleMainWindowBounds(bounds: WindowBounds): WindowBounds {
  return normalizeWindowBoundsToVisibleArea(
    bounds,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    {
      minWidth: MIN_MAIN_WINDOW_WIDTH,
      minHeight: MIN_MAIN_WINDOW_HEIGHT,
      fallbackWidth: DEFAULT_MAIN_WINDOW_WIDTH,
      fallbackHeight: DEFAULT_MAIN_WINDOW_HEIGHT,
    },
  )
}

function getInitialMainWindowBounds(
  savedState: ReturnType<typeof getSettings>['mainWindowState'],
): Partial<WindowBounds> {
  if (!savedState) {
    return { width: DEFAULT_MAIN_WINDOW_WIDTH, height: DEFAULT_MAIN_WINDOW_HEIGHT }
  }

  return getVisibleMainWindowBounds(savedState)
}

/**
 * 原生启动页不依赖 Renderer bundle 或运行时检测，避免冷启动期间出现空白窗口。
 * dev 由 build:resources 复制到 dist/resources；打包版由 electron-builder extraResources 提供。
 */
function getStartupSplashPath(): string {
  const resourcesDir = app.isPackaged ? process.resourcesPath : join(__dirname, 'resources')
  return join(resourcesDir, 'startup-splash', 'index.html')
}

function dismissStartupSplash(): void {
  if (startupSplashWindow && !startupSplashWindow.isDestroyed()) {
    startupSplashWindow.destroy()
  }
  startupSplashWindow = null
}

function createStartupSplashWindow(): void {
  if (startupSplashWindow && !startupSplashWindow.isDestroyed()) return

  const savedState = getSettings().mainWindowState
  const initialBounds = getInitialMainWindowBounds(savedState)

  startupSplashWindow = new BrowserWindow({
    ...initialBounds,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#1b3f2d',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  const splash = startupSplashWindow
  splash.setMenuBarVisibility(false)
  splash.once('ready-to-show', () => {
    if (splash.isDestroyed()) return
    // 与主窗口使用相同的默认策略，首次启动时也不会出现窗口尺寸跳变。
    if (savedState?.isMaximized ?? true) splash.maximize()
    splash.show()
  })
  splash.once('closed', () => {
    if (startupSplashWindow === splash) startupSplashWindow = null
  })
  splash.loadFile(getStartupSplashPath()).catch((error) => {
    console.warn('[启动] 原生启动页加载失败，将继续启动主窗口:', error)
    dismissStartupSplash()
  })
}

/** 获取主窗口实例（供其他模块使用） */
export function getMainWindow(): BrowserWindow | null {
  return getStoredMainWindow()
}

function installWindowsZoomInFallback(win: BrowserWindow): void {
  if (process.platform !== 'win32') return

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return

    // Windows 下主键盘的 Ctrl++ 常会以 Ctrl+= 上报；小键盘加号也需要兜底。
    const key = input.key.toLowerCase()
    if (!['=', '+', 'numadd', 'add'].includes(key)) return

    event.preventDefault()
    const currentZoomLevel = win.webContents.getZoomLevel()
    win.webContents.setZoomLevel(Math.min(currentZoomLevel + 0.5, 9))
  })
}

/**
 * 检查窗口是否在可用显示器范围内
 * 处理外接显示器断开后窗口位于不可见区域的情况
 */
function ensureWindowOnScreen(win: BrowserWindow): void {
  const repositioned = ensureWindowBoundsVisible(
    win,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    {
      minWidth: MIN_MAIN_WINDOW_WIDTH,
      minHeight: MIN_MAIN_WINDOW_HEIGHT,
      fallbackWidth: DEFAULT_MAIN_WINDOW_WIDTH,
      fallbackHeight: DEFAULT_MAIN_WINDOW_HEIGHT,
    },
  )
  if (repositioned) console.log('[窗口] 窗口已重新定位到主显示器可见区域')
}

/** 显示并聚焦主窗口，确保窗口在可见区域；若窗口已销毁则重新创建 */
function showAndFocusMainWindow(): void {
  if (process.platform === 'darwin') {
    if (app.dock) app.dock.show()
    app.show()
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  ensureWindowOnScreen(mainWindow)
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
}

/**
 * Get the appropriate app icon path for the current platform
 */
function getIconPath(): string {
  // resources 在 build:resources 阶段被复制到 dist/ 下，与 main.cjs 同级
  const resourcesDir = join(__dirname, 'resources')

  if (process.platform === 'darwin') {
    return join(resourcesDir, 'icon.icns')
  } else if (process.platform === 'win32') {
    return join(resourcesDir, 'icon.ico')
  } else {
    return join(resourcesDir, 'icon.png')
  }
}

function saveMainWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const mainWindowState = getPersistableMainWindowState(mainWindow)
  if (!mainWindowState) return
  updateSettings({
    mainWindowState,
  })
}

function isDevServerNavigation(url: string): boolean {
  try {
    return new URL(url).origin === 'http://127.0.0.1:5173'
  } catch {
    return false
  }
}

function createWindow(): void {
  const iconPath = getIconPath()
  const iconExists = existsSync(iconPath)

  if (!iconExists) {
    console.warn('App icon not found at:', iconPath)
  }

  const isMac = process.platform === 'darwin'
  const isWindows = process.platform === 'win32'

  const titleBarOptions = isMac
    ? {
        titleBarStyle: 'hiddenInset' as const,
        trafficLightPosition: { x: 18, y: 18 },
        vibrancy: 'under-window' as const,
        visualEffectState: 'followWindow' as const,
      }
    : isWindows
      ? { titleBarStyle: 'hidden' as const }
      : {}

  const savedState = getSettings().mainWindowState
  const initialBounds = getInitialMainWindowBounds(savedState)

  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: MIN_MAIN_WINDOW_WIDTH,
    minHeight: MIN_MAIN_WINDOW_HEIGHT,
    icon: iconExists ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 实验：恢复 Chromium 的后台调度节流，避免隐藏窗口的 renderer 持续占用主线程。
      // 当前排队消息自动投递仍由 renderer 消费 STREAM_COMPLETE；隐藏窗口下可能延后，
      // 这是本分支需要与卡顿改善一起验证的行为代价。
      backgroundThrottling: true,
    },
    ...titleBarOptions,
  })
  setStoredMainWindow(mainWindow)
  attachPersonalRendererDiagnostics(mainWindow)
  installWindowsZoomInFallback(mainWindow)

  // Load the renderer
  const isDev = !app.isPackaged
  const rendererPath = join(__dirname, 'renderer', 'index.html')
  const rendererEntryUrl = isDev ? 'http://127.0.0.1:5173' : pathToFileURL(rendererPath).toString()
  const loadMainRenderer = (): Promise<void> => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return Promise.reject(new Error('主窗口已销毁'))
    }
    return isDev
      ? mainWindow.loadURL(rendererEntryUrl)
      : mainWindow.loadFile(rendererPath)
  }

  // 主 Renderer 无法加载或崩溃时，不能让启动页无限停留；优先有限次数自动恢复。
  let hasShownRendererFailure = false
  let rendererRecoveryAttempts: number[] = []
  const showRendererFailure = (reason: string): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return

    dismissStartupSplash()
    if (hasShownRendererFailure) {
      mainWindow.show()
      return
    }

    hasShownRendererFailure = true
    const escapeHtml = (value: string): string => value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
    const page = `<!doctype html><html><head><meta charset="utf-8"><title>Proma 无法加载</title><style>body{font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:48px;color:#222;background:#fff}main{max-width:680px;margin:auto}h1{font-size:20px;font-weight:600}pre{white-space:pre-wrap;background:#f3f3f3;padding:16px;border-radius:8px}a{display:inline-block;margin-top:12px;padding:9px 14px;border-radius:6px;background:#222;color:#fff;text-decoration:none}</style></head><body><main><h1>Proma 无法加载主界面</h1><pre>${escapeHtml(reason)}</pre><a href="${escapeHtml(rendererEntryUrl)}">重新加载主界面</a></main></body></html>`
    mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch((error) => {
      console.error('[启动] 降级错误页加载失败:', error)
      mainWindow?.show()
    })
  }
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    console.error(`[启动] 主 Renderer 加载失败 (${errorCode}): ${errorDescription} (${validatedURL})`)
    showRendererFailure(errorDescription)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    // 主 Renderer 成功恢复后重新开始计数；只有连续失败才应进入错误页。
    if (!hasShownRendererFailure) rendererRecoveryAttempts = []
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    recordPersonalInfo('服务诊断', `event=render-process-gone reason=${details.reason} exitCode=${details.exitCode}`)
    // clean-exit 和应用退出不属于 Renderer 故障；避免退出过程中重新加载主窗口。
    if (getIsQuitting() || details.reason === 'clean-exit') return

    const now = Date.now()
    rendererRecoveryAttempts = rendererRecoveryAttempts.filter(
      (attemptAt) => now - attemptAt < RENDERER_RECOVERY_WINDOW_MS,
    )
    const processId = (() => {
      try {
        return mainWindow?.webContents.getProcessId()
      } catch {
        return undefined
      }
    })()
    const rendererUrl = (() => {
      try {
        return mainWindow?.webContents.getURL()
      } catch {
        return undefined
      }
    })()
    const crashContext = {
      reason: details.reason,
      exitCode: details.exitCode,
      url: rendererUrl,
      processId,
    }
    console.error('[启动] 主 Renderer 进程异常退出:', crashContext)

    if (!hasShownRendererFailure && canRecoverRenderer(rendererRecoveryAttempts, now)) {
      rendererRecoveryAttempts.push(now)
      console.warn(`[启动] 尝试恢复主 Renderer（${rendererRecoveryAttempts.length}/2）`)
      void loadMainRenderer().catch((error) => {
        console.error('[启动] 主 Renderer 自动恢复失败:', error)
        showRendererFailure(`Renderer 进程异常退出：${details.reason}`)
      })
      return
    }

    showRendererFailure(`Renderer 进程异常退出：${details.reason}\n退出码：${details.exitCode}`)
  })

  // 窗口就绪后，按保存的状态决定是否最大化
  mainWindow.once('ready-to-show', () => {
    if (savedState?.isMaximized ?? true) {
      mainWindow?.maximize()
    }
    if (process.platform === 'darwin' && app.dock) {
      app.dock.show()
    }
    // 仅在主窗口首帧已完成合成后移除原生启动页，避免冷启动时的空白与闪屏。
    dismissStartupSplash()
    mainWindow?.show()
  })

  // 持久化窗口大小和位置（防抖 500ms，避免频繁写入）
  let windowStateSaveTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleWindowStateSave = (): void => {
    if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
    windowStateSaveTimer = setTimeout(() => {
      windowStateSaveTimer = null
      saveMainWindowState()
    }, 500)
  }
  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)

  // 拦截页面内导航，外部链接用系统浏览器打开，防止 Electron 窗口被覆盖
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // 错误页上的“重新加载主界面”需要放行回到原始入口。
    if (url === rendererEntryUrl) {
      hasShownRendererFailure = false
      rendererRecoveryAttempts = []
      return
    }
    // 允许开发模式下的 Vite HMR 热重载
    if (isDev && isDevServerNavigation(url)) return
    event.preventDefault()
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
  })

  // 拦截 window.open / target="_blank" 链接
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  if (isDev) mainWindow.webContents.openDevTools()
  void loadMainRenderer().catch((error) => {
    console.error('[启动] 主 Renderer 初始加载失败:', error)
    showRendererFailure(error instanceof Error ? error.message : String(error))
  })

  // macOS: 点击关闭按钮时隐藏窗口+应用，而不是退出
  // 同时隐藏应用（类似 Cmd+H），确保点击 Dock 图标时 macOS 能正确触发 activate 事件
  if (process.platform === 'darwin') {
    mainWindow.on('close', (event) => {
      if (!getIsQuitting()) {
        // 隐藏前先刷新挂起的窗口状态保存
        if (windowStateSaveTimer) {
          clearTimeout(windowStateSaveTimer)
          windowStateSaveTimer = null
        }
        saveMainWindowState()
        event.preventDefault()
        if (mainWindow && !mainWindow.isDestroyed()) {
          hideMacMainWindowAfterClose(mainWindow, app)
        }
      }
    })
  }

  // Windows: 点击关闭按钮时隐藏窗口到托盘，而不是退出
  if (process.platform === 'win32') {
    mainWindow.on('close', (event) => {
      if (!getIsQuitting() && getTray()) {
        // 隐藏前先刷新挂起的窗口状态保存
        if (windowStateSaveTimer) {
          clearTimeout(windowStateSaveTimer)
          windowStateSaveTimer = null
        }
        saveMainWindowState()
        event.preventDefault()
        mainWindow?.hide()
      }
    })
  }

  mainWindow.on('closed', () => {
    setStoredMainWindow(null)
    mainWindow = null
  })
}

function sendToMainWindow(channel: string, data?: unknown): void {
  showAndFocusMainWindow()

  const win = mainWindow
  if (!win || win.isDestroyed()) return

  const send = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data)
    }
  }

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', send)
  } else {
    send()
  }
}

app.whenReady().then(bootstrap).catch(handleBootstrapFailure)

/**
 * 启动主流程。所有非关键步骤用 safeRun / safeAwait 隔离，
 * 单点失败不应阻止窗口和托盘的创建（用户至少要能看到界面）。
 */
async function bootstrap(): Promise<void> {
  // 启动标记已由 initializePersonalMainLog 写入；仅记录目录名，避免用户路径进入日志。
  const configDirName = getConfigDirName()
  recordPersonalInfo('服务诊断', `event=config-dir name=${configDirName} mode=${configDirName === '.proma' ? '正式版本' : '开发模式'}`)

  // 初始化 Proma 版本号（供 User-Agent 等全局标识使用）
  setPromaVersion(app.getVersion())

  // 先显示不依赖 Renderer 的静态启动页；运行时检测耗时不会再变成用户可见的空白。
  createStartupSplashWindow()

  // 注册自定义协议 proma-file:// 用于内联预览本地文件。
  // 协议只接受主进程签发的 opaque token，不解析 renderer 提供的绝对路径。
  protocol.handle('proma-file', handlePromaFileRequest)

  // 初始化运行时环境。Node.js 仅由 npx / npm 型 MCP 在实际连接时使用，
  // 或由用户从设置手动检测；启动时不应将其作为 Agent 的前置要求。
  await safeAwait('initializeRuntime', () => initializeRuntime({ skipNodeDetection: true }))

  // 同步默认 Skills 模板到 ~/.proma/default-skills/
  safeRun('seedDefaultSkills', seedDefaultSkills)

  // 升级所有工作区中版本过旧的默认 Skills
  safeRun('upgradeDefaultSkillsInWorkspaces', upgradeDefaultSkillsInWorkspaces)

  // Create application menu
  const menu = createApplicationMenu()
  Menu.setApplicationMenu(menu)

  // Register IPC handlers. Full UI spike 必须在注册前同步捕获。
  const fullUiBridge = prepareWebRemoteFullUi(ipcMain, undefined, {
    getSessionMeta: getAgentSessionMeta,
    getSessionMoveWorkspaceIds: getAgentSessionMoveWorkspaceIds,
    getTerminalSessionId,
    getInteractionSessionId: (requestId) => permissionService.getPendingRequests().find((request) => request.requestId === requestId)?.sessionId
      ?? askUserService.getPendingRequests().find((request) => request.requestId === requestId)?.sessionId
      ?? exitPlanService.getPendingRequests().find((request) => request.requestId === requestId)?.sessionId,
    listWorkspaces: listAgentWorkspaces,
    getPathRoots: (args) => {
      const strings: string[] = []
      const walk = (value: unknown): void => {
        if (typeof value === 'string') strings.push(value)
        else if (Array.isArray(value)) value.forEach(walk)
        else if (value && typeof value === 'object') Object.values(value).forEach(walk)
      }
      walk(args)
      const sessionId = strings.find((value) => !!getAgentSessionMeta(value))
      const session = sessionId ? getAgentSessionMeta(sessionId) : undefined
      const workspaces = listAgentWorkspaces()
      const explicitWorkspaceId = strings.find((value) => workspaces.some((workspace) => workspace.id === value))
      const explicitWorkspaceSlug = strings.find((value) => workspaces.some((workspace) => workspace.slug === value))
      const workspace = (session?.workspaceId ? workspaces.find((item) => item.id === session.workspaceId) : undefined)
        ?? (explicitWorkspaceId ? workspaces.find((item) => item.id === explicitWorkspaceId) : undefined)
        ?? (explicitWorkspaceSlug ? workspaces.find((item) => item.slug === explicitWorkspaceSlug) : undefined)
      if (!workspace) return []
      const roots: Array<{ path: string; exact?: boolean }> = []
      const add = (path: string | undefined, exact = false): void => { if (path && !roots.some((root) => root.path === path && root.exact === exact)) roots.push({ path, exact }) }
      add(workspace.projectRootPath ?? join(getConfigDir(), 'agent-workspaces', workspace.slug, 'workspace-files'))
      add(getProjectFilesPath(workspace.slug))
      getWorkspaceAttachedDirectories(workspace.slug).forEach((path) => add(path))
      getWorkspaceAttachedFiles(workspace.slug).forEach((path) => add(path, true))
      if (sessionId) {
        add(join(getConfigDir(), 'agent-workspaces', workspace.slug, sessionId))
        session?.attachedDirectories?.forEach((path) => add(path))
        session?.attachedFiles?.forEach((path) => add(path, true))
        add(session?.activeWorktree?.path)
      }
      return roots
    },
  }, { packaged: app.isPackaged })
  registerIpcHandlers()
  // 首次读取会话索引后清理不再使用的空草稿；清理器仅通过会话管理器删除。
  safeRun('cleanupUnusedDraftSessions', cleanupUnusedDraftSessions)
  registerWebRemoteAdminIpc()
  // Web Remote only reads its own configuration/auth data and does not need Keychain secrets.
  // Start it before dock/settings and Bridge initialization, either of which may trigger a Keychain prompt.
  await safeAwait('startWebRemoteIfEnabled', startWebRemoteIfEnabled)

  // 调度器启动只建定时器并读取 automations.json，不解密渠道密钥；到期任务如需密钥会自然等待钥匙串。
  // 与 Web Remote 一样，必须放在 dock/settings 和 Bridge 初始化等可能触发钥匙串弹窗的步骤之前。
  safeRun('startScheduler', startScheduler)
  safeRun('startPersonalHealthCheck', startPersonalHealthCheck)
  safeRun('startPersonalT3Watch', startPersonalT3Watch)
  void ensurePersonalT3StopConnection().catch(() => console.warn('[T3 停止同步] 初始化连接失败，保留既有配置')).then(() => startPersonalT3AuthRenewal())

  if (fullUiBridge) {
    const counts = fullUiBridge.getRegistrationCounts()
    console.log(`[Web Remote] full-ui 已登记 invoke=${counts.invoke} event=${counts.event}`)
    fullUiBridge.reportCoverage()
  }

  // 收敛上次退出时遗留的运行中委派子会话（内存态丢失，无法续跑）
  safeRun('markRunningDelegationsAsInterrupted', markRunningDelegationsAsInterrupted)

  // Set dock icon on macOS
  // 确保 Dock 图标可见（dev 模式下通过 spawn 启动时可能不会自动显示）
  // 如果用户有保存的图标偏好则使用，否则用默认图标
  if (process.platform === 'darwin' && app.dock) {
    await app.dock.show()
    const { resolveAppIconPath } = require('./ipc')
    const settings = getSettings()
    const variantId = settings.appIconVariant
    const dockIconPath = resolveAppIconPath(variantId ?? 'default')
    if (dockIconPath && existsSync(dockIconPath)) {
      app.dock.setIcon(dockIconPath)
    }
  }

  // Create main window (will be shown when ready)
  createWindow()

  // Create system tray icon
  const hoverWin = process.platform === 'win32' ? getAgentStatusHoverWindow() : null
  if (hoverWin) safeRun('ensureHoverWindow', () => hoverWin.ensureCreated())

  createTray({
    showMainWindow: showAndFocusMainWindow,
    openAgentSession: (sessionId, title) => {
      sendToMainWindow(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, { sessionId, title })
    },
    createChatSession: () => {
      sendToMainWindow(TRAY_IPC_CHANNELS.CREATE_SESSION, { mode: 'chat' })
    },
    createAgentSession: () => {
      sendToMainWindow(TRAY_IPC_CHANNELS.CREATE_SESSION, { mode: 'agent' })
    },
    onTrayMouseEnter: hoverWin ? (bounds) => hoverWin.onTrayMouseEnter(bounds) : undefined,
    onTrayMouseMove: hoverWin ? (bounds) => hoverWin.onTrayMouseMove(bounds) : undefined,
    onTrayMouseLeave: hoverWin ? () => hoverWin.onTrayMouseLeave() : undefined,
  })

  // Windows: 将 Agent Island surface 的 pill 状态接入托盘图标 + tooltip + 通知
  if (process.platform === 'win32') {
    const surface = getWindowsAgentIslandSurface()
    surface.onTrayFlash = (flashing) => setTrayFlash(flashing)

    const notificationDeps: SurfaceDeps = {
      sendPlaySound: (type) => {
        const win = getMainWindow()
        if (win) win.webContents.send(WINDOWS_AGENT_ISLAND_IPC_CHANNELS.PLAY_SOUND, { type })
      },
      soundEnabled: () => getSettings().notificationSoundEnabled ?? true,
    }
    surface.onNotification = (transition) => processNotification(transition, notificationDeps)

    if (hoverWin) {
      surface.onHoverWindowUpdate = (snapshot) => hoverWin.updateSnapshot(snapshot)
    }
  }

  // 启动工作区文件监听（Agent MCP/Skills + 文件浏览器自动刷新）
  if (mainWindow) {
    safeRun('startWorkspaceWatcher', () => startWorkspaceWatcher(mainWindow!))
  }

  // 启动 Chat 工具配置文件监听（Agent 创建工具后自动通知渲染进程）
  safeRun('startChatToolsWatcher', startChatToolsWatcher)

  // 自动更新仅在生产环境启用，并由主进程统一检测 Agent 是否空闲。
  if (app.isPackaged && mainWindow) {
    configureUpdater(mainWindow, { hasActiveAgents: hasActiveAgentSessions })
    safeRun('initAutoUpdater', () => initAutoUpdater(mainWindow!))
  }

  // 预创建快速任务窗口（隐藏状态，首次唤起秒开）
  safeRun('createQuickTaskWindow', createQuickTaskWindow)
  if (getSettings().voiceDictation?.enabled === true) {
    safeRun('createVoiceDictationWindow', createVoiceDictationWindow)
  }

  // 个人版停用 Agent Island：不初始化状态机，也不启动 macOS 原生 helper；保留源码、IPC 和旧设置以兼容数据。

  // 飞书实时同步开启时，默认阻止系统自动休眠，保证远程群内继续可用。
  safeRun('syncFeishuSyncSleepBlocker', () => syncFeishuSyncSleepBlocker(getSettings()))

  // 注册全局快捷键
  safeRun('registerGlobalShortcut:quick-task', () =>
    registerGlobalShortcut('quick-task', toggleQuickTaskWindow),
  )
  safeRun('registerGlobalShortcut:show-main-window', () =>
    registerGlobalShortcut('show-main-window', showAndFocusMainWindow),
  )
  safeRun('registerGlobalShortcut:voice-dictation', () =>
    registerGlobalShortcut('voice-dictation', () => {
      toggleVoiceDictationWindow({ targetIsProma: mainWindow?.isFocused() === true })
    }),
  )

  // 启动所有已注册的 Bridge（飞书/钉钉/微信等）
  await safeAwait('startAllBridges', () => startAllBridges())
  safeRun('startBridgeSelfHealing', startBridgeSelfHealing)

  // 启动计划提醒与原生同步协调器。
  safeRun('startPlanningReminderScheduler', startPlanningReminderScheduler)
  safeRun('startPlanningNativeSyncCoordinator', startPlanningNativeSyncCoordinator)

  app.on('activate', () => {
    if (shouldSuppressVoiceDictationActivate()) {
      return
    }

    // 直接检查 mainWindow 引用，避免 getAllWindows() 包含 DevTools 等其他窗口导致误判
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
    } else {
      // 窗口已存在但可能被隐藏（macOS 关闭按钮 = hide），重新显示
      showAndFocusMainWindow()
    }
  })
}

/** 同步启动钩子隔离：单点失败仅记录日志，不阻断启动链。 */
function safeRun(name: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/** 异步启动钩子隔离：同 safeRun，但适用于返回 Promise 的钩子。 */
async function safeAwait(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/**
 * whenReady 顶层兜底：理论上 bootstrap 内的 safeRun/safeAwait 已经把所有可预期
 * 异常隔离掉了，能走到这里说明出了 bootstrap 本身控制流的意外（极端情况），
 * 此时仍尝试创建一个降级窗口，让用户至少能看到界面、复制日志、提交反馈。
 */
function handleBootstrapFailure(err: unknown): void {
  console.error('[启动] bootstrap 致命错误，进入降级模式:', err)
  recordPersonalMainFatal(err)

  try {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
    dialog.showErrorBox(
      'Proma 启动遇到错误',
      `部分功能可能不可用：\n\n${message}\n\n` +
        `日志位置：${app.getPath('logs')}\n\n` +
        `常见原因与排查：\n` +
        `1. 旧版 Proma 进程未退出（终端运行 killall Proma 后重试）\n` +
        `2. ~/.proma/ 配置损坏（重命名 ~/.proma 后重启）\n` +
        `3. 系统 Keychain 无法解密保存的凭证（删除 ~/.proma/feishu.json 等后重新登录）\n\n` +
        `如需协助请到 GitHub Issues 反馈。`,
    )
  } catch {
    /* dialog 也失败，无能为力 */
  }

  try {
    registerIpcHandlers()
    registerWebRemoteAdminIpc()
    createWindow()
  } catch (fallbackErr) {
    console.error('[启动] 降级窗口创建也失败:', fallbackErr)
  }
}

app.on('window-all-closed', () => {
  // 非 macOS：关闭所有窗口时退出应用
  // macOS：保持应用运行（可通过 tray 或 Dock 重新打开）
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('child-process-gone', (_event, details) => {
  recordPersonalInfo('服务诊断', `event=child-process-gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`)
})

let cancelPersonalQuitWatchdog: (() => void) | undefined
app.on('before-quit', () => {
  const startedAt = Date.now()
  recordPersonalInfo('服务诊断', 'event=before-quit stage=start')
  // 标记正在退出，让 close 事件不再阻止关闭
  setQuitting()
  cleanupSimulatorPreviewOnQuit()

  // 中止所有活跃的 Agent 和 Chat 子进程
  stopAllAgents()
  try { flushAgentSessionsIndex() } catch (error) { console.error('[退出] 刷新会话索引失败:', error) }
  void stopAllTerminals()
  stopAllGenerations()
  // 清理更新器定时器
  cleanupUpdater()
  // 停止工作区文件监听
  stopWorkspaceWatcher()
  // 停止 Chat 工具配置文件监听
  stopChatToolsWatcher()
  // 停止所有 Bridge
  stopBridgeSelfHealing()
  stopAllBridges()
  // 停止定时任务调度器
  stopScheduler()
  stopPersonalHealthCheck()
  stopPersonalT3AuthRenewal()
  stopPersonalT3Watch()
  stopPlanningReminderScheduler()
  stopPlanningNativeSyncCoordinator()
  // 释放飞书同步防休眠
  stopFeishuSyncSleepBlocker()
  // 注销全局快捷键
  unregisterAllGlobalShortcuts()
  // 销毁辅助窗口
  destroyQuickTaskWindow()
  destroyVoiceDictationWindow()
  destroyAgentStatusHoverWindow()
  // 销毁原生 macOS 灵动岛服务（其他平台从未创建 surface）
  disposeMacAgentIslandNativeHost()
  disposeAgentIslandService()
  // 关闭 Pi MCP 桥接连接（释放 stdio 子进程）
  disposePiMcpConnections().catch(() => {})
  void disposePersonalCodexComputerUseGracefully()
  // 停止个人版实验远程网页服务
  void stopWebRemote()
  // Clean up system tray before quitting
  destroyTray()
  recordPersonalInfo('服务诊断', `event=before-quit stage=cleanup-complete durationMs=${Date.now() - startedAt}`)
  cancelPersonalQuitWatchdog = startPersonalQuitWatchdog({
    exit: (code) => app.exit(code),
    log: (message) => recordPersonalInfo('服务诊断', message),
    getWindowSummary: () => {
      const windows = BrowserWindow.getAllWindows()
      const types = [...new Set(windows.map((win) => win.webContents.getType()))].sort()
      return `count=${windows.length} types=${types.join(',') || 'none'}`
    },
  })
})

let personalComputerUseQuitCleaned = false
app.on('will-quit', (event) => {
  if (!personalComputerUseQuitCleaned && hasActivePersonalCodexComputerUseTurn()) {
    personalComputerUseQuitCleaned = true
    event.preventDefault()
    void Promise.race([
      disposePersonalCodexComputerUseGracefully(),
      new Promise<void>((resolve) => setTimeout(resolve, 2_500)),
    ]).finally(() => {
      disposePersonalCodexComputerUse()
      app.quit()
    })
    return
  }
  disposePersonalCodexComputerUse()
  try { flushAgentSessionsIndex() } catch (error) { console.error('[退出] will-quit 刷新会话索引失败:', error) }
  cancelPersonalQuitWatchdog?.()
  cancelPersonalQuitWatchdog = undefined
  const startedAt = Date.now()
  recordPersonalInfo('服务诊断', 'event=will-quit stage=start')
  recordPersonalInfo('服务诊断', `event=will-quit stage=complete durationMs=${Date.now() - startedAt}`)
})
