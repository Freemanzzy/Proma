import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PersonalComputerUseSettings } from '../../../types/personal-computer-use'
import { readPersonalComputerUseSettings } from '../personal-computer-use-settings'
import { resolveCodexComputerUseRuntime, runPersonalCodexComputerUse } from '../personal-computer-use-service'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')
interface ComputerUseContext {
  sessionId: string
  workspaceSlug?: string
  confined?: boolean
  triggeredBy?: string
  settings?: PersonalComputerUseSettings
  runtime?: { available: boolean }
}
export function isPersonalCodexComputerUseAllowed(ctx: Omit<ComputerUseContext, 'sessionId'>): boolean {
  return !ctx.confined && (ctx.triggeredBy === undefined || ctx.triggeredBy === 'user' || ctx.triggeredBy === 'delegation')
    && ctx.settings?.codexComputerUseEnabled === true && ctx.runtime?.available === true
}
export function buildPersonalCodexComputerUseTools(sdk: PiSdk, ctx: ComputerUseContext, dependencies = {
  readSettings: readPersonalComputerUseSettings,
  resolveRuntime: resolveCodexComputerUseRuntime,
  run: runPersonalCodexComputerUse,
}): ToolDefinition[] {
  // 先拒绝受限来源，再读取全局设置与本机组件状态。
  if (ctx.confined || ![undefined, 'user', 'delegation'].includes(ctx.triggeredBy)) return []
  if (!isPersonalCodexComputerUseAllowed({ ...ctx, settings: ctx.settings ?? dependencies.readSettings(), runtime: ctx.runtime ?? dependencies.resolveRuntime() })) return []
  return [sdk.defineTool({
    name: 'CodexComputerUse',
    label: '操控桌面应用',
    description: '通过 macOS 桌面应用面查看与操控原生应用及独立浏览器窗口：微信、飞书桌面端、Finder、系统设置、紫鸟客户端 com.ziniao.fzzixun、紫鸟浏览器 org.ZiXun.ziniaobrowser、Chrome 等。普通公开或登录态网页优先用 EgoBrowser；紫鸟等指纹/多开浏览器或桌面应用窗口直接使用 cua.getApp(...)，不含 Codex 内置 cua.getBrowser() 接口。首次调用先执行 await cua.listApps() 或 await cua.getApp("应用名") 获取 API 文档与初始界面状态；视觉确认或向用户反馈画面时调用 app.getScreenshot() 或 app.getAXStateAndScreenshot()。reset: true 可重置 JS 会话状态。',
    promptSnippet: 'macOS 原生应用与紫鸟客户端 com.ziniao.fzzixun、紫鸟浏览器 org.ZiXun.ziniaobrowser、Chrome 等独立浏览器窗口使用 CodexComputerUse 的 cua.getApp(...)；普通公开/登录态网页优先 EgoBrowser。不含 cua.getBrowser()；首次获取 cua API 文档，视觉确认或反馈画面调用 app.getScreenshot() / app.getAXStateAndScreenshot()。',
    parameters: Type.Object({
      code: Type.Optional(Type.String({ description: '在 cua_repl 中执行的 JavaScript；不重置时必填。' })),
      title: Type.Optional(Type.String({ maxLength: 120, description: '简短操作标题。' })),
      reset: Type.Optional(Type.Boolean({ description: '重置 JS 会话状态；可同时提供 code。' })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1_000, maximum: 600_000, default: 120_000 })),
    }),
    async execute(_id, params, signal) {
      if (!dependencies.readSettings().codexComputerUseEnabled) throw new Error('Codex Computer Use 已关闭。')
      return dependencies.run(ctx.sessionId, { ...params, signal, ...(ctx.workspaceSlug ? { workspaceSlug: ctx.workspaceSlug } : {}) })
    },
  })]
}

export const PERSONAL_CODEX_COMPUTER_USE_PROMPT = `## Codex Computer Use（桌面应用与独立浏览器窗口）

- 通过 macOS 桌面应用面查看或操作原生桌面应用与独立浏览器窗口，包括微信、飞书桌面端、Finder、系统设置，以及紫鸟客户端 \`com.ziniao.fzzixun\`、紫鸟浏览器 \`org.ZiXun.ziniaobrowser\`、Chrome 等桌面浏览器本体窗口。
- 普通公开/登录态网页优先使用 \`EgoBrowser\`；操作紫鸟等指纹/多开浏览器或桌面应用窗口时，直接使用 \`CodexComputerUse\` 的 \`cua.getApp(...)\`。此工具不含 Codex 内置 \`cua.getBrowser()\` 接口；文件与命令行操作优先使用内置文件与 Bash 工具。
- 首次调用执行 \`await cua.listApps()\` 或 \`await cua.getApp("应用名")\` 获取 \`cua\` API 文档与初始界面状态。需要视觉确认界面或向用户反馈操作画面时，调用 \`app.getScreenshot()\` 或 \`app.getAXStateAndScreenshot()\`。
- 涉及发送消息、删除、支付或修改系统安全设置等外部/不可逆操作前，必须先征得用户确认。`
export function getPersonalCodexComputerUsePrompt(enabled: boolean): string | undefined {
  return enabled === true ? PERSONAL_CODEX_COMPUTER_USE_PROMPT : undefined
}
