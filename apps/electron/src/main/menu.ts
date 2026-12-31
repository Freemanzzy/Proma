import { Menu, shell, BrowserWindow } from 'electron'
import { toggleQuickTaskWindow } from './lib/quick-task-window'

export function createApplicationMenu(): Menu {
  const isMac = process.platform === 'darwin'

  /**
   * 重新加载当前窗口。
   *
   * 不使用 Electron 的 `reload` / `forceReload` role：这些 role 会自动注册
   * CmdOrCtrl+R、F5 等系统快捷键。刷新只能从原生“视图”菜单显式触发。
   */
  const reloadFocusedWindow = (ignoreCache = false): void => {
    const win = BrowserWindow.getFocusedWindow()
    if (!win || win.isDestroyed()) return

    if (ignoreCache) {
      win.webContents.reloadIgnoringCache()
    } else {
      win.webContents.reload()
    }
  }

  // 仅菜单点击触发，不使用附带默认加速键的缩放 role。
  const adjustZoom = (step: number): void => {
    const win = BrowserWindow.getFocusedWindow()
    if (!win || win.isDestroyed()) return
    const contents = win.webContents
    contents.setZoomLevel(step === 0 ? 0 : Math.max(-7, Math.min(9, contents.getZoomLevel() + step * 0.5)))
  }

  const template: Electron.MenuItemConstructorOptions[] = [
    // 应用菜单 (仅 macOS)
    ...(isMac
      ? [
          {
            label: 'Proma',
            submenu: [
              { role: 'about' as const, label: '关于 Proma' },
              { type: 'separator' as const },
              { role: 'services' as const, label: '服务' },
              { type: 'separator' as const },
              { role: 'hide' as const, label: '隐藏 Proma' },
              { role: 'hideOthers' as const, label: '隐藏其他' },
              { role: 'unhide' as const, label: '显示全部' },
              { type: 'separator' as const },
              { role: 'quit' as const, label: '退出 Proma' },
            ],
          },
        ]
      : []),

    // 文件菜单
    {
      label: '文件',
      submenu: [
        { label: '快速任务', click: () => toggleQuickTaskWindow() },
        {
          label: '关闭标签页',
          click: () => {
            const win = BrowserWindow.getFocusedWindow()
            if (!win) return

            let windowType: string | null = null
            try {
              windowType = new URL(win.webContents.getURL()).searchParams.get('window')
            } catch {
              // 窗口尚未加载页面时沿用主窗口的安全默认行为。
            }
            if (windowType === 'workspace-memory') {
              win.close()
              return
            }

            win.webContents.send('menu:close-tab')
          },
        },
        ...(isMac ? [] : [{ type: 'separator' as const }, { role: 'quit' as const, label: '退出' }]),
      ],
    },

    // 编辑菜单
    {
      label: '编辑',
      submenu: [
        { role: 'undo' as const, label: '撤销' },
        { role: 'redo' as const, label: '重做' },
        { type: 'separator' as const },
        { role: 'cut' as const, label: '剪切' },
        { role: 'copy' as const, label: '复制' },
        { role: 'paste' as const, label: '粘贴' },
        ...(isMac
          ? [
              { role: 'pasteAndMatchStyle' as const, label: '粘贴并匹配样式' },
              { role: 'delete' as const, label: '删除' },
              { role: 'selectAll' as const, label: '全选' },
            ]
          : [{ role: 'delete' as const, label: '删除' }, { type: 'separator' as const }, { role: 'selectAll' as const, label: '全选' }]),
      ],
    },

    // 视图菜单
    {
      label: '视图',
      submenu: [
        {
          label: '重新加载',
          click: () => reloadFocusedWindow(),
        },
        {
          label: '强制重新加载',
          click: () => reloadFocusedWindow(true),
        },
        { role: 'toggleDevTools' as const, label: '切换开发者工具' },
        { type: 'separator' as const },
        { label: '重置缩放', click: () => adjustZoom(0) },
        { label: '放大', click: () => adjustZoom(1) },
        { label: '缩小', click: () => adjustZoom(-1) },
        { type: 'separator' as const },
        { role: 'togglefullscreen' as const, label: '切换全屏' },
      ],
    },

    // 窗口菜单
    {
      label: '窗口',
      submenu: [
        { role: 'minimize' as const, label: '最小化' },
        { role: 'zoom' as const, label: '缩放' },
        ...(isMac
          ? [
              { type: 'separator' as const },
              { role: 'front' as const, label: '前置全部窗口' },
              { type: 'separator' as const },
              { role: 'window' as const, label: '窗口' },
            ]
          : [{ role: 'close' as const, label: '关闭' }]),
      ],
    },

    // 帮助菜单
    {
      label: '帮助',
      role: 'help' as const,
      submenu: [
        {
          label: '了解更多',
          click: async () => {
            await shell.openExternal('https://github.com/yourusername/proma')
          },
        },
      ],
    },
  ]

  return Menu.buildFromTemplate(template)
}
