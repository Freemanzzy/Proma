// Composer collapse regression (phone Web Remote). Isolated fixture only; never starts a model request.
// Fake "running" state is injected into the page only (stopAgent is stubbed), nothing reaches the main process.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const q = JSON.stringify
const KEY = 'proma-personal-composer-collapsed'
const OWNER_PREFIX = 'Web Remote Harness Collapse '
const BANNER_SELECTOR = '[data-personal-workspace-move]'

const STATE = `(() => {
  const KEY = ${q(KEY)}
  const root = document.querySelector('[data-personal-composer-collapse]')
  const body = root?.querySelector('[data-personal-composer-body]')
  const bar = root?.querySelector('[data-personal-composer-bar]')
  const box = n => { const r = n?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null }
  const editor = document.querySelector('[data-input-mode="agent"] .ProseMirror')
  const active = document.activeElement
  const button = root?.querySelector('[data-personal-composer-collapse-button]')
  const stop = root?.querySelector('[data-personal-composer-stop]')
  const m = [...document.querySelectorAll('[data-message-role]')].at(-1)
  let s = m?.parentElement
  while (s && !/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s = s.parentElement
  return {
    present: !!root,
    collapsed: root?.dataset.collapsed ?? null,
    body: body ? { inert: body.inert === true, height: body.getBoundingClientRect().height, ariaHidden: body.getAttribute('aria-hidden') } : null,
    bar: box(bar),
    barText: bar?.innerText?.trim() ?? null,
    button: button ? { ...box(button), label: button.getAttribute('aria-label') } : null,
    editorText: editor?.textContent ?? null,
    editorFocused: !!active?.closest?.('.ProseMirror'),
    anyEditableFocused: !!active?.matches?.('input,textarea,[contenteditable="true"]') || !!active?.closest?.('[contenteditable="true"]'),
    unsent: !!root?.querySelector('[data-personal-composer-unsent]'),
    queued: root?.querySelector('[data-personal-composer-queued]')?.getAttribute('aria-label') ?? null,
    stop: stop ? { ...box(stop), label: stop.getAttribute('aria-label') } : null,
    stored: localStorage.getItem(KEY),
    scroller: s ? { clientHeight: s.clientHeight, scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, gap: s.scrollHeight - s.scrollTop - s.clientHeight } : null,
    innerHeight,
  }
})()`

function save(result, harness, options) {
  return async (name) => {
    const path = await harness.screenshot(`composer-collapse-${options.userAgent}-${name}`)
    mkdirSync('/tmp', { recursive: true })
    const target = `/tmp/composer-collapse-${options.userAgent}-${name}.png`
    copyFileSync(path, target)
    result.screenshots.push(target)
    return target
  }
}

