import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { connect } from 'node:net'
import WebSocket from 'ws'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebRemoteAuth } from './web-remote-auth'

const eventBus = { on: () => () => {}, emit: () => {} }
mock.module('electron', () => ({ app: { isPackaged: false } }))
mock.module('../agent-service', () => ({
  agentEventBus: eventBus,
  isAgentSessionActive: () => false,
  listActiveAgentSessionSnapshots: () => [],
  queueAgentMessage: async () => {},
  runAgentHeadless: async () => {},
  stopAgent: () => {},
}))
mock.module('../agent-session-manager', () => ({
  getAgentSessionMeta: (id: string) => id === 's-1' ? ({ id: 's-1', title: '测试', workspaceId: 'ws-1', updatedAt: 1, channelId: 'c-1' }) : undefined,
  getAgentSessionSDKMessages: () => Array.from({ length: 1_200 }, (_, index) => ({ type: 'user', uuid: String(index), content: `message-${index}` })),
  listAgentSessions: () => [{ id: 's-1', title: '测试', workspaceId: 'ws-1', updatedAt: 1 }],
}))
mock.module('../agent-workspace-manager', () => ({ listAgentWorkspaces: () => [{ id: 'ws-1', name: '测试', slug: 'test', createdAt: 1, updatedAt: 1 }] }))
mock.module('../agent-permission-service', () => ({ permissionService: { getPendingRequests: () => [], respondToPermission: () => null } }))

let WebRemoteServer: typeof import('./web-remote-server').WebRemoteServer
let ensureViewportFitCover: typeof import('./web-remote-server').ensureViewportFitCover
let isWebRemoteEnabled: typeof import('./web-remote-service').isWebRemoteEnabled
let isWebRemoteConfigDirAllowed: typeof import('./web-remote-service').isWebRemoteConfigDirAllowed
let server: InstanceType<typeof WebRemoteServer>
let port: number
let cookie: string
let rendererDir: string
let webPreloadPath: string
let webPreloadSourcePaths: string[]
let allowPreloadRebuild = false
let iconDir: string
const ipcConnectionSources: Array<{ src?: string; page?: string }> = []
const iconFixtures: Record<string, Buffer> = {
  'apple-touch-icon.png': Buffer.from('fixture-apple-touch-icon'),
  'icon-192.png': Buffer.from('fixture-icon-192'),
  'icon-512.png': Buffer.from('fixture-icon-512'),
  'icon-512-maskable.png': Buffer.from('fixture-icon-512-maskable'),
}

beforeAll(async () => {
  const webRemoteServer = await import('./web-remote-server')
  WebRemoteServer = webRemoteServer.WebRemoteServer
  ensureViewportFitCover = webRemoteServer.ensureViewportFitCover
  isWebRemoteEnabled = (await import('./web-remote-service')).isWebRemoteEnabled
  isWebRemoteConfigDirAllowed = (await import('./web-remote-service')).isWebRemoteConfigDirAllowed
  const config = { enabled: true, allowedOrigin: 'https://proma.example', allowedWorkspaceIds: ['ws-1'], allowedTailscaleLogins: ['lee@example.com'], trustedTailscaleNodes: ['trusted-phone'] }
  const auth = new WebRemoteAuth(config, tempDir('proma-web-remote-server-'), async () => ({ Node: { ComputedName: 'trusted-phone' }, UserProfile: { LoginName: 'lee@example.com' } }))
  const code = auth.createPairingCode().code
  const paired = auth.pair(code, 'test')!
  cookie = `proma_web_remote=${paired.token}`
  rendererDir = tempDir('proma-web-remote-renderer-')
  mkdirSync(join(rendererDir, 'assets'))
  writeFileSync(join(rendererDir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="./assets/main-12345678.js"></script></body></html>')
  webPreloadPath = join(rendererDir, '../web-remote/preload.js')
  mkdirSync(join(rendererDir, '../web-remote'), { recursive: true })
  webPreloadSourcePaths = [join(rendererDir, 'preload-source.ts'), join(rendererDir, 'shim-source.ts')]
  for (const source of webPreloadSourcePaths) writeFileSync(source, 'source')
  writeFileSync(webPreloadPath, 'window.__PRELOAD__=true;'.repeat(200))
  writeFileSync(join(rendererDir, 'assets', 'main-12345678.js'), 'console.log("cached");'.repeat(200))
  iconDir = tempDir('proma-web-remote-icons-')
  for (const [filename, body] of Object.entries(iconFixtures)) writeFileSync(join(iconDir, filename), body)
  server = new WebRemoteServer({ config, auth, rendererDir, iconDir, pushDataDir: tempDir('proma-web-remote-push-server-'), webPreloadPath, webPreloadSourcePaths, buildWebPreload: () => {
    if (!allowPreloadRebuild) return { success: false, error: 'test rebuild disabled' }
    writeFileSync(webPreloadPath, 'window.__PRELOAD_RECOVERED__=true;'.repeat(200))
    return { success: true }
  }, ipcBridge: { attachWebSocket: (ws: WebSocket, _deviceId: string, source?: { src?: string; page?: string }) => { ipcConnectionSources.push(source ?? {}); ws.send(Buffer.from(JSON.stringify({ type: 'ready' }))) } } as never })
  await server.start(0)
  port = (server.httpServer.address() as { port: number }).port
})

const tempDirs: string[] = []
const tempDir = (prefix: string): string => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
afterAll(async () => { await server.stop(); for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }) })

