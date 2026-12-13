// Theme palette regression (desktop-width and phone Web Remote). Isolated fixture only; never starts a model request.
// The page cannot change settings (settings:update is denied for Web Remote), so palette/mode are switched by
// editing the fixture's own settings.json (read-modify-write, restored in `finally`) and reloading, plus a
// simulated `settings:theme-settings-changed` push for the live-update path.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildVariableDeclarations,
  colorToHex,
  validatePalette,
} from '../../apps/electron/src/renderer/themes/personal-palette-format.ts'

const q = JSON.stringify
const PALETTE_ID = 'nier-automata'
const PALETTE_FILE = new URL('../../apps/electron/src/renderer/themes/personal/nier-automata.json', import.meta.url)
// Default palette values straight from globals.css (:root / .dark); the default palette must not change.
const DEFAULT_VARS = {
  light: { '--background': '0 0% 100%', '--content-area': '0 0% 100%', '--sidebar-surface': '60 14.3% 98.6%', '--primary': '0 0% 9%', '--code-bg': '210 13% 12%' },
  dark: { '--background': '0 0% 10%', '--content-area': '0 0% 7%', '--sidebar-surface': '0 0% 10%', '--primary': '0 0% 98%', '--code-bg': '210 13% 12%' },
}
const CODE_MARKDOWN = [
  '配色代码块预览（fixture，无真实数据）：',
  '',
  '```ts',
  '// compute total',
  'export async function total(items: Array<{ price: number }>, rate = 0.2): Promise<number> {',
  '  const raw = items.reduce((sum, item) => sum + item.price, 0)',
  "  return raw > 100 ? Math.round(raw * (1 + rate)) : raw",
  '}',
  '```',
  '',
  '```python',
  '# comment',
  'def f(a: int, b="x") -> None:',
  '    print(f"{a}", b)',
  '```',
  '',
  '行内 `code` 与 **加粗** 文本。',
].join('\n')

function hexToRgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const near = (actual, expectedHex, tolerance = 3) => Array.isArray(actual) && hexToRgb(expectedHex).every((value, index) => Math.abs(value - actual[index]) <= tolerance)

// Computed sample of the regions we care about; every colour is returned as [r, g, b] (alpha-less).
const SAMPLE = `(() => {
  const rgb = (value) => { const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?/.exec(value || ''); return m && Number(m[4] ?? 1) > 0 ? [Number(m[1]), Number(m[2]), Number(m[3])] : null }
  const bg = (node) => { for (let n = node; n; n = n.parentElement) { const v = getComputedStyle(n).backgroundColor; if (v && !/rgba\\(0, 0, 0, 0\\)|transparent/.test(v)) return rgb(v) } return null }
  const root = document.documentElement
  const css = (name) => getComputedStyle(root).getPropertyValue(name).trim()
  const assistant = [...document.querySelectorAll('[data-message-role="assistant"]')].at(-1)
  const pre = document.querySelector('.code-block-wrapper pre.shiki')
  const tokenColor = (text) => { const span = [...(pre?.querySelectorAll('span') ?? [])].find((s) => s.textContent === text); return span ? rgb(getComputedStyle(span).color) : null }
  const sidebar = document.querySelector('[data-web-remote-sidebar="left"]')
  const composer = document.querySelector('[data-input-mode="agent"]')
  const xtermRows = document.querySelector('[data-web-remote-terminal] .xterm-rows')
  const xtermViewport = document.querySelector('[data-web-remote-terminal] .xterm-viewport')
  return {
    classes: [...root.classList].sort(),
    attribute: root.getAttribute('data-theme-palette'),
    codeTheme: root.getAttribute('data-code-theme'),
    stored: localStorage.getItem('proma-theme-palette'),
    vars: Object.fromEntries(['--background', '--content-area', '--sidebar-surface', '--primary', '--code-bg', '--destructive', '--input-surface'].map((n) => [n, css(n)])),
    body: bg(document.body),
    bodyText: rgb(getComputedStyle(document.body).color),
    sidebarPresent: Boolean(sidebar),
    composerPresent: Boolean(composer),
    backgrounds: (() => { const counts = {}; for (const n of document.querySelectorAll('*')) { const v = rgb(getComputedStyle(n).backgroundColor); if (v) counts[v.join(',')] = (counts[v.join(',')] || 0) + 1 } return counts })(),
    assistantText: assistant ? rgb(getComputedStyle(assistant).color) : null,
    codeBg: pre ? bg(pre) : null,
    codeKeyword: tokenColor('export'),
    codeComment: tokenColor('// compute total'),
    codeBlocks: document.querySelectorAll('.code-block-wrapper').length,
    // xterm 6 paints the theme background on the scrollable element (the viewport keeps xterm.css black underneath).
    terminalBg: (() => { const n = document.querySelector('[data-web-remote-terminal] .xterm-scrollable-element'); return n ? rgb(getComputedStyle(n).backgroundColor) : null })(),
    terminalFg: xtermRows ? rgb(getComputedStyle(xtermRows).color) : null,
    terminalNodes: xtermRows ? { rows: getComputedStyle(xtermRows).backgroundColor, viewport: xtermViewport ? getComputedStyle(xtermViewport).backgroundColor : null } : null,
    terminalContainer: document.querySelector('[data-web-remote-terminal]') ? bg(document.querySelector('[data-web-remote-terminal]')) : null,
    colorScheme: getComputedStyle(root).colorScheme,
  }
})()`

