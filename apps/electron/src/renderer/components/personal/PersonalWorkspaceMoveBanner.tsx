import * as React from 'react'
import { useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { agentSessionsAtom, agentSessionPathMapAtom, currentAgentWorkspaceIdAtom, currentAgentSessionIdAtom, agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { upsertAgentSession } from '@/lib/agent-session-list'
import { useOpenSession } from '@/hooks/useOpenSession'
import type { WorkspaceMoveBanner } from '../../../types/personal-workspace-routing'

/** Shared desktop/mobile UI; moving always uses the existing confirm-level IPC. */
export function PersonalWorkspaceMoveBanner({ sessionId, busy }: { sessionId: string; busy: boolean }): React.ReactElement | null {
  const [suggestion, setSuggestion] = React.useState<WorkspaceMoveBanner | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const store = useStore()
  const setWorkspace = useSetAtom(currentAgentWorkspaceIdAtom)
  const openSession = useOpenSession()
  React.useEffect(() => {
    let active = true
    let revision = 0
    setSuggestion(null)
    setActionError(null)
    if (typeof window.electronAPI.getPersonalWorkspaceMove !== 'function' || typeof window.electronAPI.onPersonalWorkspaceMoveChanged !== 'function') return
    const off = window.electronAPI.onPersonalWorkspaceMoveChanged(event => {
      if (active && event.sessionId === sessionId) { revision++; setSuggestion(event.suggestion) }
    })
    const refresh = () => {
      const initialRevision = revision
      void window.electronAPI.getPersonalWorkspaceMove(sessionId).then(value => {
        if (active && revision === initialRevision) setSuggestion(value)
      }).catch(() => { /* Old server / denied mobile scope: fail closed without breaking the composer. */ })
    }
    refresh()
    window.addEventListener('proma-web-remote-reconnected', refresh)
    return () => { active = false; off(); window.removeEventListener('proma-web-remote-reconnected', refresh) }
  }, [sessionId])
  if (!suggestion || suggestion.status !== 'pending') return null
  const isNew = Boolean(suggestion.newWorkspace)
  const isRemote = Boolean((window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__)
  const dismiss = async () => {
    setSubmitting(true)
    setActionError(null)
    try { await window.electronAPI.dismissPersonalWorkspaceMove(sessionId); setSuggestion(null) }
    catch (error) {
      const message = error instanceof Error ? error.message : '无法保存选择，请稍后重试。'
      setActionError(message)
      toast.error('无法保存选择', { description: message })
    }
    finally { setSubmitting(false) }
  }
  const move = async () => {
    if (busy || submitting) return
    if (isNew && isRemote) { toast.info('请在桌面端操作'); return }
    setSubmitting(true)
    setActionError(null)
    let createdName: string | undefined
    try {
      let targetWorkspaceId = suggestion.targetWorkspaceId
      let targetWorkspaceName = suggestion.targetWorkspaceName
      if (isNew) {
        const workspace = await window.electronAPI.preparePersonalNewWorkspaceMove(sessionId)
        createdName = workspace.name
        targetWorkspaceId = workspace.id
        targetWorkspaceName = workspace.name
        store.set(agentWorkspacesAtom, prev => [workspace, ...prev.filter(w => w.id !== workspace.id)])
      }
      if (!targetWorkspaceId) throw new Error('没有有效的目标工作区，请刷新后重试。')
      const moved = await window.electronAPI.moveAgentSessionToWorkspace({ sessionId, targetWorkspaceId })
      if (!moved?.id || moved.workspaceId !== targetWorkspaceId) throw new Error('服务端未确认移动成功，请刷新后检查并重试。')
      store.set(agentSessionsAtom, prev => upsertAgentSession(prev, moved))
      if ((window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__) {
        // The same tab is already open. Do not invoke useOpenSession's desktop-only settings write on mobile.
        setWorkspace(moved.workspaceId ?? targetWorkspaceId)
        store.set(currentAgentSessionIdAtom, moved.id)
      } else {
        openSession('agent', moved.id, moved.title, { onOpened: () => setWorkspace(moved.workspaceId ?? targetWorkspaceId) })
      }
      void window.electronAPI.getAgentSessionPath(moved.workspaceId ?? targetWorkspaceId, moved.id).then(path => {
        if (path) store.set(agentSessionPathMapAtom, prev => new Map(prev).set(moved.id, path))
      }).catch(() => { /* AgentView also reloads paths when workspaceId changes. */ })
      setSuggestion(null)
      toast.success(`已移到「${targetWorkspaceName}」`)
    } catch (error) {
      if (isNew) void window.electronAPI.listAgentWorkspaces().then(workspaces => store.set(agentWorkspacesAtom, workspaces)).catch(() => {})
      const message = `${createdName ? `工作区「${createdName}」已创建并保留；` : ''}${error instanceof Error ? error.message : '移动未完成，请稍后重试。'}`
      setActionError(message)
      toast.error('迁移未完成', { description: message })
    } finally { setSubmitting(false) }
  }
  return <div role="status" data-personal-workspace-move className="mx-2.5 mb-2 rounded-lg border border-border bg-muted/50 p-3 text-sm md:mx-[18px]">
    <p className="break-words">{isNew ? `这像是新项目「${suggestion.newWorkspace!.name}」` : `这看起来属于 ${suggestion.targetWorkspaceName}`}：{suggestion.reason}</p>
    {isNew && isRemote && <p className="mt-1 text-xs text-muted-foreground">请在桌面端操作：新工作区尚未纳入手机授权范围，不会自动扩大权限。</p>}
    {busy && <p className="mt-1 text-xs text-muted-foreground">会话正在运行或仍有排队消息，请等本轮结束后再移。</p>}
    {actionError && <p role="alert" data-personal-workspace-move-error className="mt-2 break-words text-destructive">{actionError}</p>}
    {submitting && <p className="mt-1 text-xs text-muted-foreground">等待确认或正在移动，请勿重复点击。</p>}
    <div className="mt-2 flex flex-wrap gap-2">
      <Button data-personal-workspace-move-action="move" size="sm" disabled={busy || submitting || (isNew && isRemote)} onClick={() => void move()}>{isNew ? '新建并移过去' : `移到 ${suggestion.targetWorkspaceName}`}</Button>
      <Button data-personal-workspace-move-action="dismiss" size="sm" variant="outline" disabled={submitting} onClick={() => void dismiss()}>留在这里</Button>
    </div>
  </div>
}