describe('WebRemoteServer loopback integration', () => {
  test('根页面返回随机 nonce 一致的 CSP 与安全头，且无内联事件属性', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/`)
    const html = await response.text()
    const csp = response.headers.get('content-security-policy') || ''
    const styleNonce = html.match(/<style nonce="([^"]+)"/)?.[1]
    const scriptNonce = html.match(/<script nonce="([^"]+)"/)?.[1]
    expect(styleNonce).toBeString()
    expect(scriptNonce).toBe(styleNonce)
    expect(csp).toContain(`script-src 'nonce-${scriptNonce}'`)
    expect(csp).toContain(`style-src 'nonce-${scriptNonce}'`)
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain('wss://proma.example')
    expect(csp).toContain("manifest-src 'self'")
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(html).not.toContain('onclick=')
    expect(html).not.toContain('confirm(')
    expect(html).toContain('<meta name="theme-color" content="#f4f6fb" media="(prefers-color-scheme: light)">')
    expect(html).toContain('<meta name="theme-color" content="#101522" media="(prefers-color-scheme: dark)">')
    expect(html).not.toContain('name="theme-color" content="#2563eb"')
    expect(html).toContain('allowedRoles')
    expect(html).toContain('run_completed')
    expect(html).toContain('visibilitychange')
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">')
    const script = html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)?.[1]
    expect(script).toBeString()
    expect(() => new Function(script!)).not.toThrow()
  })

  test('WS ready 使用文本帧而非二进制帧', async () => {
    const received = await new Promise<{ text: string; isBinary: boolean }>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/api/stream`, { headers: { Cookie: cookie, Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com' } })
      const timer = setTimeout(() => { client.close(); reject(new Error('WS ready 超时')) }, 2_000)
      client.once('message', (data: Buffer, isBinary: boolean) => { clearTimeout(timer); resolve({ text: data.toString(), isBinary }); client.close() })
      client.once('error', reject)
    })
    expect(received.isBinary).toBe(false)
    expect(JSON.parse(received.text).type).toBe('ready')
  })

  test('Service Worker 路由公开且不包含数据；订阅登记必须鉴权并绑定当前设备', async () => {
    const sw = await fetch(`http://127.0.0.1:${port}/app/sw.js`)
    const script = await sw.text()
    expect(sw.status).toBe(200)
    expect(sw.headers.get('service-worker-allowed')).toBe('/app/')
    expect(script).toContain('skipWaiting')
    expect(script).toContain('clients.claim')
    expect(script).not.toContain('push-subscriptions')
    expect(script).toContain('/icon-192.png')
    const noAuth = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, { method: 'POST', headers: { Origin: 'https://proma.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: { endpoint: 'https://push.example/x', keys: { auth: 'a', p256dh: 'b' } } }) })
    expect(noAuth.status).toBe(401)
    const headers = { Cookie: cookie, Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com', 'Content-Type': 'application/json' }
    const key = await fetch(`http://127.0.0.1:${port}/api/push/key`, { headers })
    expect(key.status).toBe(200)
    expect(await key.json()).toHaveProperty('publicKey')
    const registered = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, { method: 'POST', headers, body: JSON.stringify({ label: 'test', subscription: { endpoint: 'https://push.example/test', keys: { auth: 'auth', p256dh: 'p256dh' } } }) })
    expect(registered.status).toBe(201)
    expect(await registered.json()).toEqual({ subscribed: true })
    const presence = await fetch(`http://127.0.0.1:${port}/api/push/presence`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 's-1', visible: true }) })
    expect(presence.status).toBe(204)
    const forbiddenPresence = await fetch(`http://127.0.0.1:${port}/api/push/presence`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 'outside-session', visible: true }) })
    expect(forbiddenPresence.status).toBe(404)
    const removed = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, { method: 'DELETE', headers })
    expect(removed.status).toBe(200)
    const afterRemoval = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, { headers })
    expect(await afterRemoval.json()).toEqual({ subscribed: false })
  })

  test('受信 Tailnet 设备的 WS 升级与连接后再次鉴权均通过', async () => {
    const received = await new Promise<{ text: string; isBinary: boolean }>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/api/stream`, { headers: { Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com', 'X-Forwarded-For': '100.90.1.2, 100.90.1.1' } })
      const timer = setTimeout(() => { client.close(); reject(new Error('受信设备 WS ready 超时')) }, 2_000)
      client.once('message', (data: Buffer, isBinary: boolean) => { clearTimeout(timer); resolve({ text: data.toString(), isBinary }); client.close() })
      client.once('error', reject)
    })
    expect(received.isBinary).toBe(false)
    expect(JSON.parse(received.text).type).toBe('ready')
  })

  test('受信 Tailnet 设备的 /api/ipc upgrade 记录 shim page 来源', async () => {
    const page = 'page-test-123456'
    const received = await new Promise<string>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/api/ipc?src=shim&page=${page}`, { headers: { Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com', 'X-Forwarded-For': '100.90.1.2' } })
      const timer = setTimeout(() => { client.close(); reject(new Error('受信设备 IPC WS ready 超时')) }, 2_000)
      client.once('message', (data: Buffer) => { clearTimeout(timer); resolve(data.toString()); client.close() })
      client.once('error', reject)
    })
    expect(JSON.parse(received).type).toBe('ready')
    expect(ipcConnectionSources.at(-1)).toEqual({ src: 'shim', page })
  })

  test('受信 Tailnet 设备的 API 与 /app/ 静态资源均通过，根页跳转到 /app/', async () => {
    const headers = { 'Tailscale-User-Login': 'lee@example.com', 'X-Forwarded-For': '100.90.1.2' }
    const api = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers })
    expect(api.status).toBe(200)
    const app = await fetch(`http://127.0.0.1:${port}/app/`, { headers })
    expect(app.status).toBe(200)
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual', headers })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/app/')
  })

  test('preload 独立于 renderer 输出目录并正常注入', async () => {
    const headers = { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' }
    const index = await fetch(`http://127.0.0.1:${port}/app/`, { headers })
    expect(index.status).toBe(200)
    expect(await index.text()).toContain('<script src="/app/preload.js"></script>')
    const preload = await fetch(`http://127.0.0.1:${port}/app/preload.js`, { headers })
    expect(preload.status).toBe(200)
    expect(await preload.text()).toContain('window.__PRELOAD__=true;')
  })

  test('/app/ 注入 manifest 与 apple-touch-icon 等 head 标签（renderer 源 HTML 本身没有），且各自只出现一次', async () => {
    const headers = { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' }
    const html = await (await fetch(`http://127.0.0.1:${port}/app/`, { headers })).text()
    const manifestLink = '<link rel="manifest" href="/manifest.webmanifest">'
    const appleTouchIconLink = '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'
    const faviconLink = '<link rel="icon" href="/icon.svg">'
    expect(html).toContain(manifestLink)
    expect(html).toContain(appleTouchIconLink)
    expect(html).toContain(faviconLink)
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1, viewport-fit=cover">')
    expect(html.match(/<meta\s+name="viewport"/gi)).toHaveLength(1)
    expect(html.split(manifestLink)).toHaveLength(2)
    expect(html.split(appleTouchIconLink)).toHaveLength(2)
    expect(html.split(faviconLink)).toHaveLength(2)
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"')
    expect(html).toContain('<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">')
    expect(html).toContain('<meta name="theme-color" content="#1a1a1a" media="(prefers-color-scheme: dark)">')
    expect(html).not.toContain('#2563eb')
    expect(html.indexOf(manifestLink)).toBeLessThan(html.indexOf('</head>'))
  })

  test('viewport-fit=cover 注入具备幂等性，并可补齐缺失的 viewport meta', () => {
    const existing = '<html><head><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" /></head></html>'
    expect(ensureViewportFitCover(existing)).toBe(existing)

    const missing = ensureViewportFitCover('<html><head><title>App</title></head></html>')
    expect(missing).toContain('<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover"></head>')
  })

  test('preload 缺失且开发模式重建失败时返回中文错误页而非空白页面', async () => {
    const headers = { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' }
    const backup = readFileSync(webPreloadPath)
    try {
      const { unlinkSync } = await import('node:fs')
      unlinkSync(webPreloadPath)
      const response = await fetch(`http://127.0.0.1:${port}/app/`, { headers })
      const html = await response.text()
      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(html).toContain('手机界面暂不可用')
      expect(html).toContain('bun scripts/personal/build-web-preload.ts')
      expect(html).toContain('test rebuild disabled')
    } finally {
      writeFileSync(webPreloadPath, backup)
    }
  })

  test('安装包内源文件缺失但产物存在时视为就绪，不触发开发模式重建', async () => {
    const dir = tempDir('proma-web-remote-packaged-')
    const packagedRendererDir = tempDir('proma-web-remote-packaged-renderer-')
    writeFileSync(join(packagedRendererDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>')
    const packagedPreloadDir = tempDir('proma-web-remote-packaged-preload-')
    const packagedWebPreloadPath = join(packagedPreloadDir, 'preload.js')
    writeFileSync(packagedWebPreloadPath, 'window.__PRELOAD__=true;')
    const missingSourcePaths = [join(packagedRendererDir, 'missing-preload-source.ts'), join(packagedRendererDir, 'missing-shim-source.ts')]
    let buildCalls = 0
    const config = { allowedOrigin: 'https://proma.example', allowedTailscaleLogins: ['lee@example.com'], trustedTailscaleNodes: ['trusted-phone'] }
    const packagedAuth = new WebRemoteAuth(config, dir, async () => ({ Node: { ComputedName: 'trusted-phone' }, UserProfile: { LoginName: 'lee@example.com' } }))
    const packagedServer = new WebRemoteServer({ config, auth: packagedAuth, rendererDir: packagedRendererDir, webPreloadPath: packagedWebPreloadPath, webPreloadSourcePaths: missingSourcePaths, buildWebPreload: () => { buildCalls++; return { success: false, error: '不应被调用' } } })
    await packagedServer.start(0)
    const packagedPort = (packagedServer.httpServer.address() as { port: number }).port
    try {
      const headers = { Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com', 'X-Forwarded-For': '100.90.1.2' }
      const response = await fetch(`http://127.0.0.1:${packagedPort}/app/`, { headers })
      expect(response.status).toBe(200)
      expect(buildCalls).toBe(0)
    } finally {
      await packagedServer.stop()
    }
  })

  test('安装包内源文件与产物均缺失时返回中文错误提示且不触发开发模式重建', async () => {
    const dir = tempDir('proma-web-remote-packaged-missing-')
    const packagedRendererDir = tempDir('proma-web-remote-packaged-missing-renderer-')
    writeFileSync(join(packagedRendererDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>')
    const packagedPreloadDir = tempDir('proma-web-remote-packaged-missing-preload-')
    const packagedWebPreloadPath = join(packagedPreloadDir, 'preload.js')
    const missingSourcePaths = [join(packagedRendererDir, 'missing-preload-source.ts'), join(packagedRendererDir, 'missing-shim-source.ts')]
    let buildCalls = 0
    const config = { allowedOrigin: 'https://proma.example', allowedTailscaleLogins: ['lee@example.com'], trustedTailscaleNodes: ['trusted-phone'] }
    const packagedAuth = new WebRemoteAuth(config, dir, async () => ({ Node: { ComputedName: 'trusted-phone' }, UserProfile: { LoginName: 'lee@example.com' } }))
    const packagedServer = new WebRemoteServer({ config, auth: packagedAuth, rendererDir: packagedRendererDir, webPreloadPath: packagedWebPreloadPath, webPreloadSourcePaths: missingSourcePaths, buildWebPreload: () => { buildCalls++; return { success: false, error: '不应被调用' } } })
    await packagedServer.start(0)
    const packagedPort = (packagedServer.httpServer.address() as { port: number }).port
    try {
      const headers = { Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com', 'X-Forwarded-For': '100.90.1.2' }
      const response = await fetch(`http://127.0.0.1:${packagedPort}/app/`, { headers })
      const html = await response.text()
      expect(response.status).toBe(503)
      expect(html).toContain('安装包')
      expect(buildCalls).toBe(0)
    } finally {
      await packagedServer.stop()
    }
  })

  test('开发模式访问 /app/ 时自动重建缺失的独立 preload', async () => {
    const headers = { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' }
    const backup = readFileSync(webPreloadPath)
    try {
      const { unlinkSync } = await import('node:fs')
      unlinkSync(webPreloadPath)
      allowPreloadRebuild = true
      const response = await fetch(`http://127.0.0.1:${port}/app/`, { headers })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('<script src="/app/preload.js"></script>')
      expect(readFileSync(webPreloadPath, 'utf8')).toContain('window.__PRELOAD_RECOVERED__=true;')
    } finally {
      allowPreloadRebuild = false
      writeFileSync(webPreloadPath, backup)
    }
  })

  test('完整界面静态资源提供压缩、长缓存和协商缓存', async () => {
    const headers = { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' }
    const asset = await fetch(`http://127.0.0.1:${port}/app/assets/main-12345678.js`, { headers: { ...headers, 'Accept-Encoding': 'br' } })
    expect(asset.status).toBe(200)
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(asset.headers.get('content-encoding')).toBe('br')
    expect(asset.headers.get('etag')).toBeString()
    expect(asset.headers.get('last-modified')).toBeString()
    const cached = await fetch(`http://127.0.0.1:${port}/app/assets/main-12345678.js`, { headers: { ...headers, 'If-None-Match': asset.headers.get('etag')! } })
    expect(cached.status).toBe(304)
    const index = await fetch(`http://127.0.0.1:${port}/app/`, { headers })
    expect(index.status).toBe(200)
    expect(index.headers.get('cache-control')).toBe('no-cache')
    expect(index.headers.get('etag')).toBeString()
    expect(index.headers.get('last-modified')).toBeString()
    const preload = await fetch(`http://127.0.0.1:${port}/app/preload.js`, { headers: { ...headers, 'Accept-Encoding': 'gzip' } })
    expect(preload.status).toBe(200)
    expect(preload.headers.get('cache-control')).toBe('no-cache')
    expect(preload.headers.get('content-encoding')).toBe('gzip')
  })

  test('manifest 与图标路由无需登录且不泄露会话数据', async () => {
    const manifest = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`)
    expect(manifest.status).toBe(200)
    const manifestJson = await manifest.json() as { name: string; short_name: string; start_url: string; display: string; theme_color: string; background_color: string; icons: Array<{ src: string; sizes: string; type: string; purpose: string }> }
    expect(manifestJson).toMatchObject({ name: 'Proma', short_name: 'Proma', start_url: '/app/', display: 'standalone' })
    expect(manifestJson.theme_color).toBe('#1a1a1a')
    expect(manifestJson.background_color).toBe('#1a1a1a')
    expect(manifestJson.icons.map((item) => item.src)).toEqual(['/icon-192.png', '/icon-512.png', '/icon-512-maskable.png'])
    expect(manifestJson.icons.every((item) => item.type === 'image/png')).toBe(true)
    const maskable = manifestJson.icons.find((item) => item.src === '/icon-512-maskable.png')
    expect(maskable?.purpose).toBe('maskable')
    expect(manifestJson.icons.filter((item) => item.purpose === 'maskable')).toHaveLength(1)
    for (const iconPath of ['/icon.svg', '/icon-192.svg', '/icon-512.svg']) {
      const icon = await fetch(`http://127.0.0.1:${port}${iconPath}`)
      expect(icon.status).toBe(200)
      expect(icon.headers.get('content-type')).toContain('image/svg+xml')
      expect(await icon.text()).toContain('<svg')
    }
  })

  test('手机主屏 PNG 图标路由公开、正确的 Content-Type/缓存头，且字节与注入目录中的文件一致', async () => {
    const routes: Array<[string, string]> = [
      ['/apple-touch-icon.png', 'apple-touch-icon.png'],
      ['/icon-192.png', 'icon-192.png'],
      ['/icon-512.png', 'icon-512.png'],
      ['/icon-512-maskable.png', 'icon-512-maskable.png'],
    ]
    for (const [route, filename] of routes) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      const body = Buffer.from(await response.arrayBuffer())
      expect(body.equals(iconFixtures[filename]!)).toBe(true)
    }
  })

  test('未知或路径穿越式的图标文件名不返回图片（未命中白名单，落回鉴权/404，绝不是图片）', async () => {
    const unknown = await fetch(`http://127.0.0.1:${port}/icon-999.png`)
    expect(unknown.status).not.toBe(200)
    expect(unknown.headers.get('content-type')).not.toContain('image/png')
    const traversal = await fetch(`http://127.0.0.1:${port}/../x.png`)
    expect(traversal.status).not.toBe(200)
    expect(traversal.headers.get('content-type')).not.toContain('image/png')
  })

  test('iconDir 缺少某个文件时该路由返回 404，不影响其它路由', async () => {
    const partialIconDir = tempDir('proma-web-remote-icons-partial-')
    writeFileSync(join(partialIconDir, 'icon-192.png'), iconFixtures['icon-192.png']!)
    // 故意不写入 apple-touch-icon.png，模拟安装缺失场景。
    const partialAuth = new WebRemoteAuth({ workspaceScope: 'all' }, tempDir('proma-web-remote-icons-partial-auth-'))
    const partialServer = new WebRemoteServer({ config: { workspaceScope: 'all' }, auth: partialAuth, rendererDir, iconDir: partialIconDir, pushDataDir: tempDir('proma-web-remote-icons-partial-push-') })
    await partialServer.start(0)
    const partialPort = (partialServer.httpServer.address() as { port: number }).port
    try {
      const missing = await fetch(`http://127.0.0.1:${partialPort}/apple-touch-icon.png`)
      expect(missing.status).toBe(404)
      const present = await fetch(`http://127.0.0.1:${partialPort}/icon-192.png`)
      expect(present.status).toBe(200)
      expect(Buffer.from(await present.arrayBuffer()).equals(iconFixtures['icon-192.png']!)).toBe(true)
      const manifestStillWorks = await fetch(`http://127.0.0.1:${partialPort}/manifest.webmanifest`)
      expect(manifestStillWorks.status).toBe(200)
    } finally {
      await partialServer.stop()
    }
  })

  test('无令牌 API 返回 401', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions`)
    expect(response.status).toBe(401)
  })

  test('历史消息默认最后 200 条，limit 可限制到 1–1000', async () => {
    const headers = { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' }
    const defaultResponse = await fetch(`http://127.0.0.1:${port}/api/sessions/s-1/messages`, { headers })
    expect((await defaultResponse.json()).length).toBe(200)
    const limitedResponse = await fetch(`http://127.0.0.1:${port}/api/sessions/s-1/messages?limit=3`, { headers })
    const messages = await limitedResponse.json()
    expect(messages.length).toBe(3)
    expect(messages[0].id).toBe('1197')
  })

  test('Tailscale-User-Login 使用无 X 前缀且身份不匹配时拒绝', async () => {
    const accepted = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: { Cookie: cookie, 'Tailscale-User-Login': 'lee@example.com' } })
    expect(accepted.status).toBe(200)
    const rejected = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: { Cookie: cookie, 'X-Tailscale-User-Login': 'lee@example.com' } })
    expect(rejected.status).toBe(401)
  })

  test('错误 Origin 的 WebSocket 握手被拒绝', async () => {
    const response = await new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write([
          'GET /api/stream HTTP/1.1',
          'Host: 127.0.0.1',
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          'Origin: https://evil.example',
          `Cookie: ${cookie}`,
          '', '',
        ].join('\r\n'))
      })
      socket.once('data', (data) => { resolve(data.toString()); socket.destroy() })
    })
    expect(response).toContain('401')
  })

  test('从配置撤销 Tailnet 节点后数秒内关闭既有 WebSocket', async () => {
    const dir = tempDir('proma-web-remote-revoke-')
    const config = { allowedOrigin: 'https://proma.example', allowedTailscaleLogins: ['lee@example.com'], trustedTailscaleNodes: ['trusted-phone'] }
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
    const revokeAuth = new WebRemoteAuth(config, dir, async () => ({ Node: { ComputedName: 'trusted-phone' }, UserProfile: { LoginName: 'lee@example.com' } }))
    const revokeServer = new WebRemoteServer({ config, auth: revokeAuth })
    await revokeServer.start(0)
    const revokePort = (revokeServer.httpServer.address() as { port: number }).port
    try {
      const client = new WebSocket(`ws://127.0.0.1:${revokePort}/api/stream`, { headers: { Origin: 'https://proma.example', 'Tailscale-User-Login': 'lee@example.com', 'X-Forwarded-For': '100.90.1.2' } })
      await new Promise<void>((resolve, reject) => { client.once('message', () => resolve()); client.once('error', reject) })
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...config, trustedTailscaleNodes: [] }))
      const closed = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => { client.terminate(); reject(new Error('撤销后 WS 未及时关闭')) }, 3_000)
        client.once('close', (code) => { clearTimeout(timer); resolve(code) })
      })
      expect(closed).toBe(1008)
    } finally {
      await revokeServer.stop()
    }
  })

  test('配置关闭时不满足启动条件', () => {
    const old = process.env.PROMA_WEB_REMOTE
    delete process.env.PROMA_WEB_REMOTE
    expect(isWebRemoteEnabled({ enabled: true })).toBe(false)
    expect(isWebRemoteEnabled({ enabled: false })).toBe(false)
    expect(isWebRemoteConfigDirAllowed('.proma')).toBe(false)
    expect(isWebRemoteConfigDirAllowed('.proma', true)).toBe(true)
    expect(isWebRemoteConfigDirAllowed('.proma-dev')).toBe(true)
    if (old === undefined) delete process.env.PROMA_WEB_REMOTE
    else process.env.PROMA_WEB_REMOTE = old
  })
})

