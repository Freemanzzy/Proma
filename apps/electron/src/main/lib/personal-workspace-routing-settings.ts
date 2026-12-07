/** Confirmed routing creation only: preserve all other personal settings and write atomically. */
import { readFileSync } from 'node:fs'
import { writeTextFileAtomic } from './safe-file'
import { normalizeWorkspaceMoveRequest } from './personal-workspace-routing'

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
export function saveRoutingWorkspaceDescription(path: string, slug: string, description: string): void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(slug)) throw new Error('新工作区 slug 无效，未写入个人设置。')
  const normalized = normalizeWorkspaceMoveRequest({ newWorkspace: { name: '项目', description }, reason: '用户确认创建' }).newWorkspace!
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!object(raw) || !object(raw.workspaceRouting) || raw.workspaceRouting.enabled !== true) throw new Error('跨工作区路由设置已关闭或损坏，未写入描述。')
  const routing = raw.workspaceRouting
  if (routing.workspaces !== undefined && !object(routing.workspaces)) throw new Error('路由工作区设置格式无效，未覆盖原文件。')
  const workspaces = (routing.workspaces ?? {}) as Record<string, unknown>
  const previous = Object.hasOwn(workspaces, slug) ? workspaces[slug] : undefined
  if (previous !== undefined && !object(previous)) throw new Error('目标工作区描述设置格式无效，未覆盖原文件。')
  if (object(previous) && previous.description === normalized.description) return
  writeTextFileAtomic(path, JSON.stringify({ ...raw, workspaceRouting: { ...routing, workspaces: { ...workspaces, [slug]: { ...(object(previous) ? previous : {}), description: normalized.description } } } }, null, 2))
}
