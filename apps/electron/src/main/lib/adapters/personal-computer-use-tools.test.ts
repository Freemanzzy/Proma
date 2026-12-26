import { expect, test } from 'bun:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { buildPersonalCodexComputerUseTools, getPersonalCodexComputerUsePrompt, isPersonalCodexComputerUseAllowed, PERSONAL_CODEX_COMPUTER_USE_PROMPT } from './personal-computer-use-tools'
import type { ComputerUseRunParams, ComputerUseRuntimeResult } from '../personal-computer-use-service'

const sdk = { defineTool: (definition: ToolDefinition) => definition } as unknown as typeof import('@earendil-works/pi-coding-agent')
function dependencies() {
  let enabled = true
  const calls: Array<{ sessionId: string; params: ComputerUseRunParams }> = []
  return {
    setEnabled: (next: boolean) => { enabled = next },
    calls,
    readSettings: () => ({ codexComputerUseEnabled: enabled }),
    resolveRuntime: (): ComputerUseRuntimeResult => ({ available: false, reason: 'fixture unavailable' }),
    run: async (sessionId: string, params: ComputerUseRunParams) => {
      calls.push({ sessionId, params })
      return { content: [{ type: 'text' as const, text: 'ok' }], details: {} }
    },
  }
}
for (const triggeredBy of [undefined, 'user', 'delegation']) {
  test(`Given allowed source ${triggeredBy} When enabled and available Then exactly one native desktop tool is exposed`, () => {
    const ctx = { sessionId: 'one', triggeredBy, settings: { codexComputerUseEnabled: true }, runtime: { available: true } }
    expect(isPersonalCodexComputerUseAllowed(ctx)).toBe(true)
    const tools = buildPersonalCodexComputerUseTools(sdk, ctx, dependencies())
    expect(tools.map(tool => tool.name)).toEqual(['CodexComputerUse'])
    expect(tools[0]!.label).toBe('操控桌面应用')
    expect(tools[0]!.parameters).toMatchObject({ type: 'object' })
    expect(tools[0]!.parameters).not.toHaveProperty('oneOf')
    expect(tools[0]!.parameters).not.toHaveProperty('anyOf')
  })
}
for (const overrides of [
  { triggeredBy: 'automation' }, { triggeredBy: 'external' }, { triggeredBy: 'future-source' },
  { confined: true }, { settings: { codexComputerUseEnabled: false } }, { runtime: { available: false } },
]) {
  test(`Given denied scope ${JSON.stringify(overrides)} When tools are built Then no desktop tool is exposed`, () => {
    const ctx = { sessionId: 'one', settings: { codexComputerUseEnabled: true }, runtime: { available: true }, ...overrides }
    expect(isPersonalCodexComputerUseAllowed(ctx)).toBe(false)
    expect(buildPersonalCodexComputerUseTools(sdk, ctx, dependencies())).toEqual([])
  })
}
test('Given a restricted source When built Then no global settings or runtime are probed', () => {
  const deps = dependencies()
  deps.readSettings = () => { throw new Error('must not read') }
  deps.resolveRuntime = () => { throw new Error('must not probe') }
  expect(buildPersonalCodexComputerUseTools(sdk, { sessionId: 'one', triggeredBy: 'external' }, deps)).toEqual([])
})
test('Given enabled tool When preference changes after construction Then runtime execution is immediately rejected', async () => {
  const deps = dependencies()
  const [tool] = buildPersonalCodexComputerUseTools(sdk, { sessionId: 'one', settings: { codexComputerUseEnabled: true }, runtime: { available: true } }, deps)
  const controller = new AbortController()
  await tool!.execute('call-1', { code: 'await cua.listApps()' }, controller.signal, undefined, {} as never)
  expect(deps.calls).toEqual([{ sessionId: 'one', params: { code: 'await cua.listApps()', signal: controller.signal } }])
  deps.setEnabled(false)
  await expect(tool!.execute('call-2', { code: 'await cua.listApps()' }, controller.signal, undefined, {} as never)).rejects.toThrow('已关闭')
  expect(deps.calls).toHaveLength(1)
})
test('Given prompt cache boundary When capability is enabled Then guidance is byte-stable and otherwise absent', () => {
  const expected = "## Codex Computer Use（桌面应用与独立浏览器窗口）\n\n- 通过 macOS 桌面应用面查看或操作原生桌面应用与独立浏览器窗口，包括微信、飞书桌面端、Finder、系统设置，以及紫鸟客户端 `com.ziniao.fzzixun`、紫鸟浏览器 `org.ZiXun.ziniaobrowser`、Chrome 等桌面浏览器本体窗口。\n- 普通公开/登录态网页优先使用 `EgoBrowser`；操作紫鸟等指纹/多开浏览器或桌面应用窗口时，直接使用 `CodexComputerUse` 的 `cua.getApp(...)`。此工具不含 Codex 内置 `cua.getBrowser()` 接口；文件与命令行操作优先使用内置文件与 Bash 工具。\n- 首次调用执行 `await cua.listApps()` 或 `await cua.getApp(\"应用名\")` 获取 `cua` API 文档与初始界面状态。需要视觉确认界面或向用户反馈操作画面时，调用 `app.getScreenshot()` 或 `app.getAXStateAndScreenshot()`。\n- 涉及发送消息、删除、支付或修改系统安全设置等外部/不可逆操作前，必须先征得用户确认。"
  expect(PERSONAL_CODEX_COMPUTER_USE_PROMPT).toBe(expected)
  expect(getPersonalCodexComputerUsePrompt(true)).toBe(expected)
  expect(getPersonalCodexComputerUsePrompt(true)).toBe(getPersonalCodexComputerUsePrompt(true))
  expect(getPersonalCodexComputerUsePrompt(false)).toBeUndefined()
})


test('Given 工作区上下文 When 执行工具 Then workspaceSlug 与 signal 一并透传', async () => {
  const deps = dependencies()
  const [tool] = buildPersonalCodexComputerUseTools(sdk, { sessionId: 'one', workspaceSlug: 'fixture', settings: { codexComputerUseEnabled: true }, runtime: { available: true } }, deps)
  const signal = new AbortController().signal
  await tool!.execute('call', { code: 'await cua.listApps()' }, signal, undefined, {} as never)
  expect(deps.calls).toEqual([{ sessionId: 'one', params: { code: 'await cua.listApps()', workspaceSlug: 'fixture', signal } }])
})

test('Given 不同会话与工作区 When 暴露工具 Then 静态描述不变且包含独立浏览器与截图指引', () => {
  const tools = ['alpha', 'beta'].map(value => buildPersonalCodexComputerUseTools(sdk, { sessionId: value, workspaceSlug: value, settings: { codexComputerUseEnabled: true }, runtime: { available: true } }, dependencies())[0]!)
  expect(tools[0]!.description).toBe(tools[1]!.description)
  expect(tools[0]!.promptSnippet).toBe(tools[1]!.promptSnippet)
  for (const text of [tools[0]!.description, tools[0]!.promptSnippet!, PERSONAL_CODEX_COMPUTER_USE_PROMPT]) {
    for (const expected of ['com.ziniao.fzzixun', 'org.ZiXun.ziniaobrowser', 'Chrome', 'EgoBrowser', 'cua.getApp(', 'cua.getBrowser()', 'app.getScreenshot()', 'app.getAXStateAndScreenshot()']) expect(text).toContain(expected)
    expect(text).not.toContain('alpha')
    expect(text).not.toContain('beta')
    expect(text).not.toContain('不含浏览器面')
  }
})
