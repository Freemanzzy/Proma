import { expect, test } from 'bun:test'
import { Monitor } from 'lucide-react'
import { getInputSummary, getToolDisplayName, getToolIcon } from './tool-utils'

test('Given CodexComputerUse When 展示工具 Then 使用桌面图标与中文名', () => {
  expect(getToolIcon('CodexComputerUse')).toBe(Monitor)
  expect(getToolDisplayName('CodexComputerUse')).toBe('操控桌面应用')
})
test('Given 调用标题与代码 When 提取摘要 Then 标题优先，代码只取首行且限 80 字', () => {
  expect(getInputSummary('CodexComputerUse', { title: '查看紫鸟窗口', code: 'long code' })).toBe('查看紫鸟窗口')
  expect(getInputSummary('CodexComputerUse', { title: ' ', code: ' await cua.listApps()\nnext' })).toBe('await cua.listApps()')
  expect(getInputSummary('CodexComputerUse', { code: 'x'.repeat(100) })).toBe('x'.repeat(80))
  expect(getInputSummary('CodexComputerUse', {})).toBeNull()
})
