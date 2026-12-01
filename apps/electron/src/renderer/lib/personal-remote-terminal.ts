import * as React from 'react'
import type { AgentTerminalOpenEvent } from '@proma/shared'

export type PersonalRemoteTerminalMetadata = AgentTerminalOpenEvent & { cols?: number; rows?: number; status?: 'running' | 'exited' }

export const isRemoteTerminalView = (): boolean => (window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__ === true

export function remoteTerminalInvoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const invoke = (window as Window & { __PROMA_WEB_REMOTE_INVOKE?: (channel: string, ...args: unknown[]) => Promise<T> }).__PROMA_WEB_REMOTE_INVOKE
  if (!invoke) return Promise.reject(new Error('终端连接未就绪'))
  return invoke(channel, ...args)
}

/** Reconcile late joins, desktop-created terminals, exits and reconnects. Metadata only. */
export function usePersonalRemoteTerminalTabs(sessionId: string | null, update: (sessionId: string, tabs: AgentTerminalOpenEvent[]) => void): void {
  React.useEffect(() => {
    if (!isRemoteTerminalView() || !sessionId) return
    let disposed = false
    let pending = false
    const refresh = async (): Promise<void> => {
      if (pending) return
      pending = true
      try {
        const tabs = await remoteTerminalInvoke<PersonalRemoteTerminalMetadata[]>('web-remote:list-session-terminals', { sessionId })
        if (!disposed) {
          update(sessionId, tabs)
          window.dispatchEvent(new CustomEvent('proma-web-remote-terminal-metadata', { detail: tabs }))
        }
      } catch { if (!disposed) update(sessionId, []) }
      finally { pending = false }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 3_000)
    window.addEventListener('proma-web-remote-reconnected', refresh)
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('proma-web-remote-reconnected', refresh) }
  }, [sessionId, update])
}
