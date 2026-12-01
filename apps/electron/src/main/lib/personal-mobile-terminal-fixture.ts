/** Fixed, synthetic terminal recipes. Never enabled outside the isolated dev fixture. */
import { personalTerminalFixtureEnabled } from './personal-remote-terminal'
import { app } from 'electron'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { getConfigDirName } from './config-paths'
import { getAgentSessionMeta } from './agent-session-manager'
import { getAgentWorkspace, getProjectFilesPath, updateAgentWorkspace } from './agent-workspace-manager'
import { getMainWindow } from './main-window-store'
import { openAgentTerminal, createTerminal, getTerminalSessionId, killTerminal, writeTerminal, resizeTerminal } from './terminal-service'

const ROUTE = '/api/dev/terminal-fixture'
const fixtures = new Map<string, { sessionId: string; restrictedSessionId: string; terminalId: string; restrictedTerminalId: string; originalAccess: 'read-write' | 'read-only' | 'confined' }>()

export async function handlePersonalTerminalFixture(req: IncomingMessage, res: ServerResponse, path: string, helpers: {
  authenticate(): Promise<unknown>
  sessionAllowed(id: string): unknown
  readBody(): Promise<Record<string, unknown>>
  json(status: number, body: unknown): void
}): Promise<boolean> {
  if (path !== ROUTE || !personalTerminalFixtureEnabled(app.isPackaged, process.env.PROMA_DEV, getConfigDirName())) return false
  if (req.method !== 'POST') { helpers.json(405, { error: 'method not allowed' }); return true }
  if (!await helpers.authenticate()) { helpers.json(401, { error: 'unauthorized' }); return true }
  let stage = 'body'
  try {
    const body = await helpers.readBody()
    if (body.action === 'start') {
      stage = 'session-validation'
      const sessionId = String(body.sessionId ?? '')
      const restrictedSessionId = String(body.restrictedSessionId ?? '')
      const session = getAgentSessionMeta(sessionId)
      const restricted = getAgentSessionMeta(restrictedSessionId)
      if (!session || !restricted || !helpers.sessionAllowed(sessionId) || !helpers.sessionAllowed(restrictedSessionId)
        || session.workspaceId !== 'fixture-a' || restricted.workspaceId !== 'fixture-b'
        || !session.title.startsWith('Web Remote Harness Terminal') || !restricted.title.startsWith('Web Remote Harness Terminal')
        || fixtures.size > 0) throw new Error('invalid fixture sessions')
      stage = 'desktop-selection'
      // Select the synthetic session in the desktop renderer so its existing xterm owns
      // ACK flow control. The mobile client never acknowledges PTY output.
      await getMainWindow()?.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const select = () => {
          const node = document.querySelector('[data-session-switch-id="' + ${JSON.stringify(sessionId)} + '"]');
          if (node) { node.click(); setTimeout(() => resolve(true), 300); }
          else if (Date.now() < deadline) setTimeout(select, 100);
          else reject(new Error('fixture desktop session not found'));
        }; select();
      })`)
      stage = 'agent-terminal-create'
      const normal = await openAgentTerminal({ sessionId, cwd: getProjectFilesPath(getAgentWorkspace('fixture-a')!.slug), agentCwd: getProjectFilesPath(getAgentWorkspace('fixture-a')!.slug), profile: 'bash', title: 'Mobile Terminal Fixture' })
      const terminalId = normal.terminalId
      const restrictedTerminalId = randomUUID()
      const originalAccess = getAgentWorkspace('fixture-b')?.externalAccess ?? 'read-write'
      const fixture = { sessionId, restrictedSessionId, terminalId, restrictedTerminalId, originalAccess }
      // Store before starting so cleanup remains possible after a partial failure.
      fixtures.set(terminalId, fixture)
      stage = 'restricted-terminal-create'
      await createTerminal({ terminalId: restrictedTerminalId, sessionId: restrictedSessionId, cwd: getProjectFilesPath(getAgentWorkspace('fixture-b')!.slug), profile: 'bash', cols: 80, rows: 24 })
      stage = 'restrict-workspace'
      await updateAgentWorkspace('fixture-b', { externalAccess: 'confined' })
      stage = 'desktop-terminal-detach'
      // First confirm the desktop mounted its xterm, then choose Files and wait for
      // unmount. This prevents the fixture from masking a missing main-process ACK.
      const desktopDetached = await getMainWindow()?.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        let selectedFiles = false;
        const detach = () => {
          if (!selectedFiles && document.querySelector('.xterm')) {
            const files = [...document.querySelectorAll('[role="tab"]')].find(node => node.textContent.trim() === '文件');
            if (files) { files.click(); selectedFiles = true; }
          } else if (selectedFiles && !document.querySelector('.xterm')) { resolve(true); return; }
          if (Date.now() < deadline) setTimeout(detach, 50);
          else reject(new Error('fixture desktop terminal did not unmount'));
        }; detach();
      })`)
      if (desktopDetached !== true) throw new Error('fixture desktop unavailable')
      stage = 'password-recipe'
      // Multiple delayed batches must progress with no desktop renderer consumer.
      await writeTerminal({ terminalId, data: `bash -c 'sleep 0.5; printf "DETACHED_%s\\n" OUTPUT; sleep 0.5; read -s -p "DetachedPassword:" p; echo; echo LEN=\${#p} SHA=$(printf %s "$p" | shasum -a 256 | cut -c1-8)'\r` })
      helpers.json(200, { terminalId, restrictedTerminalId, desktopDetached })
    } else {
      const fixture = fixtures.get(String(body.terminalId ?? '')) ?? (body.action === 'cleanup' ? [...fixtures.values()].find((item) => item.sessionId === body.sessionId) : undefined)
      if (!fixture && body.action === 'cleanup') { helpers.json(200, { ok: true }); return true }
      if (!fixture || !helpers.sessionAllowed(fixture.sessionId) || getTerminalSessionId(fixture.terminalId) !== fixture.sessionId) throw new Error('invalid fixture')
      if (body.action === 'sleep') {
        await writeTerminal({ terminalId: fixture.terminalId, data: "bash -c 'echo SLEEP_READY; sleep 30; echo SLEEP_FINISHED'\r" })
      } else if (body.action === 'offline-output') {
        await writeTerminal({ terminalId: fixture.terminalId, data: "sleep 2; printf 'RECONNECT_%s\\n' COMPLETE\r" })
      } else if (body.action === 'resize') {
        await resizeTerminal({ terminalId: fixture.terminalId, cols: 92, rows: 31 })
      } else if (body.action === 'resync-output') {
        await writeTerminal({ terminalId: fixture.terminalId, data: "printf 'RESYNC_%s\\n' COMPLETE\r" })
      } else if (body.action === 'exit') {
        await writeTerminal({ terminalId: fixture.terminalId, data: 'exit\r' })
      } else if (body.action === 'read-only') {
        await updateAgentWorkspace('fixture-b', { externalAccess: 'read-only' })
      } else if (body.action === 'cleanup') {
        killTerminal(fixture.terminalId)
        killTerminal(fixture.restrictedTerminalId)
        await updateAgentWorkspace('fixture-b', { externalAccess: fixture.originalAccess })
        fixtures.delete(fixture.terminalId)
      } else throw new Error('invalid fixture action')
      helpers.json(200, { ok: true })
    }
  } catch {
    // No request body or exception details may escape this fixture route.
    helpers.json(400, { error: 'terminal fixture rejected', stage })
  }
  return true
}
