/** Deterministic routing UI regression. Fixture-only, no provider requests. */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
const OWNER = 'personal-route-harness-v1'
const q = JSON.stringify
function fixtureRoot() {
  if (process.env.PROMA_DEV_DATA_DIR_NAME !== '.proma-dev-fixture') throw new Error('route requires isolated fixture')
  return join(homedir(), '.proma-dev-fixture')
}
function launchIdentity() {
  const pidFile = process.env.PROMA_MOBILE_PREVIEW_PID_FILE || '/tmp/proma-mobile-preview.pids'
  return createHash('sha256').update(readFileSync(pidFile)).digest('hex')
}
function markerPath(root, desktop) { return join(root, `personal-routing-${desktop ? 'desktop' : 'iphone'}-harness.json`) }
function seed(root, session, spaces, suggestion) {
  if (!session.title.startsWith('Web Remote Harness Route ')) throw new Error('not an owned routing session')
  const directory = spaces.filter(w => w.id !== session.workspaceId && (!w.externalAccess || ['read-write', 'read-only'].includes(w.externalAccess))).map(w => ({ slug: w.slug, name: w.name }))
  mkdirSync(join(root, 'personal-workspace-routing'), { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'personal-workspace-routing', `${session.id}.json`), JSON.stringify({ version: 1, workspaceId: session.workspaceId, directory, suggestion: { ...suggestion, reason: 'Deterministic route harness; explicit ongoing project', status: 'pending' } }), { mode: 0o600, flag: 'wx' })
}
function state(root, id) { return JSON.parse(readFileSync(join(root, 'personal-workspace-routing', `${id}.json`), 'utf8')) }
async function api(client, method, args = []) { return client.evaluate(`window.electronAPI[${q(method)}](...${q(args)})`) }
async function connectDesktop(harness, root, waitUntil) {
  const port = process.env.PROMA_DEV_REMOTE_DEBUGGING_PORT
  if (!/^[0-9]{4,5}$/.test(port || '') || Number(port) > 65535) throw new Error('route desktop requires explicit loopback dev CDP port')
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
  const targets = await response.json()
  const target = targets.find(t => t.type === 'page' && t.url === 'http://127.0.0.1:5173/')
  if (!target?.webSocketDebuggerUrl || new URL(target.webSocketDebuggerUrl).hostname !== '127.0.0.1') throw new Error('fixture Electron renderer target not found')
  const client = await new harness.client.constructor(target.webSocketDebuggerUrl).connect()
  try {
    await client.command('Runtime.enable'); await client.command('Page.enable')
    await waitUntil(client, `!!window.electronAPI?.getSettings && !!document.querySelector('[data-session-switch-id]')`, 15000)
    if (await client.evaluate('window.__PROMA_WEB_REMOTE__ === true')) throw new Error('desktop route must use real Electron, not a remote desktop viewport')
    // Prove the renderer uses this fixture before any desktop mutation.
    const sessions = await api(client, 'listAgentSessions')
    const disk = JSON.parse(readFileSync(join(root, 'agent-sessions.json'), 'utf8')).sessions
    const known = sessions.find(s => s.workspaceId === 'fixture-a' && disk.some(d => d.id === s.id))
    const path = known && await api(client, 'getAgentSessionPath', [known.workspaceId, known.id])
    if (typeof path !== 'string' || !path.startsWith(root + '/')) throw new Error('desktop fixture data-root proof failed')
    return client
  } catch (error) { client.close(); throw error }
}
async function reloadAndSelect(client, id, waitUntil) {
  // Runtime.evaluate can race destruction of the old execution context on reload.
  let timer; let onLoad
  const loaded = new Promise((resolve, reject) => {
    onLoad = resolve
    client.on('Page.loadEventFired', onLoad)
    timer = setTimeout(() => reject(new Error('desktop reload load-event timeout')), 15000)
  })
  try { await client.command('Page.reload'); await loaded }
  finally { clearTimeout(timer); client.off('Page.loadEventFired', onLoad) }
  const selector = `[data-session-switch-id="${id}"]`
  await waitUntil(client, `!!document.querySelector(${q(selector)})`, 15000)
  await client.evaluate(`document.querySelector(${q(selector)}).click();true`)
}
async function clickAction(client, action, waitUntil, touchAt, desktop) {
  const selector = `[data-personal-workspace-move-action="${action}"]`
  await waitUntil(client, `!!document.querySelector(${q(selector)}) && !document.querySelector(${q(selector)}).disabled`, 10000)
  if (!desktop) await client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen;true`)
  await client.evaluate(`document.querySelector(${q(selector)}).scrollIntoView({block:'nearest',behavior:'instant'});true`)
  const point = await waitUntil(client, `(()=>{if(window.__PROMA_SKIP_NEXT_CLICK||document.body.dataset.webRemoteSidebarOpen==='true')return false;const n=document.querySelector(${q(selector)});if(!n)return false;const r=n.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;return document.elementFromPoint(x,y)?.closest(${q(selector)})===n?{x,y}:false})()`, 5000)
  if (desktop) {
    await client.command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await client.command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
  } else await touchAt(client, point.x, point.y)
}
function saveMarker(path, marker) { writeFileSync(path, JSON.stringify(marker, null, 2), { mode: 0o600 }) }

export async function runRoute(harness, options, result, helpers) {
  const { waitUntil, delay, touchAt } = helpers
  const root = fixtureRoot()
  const desktop = options.userAgent === 'desktop'
  const markerFile = markerPath(root, desktop)
  const marker = { owner: OWNER, launchIdentity: launchIdentity(), cases: [], desktop }
  if (existsSync(markerFile)) {
    if (JSON.parse(readFileSync(markerFile, 'utf8')).owner !== OWNER) throw new Error('unowned route marker; refusing overwrite')
    renameSync(markerFile, `${markerFile}.previous-${Date.now()}`)
  }
  const client = desktop ? await connectDesktop(harness, root, waitUntil) : harness.client
  const localIds = []
  const dialogs = []; const requests = []
  let decision = false
  const dialog = event => {
    if (event.type !== 'confirm') return
    dialogs.push({ summary: event.message, accepted: decision })
    void client.command('Page.handleJavaScriptDialog', { accept: decision }).catch(() => {})
  }
  const frame = event => {
    try { const m = JSON.parse(event.response.payloadData); if (m.channel === 'agent:move-session-to-workspace') requests.push({ confirmed: !!m.confirmToken }) } catch {}
  }
  client.on('Page.javascriptDialogOpening', dialog)
  client.on('Network.webSocketFrameSent', frame)
  const record = (session, status, workspaceId, kind) => {
    marker.cases.push({ id: session.id, title: session.title, status, workspaceId, kind })
    saveMarker(markerFile, marker)
  }
  try {
    const spaces = await api(client, 'listAgentWorkspaces')
    const selected = (await api(client, 'getSettings')).agentWorkspaceId
    const source = spaces.find(w => w.id === selected && (!w.externalAccess || w.externalAccess === 'read-write')) || spaces.find(w => w.id === 'fixture-a')
    if (!source) throw new Error('route source fixture workspace missing')
    const target = spaces.find(w => w.id !== source.id && ['fixture-a', 'fixture-b'].includes(w.id))
    if (!source || !target) throw new Error('route fixture workspaces missing')
    const create = async (kind, sourceId) => {
      const title = `Web Remote Harness Route ${kind} ${Date.now()}`
      const session = desktop
        ? await api(client, 'createAgentSession', [title, undefined, sourceId, undefined, false])
        : await harness.createHarnessSessionRaw(title, sourceId)
      if (!session?.id || session.workspaceId !== sourceId) throw new Error('incorrect routing fixture source')
      localIds.push(session.id)
      return session
    }
    const open = async session => {
      if (desktop) await reloadAndSelect(client, session.id, waitUntil)
      else { await harness.navigate('/app/'); await harness.openSession(session.title) }
      await waitUntil(client, `!!document.querySelector('[data-personal-workspace-move]')`, 10000)
    }
    const existing = await create('existing', source.id)
    seed(root, existing, spaces, { workspace: target.slug })
    await open(existing)
    if (!desktop) {
      // Native confirmation cancellation must stay pending and expose an inline error.
      await clickAction(client, 'move', waitUntil, touchAt, false)
      await waitUntil(client, `document.querySelector('[data-personal-workspace-move-error]')?.innerText.includes('确认已取消')`, 10000)
      if (state(root, existing.id).suggestion.status !== 'pending') throw new Error('cancelled move changed pending state')
      result.screenshots.push(await harness.screenshot('route-phone-cancel-visible'))
      result.steps.push({ name: 'route-phone-cancel-inline-error', ok: true })
      // A rejected API also remains visible, even if a generic shim once returned null.
      await client.evaluate(`window.__routeOriginalMove=window.electronAPI.moveAgentSessionToWorkspace;window.electronAPI.moveAgentSessionToWorkspace=async()=>{throw Error('ROUTE_VISIBLE_FAILURE')};true`)
      try {
        await clickAction(client, 'move', waitUntil, touchAt, false)
        await waitUntil(client, `document.querySelector('[data-personal-workspace-move-error]')?.innerText.includes('ROUTE_VISIBLE_FAILURE')`, 10000)
      } finally { await client.evaluate(`window.electronAPI.moveAgentSessionToWorkspace=window.__routeOriginalMove;delete window.__routeOriginalMove;true`) }
      result.steps.push({ name: 'route-phone-failure-inline-error', ok: true })
    }
    decision = true
    await clickAction(client, 'move', waitUntil, touchAt, desktop)
    await waitUntil(client, `window.electronAPI.listAgentSessions().then(xs=>xs.some(s=>s.id===${q(existing.id)}&&s.workspaceId===${q(target.id)}))`, 15000)
    await waitUntil(client, `!document.querySelector('[data-personal-workspace-move]')`, 10000)
    if (state(root, existing.id).suggestion.status !== 'accepted') throw new Error('existing move not accepted')
    if (desktop) {
      await waitUntil(client, `window.electronAPI.getSettings().then(s=>s.agentWorkspaceId===${q(target.id)})`, 10000)
      if (JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).agentWorkspaceId !== target.id) throw new Error('desktop did not persist target workspace')
    } else if (dialogs.length !== 2 || dialogs[0].accepted || !dialogs[1].accepted || requests.map(x => x.confirmed).join(',') !== 'false,false,true') throw new Error('incorrect mobile confirmation/token sequence')
    record(existing, 'accepted', target.id, 'existing')
    result.steps.push({ name: desktop ? 'route-desktop-existing-settings-persisted' : 'route-phone-confirmed-move', ok: true })
    if (desktop) {
      const proposal = { name: `Route Project ${Date.now()}`, description: 'Ongoing synthetic routing fixture project' }
      const createdSession = await create('new-project', target.id)
      seed(root, createdSession, spaces, { newWorkspace: proposal })
      await open(createdSession)
      await clickAction(client, 'move', waitUntil, touchAt, true)
      const moved = await waitUntil(client, `window.electronAPI.listAgentSessions().then(xs=>xs.find(s=>s.id===${q(createdSession.id)}&&s.workspaceId!==${q(target.id)}))`, 15000)
      const workspace = (await api(client, 'listAgentWorkspaces')).find(w => w.id === moved.workspaceId)
      if (!workspace || workspace.name !== proposal.name || (workspace.externalAccess && workspace.externalAccess !== 'read-write')) throw new Error('new project missing/default access failed')
      const settings = JSON.parse(readFileSync(join(root, 'personal-settings.json'), 'utf8'))
      if (settings.workspaceRouting.workspaces[workspace.slug]?.description !== proposal.description) throw new Error('actual slug description missing')
      await waitUntil(client, `window.electronAPI.getSettings().then(s=>s.agentWorkspaceId===${q(workspace.id)})`, 10000)
      if (JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).agentWorkspaceId !== workspace.id) throw new Error('new project selection not persisted')
      if (state(root, createdSession.id).suggestion.status !== 'accepted') throw new Error('new move not accepted')
      record(createdSession, 'accepted', workspace.id, 'new-project')
      marker.createdWorkspace = { id: workspace.id, slug: workspace.slug, name: workspace.name, access: workspace.externalAccess || 'default read-write' }
      saveMarker(markerFile, marker)
      result.steps.push({ name: 'route-desktop-new-create-description-move-settings', ok: true })
    }
    // Dismiss and persist a separate proposal for a real restart check.
    const current = (await api(client, 'getSettings')).agentWorkspaceId
    const dismissSource = desktop ? current : source.id
    if (desktop) {
      const dismissed = await create('dismissed', dismissSource)
      const all = await api(client, 'listAgentWorkspaces')
      seed(root, dismissed, all, { workspace: source.slug })
      await open(dismissed)
      await clickAction(client, 'dismiss', waitUntil, touchAt, true)
      await waitUntil(client, `!document.querySelector('[data-personal-workspace-move]')`, 10000)
      if (state(root, dismissed.id).suggestion.status !== 'dismissed') throw new Error('dismiss not saved')
      record(dismissed, 'dismissed', dismissSource, 'dismissed')
      result.steps.push({ name: 'route-desktop-dismissed-persisted', ok: true })
    }
    result.route = { ...marker, markerFile, dialogs, requests, actualElectronDesktop: desktop, providerRequests: 0 }
    if (!desktop) result.screenshots.push(await harness.screenshot('route-phone-moved'))
  } finally {
    if (!result.route) {
      result.route = { ...marker, dialogs, requests, diagnostic: await client.evaluate(`({banner:document.querySelector('[data-personal-workspace-move]')?.innerText,remote:window.__PROMA_WEB_REMOTE__,body:document.body.innerText.slice(-1200)})`).catch(() => null) }
      if (!desktop) result.screenshots.push(await harness.screenshot('route-phone-failure').catch(() => null))
    }
    client.off('Page.javascriptDialogOpening', dialog); client.off('Network.webSocketFrameSent', frame)
    // Intentionally keep owned synthetic sessions for the post-restart suite.
    result.preserveHarnessSessionIds = localIds
    if (desktop) client.close()
  }
}

export async function runRouteRestart(harness, options, result, { waitUntil }) {
  const root = fixtureRoot(); const desktop = options.userAgent === 'desktop'
  const marker = JSON.parse(readFileSync(markerPath(root, desktop), 'utf8'))
  if (marker.owner !== OWNER || !marker.cases?.length || marker.launchIdentity === launchIdentity()) throw new Error('route restart requires a different mobile-preview start identity')
  // Desktop checks also cover newly-created targets outside the phone allowlist.
  const client = desktop ? await connectDesktop(harness, root, waitUntil) : harness.client
  try {
    const initialSelectedWorkspaceId = (await api(client, 'getSettings')).agentWorkspaceId
    if (desktop && marker.createdWorkspace && initialSelectedWorkspaceId !== marker.createdWorkspace.id) throw new Error('new workspace selection did not survive real dev restart')
    result.routeRestart = { initialSelectedWorkspaceId }
    for (const item of marker.cases) {
      const meta = (await api(client, 'listAgentSessions')).find(s => s.id === item.id)
      if (!meta || meta.title !== item.title || !item.title.startsWith('Web Remote Harness Route ') || meta.workspaceId !== item.workspaceId || state(root, item.id).suggestion.status !== item.status) throw new Error('post-restart routing metadata mismatch')
      if (desktop) {
        // Fixture-only selection for this explicit desktop UI check.
        await api(client, 'updateSettings', [{ agentWorkspaceId: item.workspaceId }])
        await reloadAndSelect(client, item.id, waitUntil)
      } else {
        await harness.openDrawer()
        const visible = await client.evaluate(`[...document.querySelectorAll('[data-web-remote-sidebar="left"] *')].some(n=>n.textContent?.trim()===${q(item.title)}&&n.getBoundingClientRect().width>0)`)
        if (!visible) {
          const workspace = (await api(client, 'listAgentWorkspaces')).find(w => w.id === item.workspaceId)
          if (!workspace) throw new Error('phone target no longer authorized')
          await harness.clickSidebarText(workspace.name)
        }
        await harness.openSession(item.title)
      }
      await waitUntil(client, `window.electronAPI.getPersonalWorkspaceMove(${q(item.id)}).then(x=>x===null)`, 10000)
      if (await client.evaluate(`!!document.querySelector('[data-personal-workspace-move]')`)) throw new Error('terminal routing decision resurrected after restart')
      result.steps.push({ name: `route-restart-${item.kind}-${item.status}-no-banner`, ok: true })
    }
    result.routeRestart = { ...result.routeRestart, previousLaunchIdentity: marker.launchIdentity, currentLaunchIdentity: launchIdentity(), cases: marker.cases, actualElectronDesktop: desktop }
  } finally { if (desktop) client.close() }
}
