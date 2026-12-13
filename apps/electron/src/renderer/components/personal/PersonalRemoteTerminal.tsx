import * as React from 'react'
import { Terminal } from '@xterm/xterm'
import type { TerminalOutputEvent, TerminalSnapshot } from '@proma/shared'
import '@xterm/xterm/css/xterm.css'
import { PersonalTerminalViewState, PersonalTerminalReplayCursor, personalTerminalSize } from '@/lib/personal-terminal-view-state'
import { remoteTerminalInvoke, type PersonalRemoteTerminalMetadata } from '@/lib/personal-remote-terminal'
import { usePersonalTerminalAppearance } from '@/lib/personal-theme-palette'

const DEFAULT_REMOTE_TERMINAL_THEME = { background: '#111113', foreground: '#e6e6e9' }

const KEYS = [['Enter', '\r'], ['Ctrl+C', '\x03'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['Tab', '\t'], ['Esc', '\x1b']] as const

/** Read-only xterm; input stays only in the uncontrolled field and the in-flight frame. */
export function PersonalRemoteTerminal({ terminalId }: { terminalId: string }): React.ReactElement {
  const host = React.useRef<HTMLDivElement>(null)
  const input = React.useRef<HTMLInputElement>(null)
  const [password, setPassword] = React.useState(false)
  const [status, setStatus] = React.useState('正在读取终端…')
  const [available, setAvailable] = React.useState(false)
  const [sending, setSending] = React.useState(false)
  const lifecycle = React.useRef(0)
  const exitRef = React.useRef({ terminalId, state: new PersonalTerminalViewState() })
  if (exitRef.current.terminalId !== terminalId) exitRef.current = { terminalId, state: new PersonalTerminalViewState() }
  const [size, setSize] = React.useState({ cols: 80, rows: 24 })
  // 个人版配色：创建 xterm 时取最新主题，切换配色时只更新选项，不重建终端。
  const { theme: terminalTheme, containerStyle } = usePersonalTerminalAppearance(DEFAULT_REMOTE_TERMINAL_THEME)
  const terminalThemeRef = React.useRef(terminalTheme)
  terminalThemeRef.current = terminalTheme
  const termRef = React.useRef<Terminal | null>(null)
  React.useEffect(() => {
    if (termRef.current) termRef.current.options.theme = terminalTheme
  }, [terminalTheme])

  React.useEffect(() => {
    const generation = ++lifecycle.current
    const state = exitRef.current.state
    setAvailable(false)
    setSending(false)
    setPassword(false)
    if (input.current) input.current.value = ''
    if (!host.current) return
    const term = new Terminal({ disableStdin: true, cursorBlink: false, cols: 80, rows: 24, convertEol: true, fontSize: 12, scrollback: 5_000,
      theme: terminalThemeRef.current })
    termRef.current = term
    term.open(host.current)
    let disposed = false
    let restoring = true
    let restoreInFlight = false
    let restoreAgain = false
    let metadataVersion = 0
    let pendingChars = 0
    let pending: TerminalOutputEvent[] = []
    const cursor = new PersonalTerminalReplayCursor()
    const resize = (cols?: number, rows?: number): void => {
      const next = personalTerminalSize(cols, rows)
      if (!next) return
      if (term.cols !== next.cols || term.rows !== next.rows) term.resize(next.cols, next.rows)
      setSize(previous => previous.cols === next.cols && previous.rows === next.rows ? previous : next)
    }
    const render = (event: TerminalOutputEvent): void => {
      if (cursor.accept(event.sequence)) term.write(event.data) // No mobile ACK or PTY resize.
    }
    const restore = async (): Promise<void> => {
      if (restoreInFlight) { restoreAgain = true; return }
      restoreInFlight = true
      const sizeVersion = metadataVersion
      restoring = true
      pending = []
      pendingChars = 0
      try {
        const snapshot = await remoteTerminalInvoke<TerminalSnapshot>('terminal:snapshot', terminalId)
        if (disposed) return
        // Keep one snapshot in flight, including the asynchronous xterm write barrier.
        await new Promise<void>((resolve) => term.write('', () => {
          if (disposed) { resolve(); return }
          term.reset()
          if (sizeVersion === metadataVersion) resize(snapshot.cols ?? 80, snapshot.rows ?? 24)
          cursor.snapshot(snapshot.sequence)
          term.write(snapshot.output, resolve)
        }))
        if (disposed) return
        restoring = false
        pending.sort((a, b) => a.sequence - b.sequence).forEach(render)
        pending = []
        pendingChars = 0
        state.snapshot(snapshot.state.pid)
        setAvailable(state.canInput)
        setStatus(state.label('桌面尺寸 · 仅输入，不调整终端'))
      } catch {
        if (disposed) return
        if (!state.exited) term.reset()
        pending = []
        pendingChars = 0
        restoring = true
        state.unavailable()
        setAvailable(false)
        if (input.current) input.current.value = ''
        setStatus(state.label('终端不可用或未授权，请在桌面确认'))
      } finally {
        restoreInFlight = false
        if (!disposed && restoreAgain) { restoreAgain = false; void restore() }
      }
    }
    const offOutput = window.electronAPI.onTerminalOutput((event) => {
      if (event.terminalId !== terminalId) return
      if (restoring) {
        // A renderer slower than its socket must not accumulate unbounded pending data.
        if (pendingChars + event.data.length > 1_000_000 || pending.length >= 4096) {
          pending = []
          pendingChars = 0
          restoreAgain = true
        }
        if (event.data.length <= 1_000_000) { pending.push(event); pendingChars += event.data.length }
      } else render(event)
    })
    const offExit = window.electronAPI.onTerminalExit((event) => {
      if (event.terminalId !== terminalId) return
      state.exit(event.exitCode)
      setAvailable(false)
      if (input.current) input.current.value = ''
      setStatus(state.label(''))
    })
    const metadata = (event: Event): void => {
      const entry = (event as CustomEvent<PersonalRemoteTerminalMetadata[]>).detail?.find(item => item.terminalId === terminalId)
      if (!entry) return
      metadataVersion++
      resize(entry.cols, entry.rows)
      state.metadata(entry.status)
      if (state.exited) {
        setAvailable(false)
        if (input.current) input.current.value = ''
        setStatus(state.label(''))
      }
    }
    const resync = (event: Event): void => {
      if ((event as CustomEvent<{ terminalIds?: string[] }>).detail?.terminalIds?.includes(terminalId)) void restore()
    }
    window.addEventListener('proma-web-remote-terminal-metadata', metadata)
    window.addEventListener('proma-web-remote-terminals-resync', resync)
    void restore()
    const reconnect = (): void => { void restore() }
    window.addEventListener('proma-web-remote-reconnected', reconnect)
    return () => {
      disposed = true
      if (lifecycle.current === generation) lifecycle.current++
      window.removeEventListener('proma-web-remote-reconnected', reconnect)
      window.removeEventListener('proma-web-remote-terminal-metadata', metadata)
      window.removeEventListener('proma-web-remote-terminals-resync', resync)
      offOutput(); offExit(); if (termRef.current === term) termRef.current = null; term.dispose()
      if (input.current) input.current.value = ''
    }
  }, [terminalId])

  const send = async (mode: 'text' | 'password' | 'key', key?: string): Promise<void> => {
    if (!available || sending || !exitRef.current.state.canInput) return
    const generation = lifecycle.current
    const data = mode === 'key' ? key! : `${input.current?.value ?? ''}\r`
    if (input.current) input.current.value = '' // Clear synchronously, before any await; never retry.
    setSending(true)
    try {
      await remoteTerminalInvoke('terminal:input', { terminalId, data, mode })
      if (generation === lifecycle.current) setStatus(exitRef.current.state.label('已发送'))
    } catch {
      if (generation === lifecycle.current) setStatus(exitRef.current.state.label('输入可能未送达；请确认终端状态后再输入，不会自动重发'))
    } finally { if (generation === lifecycle.current) setSending(false) }
  }

  return <div data-web-remote-terminal={terminalId} data-terminal-cols={size.cols} data-terminal-rows={size.rows} className="flex h-full min-h-0 flex-col bg-[#111113] text-zinc-100" style={containerStyle}>
    <div className="min-h-0 flex-1 overflow-auto p-2"><div ref={host} /></div>
    <div className="shrink-0 space-y-2 border-t border-zinc-700 p-2" data-web-remote-terminal-controls>
      <div role="status" className="text-xs text-zinc-400">{status}</div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={password} onChange={(event) => {
        if (input.current) input.current.value = ''
        setPassword(event.target.checked)
      }} />密码（终端必须已进入隐藏输入提示）</label>
      <form className="flex min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); void send(password ? 'password' : 'text') }}>
        <input key={terminalId} ref={input} aria-label="终端输入" data-web-remote-terminal-input type={password ? 'password' : 'text'} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} disabled={!available || sending} className="min-w-0 flex-1 rounded border border-zinc-600 bg-zinc-900 p-2 text-base" />
        <button type="submit" disabled={!available || sending} className="rounded bg-zinc-700 px-3 py-2">发送</button>
      </form>
      <div className="flex flex-wrap gap-1">{KEYS.map(([label, key]) => <button key={label} type="button" disabled={!available || sending} onClick={() => { void send('key', key) }} className="min-h-10 rounded border border-zinc-600 px-3">{label}</button>)}</div>
    </div>
  </div>
}
