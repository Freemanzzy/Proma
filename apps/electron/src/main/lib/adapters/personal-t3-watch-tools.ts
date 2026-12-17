import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { T3_WATCH_DESCRIPTION } from '../personal-t3-watch'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')
export function buildPersonalT3WatchTools(sdk: PiSdk, actions: {
  enabled: () => boolean
  action: (input: { action: string; threadIds?: unknown; note?: unknown }) => Promise<unknown>
}): ToolDefinition[] {
  if (!actions.enabled()) return []
  return [sdk.defineTool({
    name: 't3_watch', label: '登记 T3 自动回报', description: T3_WATCH_DESCRIPTION,
    parameters: Type.Object({
      action: Type.Union([Type.Literal('add'), Type.Literal('list'), Type.Literal('cancel')]),
      threadIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 160, pattern: '^[A-Za-z0-9][A-Za-z0-9:_-]*$' }), { minItems: 1, maxItems: 10 })),
      note: Type.Optional(Type.String({ maxLength: 200 })),
    }),
    async execute(_id, params) {
      if (!actions.enabled()) throw new Error('当前会话不支持 T3 监视。')
      const result = await actions.action(params as { action: string; threadIds?: unknown; note?: unknown })
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: undefined }
    },
  })]
}