// An upgraded HTTP socket loses HTTP's error listener before async auth finishes.
// The reset must be handled here, not relabelled globally in uncaughtExceptionMonitor.
test('upgrade ECONNRESET during pending authentication logs WARN and keeps HTTP responsive', async () => {
  const target = server as unknown as { authenticate: (...args: unknown[]) => Promise<unknown> }
  const authenticate = target.authenticate
  let release!: () => void
  let upgraded!: (socket: import('node:net').Socket) => void
  const socketPromise = new Promise<import('node:net').Socket>(resolve => { upgraded = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  target.authenticate = async (...args) => { await gate; return authenticate.apply(server, args as never) }
  const warnings: unknown[][] = []
  const warn = console.warn
  console.warn = (...args) => { warnings.push(args) }
  const onUpgrade = (_req: unknown, socket: import('node:net').Socket) => upgraded(socket)
  server.httpServer.once('upgrade', onUpgrade)
  const client = connect({ port, host: 'localhost', family: 4 })
  client.on('error', () => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject) })
    client.write('GET /api/ipc HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    const socket = await Promise.race([socketPromise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('upgrade timeout')), 1000) })])
    const error = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    expect(() => socket.emit('error', error)).not.toThrow()
    expect(warnings).toContainEqual(['[Web Remote] upgrade socket error:', 'ECONNRESET'])
    socket.destroy()
    release()
    // The no-cookie request is rejected; it must not leave a server stuck in auth.
    target.authenticate = authenticate
    const response = await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(1000) })
    expect(response.status).toBe(200)
  } finally {
    if (timer) clearTimeout(timer)
    release(); target.authenticate = authenticate; console.warn = warn; client.destroy()
    server.httpServer.off('upgrade', onUpgrade)
  }
}, 3000)

test('websocket ECONNRESET before auth resolves is handled without registering a dead connection', async () => {
  const { EventEmitter } = await import('node:events')
  const target = server as unknown as {
    authenticate: (...args: unknown[]) => Promise<unknown>
    handleWebSocket: (ws: WebSocket, req: unknown) => Promise<void>
    connections: Map<WebSocket, unknown>
  }
  const authenticate = target.authenticate
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  target.authenticate = async () => { await gate; return { deviceId: 'disconnected-test' } }
  const ws = Object.assign(new EventEmitter(), { readyState: 3 /* CLOSED */ })
  const warnings: unknown[][] = []; const warn = console.warn
  console.warn = (...args) => { warnings.push(args) }
  const before = target.connections.size
  try {
    const pending = target.handleWebSocket(ws as unknown as WebSocket, { url: '/api/ipc' })
    expect(() => ws.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow()
    release(); await pending
    expect(warnings).toContainEqual(['[Web Remote] websocket error:', 'ECONNRESET'])
    expect(target.connections.size).toBe(before)
  } finally { release(); target.authenticate = authenticate; console.warn = warn }
}, 1000)