export async function runPalette(harness, options, result, { delay, waitUntil, touchAt }) {
  if (process.env.PROMA_DEV_DATA_DIR_NAME !== '.proma-dev-fixture') throw new Error('palette suite requires isolated fixture')
  const client = harness.client
  const isDesktop = options.userAgent === 'desktop'
  const settingsPath = join(homedir(), '.proma-dev-fixture', 'settings.json')
  const palette = validatePalette(JSON.parse(readFileSync(PALETTE_FILE, 'utf-8')))
  const step = (name, extra = {}) => result.steps.push({ name, ok: true, ...extra })
  const shot = async (name) => {
    const path = await harness.screenshot(`theme-palette-${options.userAgent}-${name}`)
    const target = `/tmp/theme-palette-${options.userAgent}-${name}.png`
    copyFileSync(path, target)
    result.screenshots.push(target)
    return target
  }
  const readSettings = () => JSON.parse(readFileSync(settingsPath, 'utf-8'))
  const writeSettings = (patch) => {
    const next = { ...readSettings(), ...patch }
    for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key]
    writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`)
  }
  const original = readSettings()
  const originalMode = original.themeMode
  const hadPalette = Object.hasOwn(original, 'themePalette')
  const originalPalette = original.themePalette
  const checks = { combos: [], liveUpdate: null, deniedWrite: null, persistence: null, terminal: null }
  result.palette = checks
  const fail = (message, extra) => { throw new Error(`${message}${extra ? `: ${JSON.stringify(extra)}` : ''}`) }

  // Fixture session with a real fenced code block (JSONL is written before the page ever opens it).
  const title = `Web Remote Harness Palette ${Date.now()}`
  const session = await harness.createHarnessSessionRaw(title, 'fixture-a')
  const sessionFile = join(homedir(), '.proma-dev-fixture', 'agent-sessions', `${session.id}.jsonl`)
  const now = new Date().toISOString()
  const row = (type, index, text) => JSON.stringify({ type, uuid: `${session.id}-${type}-${index}`, timestamp: now, message: { content: [{ type: 'text', text }] }, parent_tool_use_id: null })
  writeFileSync(sessionFile, `${row('user', 1, '请展示配色预览')}\n${row('assistant', 1, CODE_MARKDOWN)}\n`)

  const openSession = async () => {
    if (isDesktop) {
      await waitUntil(client, `Boolean(document.querySelector('[data-session-switch-id=${q(session.id)}]'))`, 20_000)
      await client.evaluate(`document.querySelector('[data-session-switch-id=${q(session.id)}]')?.click()`)
    } else {
      await harness.openSession(title)
    }
    await client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen`)
    await waitUntil(client, `document.querySelectorAll('.code-block-wrapper').length >= 2`, 20_000)
    await delay(500)
  }

  const expectedFor = (paletteId, mode) => {
    if (paletteId === 'default') return null
    const colors = palette[mode]
    return {
      vars: Object.fromEntries(buildVariableDeclarations(colors).filter(([name]) => ['--background', '--content-area', '--sidebar-surface', '--primary', '--code-bg', '--destructive', '--input-surface'].includes(name))),
      body: colorToHex(colors.chrome),
      sidebar: colorToHex(colors.sidebar),
      composer: colorToHex(colors.messageSurface),
      text: colorToHex(colors.text),
      codeBg: colorToHex(colors.codeBackground),
    }
  }

  const verify = (sample, paletteId, mode) => {
    const errors = []
    const dark = mode === 'dark'
    if (sample.classes.includes('dark') !== dark) errors.push(`dark class ${sample.classes.includes('dark')} != ${dark}`)
    if (paletteId === 'default') {
      if (sample.classes.some((name) => name.startsWith('palette-')) || sample.attribute !== null || sample.codeTheme !== null) errors.push(`default palette left markers: ${JSON.stringify({ classes: sample.classes, attribute: sample.attribute, codeTheme: sample.codeTheme })}`)
      for (const [name, value] of Object.entries(DEFAULT_VARS[mode])) if (sample.vars[name] !== value) errors.push(`${name}=${sample.vars[name]} != ${value}`)
      if (sample.stored !== null) errors.push(`default palette cached ${sample.stored}`)
      // Default code blocks keep the existing dark code surface + github-dark tokens in both modes.
      if (!near(sample.codeBg, '#1b1f23', 2)) errors.push(`default code bg ${sample.codeBg}`)
    } else {
      const expected = expectedFor(paletteId, mode)
      if (!sample.classes.includes(`palette-${paletteId}`)) errors.push('missing palette class')
      if (sample.attribute !== paletteId) errors.push(`attribute ${sample.attribute}`)
      if (sample.stored !== paletteId) errors.push(`cache ${sample.stored}`)
      for (const [name, value] of Object.entries(expected.vars)) if (sample.vars[name] !== value) errors.push(`${name}=${sample.vars[name]} != ${value}`)
      if (!near(sample.body, expected.body)) errors.push(`body ${sample.body} != ${expected.body}`)
      // Surfaces that exist somewhere on the page: sidebar surface and composer (input) surface.
      const used = (hex) => Object.keys(sample.backgrounds).some((key) => near(key.split(',').map(Number), hex, 2))
      if (!used(expected.sidebar)) errors.push(`no element uses sidebar surface ${expected.sidebar}`)
      if (!used(expected.composer)) errors.push(`no element uses input surface ${expected.composer}`)
      if (!near(sample.bodyText, expected.text)) errors.push(`body text ${sample.bodyText} != ${expected.text}`)
      if (!near(sample.codeBg, expected.codeBg)) errors.push(`code bg ${sample.codeBg} != ${expected.codeBg}`)
      const wantTheme = dark ? 'github-dark' : 'github-light-high-contrast'
      if (sample.codeTheme !== wantTheme) errors.push(`code theme ${sample.codeTheme} != ${wantTheme}`)
      // Keyword colour per Shiki theme (github-light-high-contrast #a0111f, github-dark #f97583).
      if (!near(sample.codeKeyword, dark ? '#f97583' : '#a0111f')) errors.push(`code keyword ${sample.codeKeyword}`)
    }
    return errors
  }

  try {
    for (const mode of ['light', 'dark']) {
      for (const paletteId of ['default', PALETTE_ID]) {
        writeSettings({ themeMode: mode, themePalette: paletteId === 'default' ? undefined : paletteId })
        await harness.navigate('/app/')
        await waitUntil(client, `document.documentElement.classList.contains('dark') === ${mode === 'dark'} && (document.documentElement.getAttribute('data-theme-palette') === ${paletteId === 'default' ? 'null' : q(paletteId)})`, 20_000)
        await openSession()
        const sample = await client.evaluate(SAMPLE)
        const errors = verify(sample, paletteId, mode)
        checks.combos.push({ palette: paletteId, mode, ok: errors.length === 0, errors, sample })
        if (paletteId !== 'default' || mode === 'dark') await shot(`${paletteId === 'default' ? 'default' : 'nier'}-${mode}`)
        if (errors.length) fail(`palette ${paletteId}/${mode} mismatch`, errors)
        step(`palette-${paletteId}-${mode}-computed-styles`)
      }
    }

    // Persistence: reloading the NieR page again keeps the palette (settings are the source of truth, localStorage is the first-frame cache).
    writeSettings({ themeMode: 'light', themePalette: PALETTE_ID })
    await harness.navigate('/app/')
    await harness.navigate('/app/')
    await waitUntil(client, `document.documentElement.getAttribute('data-theme-palette') === ${q(PALETTE_ID)}`, 20_000)
    const stored = await client.evaluate(`localStorage.getItem('proma-theme-palette')`)
    checks.persistence = { reloadKeepsPalette: true, stored }
    if (stored !== PALETTE_ID) fail('palette cache missing after reload', { stored })
    step('palette-refresh-persists')

    // Unknown palette ids in settings fall back to default (first-frame cache is overwritten by the main-process value).
    writeSettings({ themeMode: 'light', themePalette: 'does-not-exist' })
    await harness.navigate('/app/')
    await waitUntil(client, `!document.documentElement.getAttribute('data-theme-palette') && !localStorage.getItem('proma-theme-palette')`, 20_000)
    checks.persistence.unknownFallsBack = true
    step('palette-unknown-id-falls-back-to-default')

    // Web Remote must not gain write access to appearance settings.
    writeSettings({ themeMode: 'light', themePalette: PALETTE_ID })
    await harness.navigate('/app/')
    await waitUntil(client, `document.documentElement.getAttribute('data-theme-palette') === ${q(PALETTE_ID)}`, 20_000)
    const denied = await client.evaluate(`window.__PROMA_WEB_REMOTE_INVOKE('settings:update', { themePalette: 'default' }).then(() => false, (e) => e?.denied === true)`)
    const afterDenied = readSettings()
    checks.deniedWrite = { denied, settingsUnchanged: afterDenied.themePalette === PALETTE_ID }
    if (!denied || afterDenied.themePalette !== PALETTE_ID) fail('settings:update must stay denied for Web Remote', checks.deniedWrite)
    step('palette-settings-update-denied-for-web-remote')

    // Settings page (desktop-width Web Remote): the picker shows the current palette but is read-only, like the other appearance writes.
    if (isDesktop) {
      await client.evaluate(`document.querySelector('button svg.lucide-settings')?.closest('button')?.click()`)
      await delay(800)
      await client.evaluate(`(() => { const n = [...document.querySelectorAll('button,div,span,a')].find((e) => (e.textContent || '').trim() === '外观设置' && e.children.length <= 2 && e.getBoundingClientRect().width > 0); n?.click(); return !!n })()`)
      await waitUntil(client, `!!document.querySelector('[data-theme-palette-picker]')`, 10_000)
      await delay(500)
      checks.settingsPage = await client.evaluate(`[...document.querySelectorAll('[data-palette-option]')].map((n) => ({ id: n.dataset.paletteOption, checked: n.getAttribute('aria-checked') === 'true', disabled: n.disabled }))`)
      await shot('nier-light-settings')
      const nier = checks.settingsPage.find((item) => item.id === PALETTE_ID)
      const other = checks.settingsPage.find((item) => item.id === 'default')
      if (!nier?.checked || !other || other.checked || !other.disabled) fail('settings picker must show NieR selected and block switching on Web Remote', checks.settingsPage)
      step('palette-settings-picker-shows-current-readonly')
      await client.evaluate(`(() => { const n = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '返回'); n?.click(); return !!n })()`)
      await delay(600)
    }

    // Live update: a theme-settings push (what the desktop sends on change) switches palette and mode without reload.
    await openSession()
    await client.evaluate(`(async () => {
      const original = WebSocket.prototype.send
      WebSocket.prototype.send = function (data) { window.__paletteSocket = this; return original.call(this, data) }
      await window.__PROMA_WEB_REMOTE_INVOKE('settings:get')
      WebSocket.prototype.send = original
    })()`)
    const push = (payload) => client.evaluate(`(() => { const ws = window.__paletteSocket; ws.onmessage.call(ws, new MessageEvent('message', { data: ${q(JSON.stringify({ type: 'event', channel: 'settings:theme-settings-changed', value: payload }))} })); return true })()`)
    await push({ themeMode: 'dark', themeStyle: 'default', themePalette: PALETTE_ID })
    await waitUntil(client, `document.documentElement.classList.contains('dark') && document.documentElement.getAttribute('data-code-theme') === 'github-dark'`, 5_000)
    await delay(700) // let colour transitions finish before sampling computed styles
    const live1 = await client.evaluate(SAMPLE)
    const live1Errors = verify(live1, PALETTE_ID, 'dark')
    await push({ themeMode: 'dark', themeStyle: 'default', themePalette: 'default' })
    await waitUntil(client, `!document.documentElement.getAttribute('data-theme-palette')`, 5_000)
    await delay(700)
    const live2 = await client.evaluate(SAMPLE)
    const live2Errors = verify(live2, 'default', 'dark')
    checks.liveUpdate = { toNierDark: live1Errors, toDefaultDark: live2Errors }
    if (live1Errors.length || live2Errors.length) fail('live palette update mismatch', checks.liveUpdate)
    step('palette-live-update-via-theme-settings-event')

    if (!isDesktop) {
      // Terminal on the phone page follows the palette, including live updates while it stays open.
      // The dev terminal fixture only accepts sessions titled `Web Remote Harness Terminal…` (fixture-a / fixture-b).
      const terminalTitle = `Web Remote Harness Terminal Palette ${Date.now()}`
      const terminalSession = await harness.createHarnessSessionRaw(terminalTitle, 'fixture-a')
      const restricted = await harness.createHarnessSessionRaw(`Web Remote Harness Terminal Palette restricted ${Date.now()}`, 'fixture-b')
      const fixture = (action, extra = {}) => client.evaluate(`fetch('/api/dev/terminal-fixture',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${q({ action, sessionId: terminalSession.id, ...extra })})}).then(async r=>{const body=await r.json();if(!r.ok)throw new Error('terminal fixture rejected status='+r.status+' stage='+body.stage);return body})`)
      writeSettings({ themeMode: 'light', themePalette: PALETTE_ID })
      await harness.navigate('/app/')
      await waitUntil(client, `document.documentElement.getAttribute('data-theme-palette') === ${q(PALETTE_ID)}`, 20_000)
      let started
      try {
        started = await fixture('start', { restrictedSessionId: restricted.id })
        await harness.openSession(terminalTitle)
        await waitUntil(client, `[...document.querySelectorAll('[role="tab"]')].some(n=>(n.textContent||'').includes('Mobile Terminal Fixture'))`, 15_000)
        await client.evaluate(`document.querySelector('[data-web-remote-mobile-topbar-title]')?.click()`)
        await waitUntil(client, `[...document.querySelectorAll('[data-web-remote-mobile-tab-menu] [role="menuitem"]')].some(n=>(n.textContent||'').includes('Mobile Terminal Fixture'))`, 5_000)
        const tab = await client.evaluate(`(() => {const n=[...document.querySelectorAll('[data-web-remote-mobile-tab-menu] [role="menuitem"]')].find(n=>(n.textContent||'').includes('Mobile Terminal Fixture')); const r=n.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
        await touchAt(client, tab.x, tab.y)
        await waitUntil(client, `!!document.querySelector('[data-web-remote-terminal] .xterm-viewport')`, 10_000)
        await waitUntil(client, `document.querySelector('[data-web-remote-terminal]')?.textContent.includes('DETACHED_OUTPUT')`, 10_000)
        const light = await client.evaluate(SAMPLE)
        const expectedLight = colorToHex(palette.light.terminalBackground)
        await shot('nier-light-terminal')
        // Re-install the socket capture (page has not reloaded) and flip to dark + default while the terminal stays open.
        await client.evaluate(`(async () => {
          const original = WebSocket.prototype.send
          WebSocket.prototype.send = function (data) { window.__paletteSocket = this; return original.call(this, data) }
          await window.__PROMA_WEB_REMOTE_INVOKE('settings:get')
          WebSocket.prototype.send = original
        })()`)
        await push({ themeMode: 'dark', themeStyle: 'default', themePalette: PALETTE_ID })
        await waitUntil(client, `document.documentElement.classList.contains('dark')`, 5_000)
        await delay(300)
        const dark = await client.evaluate(SAMPLE)
        const expectedDark = colorToHex(palette.dark.terminalBackground)
        await shot('nier-dark-terminal')
        await push({ themeMode: 'dark', themeStyle: 'default', themePalette: 'default' })
        await waitUntil(client, `!document.documentElement.getAttribute('data-theme-palette')`, 5_000)
        await delay(300)
        const back = await client.evaluate(SAMPLE)
        checks.terminal = { light: light.terminalBg, dark: dark.terminalBg, backToDefault: back.terminalBg, containerBackToDefault: back.terminalContainer }
        if (!near(light.terminalBg, expectedLight)) fail('terminal light background not NieR', { actual: light.terminalBg, expectedLight })
        if (!near(dark.terminalBg, expectedDark)) fail('terminal dark background not NieR (live update)', { actual: dark.terminalBg, expectedDark })
        if (!near(back.terminalBg, '#111113', 1) || !near(back.terminalContainer, '#111113', 1)) fail('terminal did not return to default colours', checks.terminal)
        step('palette-terminal-follows-palette-live')
      } finally {
        if (started) await fixture('cleanup', { terminalId: started.terminalId }).catch(() => { throw new Error('terminal fixture cleanup failed') })
      }
    }
  } finally {
    // Restore the fixture to the colour settings it had before the suite (default palette unless it had one).
    writeSettings({ themeMode: originalMode, themePalette: hadPalette ? originalPalette : undefined })
    result.paletteRestored = { themeMode: originalMode, hadPalette }
    if (!existsSync(settingsPath)) throw new Error('fixture settings.json disappeared')
  }
}
