import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { QUICK_TASK_IPC_CHANNELS } from '../types/settings'

const source = (path: string): string => readFileSync(join(import.meta.dir, '..', path), 'utf8')

test('桌面启动不注册全局键或预建快速任务窗口，菜单仍提供鼠标入口', () => {
  const startup = source('main/index.ts')
  expect(startup).not.toMatch(/globalShortcut|createQuickTaskWindow|toggleQuickTaskWindow/i)
  expect(startup).toContain('installVoiceDictationMediaPermissions')
  const menu = source('main/menu.ts')
  expect(menu).toContain("label: '快速任务', click: () => toggleQuickTaskWindow()")
  expect(menu).not.toMatch(/accelerator:|role: '(zoomIn|zoomOut|resetZoom)'/)
  for (const role of ['copy', 'cut', 'paste', 'undo', 'redo', 'selectAll']) {
    expect(menu).toContain(`role: '${role}'`)
  }
  expect(Object.values(QUICK_TASK_IPC_CHANNELS).filter((channel) => channel.includes('shortcut'))).toEqual([])
})

test('删除快捷键后保留主窗口事件、发送方式和鼠标查找入口', () => {
  const entry = source('renderer/main.tsx')
  expect(entry).toContain('<DesktopEvents />')
  expect(entry).not.toMatch(/ShortcutRegistry|GlobalShortcuts|TabSwitcher/)
  const events = source('renderer/components/DesktopEvents.tsx')
  for (const handler of ['onMenuCloseTab', 'onQuickTaskOpenSession', 'onVoiceDictationInsertText', 'onTrayOpenAgentSession', 'onTrayCreateSession']) {
    expect(events).toContain(`window.electronAPI.${handler}(`)
  }
  expect(events).toContain('settings.sendWithCmdEnter ?? false')
  expect(source('renderer/components/settings/GeneralSettings.tsx')).toContain('updateSettings({ sendWithCmdEnter: checked })')
  expect(source('renderer/components/diff/DiffTabContent.tsx')).toContain('onClick={() => setFindOpen(!findOpen)}')
})
