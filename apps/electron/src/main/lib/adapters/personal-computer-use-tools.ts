import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PersonalComputerUseSettings } from '../../../types/personal-computer-use'
import { readPersonalComputerUseSettings } from '../personal-computer-use-settings'
import { resolveCodexComputerUseRuntime, runPersonalCodexComputerUse } from '../personal-computer-use-service'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')
interface ComputerUseContext {
  sessionId: string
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
    description: '在 macOS 上通过 Codex Computer Use（cua_repl 桌面面）查看与操控原生桌面应用 UI：截屏、无障碍树、点击、输入、滚动、快捷键。网页操作优先用 EgoBrowser。首次调用执行 await cua.listApps() 或 await cua.getApp("应用名") 获取 API 文档和初始界面状态；reset: true 可重置 JS 会话状态。',
    promptSnippet: '原生桌面应用 UI 使用 CodexComputerUse；仅开放桌面面，首次调用先获取 cua API 文档。',
    parameters: Type.Object({
      code: Type.Optional(Type.String({ description: '在 cua_repl 中执行的 JavaScript；不重置时必填。' })),
      title: Type.Optional(Type.String({ maxLength: 120, description: '简短操作标题。' })),
      reset: Type.Optional(Type.Boolean({ description: '重置 JS 会话状态；可同时提供 code。' })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1_000, maximum: 600_000, default: 120_000 })),
    }),
    async execute(_id, params, signal) {
      if (!dependencies.readSettings().codexComputerUseEnabled) throw new Error('Codex Computer Use 已关闭。')
      return dependencies.run(ctx.sessionId, { ...params, signal })
    },
  })]
}

export const PERSONAL_CODEX_COMPUTER_USE_PROMPT = `## Codex Computer Use（桌面应用）

- 需要查看或操作 macOS 原生桌面应用 UI（如微信、飞书桌面端、Finder、系统设置等无直接 CLI/API 的软件）时使用 \`CodexComputerUse\`；网页操作优先使用 \`EgoBrowser\`，文件与命令行操作优先使用内置文件与 Bash 工具。
- 该工具仅开放桌面应用面，不含浏览器面；首次调用执行 \`await cua.listApps()\` 或 \`await cua.getApp("应用名")\` 获取 \`cua\` API 文档与初始界面状态。涉及发送消息、删除、支付或修改系统安全设置等外部/不可逆操作前，必须先征得用户确认。`
export function getPersonalCodexComputerUsePrompt(enabled: boolean): string | undefined {
  return enabled === true ? PERSONAL_CODEX_COMPUTER_USE_PROMPT : undefined
}
