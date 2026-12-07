import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { createStore, Provider } from 'jotai'
import type { AgentSessionMeta } from '@proma/shared'
import { agentSessionsAtom, currentAgentWorkspaceIdAtom } from '../atoms/agent-atoms'
import { useOpenSession } from '../hooks/useOpenSession'

// Capture the actual hook callback before an async move returns. Store updates must
// not require a React re-render to fix the closed-over source workspace (P2).
describe('move navigation uses live metadata, not the rendered session snapshot', () => {
  for (const target of ['existing-workspace', 'newly-created-workspace']) test(`persists ${target} from a callback captured before the move`, () => {
    const store = createStore()
    const source = { id: 'session', workspaceId: 'source', title: 'Ongoing project' } as AgentSessionMeta
    store.set(agentSessionsAtom, [source])
    const updates: unknown[] = []
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: { updateSettings: async (value: unknown) => { updates.push(value) } } } })
    let captured: ReturnType<typeof useOpenSession> | undefined
    function Capture() { captured = useOpenSession(); return null }
    try {
      renderToStaticMarkup(<Provider store={store}><Capture /></Provider>)
      expect(captured).toBeDefined()
      store.set(agentSessionsAtom, [{ ...source, workspaceId: target }])
      captured!('agent', source.id, source.title, { onOpened: () => store.set(currentAgentWorkspaceIdAtom, target) })
      expect(store.get(currentAgentWorkspaceIdAtom)).toBe(target)
      expect(updates).toEqual([{ agentWorkspaceId: target }])
      // Reusing the very same callback must still use the next fresh store metadata.
      store.set(agentSessionsAtom, [{ ...source, workspaceId: 'latest-workspace' }])
      captured!('agent', source.id, source.title)
      expect(updates.at(-1)).toEqual({ agentWorkspaceId: 'latest-workspace' })
    } finally {
      if (previous) Object.defineProperty(globalThis, 'window', previous)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })
  test('the banner mobile branch bypasses the desktop hook and settings IPC', () => {
    const source = readFileSync(join(import.meta.dir, '../components/personal/PersonalWorkspaceMoveBanner.tsx'), 'utf8')
    const start = source.indexOf('if ((window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__) {')
    const end = source.indexOf('} else {', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const mobile = source.slice(start, end)
    expect(mobile).toContain('setWorkspace(moved.workspaceId ?? targetWorkspaceId)')
    expect(mobile).toContain('store.set(currentAgentSessionIdAtom, moved.id)')
    expect(mobile).not.toContain('openSession(')
    expect(mobile).not.toContain('updateSettings(')
  })
})