export async function runComposerCollapse(harness, options, result, { delay, waitUntil, touchAt }) {
  if (process.env.PROMA_DEV_DATA_DIR_NAME !== '.proma-dev-fixture') throw new Error('composer-collapse suite requires isolated fixture')
  const client = harness.client
  const shot = save(result, harness, options)
  const state = () => client.evaluate(STATE)
  const step = (name, extra = {}) => result.steps.push({ name, ok: true, ...extra })
  const fail = (message, detail) => { throw new Error(`${message}: ${JSON.stringify(detail)}`) }
  const tap = async (selector, label) => {
    const point = await waitUntil(client, `(() => {
      const n = document.querySelector(${q(selector)}); if (!n) return false
      n.scrollIntoView({ block: 'nearest', behavior: 'instant' })
      const r = n.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2
      return document.elementFromPoint(x, y)?.closest(${q(selector)}) === n ? { x, y, w: r.width, h: r.height } : false
    })()`, 5000)
    await touchAt(client, point.x, point.y)
    return { label, ...point }
  }
  const openFixture = async () => {
    await harness.navigate('/app/')
    if (options.userAgent !== 'desktop') await harness.openSession('Fixture A / 置顶会话')
    else await client.evaluate(`document.querySelector('[data-session-switch-id]')?.click()`)
    await client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen`)
    await delay(350)
    await waitUntil(client, `Boolean(document.querySelector('[data-message-role="assistant"]')) && Boolean(document.querySelector('[data-input-mode="agent"] .ProseMirror'))`, 15_000)
    await delay(300)
  }
  // After a toggle the message list must still follow new content (use-stick-to-bottom lock not lost):
  // grow the content wrapper like a streaming reply would and measure the distance from the bottom.
  const followProbe = async (label, growth = 400) => {
    await client.evaluate(`(() => {
      const m=[...document.querySelectorAll('[data-message-role]')].at(-1); let s=m.parentElement
      while(s&&!/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s=s.parentElement
      const probe=document.createElement('div'); probe.dataset.ccGrowth='true'; probe.style.height='${growth}px'; s.firstElementChild.appendChild(probe); return true
    })()`)
    await delay(500)
    const gap = await client.evaluate(`(() => { const m=[...document.querySelectorAll('[data-message-role]')].at(-1); let s=m.parentElement; while(s&&!/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s=s.parentElement; const g=s.scrollHeight-s.scrollTop-s.clientHeight; document.querySelector('[data-cc-growth]')?.remove(); return g })()`)
    await delay(200)
    if (gap > 4) fail(`message list stopped following new content after ${label}`, { gap, growth })
    return gap
  }
  const clearDraft = async () => {
    await client.evaluate(`(() => { const e = document.querySelector('[data-input-mode="agent"] .ProseMirror'); e.focus(); window.getSelection().selectAllChildren(e); document.execCommand('delete'); e.blur(); return true })()`)
    await waitUntil(client, `!(document.querySelector('[data-input-mode="agent"] .ProseMirror')?.textContent||'').trim() && !document.querySelector('[data-input-mode="agent"] [data-mention-quote]')`, 4000)
  }

  // ----- desktop: the collapse feature must be absent even if the stored flag says collapsed -----
  if (options.userAgent === 'desktop') {
    await openFixture()
    await client.evaluate(`localStorage.setItem(${q(KEY)}, '1'); true`)
    await harness.navigate('/app/')
    await client.evaluate(`document.querySelector('[data-session-switch-id]')?.click(); true`)
    await waitUntil(client, `Boolean(document.querySelector('[data-input-mode="agent"] .ProseMirror'))`, 15_000)
    await delay(500)
    const desktop = await client.evaluate(`(() => {
      const e = document.querySelector('[data-input-mode="agent"] .ProseMirror'); const r = e.getBoundingClientRect()
      return { webRemote: window.__PROMA_WEB_REMOTE__ === true, width: innerWidth, wrapper: !!document.querySelector('[data-personal-composer-collapse]'), button: !!document.querySelector('[data-personal-composer-collapse-button]'), bar: !!document.querySelector('[data-personal-composer-bar]'), editorVisible: r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden', inert: !!e.closest('[inert]') }
    })()`)
    if (!desktop.webRemote || desktop.wrapper || desktop.button || desktop.bar || !desktop.editorVisible || desktop.inert) fail('desktop composer affected', desktop)
    await client.evaluate(`localStorage.removeItem(${q(KEY)}); true`)
    result.composerCollapse = { desktop }
    result.screenshots.push(await shot('unchanged'))
    step('composer-collapse-desktop-unchanged', desktop)
    return
  }

  // ----- phone: fixture session with history -----
  await openFixture()
  await client.evaluate(`localStorage.removeItem(${q(KEY)}); true`)
  await harness.navigate('/app/')
  await harness.openSession('Fixture A / 置顶会话')
  await client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen`)
  await waitUntil(client, `Boolean(document.querySelector('[data-message-role="assistant"]')) && Boolean(document.querySelector('[data-personal-composer-collapse-button]'))`, 15_000)
  await delay(500)
  const sessionId = await client.evaluate(`document.querySelector('.agent-session-item-active')?.getAttribute('data-session-switch-id') || null`)
  if (!sessionId) throw new Error('active fixture session id not found')
  await clearDraft()
  const cc = { sessionId: sessionId.slice(0, 8) }
  result.composerCollapse = cc

  // 1. expanded: collapse button touch target >= 44x44, no bar, scroll to bottom
  const expandedAtBottom = await client.evaluate(`(() => { const m=[...document.querySelectorAll('[data-message-role]')].at(-1); let s=m.parentElement; while(s&&!/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s=s.parentElement; s.scrollTop=s.scrollHeight; return true })()`)
  await delay(300)
  const expanded = await state()
  if (!expanded.present || expanded.collapsed !== 'false' || expanded.bar || !expanded.button || expanded.button.w < 44 || expanded.button.h < 44 || expanded.button.label !== '收起输入框' || expanded.body?.inert || expanded.body?.ariaHidden) fail('expanded state invalid', expanded)
  if (!expanded.scroller || expanded.scroller.gap > 2) fail('not at bottom before collapse', expanded.scroller)
  cc.expanded = { button: expanded.button, scroller: expanded.scroller, scrollable: expanded.scroller.scrollHeight > expanded.scroller.clientHeight }
  if (!cc.expanded.scrollable) fail('fixture session is not scrollable; bottom-follow cannot be asserted', expanded.scroller)
  result.screenshots.push(await shot('expanded'))
  step('composer-collapse-expanded-button-44', { button: expanded.button })

  // 2. draft + focus, then collapse by touch: blur, hidden, messages taller, still at bottom
  const MARKER = `collapse-draft-${Date.now().toString(36)}`
  // The page's touch focus guard blurs programmatic focus: focus the editor by a real touch, like a user.
  await tap('[data-input-mode="agent"] .ProseMirror', 'focus-editor')
  await delay(250)
  await client.evaluate(`document.execCommand('insertText', false, ${q(MARKER)})`)
  await delay(600)
  const typed = await state()
  if (!typed.editorFocused || !typed.editorText?.includes(MARKER)) fail('draft not typed/focused', typed)
  await tap('[data-personal-composer-collapse-button]', 'collapse')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') !== null`, 4000)
  await delay(450)
  const collapsed = await state()
  if (collapsed.collapsed !== 'true' || !collapsed.bar || collapsed.bar.h < 44 || collapsed.bar.h > 48.5) fail('collapsed bar geometry invalid', collapsed)
  if (collapsed.editorFocused || collapsed.anyEditableFocused) fail('editor kept focus after collapse', collapsed)
  if (!collapsed.body?.inert || collapsed.body?.ariaHidden !== 'true' || collapsed.body?.height > 1) fail('body not hidden/inert', collapsed.body)
  if (!collapsed.editorText?.includes(MARKER)) fail('draft lost on collapse', collapsed)
  if (!collapsed.unsent) fail('unsent dot missing with draft', collapsed)
  if (collapsed.stored !== '1') fail('localStorage not persisted', collapsed)
  const gain = collapsed.scroller.clientHeight - expanded.scroller.clientHeight
  if (gain < 40) fail('message area did not grow', { before: expanded.scroller, after: collapsed.scroller })
  if (collapsed.scroller.gap > 4) fail('lost bottom after collapse', collapsed.scroller)
  Object.assign(cc, { collapsed: { bar: collapsed.bar, barText: collapsed.barText, scroller: collapsed.scroller }, messageAreaGain: Math.round(gain) })
  cc.followAfterCollapse = await followProbe('collapse')
  result.screenshots.push(await shot('collapsed'))
  step('composer-collapse-collapsed-bar-draft-kept-blurred', { barHeight: collapsed.bar.h, gain: Math.round(gain), gap: collapsed.scroller.gap })

  // 3. expand button: expands only, no keyboard (nothing editable focused), draft kept, layout restored
  await tap('[data-personal-composer-expand]', 'expand')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') === null`, 4000)
  await delay(450)
  const reopened = await state()
  if (reopened.collapsed !== 'false' || reopened.editorFocused || reopened.anyEditableFocused) fail('expand button focused editor', reopened)
  if (!reopened.editorText?.includes(MARKER) || reopened.body?.inert || reopened.body?.ariaHidden || reopened.stored !== null) fail('expand state invalid', reopened)
  if (Math.abs(reopened.scroller.clientHeight - expanded.scroller.clientHeight) > 2 || reopened.scroller.gap > 4) fail('layout not restored after expand', { before: expanded.scroller, after: reopened.scroller })
  cc.followAfterExpand = await followProbe('expand')
  step('composer-collapse-expand-button-no-keyboard')

  // 4. open area: expands and focuses (keyboard)
  await tap('[data-personal-composer-collapse-button]', 'collapse-again')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') !== null`, 4000)
  await delay(450)
  await tap('[data-personal-composer-open]', 'open')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') === null`, 4000)
  await delay(450)
  const focused = await state()
  if (focused.collapsed !== 'false' || !focused.editorFocused || !focused.editorText?.includes(MARKER)) fail('open area did not focus editor', focused)
  step('composer-collapse-open-area-focuses')
  await client.evaluate(`document.activeElement?.blur(); true`)

  // 5. selection quote while collapsed: auto-expand, chip visible, no keyboard
  await clearDraft()
  await delay(300)
  await tap('[data-personal-composer-collapse-button]', 'collapse-for-quote')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') !== null`, 4000)
  await delay(450)
  const noDot = await state()
  if (noDot.unsent) fail('unsent dot shown with empty draft', noDot)
  step('composer-collapse-no-dot-when-empty')
  await client.evaluate(`(() => {
    let m, n
    for (const candidate of [...document.querySelectorAll('[data-message-role="assistant"]')].reverse()) {
      const w = document.createTreeWalker(candidate, NodeFilter.SHOW_TEXT)
      while (n = w.nextNode()) { if (n.textContent.includes('fixture')) { m = candidate; window.__ccText = n; break } }
      if (m) break
    }
    if (!m) throw Error('fixture text not found: ' + [...document.querySelectorAll('[data-message-role]')].map((x) => x.dataset.messageRole + ':' + (x.innerText || '').slice(0, 40)).join(' | '))
    m.dataset.quoteProbe = 'true'; m.scrollIntoView({ block: 'center' })
    window.getSelection()?.removeAllRanges(); document.activeElement?.blur()
    const r = document.createRange(); r.setStart(window.__ccText, 0); r.setEnd(window.__ccText, 7); window.getSelection().addRange(r)
    return true
  })()`)
  await waitUntil(client, `Boolean(document.querySelector('[data-selection-action-popover]'))`, 5000)
  await delay(550)
  const popoverButton = await waitUntil(client, `(() => { const b=document.querySelector('[data-selection-action-popover] button'); if(!b) return false; const r=b.getBoundingClientRect(); const x=r.left+r.width/2,y=r.top+r.height/2; return document.elementFromPoint(x,y)?.closest('button')===b?{x,y}:false })()`, 4000)
  await touchAt(client, popoverButton.x, popoverButton.y)
  await waitUntil(client, `Boolean(document.querySelector('[data-input-mode="agent"] [data-mention-quote]'))`, 4000)
  await delay(450)
  const quoted = await state()
  const chip = await client.evaluate(`(() => { const c=document.querySelector('[data-input-mode="agent"] [data-mention-quote]'); const r=c.getBoundingClientRect(); return { visible: r.width>0 && r.height>0 && r.top>=0 && r.bottom<=innerHeight && getComputedStyle(c).visibility!=='hidden' } })()`)
  if (quoted.collapsed !== 'false' || quoted.bar || quoted.editorFocused || quoted.anyEditableFocused || quoted.stored !== null || !chip.visible) fail('quote did not auto-expand without keyboard', { quoted, chip })
  step('composer-collapse-quote-chip-auto-expand-no-keyboard')
  await client.evaluate(`window.getSelection()?.removeAllRanges(); true`)
  await clearDraft()

  // 6. running + collapsed: stop button in the bar (fake run injected into the page only)
  await tap('[data-personal-composer-collapse-button]', 'collapse-for-stop')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') !== null`, 4000)
  await delay(450)
  await client.evaluate(`(() => {
    window.__ccStopCalls = []
    window.electronAPI.stopAgent = (id) => { window.__ccStopCalls.push(id); return Promise.resolve() }
    const original = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) { if (String(this.url).includes('/api/ipc')) window.__ccSocket = this; return original.call(this, data) }
    return window.electronAPI.listAgentWorkspaces().then(() => { WebSocket.prototype.send = original; return !!window.__ccSocket })
  })()`).then((ok) => { if (!ok) throw new Error('ipc socket not captured') })
  await client.evaluate(`(() => { const ws = window.__ccSocket; ws.onmessage.call(ws, new MessageEvent('message', { data: JSON.stringify({ type: 'event', channel: 'agent:stream:event', value: { sessionId: ${q(sessionId)}, payload: { kind: 'proma_event', event: { type: 'run_started', startedAt: Date.now(), runGeneration: 1 } } } }) })); return true })()`)
  await waitUntil(client, `(() => { const b=document.querySelector('[data-personal-composer-stop]'); if(!b) return false; const r=b.getBoundingClientRect(); return r.width>=44 && r.height>=44 && getComputedStyle(b).visibility==='visible' })()`, 8000)
  const running = await state()
  if (running.collapsed !== 'true' || !running.stop || running.stop.label !== '停止 Agent' || running.stop.w < 44 || running.stop.h < 44) fail('stop button missing in collapsed bar', running)
  result.screenshots.push(await shot('running-collapsed'))
  await tap('[data-personal-composer-stop]', 'stop')
  await waitUntil(client, `window.__ccStopCalls.length === 1`, 4000)
  await waitUntil(client, `document.querySelector('[data-personal-composer-stop]')?.getAttribute('aria-label') === '再次停止 Agent'`, 4000)
  const stopCalls = await client.evaluate(`window.__ccStopCalls`)
  if (stopCalls.length !== 1 || stopCalls[0] !== sessionId) fail('stop not forwarded', stopCalls)
  cc.running = { stop: running.stop, stopCalls: stopCalls.length }
  step('composer-collapse-running-stop-in-collapsed-bar')

  // 6b. queued messages: the strip moves above the bar and stays visible/operable (snapshot stubbed in the page only)
  await client.evaluate(`(() => {
    const sid = ${q(sessionId)}
    window.electronAPI.getQueuedAgentMessagesBatch = async () => ({ [sid]: [{ queuedAt: Date.now(), input: { queueMessageId: 'cc-queued-1', userMessage: 'COLLAPSE_QUEUED_PROBE', rawUserMessage: 'COLLAPSE_QUEUED_PROBE', additionalDirectories: [] } }] })
    return true
  })()`)
  await client.evaluate(`window.__PROMA_WEB_REMOTE_RECOVER()`)
  await waitUntil(client, `!!document.querySelector('[data-personal-composer-queue]')`, 6000)
  await delay(400)
  const queue = await client.evaluate(`(() => {
    const strip = document.querySelector('[data-personal-composer-queue]'); const bar = document.querySelector('[data-personal-composer-bar]')
    const sr = strip.getBoundingClientRect(), br = bar.getBoundingClientRect()
    const buttons = [...strip.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; return { w: r.width, h: r.height, hit: document.elementFromPoint(x, y)?.closest('button') === b } })
    return { text: strip.innerText.includes('COLLAPSE_QUEUED_PROBE'), visible: sr.width > 0 && sr.height > 0 && sr.top >= 0 && sr.bottom <= innerHeight, aboveBar: sr.bottom <= br.top + 1, buttons, badge: document.querySelector('[data-personal-composer-queued]')?.getAttribute('aria-label') || null, inBody: !!document.querySelector('[data-personal-composer-body] [data-personal-composer-queue]') }
  })()`)
  if (!queue.text || !queue.visible || !queue.aboveBar || queue.buttons.length < 2 || queue.buttons.some((b) => !b.hit) || queue.badge !== '1 条排队消息') fail('queued strip not visible/operable while collapsed', queue)
  cc.queue = queue
  result.screenshots.push(await shot('queue-collapsed'))
  await tap('[data-personal-composer-expand]', 'expand-with-queue')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') === null`, 4000)
  await delay(450)
  const queueExpanded = await client.evaluate(`({ stripOutside: !!document.querySelector('[data-personal-composer-queue]'), inBox: (document.querySelector('[data-personal-composer-body]')?.innerText || '').includes('COLLAPSE_QUEUED_PROBE') })`)
  if (queueExpanded.stripOutside || !queueExpanded.inBox) fail('queued strip not back inside the expanded composer', queueExpanded)
  await tap('[data-personal-composer-collapse-button]', 'collapse-after-queue')
  await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') !== null`, 4000)
  await delay(450)
  step('composer-collapse-queue-strip-visible-operable', { buttons: queue.buttons.length })

  // 7. reload: state persists (still collapsed, fake run gone)
  await harness.navigate('/app/')
  await harness.openSession('Fixture A / 置顶会话')
  await client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen`)
  await waitUntil(client, `Boolean(document.querySelector('[data-message-role="assistant"]')) && Boolean(document.querySelector('[data-personal-composer-bar]'))`, 15_000)
  await delay(500)
  const reloaded = await state()
  if (reloaded.collapsed !== 'true' || reloaded.stored !== '1' || reloaded.stop || !reloaded.body?.inert) fail('collapsed state lost after reload', reloaded)
  cc.reloaded = { collapsed: reloaded.collapsed, stored: reloaded.stored }
  step('composer-collapse-persists-after-reload')

  // 8. owned harness session + seeded workspace-move banner: banner stays visible above the bar; attachment auto-expands
  const spaces = await client.evaluate(`window.electronAPI.listAgentWorkspaces()`)
  const source = spaces.find((w) => w.id === 'fixture-a') ?? spaces[0]
  const target = spaces.find((w) => w.id !== source?.id && ['fixture-a', 'fixture-b'].includes(w.id))
  if (!source || !target) throw new Error('fixture workspaces for banner step missing')
  const title = `${OWNER_PREFIX}${Date.now()}`
  const session = await harness.createHarnessSessionRaw(title, source.id)
  const root = join(homedir(), '.proma-dev-fixture')
  const routeFile = join(root, 'personal-workspace-routing', `${session.id}.json`)
  // The move banner needs routing enabled in the fixture; create the settings file only if absent and remove it afterwards.
  const settingsFile = join(root, 'personal-settings.json')
  let createdSettings = false
  try {
    if (!existsSync(settingsFile)) {
      writeFileSync(settingsFile, JSON.stringify({ workspaceRouting: { enabled: true } }), { mode: 0o600, flag: 'wx' })
      createdSettings = true
    } else if (!readFileSync(settingsFile, 'utf8').includes('"enabled": true') && !readFileSync(settingsFile, 'utf8').includes('"enabled":true')) {
      throw new Error('fixture personal-settings.json exists without workspaceRouting enabled; refusing to modify it')
    }
    if (!session.title.startsWith(OWNER_PREFIX)) throw new Error('not an owned collapse session')
    mkdirSync(join(root, 'personal-workspace-routing'), { recursive: true, mode: 0o700 })
    const directory = spaces.filter((w) => w.id !== session.workspaceId && (!w.externalAccess || ['read-write', 'read-only'].includes(w.externalAccess))).map((w) => ({ slug: w.slug, name: w.name }))
    writeFileSync(routeFile, JSON.stringify({ version: 1, workspaceId: session.workspaceId, directory, suggestion: { workspace: target.slug, reason: 'Deterministic composer-collapse harness; explicit ongoing project', status: 'pending' } }), { mode: 0o600, flag: 'wx' })
    await harness.navigate('/app/')
    await harness.openSession(session.title)
    await client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen`)
    await waitUntil(client, `Boolean(document.querySelector(${q(BANNER_SELECTOR)})) && Boolean(document.querySelector('[data-personal-composer-bar]'))`, 15_000).catch(async (error) => {
      throw new Error(`${error.message}; diag=${JSON.stringify(await client.evaluate(`({banner:!!document.querySelector(${q(BANNER_SELECTOR)}),bar:!!document.querySelector('[data-personal-composer-bar]'),active:document.querySelector('.agent-session-item-active')?.innerText?.slice(0,60)||null,stored:localStorage.getItem(${q(KEY)}),move:window.electronAPI.getPersonalWorkspaceMove(${q(session.id)}).then(x=>x&&x.status).catch(e=>String(e))})`).catch((e) => String(e)))}`)
    })
    await delay(500)
    const banner = await client.evaluate(`(() => {
      const b = document.querySelector(${q(BANNER_SELECTOR)}); const bar = document.querySelector('[data-personal-composer-bar]')
      const br = b.getBoundingClientRect(), ar = bar.getBoundingClientRect()
      const action = b.querySelector('[data-personal-workspace-move-action="move"]'); const x = action.getBoundingClientRect()
      const px = x.left + x.width / 2, py = x.top + x.height / 2
      return { visible: br.width > 0 && br.height > 0 && br.top >= 0 && br.bottom <= innerHeight && getComputedStyle(b).visibility !== 'hidden', aboveBar: br.bottom <= ar.top + 1, actionHit: document.elementFromPoint(px, py)?.closest('[data-personal-workspace-move-action="move"]') === action, banner: { y: br.y, h: br.height }, bar: { y: ar.y, h: ar.height } }
    })()`)
    if (!banner.visible || !banner.aboveBar || !banner.actionHit) fail('banner not visible/operable while collapsed', banner)
    cc.banner = banner
    result.screenshots.push(await shot('banner-collapsed'))
    step('composer-collapse-banner-visible-operable', banner)

    // attachment while collapsed (programmatic click: the paperclip is inert/hidden by design)
    const filePath = join('/tmp', `composer-collapse-attachment-${Date.now()}.txt`)
    writeFileSync(filePath, 'COMPOSER_COLLAPSE_ATTACHMENT\n')
    try {
      const clicked = await client.evaluate(`(() => { const b=[...document.querySelectorAll('button,[role="button"]')].find((n)=>n.getAttribute('aria-label')==='附加文件或文件夹'); if(!b) return false; b.click(); return true })()`)
      if (!clicked) throw new Error('attach button not found')
      await waitUntil(client, `Boolean(document.querySelector('input[type="file"][accept^="image/*"]'))`, 5000)
      const documentNode = await client.command('DOM.getDocument', { depth: -1 })
      const query = await client.command('DOM.querySelector', { nodeId: documentNode.root.nodeId, selector: 'input[type="file"][accept^="image/*"]' })
      if (!query.nodeId) throw new Error('file input missing')
      await client.command('DOM.setFileInputFiles', { nodeId: query.nodeId, files: [filePath] })
      await waitUntil(client, `document.querySelector('[data-personal-composer-bar]') === null && (document.querySelector('[data-input-mode="agent"]')?.innerText || '').includes('attachments/compo')`, 20_000).catch(async (error) => {
        throw new Error(`${error.message}; diag=${JSON.stringify(await client.evaluate(`({bar:!!document.querySelector('[data-personal-composer-bar]'),stored:localStorage.getItem(${q(KEY)}),text:(document.querySelector('[data-input-mode="agent"]')?.innerText||'').slice(0,300),toasts:[...document.querySelectorAll('[data-sonner-toast]')].map(n=>n.innerText.slice(0,120)),inputs:[...document.querySelectorAll('input[type=file]')].map(n=>n.files.length)})`))}`)
      })
      await delay(450)
      const attached = await state()
      if (attached.collapsed !== 'false' || attached.editorFocused || attached.anyEditableFocused || attached.stored !== null) fail('attachment did not auto-expand without keyboard', attached)
      step('composer-collapse-attachment-auto-expand-no-keyboard')
    } finally {
      rmSync(filePath, { force: true })
    }
  } finally {
    // Remove only the files this suite created for its own session.
    if (existsSync(routeFile)) rmSync(routeFile, { force: true })
    if (createdSettings) rmSync(settingsFile, { force: true })
  }
}
