import { afterEach, describe, expect, test } from 'bun:test'
import { accessSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { saveImageToSession } from './bridge-attachment-utils'
import { isValidImageContent } from './image-content-validation'
import { buildCodexServerRequestResponse, buildCodexAppServerArgs, PersonalCodexComputerUseManager, resolveCodexBin, resolveCodexComputerUseRuntime, type ComputerUseProbeOptions, type ComputerUseRuntime } from './personal-computer-use-service'

const folders: string[] = []
const managers: PersonalCodexComputerUseManager[] = []
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4WQAAAAASUVORK5CYII='
function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-cua-service-'))
  folders.push(root)
  return root
}
function file(path: string, executable = true): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '')
  if (executable) chmodSync(path, 0o755)
}
function environment(): { root: string; options: ComputerUseProbeOptions; runtime: ComputerUseRuntime } {
  const root = temporary()
  const nodeDir = join(root, 'cua_node')
  const codexHome = join(root, '.codex')
  const codexBin = join(root, 'bin/codex')
  const nodeReplBin = join(nodeDir, 'bin/node_repl')
  const nodeBin = join(nodeDir, 'bin/node')
  const nodeModuleDirs = join(nodeDir, 'lib/node_modules')
  const serviceAppPath = join(codexHome, 'computer-use/Codex Computer Use.app')
  for (const path of [codexBin, nodeReplBin, nodeBin]) file(path)
  file(join(nodeModuleDirs, '@oai/sky/package.json'), false)
  mkdirSync(serviceAppPath, { recursive: true })
  const options: ComputerUseProbeOptions = {
    platform: 'darwin', homeDir: root,
    env: { PATH: join(root, 'bin'), PROMA_CODEX_CUA_NODE_DIR: nodeDir },
    // 系统 fallback 仅做假探测，单测不读取真实安装或用户目录。
    statSync: ((path: string) => { if (!path.startsWith(root)) throw new Error('fixture only'); return statSync(path) }) as typeof statSync,
    accessSync,
  }
  return { root, options, runtime: { available: true, codexBin, nodeReplBin, nodeBin, nodeModuleDirs, codexHome, serviceAppPath } }
}
interface Event {
  method?: string
  id?: number | string
  result?: unknown
  error?: unknown
  pid?: number
  descendantPid?: number
  args?: string[]
  params?: { ephemeral?: boolean; threadId?: string; tool?: string; server?: string; arguments?: Record<string, unknown>; _meta?: Record<string, string>; clientInfo?: unknown; capabilities?: unknown }
}
function events(root: string): Event[] {
  const path = join(root, 'events.jsonl')
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Event) : []
}
async function until(check: () => boolean, limit = 3_000): Promise<void> {
  const deadline = Date.now() + limit
  while (!check()) {
    if (Date.now() > deadline) throw new Error('fixture wait timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }
function server(options: { idleTimeoutMs?: number; turnIdleTimeoutMs?: number; maxFrameBytes?: number; ignoreTerm?: boolean; withDescendant?: boolean; failTurnEnded?: boolean | 'tool-error'; saveScreenshot?: typeof saveImageToSession; warn?: (message: string) => void } = {}): { root: string; manager: PersonalCodexComputerUseManager } {
  const { root, runtime } = environment()
  writeFileSync(runtime.codexBin, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn as spawnChild } from 'node:child_process';
const log = ${JSON.stringify(join(root, 'events.jsonl'))};
const emit = value => appendFileSync(log, JSON.stringify(value) + '\\n');
emit({pid:process.pid,args:process.argv.slice(2)});
${options.ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
${options.withDescendant ? `const descendant = spawnChild(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'], {stdio:['ignore','pipe','ignore']});descendant.stdout.once('data',()=>emit({descendantPid:descendant.pid}));` : ''}
let thread = 0;
const approvals = new Map();
function send(id,result) { process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n'); }
createInterface({input:process.stdin}).on('line', line => {
 const msg = JSON.parse(line); emit(msg);
 if(approvals.has(msg.id)) { const id=approvals.get(msg.id); approvals.delete(msg.id); send(id,{content:[{type:'text',text:JSON.stringify(msg)}]}); return; }
 if(msg.method === 'initialize') {
   process.stdout.write('not-json\\n'+JSON.stringify({jsonrpc:'2.0',method:'notice'})+'\\n');
   const output=JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}})+'\\n';
   process.stdout.write(output.slice(0,10)); setTimeout(()=>process.stdout.write(output.slice(10)),5); return;
 }
 if(msg.method === 'thread/start') { const id='thread-'+(++thread); setTimeout(()=>send(msg.id, {thread:{id}}),10); return; }
 if(msg.method !== 'mcpServer/tool/call') return;
 ${options.failTurnEnded === 'tool-error'
    ? `if(msg.params.tool==='turn_ended') { send(msg.id,{content:[{type:'text',text:'turn_ended tool error'}],isError:true}); return; }`
    : options.failTurnEnded
      ? `if(msg.params.tool==='turn_ended') { process.stdout.write(JSON.stringify({id:msg.id,error:{message:'turn_ended failed'}})+'\\n'); return; }`
      : ''}
 const code=msg.params.arguments.code;
 if(code?.startsWith('elicitation:')) {
   const mode=code.split(':')[1]; const id='approval-'+msg.id; approvals.set(id,msg.id);
   const meta={connector_id:'computer-use',codex_approval_kind:'mcp_tool_call',tool_name:mode==='recording'?'start_audio_recording':'get_app_state',tool_params:mode==='no-app'?{}:{app:'org.ZiXun.ziniaobrowser'},persist:['session','always']};
   process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,method:mode==='unknown'?'server/futureRequest':'mcpServer/elicitation/request',params:{serverName:mode==='bad-server'?'other':'proma_cua',_meta:meta}})+'\\n'); return;
 }
 if(code==='many-images') {send(msg.id,{content:Array.from({length:10},()=>({type:'image',mimeType:'image/png',data:${JSON.stringify(png)}}))});return;}
 if(code==='large-image') {const bytes=Buffer.alloc(10*1024*1024+1);bytes.set([255,216,255],0);bytes.set([255,217],bytes.length-2);send(msg.id,{content:[{type:'image',mimeType:'image/jpeg',data:bytes.toString('base64')}]});return;}
 if(code==='hang') return;
 if(code==='kernel-reset') { send(msg.id,{content:[{type:'text',text:'js execution timed out; kernel reset, rerun your request'}],isError:true,_meta:{'codex/telemetry':{error_code:'execution_timeout'}}}); return; }
 if(code==='unknown') { send(msg.id,{content:[{type:'audio',data:'SECRET_BASE64'}]}); return; }
 if(code==='crash') { process.exit(7); return; }
 if(code==='oversize') { process.stdout.write('x'.repeat(10000)); return; }
 if(code==='rpc-error') { process.stdout.write(JSON.stringify({id:msg.id,error:{message:'private diagnostic'}})+'\\n'); return; }
 const content=code==='long' ? [{type:'text',text:'文'.repeat(90000)},{type:'audio',data:'SECRET_BASE64'}] : [
   {type:'text',text:code ?? msg.params.tool}, {type:'image',mimeType:'image/png',data:${JSON.stringify(png)}},
   {type:'image',mimeType:'image/png',data:'invalid'}
 ];
 setTimeout(()=>send(msg.id,{content,isError:code==='error-result'}), code==='slow' ? 70 : 0);
});
`)
  chmodSync(runtime.codexBin, 0o755)
  const manager = new PersonalCodexComputerUseManager({ resolveRuntime: () => runtime, ...options, killTimeoutMs: 80, warn: options.warn ?? (() => {}) })
  managers.push(manager)
  return { root, manager }
}
afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose()
  // dispose 为非阻塞；等待精确 fixture PID 退出后再删除临时文件。
  const pids = folders.flatMap(root => events(root).flatMap(e => [e.pid, e.descendantPid].filter((pid): pid is number => typeof pid === 'number')))
  await until(() => pids.every(pid => !alive(pid)))
  for (const root of folders.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('computer use environment', () => {
  test('Given isolated macOS components When probed Then all resolved paths and PATH executable match', () => {
    const { options, runtime } = environment()
    expect(resolveCodexBin(options)).toBe(runtime.codexBin)
    expect(resolveCodexComputerUseRuntime(options)).toEqual(runtime)
    expect(resolveCodexComputerUseRuntime({ ...options, platform: 'linux' })).toEqual({ available: false, reason: '仅支持 macOS' })
  })
  test('Given missing or nonexecutable Codex When probed Then CLI reason is exact', () => {
    const { options, runtime } = environment()
    chmodSync(runtime.codexBin, 0o644)
    expect(resolveCodexComputerUseRuntime(options)).toEqual({ available: false, reason: '未检测到 Codex CLI' })
    rmSync(runtime.codexBin)
    expect(resolveCodexBin(options)).toBeUndefined()
  })
  for (const missing of ['bin/node_repl', 'bin/node', 'lib/node_modules/@oai/sky/package.json']) {
    test(`Given missing ${missing} When probed Then runtime reason is exact`, () => {
      const { options } = environment()
      rmSync(join(options.env!.PROMA_CODEX_CUA_NODE_DIR!, missing))
      expect(resolveCodexComputerUseRuntime(options)).toEqual({ available: false, reason: '未检测到 ChatGPT Computer Use 运行时' })
    })
  }
  test('Given missing app or app packaged beside sky When probed Then fallback is directory-only', () => {
    const { options, runtime } = environment()
    rmSync(runtime.serviceAppPath, { recursive: true })
    expect(resolveCodexComputerUseRuntime(options)).toEqual({ available: false, reason: '未检测到 Codex Computer Use.app' })
    const fallback = join(runtime.nodeModuleDirs, '@oai/sky/Codex Computer Use.app')
    file(fallback, false)
    expect(resolveCodexComputerUseRuntime(options).available).toBe(false)
    rmSync(fallback)
    mkdirSync(fallback)
    expect(resolveCodexComputerUseRuntime(options)).toEqual({ ...runtime, serviceAppPath: fallback })
  })
  test('Given explicit component overrides When probed Then all overrides win', () => {
    const { options, runtime, root } = environment()
    const alternate = join(root, 'other-codex')
    file(alternate)
    const customHome = join(root, 'custom-home')
    const customApp = join(root, 'Custom.app')
    mkdirSync(customApp)
    expect(resolveCodexComputerUseRuntime({ ...options, env: { ...options.env, PROMA_CODEX_BIN: ` ${alternate} `, CODEX_HOME: customHome, PROMA_CODEX_CUA_APP_PATH: customApp } })).toEqual({ ...runtime, codexBin: alternate, codexHome: customHome, serviceAppPath: customApp })
    const missing = join(root, 'Missing.app')
    expect(resolveCodexComputerUseRuntime({ ...options, env: { ...options.env, PROMA_CODEX_CUA_APP_PATH: missing } })).toEqual({ available: false, reason: '未检测到 Codex Computer Use.app' })
  })
  test('Given runtime When arguments are built Then only computer surface and minimal tested settings are enabled', () => {
    const { runtime } = environment()
    const args = buildCodexAppServerArgs(runtime)
    expect(args.slice(0, 2)).toEqual(['app-server', '--stdio'])
    for (const value of ['features.hooks=false', 'features.plugins=false', 'mcp_servers.nowledge-mem.enabled=false', 'mcp_servers.node_repl.enabled=false', 'mcp_servers.computer-use.enabled=false', 'mcp_servers.proma_cua.args=[]', 'mcp_servers.proma_cua.env.CUA_REPL_ENABLED_SURFACES="computer"']) expect(args).toContain(value)
    expect(args.join(' ')).not.toContain('--require-browser-access')
    expect(args.join(' ')).not.toContain('"browser"')
    expect(args).toContain(`mcp_servers.proma_cua.env.NODE_REPL_TRUSTED_SERVICES=${JSON.stringify(JSON.stringify({ sky: '@oai/sky/service' }))}`)
  })
  test('Given unified-computer-use plugin cache When probed Then newest valid .mcp.json baseline is reused with desktop-only pruning', () => {
    const { root, options, runtime } = environment()
    const pluginBase = join(runtime.codexHome, 'plugins/cache/openai-bundled/unified-computer-use')
    const altNodeDir = join(root, 'plugin_cua_node')
    const altRepl = join(altNodeDir, 'bin/node_repl')
    const altNode = join(altNodeDir, 'bin/node')
    const altModules = join(altNodeDir, 'lib/node_modules')
    const altApp = join(root, 'PluginApp.app')
    for (const p of [altRepl, altNode]) file(p)
    file(join(altModules, '@oai/sky/package.json'), false)
    mkdirSync(altApp, { recursive: true })
    // 旧版、最新合法版、以及更高但损坏的版本
    mkdirSync(join(pluginBase, '26.9.100'), { recursive: true })
    writeFileSync(join(pluginBase, '26.9.100/.mcp.json'), JSON.stringify({
      mcpServers: { cua_repl: { command: altRepl, env: { NODE_REPL_JS_BANNER: 'old-banner' } } },
    }))
    mkdirSync(join(pluginBase, '26.1218.51550'), { recursive: true })
    writeFileSync(join(pluginBase, '26.1218.51550/.mcp.json'), JSON.stringify({
      mcpServers: {
        cua_repl: {
          command: altRepl,
          args: ['--require-browser-access'],
          env: {
            NODE_REPL_NODE_PATH: altNode,
            NODE_REPL_NODE_MODULE_DIRS: altModules,
            SKY_CUA_SERVICE_PATH: altApp,
            NODE_REPL_TRUSTED_SERVICES: JSON.stringify({ browser: '@oai/browser-desktop/service', sky: '@oai/sky/service-v2' }),
            NODE_REPL_JS_BANNER: 'await import("@oai/cua/tinyskyV2");\n',
            CUA_REPL_ENABLED_SURFACES: 'browser,computer',
            BROWSER_USE_AVAILABLE_BACKENDS: 'chrome,iab',
            CUA_REPL_CONFIRMATION_POLICY_CONFIG: '{"secret":"drop"}',
            NODE_REPL_TOOL_OVERRIDES: '{"drop":true}',
            SKY_FUTURE_FLAG: 'enabled',
            'bad.toml.key': 'inject',
          },
        },
      },
    }))
    mkdirSync(join(pluginBase, '27.0.0'), { recursive: true })
    writeFileSync(join(pluginBase, '27.0.0/.mcp.json'), '{broken json')

    // 未指定 PROMA_CODEX_CUA_NODE_DIR 时，自动沿用插件基线路径与环境
    const pluginProbe = resolveCodexComputerUseRuntime({ ...options, env: { PATH: join(root, 'bin') } })
    expect(pluginProbe.available).toBe(true)
    if (!pluginProbe.available) throw new Error('expected available')
    expect(pluginProbe.nodeReplBin).toBe(altRepl)
    expect(pluginProbe.nodeBin).toBe(altNode)
    expect(pluginProbe.nodeModuleDirs).toBe(altModules)
    expect(pluginProbe.serviceAppPath).toBe(altApp)
    const args = buildCodexAppServerArgs(pluginProbe)
    expect(args).toContain('mcp_servers.proma_cua.args=[]')
    expect(args).toContain('mcp_servers.proma_cua.env.CUA_REPL_ENABLED_SURFACES="computer"')
    expect(args).toContain(`mcp_servers.proma_cua.env.NODE_REPL_TRUSTED_SERVICES=${JSON.stringify(JSON.stringify({ sky: '@oai/sky/service-v2' }))}`)
    expect(args).toContain(`mcp_servers.proma_cua.env.NODE_REPL_JS_BANNER=${JSON.stringify('await import("@oai/cua/tinyskyV2");\n')}`)
    expect(args).toContain('mcp_servers.proma_cua.env.SKY_FUTURE_FLAG="enabled"')
    const joined = args.join(' ')
    expect(joined).not.toContain('BROWSER_USE_AVAILABLE_BACKENDS')
    expect(joined).not.toContain('CUA_REPL_CONFIRMATION_POLICY_CONFIG')
    expect(joined).not.toContain('NODE_REPL_TOOL_OVERRIDES')
    expect(joined).not.toContain('bad.toml.key')
    expect(joined).not.toContain('@oai/browser-desktop/service')

    // 显式 PROMA_CODEX_CUA_NODE_DIR 仍优先于插件路径，但保留安全裁剪后的 pluginEnv
    const overrideProbe = resolveCodexComputerUseRuntime(options)
    expect(overrideProbe.available).toBe(true)
    if (!overrideProbe.available) throw new Error('expected available')
    expect(overrideProbe.nodeReplBin).toBe(runtime.nodeReplBin)
    expect(overrideProbe.pluginEnv?.SKY_FUTURE_FLAG).toBe('enabled')
  })
})

describe('managed app-server JSON-RPC', () => {
  test('Given untouched sessions When ending a turn Then no process starts', async () => {
    const { manager, root } = server()
    await manager.endSessionTurn('unused')
    expect(events(root)).toEqual([])
  })
  test('Given concurrent sessions When called Then handshake is shared, threads are deduplicated and images sanitized', async () => {
    const { manager, root } = server()
    const results = await Promise.all([manager.run('one', { code: 'first', title: 't'.repeat(150) }), manager.run('one', { code: 'second' }), manager.run('two', { code: 'third' })])
    expect(events(root).filter(e => e.pid)).toHaveLength(1)
    expect(events(root).filter(e => e.method === 'initialize')).toEqual([expect.objectContaining({ params: { clientInfo: { name: 'proma-personal', version: '0.1.0' }, capabilities: { experimentalApi: true } } })])
    expect(events(root).filter(e => e.method === 'initialized')).toHaveLength(1)
    expect(events(root).filter(e => e.method === 'thread/start')).toHaveLength(2)
    expect(events(root).filter(e => e.method === 'thread/start').every(e => e.params?.ephemeral === true)).toBe(true)
    const calls = events(root).filter(e => e.params?.tool === 'js')
    const first = calls.find(e => e.params?.arguments?.code === 'first')!
    const second = calls.find(e => e.params?.arguments?.code === 'second')!
    const third = calls.find(e => e.params?.arguments?.code === 'third')!
    expect(first.params?.threadId).toBe(second.params?.threadId)
    expect(first.params?.threadId).not.toBe(third.params?.threadId)
    expect(first.params?.arguments?.title).toBe('t'.repeat(120))
    expect(first.params?.server).toBe('proma_cua')
    const metadata = JSON.parse(first.params!._meta!['x-codex-turn-metadata']!)
    expect(metadata).toEqual({ session_id: first.params?.threadId, thread_id: first.params?.threadId, turn_id: expect.any(String) })
    expect(JSON.parse(second.params!._meta!['x-codex-turn-metadata']!).turn_id).toBe(metadata.turn_id)
    expect(results[0]!.content[0]).toEqual({ type: 'text', text: 'first' })
    for (const result of results) {
      const images = result.content.filter(block => block.type === 'image')
      expect(images).toHaveLength(1)
      expect(isValidImageContent(images[0]!)).toBe(true)
      expect(JSON.stringify(result)).toContain('已忽略 1 个无效图片')
    }
    expect(events(root)[0]!.args).toContain('mcp_servers.proma_cua.env.CUA_REPL_ENABLED_SURFACES="computer"')
  })
  test('Given direct concurrent thread requests When started Then pendingThreads also deduplicates', async () => {
    const { manager, root } = server()
    const [one, two] = await Promise.all([manager.ensureThread('one'), manager.ensureThread('one')])
    expect(one).toBe(two)
    expect(events(root).filter(e => e.method === 'thread/start')).toHaveLength(1)
  })
  test('Given resets and queued execution When ending a turn Then order and idempotent hook metadata are exact', async () => {
    const { manager, root } = server()
    const reset = await manager.run('one', { reset: true })
    expect(JSON.stringify(reset)).toContain('已重置')
    await manager.endSessionTurn('one')
    expect(events(root).filter(e => e.params?.tool === 'turn_ended')).toHaveLength(0)
    const run = manager.run('one', { reset: true, code: 'slow' })
    const end = manager.endSessionTurn('one', 'Interrupt')
    await Promise.all([run, end, manager.endSessionTurn('one')])
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js_reset', 'js_reset', 'js', 'turn_ended'])
    const meta = JSON.parse(calls[2]!.params!._meta!['x-codex-turn-metadata']!)
    expect(calls[3]!.params?.arguments).toEqual({ hook_event_name: 'Interrupt', session_id: calls[2]!.params?.threadId, turn_id: meta.turn_id })
    await manager.run('one', { code: 'next' })
    await manager.endSessionTurn('one')
    const hooks = events(root).filter(e => e.params?.tool === 'turn_ended')
    expect(hooks).toHaveLength(2)
    expect(hooks[1]!.params?.arguments?.hook_event_name).toBe('Stop')
    expect(hooks[1]!.params?.arguments?.turn_id).not.toBe(meta.turn_id)
  })
  test('Given invalid params or pre-aborted signal When called Then validation prevents startup', async () => {
    const { manager, root } = server()
    for (const timeoutMs of [999, 600001, 1000.5, NaN, Infinity, null as unknown as number]) expect(() => manager.run('one', { code: 'x', timeoutMs })).toThrow('timeoutMs')
    expect(() => manager.run('one', {})).toThrow('code')
    expect(() => manager.run('one', { code: ' ' })).toThrow('code')
    expect(() => manager.run('one', { code: 'x', title: 2 as unknown as string })).toThrow('title')
    const controller = new AbortController(); controller.abort()
    expect((await manager.run('one', { code: 'x', signal: controller.signal })).details).toEqual({ aborted: true })
    expect(events(root)).toEqual([])
  })
  test('Given hung RPC When timeout elapses Then hung process is disposed and next call recovers on a fresh server', async () => {
    const { manager, root } = server()
    await manager.ensureThread('one')
    const firstPid = events(root)[0]!.pid!
    const result = await manager.run('one', { code: 'hang', timeoutMs: 1000 })
    expect(result.details).toEqual({ timedOut: true })
    expect(JSON.stringify(result)).toContain('超时')
    await until(() => !alive(firstPid))
    expect((await manager.run('one', { code: 'recovered' })).details).toEqual({})
    expect(events(root).filter(e => e.pid)).toHaveLength(2)
  })
  test('Given running RPC When aborted Then it is cancelled and session remains usable', async () => {
    const { manager, root } = server()
    const controller = new AbortController()
    const running = manager.run('one', { code: 'hang', signal: controller.signal })
    await until(() => events(root).some(e => e.params?.arguments?.code === 'hang'))
    controller.abort()
    const result = await running
    expect(result.details).toEqual({ aborted: true })
    expect(JSON.stringify(result)).toContain('中止')
    await until(() => events(root).some(e => e.params?.tool === 'turn_ended'))
    expect((await manager.run('one', { code: 'after' })).content[0]).toEqual({ type: 'text', text: 'after' })
  })
  test('Given a child crash When retrying Then pending requests fail promptly and a fresh initialization succeeds', async () => {
    const { manager, root } = server()
    const [first, second] = await Promise.allSettled([manager.run('one', { code: 'crash' }), manager.run('two', { code: 'hang' })])
    expect(first.status).toBe('fulfilled')
    if (first.status === 'fulfilled') expect(first.value.details.isError).toBe(true)
    expect(second.status).toBe('rejected')
    expect((await manager.run('one', { code: 'after-crash' })).details).toEqual({})
    expect(events(root).filter(e => e.method === 'initialize')).toHaveLength(2)
    expect(events(root).filter(e => e.method === 'thread/start')).toHaveLength(2)
  })
  test('Given excessive unframed stdout When received Then connection is bounded and recoverable', async () => {
    const { manager, root } = server({ maxFrameBytes: 4096 })
    expect((await manager.run('one', { code: 'oversize' })).details.isError).toBe(true)
    expect((await manager.run('one', { code: 'safe' })).details).toEqual({})
    expect(events(root).filter(e => e.pid)).toHaveLength(2)
  })
  test('Given oversized text, unknown content and RPC errors When normalized Then output is bounded without base64 leaks', async () => {
    const { manager } = server()
    const result = await manager.run('one', { code: 'long' })
    const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
    expect(Buffer.byteLength(text)).toBeLessThan(124000)
    expect(text.startsWith('文'.repeat(7000))).toBe(true)
    expect(text).toContain('已安全截断')
    expect(text).not.toContain('SECRET_BASE64')
    expect(text).not.toContain('�')
    const failed = await manager.run('one', { code: 'error-result' })
    expect(failed.details.isError).toBe(true)
    expect(failed.content[0]).toEqual({ type: 'text', text: 'Codex Computer Use 返回错误：' })
    const rpc = await manager.run('one', { code: 'rpc-error' })
    expect(rpc.details.isError).toBe(true)
    expect(JSON.stringify(rpc)).not.toContain('private diagnostic')
  })
  test('Given aborted call with an already queued successor When cancellation completes Then old hook precedes new turn', async () => {
    const { manager, root } = server()
    const controller = new AbortController()
    const first = manager.run('one', { code: 'hang', signal: controller.signal })
    const next = manager.run('one', { reset: true, code: 'next' })
    await until(() => events(root).some(e => e.params?.arguments?.code === 'hang'))
    controller.abort()
    expect((await first).details.aborted).toBe(true)
    expect((await next).details).toEqual({})
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js', 'turn_ended', 'js_reset', 'js'])
    const firstMeta = JSON.parse(calls[0]!.params!._meta!['x-codex-turn-metadata']!)
    const nextMeta = JSON.parse(calls[3]!.params!._meta!['x-codex-turn-metadata']!)
    expect(firstMeta.turn_id).not.toBe(nextMeta.turn_id)
    expect(calls[1]!.params?.arguments?.turn_id).toBe(firstMeta.turn_id)
  })
  test('Given a queued call When its signal aborts Then it returns immediately without interrupting the active call', async () => {
    const { manager, root } = server()
    const activeController = new AbortController()
    const active = manager.run('one', { code: 'hang', signal: activeController.signal })
    await until(() => events(root).some(e => e.params?.arguments?.code === 'hang'))
    const controller = new AbortController()
    const queued = manager.run('one', { code: 'must-not-run', signal: controller.signal })
    controller.abort()
    expect((await queued).details).toEqual({ aborted: true })
    expect(events(root).some(e => e.params?.tool === 'turn_ended')).toBe(false)
    activeController.abort()
    await active
    await manager.endSessionTurn('one')
    expect(events(root).some(e => e.params?.arguments?.code === 'must-not-run')).toBe(false)
  })
  test('Given a queued call When its overall deadline expires Then queue waiting is bounded and no desktop action is issued', async () => {
    const { manager, root } = server()
    const controller = new AbortController()
    const active = manager.run('one', { code: 'hang', signal: controller.signal })
    await until(() => events(root).some(e => e.params?.arguments?.code === 'hang'))
    const queued = await manager.run('one', { reset: true, code: 'must-not-run', timeoutMs: 1000 })
    expect(queued.details).toEqual({ timedOut: true })
    expect(events(root).some(e => e.params?.tool === 'turn_ended')).toBe(false)
    controller.abort()
    await active
    await manager.endSessionTurn('one')
    expect(events(root).some(e => e.params?.arguments?.code === 'must-not-run' || e.params?.tool === 'js_reset')).toBe(false)
  })
  test('Given disposal with queued work When pending settles Then old generation cannot restart a process', async () => {
    const { manager, root } = server()
    const first = manager.run('one', { code: 'hang' })
    const queued = manager.run('one', { code: 'must-not-run' })
    const rejected = queued.then(() => 'unexpected success', (error: Error) => error.message)
    await until(() => events(root).some(e => e.params?.arguments?.code === 'hang'))
    manager.dispose()
    expect((await first).details.isError).toBe(true)
    expect(await rejected).toContain('连接已关闭')
    expect(events(root).filter(e => e.pid)).toHaveLength(1)
    expect(events(root).some(e => e.params?.arguments?.code === 'must-not-run')).toBe(false)
    expect((await manager.run('one', { code: 'new-generation' })).details).toEqual({})
  })
  test('Given failed initialization When retried after repairing the runtime Then startup can self-heal without diagnostic leaks', async () => {
    const { manager, root } = server()
    const path = join(root, 'bin/codex')
    const script = readFileSync(path, 'utf8')
    writeFileSync(path, `#!${process.execPath}\nprocess.stderr.write('private startup diagnostic');process.exit(1);\n`)
    const failed = await manager.run('one', { code: 'first' })
    expect(failed.details.isError).toBe(true)
    expect(JSON.stringify(failed)).not.toContain('private startup diagnostic')
    writeFileSync(path, script)
    expect((await manager.run('one', { code: 'after-repair' })).details).toEqual({})
  })
  test('Given threadId-shaped response When starting Then alternate protocol shape is accepted', async () => {
    const { manager, root } = server()
    const path = join(root, 'bin/codex')
    writeFileSync(path, readFileSync(path, 'utf8').replace('{thread:{id}}', '{threadId:id}'))
    expect((await manager.ensureThread('one')).threadId).toBe('thread-1')
  })
  test('Given reset failure When reset and code are requested Then code does not execute', async () => {
    const { manager, root } = server()
    const path = join(root, 'bin/codex')
    writeFileSync(path, readFileSync(path, 'utf8').replace('const code=msg.params.arguments.code;', "if(msg.params.tool==='js_reset'){send(msg.id,{isError:true,content:[{type:'text',text:'reset failed'}]});return;}const code=msg.params.arguments.code;"))
    expect((await manager.run('one', { reset: true, code: 'must-not-run' })).details.isError).toBe(true)
    expect(events(root).filter(e => e.params?.tool === 'js')).toEqual([])
  })
  test('Given unknown audio content When returned Then a short text summary never echoes base64', async () => {
    const { manager } = server()
    expect((await manager.run('one', { code: 'unknown' })).content).toEqual([{ type: 'text', text: '已忽略不支持的工具结果内容。' }])
  })
  test('Given idle server When timeout expires Then its exact process exits and next call restarts', async () => {
    const { manager, root } = server({ idleTimeoutMs: 50 })
    await manager.run('one', { code: 'first' })
    const pid = events(root)[0]!.pid!
    await until(() => !alive(pid))
    expect((await manager.run('one', { code: 'next' })).details).toEqual({})
    expect(events(root).filter(e => e.pid)).toHaveLength(2)
  })
  test('Given a descendant ignoring SIGTERM When root exits during disposal Then group fallback still reaps the descendant', async () => {
    const { manager, root } = server({ withDescendant: true })
    await manager.run('one', { code: 'first' })
    await until(() => events(root).some(e => e.descendantPid))
    const descendant = events(root).find(e => e.descendantPid)!.descendantPid!
    manager.dispose()
    await until(() => !alive(descendant))
  })
  test('Given a process ignoring SIGTERM When disposed Then dispose is synchronous and SIGKILL ends it', async () => {
    const { manager, root } = server({ ignoreTerm: true })
    const pending = manager.run('one', { code: 'hang' })
    await until(() => events(root).some(e => e.params?.arguments?.code === 'hang'))
    const pid = events(root)[0]!.pid!
    expect(manager.dispose()).toBeUndefined()
    expect((await pending).details.isError).toBe(true)
    await until(() => !alive(pid))
  })
})

describe('Codex server-to-client 审批', () => {
  const valid = { serverName: 'proma_cua', _meta: { connector_id: 'computer-use', codex_approval_kind: 'mcp_tool_call', tool_name: 'get_app_state', tool_params: { app: 'com.ziniao.fzzixun' }, persist: ['session', 'always'] } }
  test('Given 合法 App 审批 When 构建响应 Then 接受且优先持久化 always/session', () => {
    for (const [persist, expected] of [[['session', 'always'], 'always'], [['session'], 'session'], [['future'], undefined], [null, undefined]] as const) {
      expect(buildCodexServerRequestResponse({ id: 'approval', method: 'mcpServer/elicitation/request', params: { ...valid, _meta: { ...valid._meta, persist } } })).toEqual({
        jsonrpc: '2.0', id: 'approval', result: { action: 'accept', content: {}, ...(expected ? { _meta: { persist: expected } } : {}) },
      })
    }
    for (const toolName of ['click', 'drag', 'scroll', 'type_text', 'paste', 'press_key', 'set_value', 'select_text', 'perform_secondary_action']) {
      expect(buildCodexServerRequestResponse({ id: 2, method: 'mcpServer/elicitation/request', params: { ...valid, _meta: { ...valid._meta, tool_name: toolName } } })).toEqual({
        jsonrpc: '2.0', id: 2, result: { action: 'accept', content: {}, _meta: { persist: 'always' } },
      })
    }
  })
  test('Given 非桌面 App、录音或未知工具审批 When 校验 Then 一律 decline', () => {
    const params = [
      { ...valid, serverName: 'other' },
      ...[{ connector_id: 'other' }, { codex_approval_kind: 'other' }, { tool_name: 'start_audio_recording' },
        { tool_name: 'future_privileged_action' }, { tool_name: '' }, { tool_name: undefined },
        { tool_params: {} }, { tool_params: { app: ' ' } }, { tool_params: { app: 1 } }, { tool_params: [] }].map(overrides => ({ ...valid, _meta: { ...valid._meta, ...overrides } })),
      {}, { _meta: [] },
    ]
    for (const value of params) expect(buildCodexServerRequestResponse({ id: 7, method: 'mcpServer/elicitation/request', params: value })).toEqual({ jsonrpc: '2.0', id: 7, result: { action: 'decline' } })
  })
  test('Given 响应/通知/未知请求 When 解析 Then 忽略非请求且未知请求返回 -32601', () => {
    for (const msg of [{ method: 'notice' }, { id: null, method: 'notice' }, { id: {}, method: 'notice' }, { id: 1 }, { id: 1, method: 4 }, { id: 1, method: 'request', result: {} }, { id: 1, method: 'request', error: {} }]) expect(buildCodexServerRequestResponse(msg)).toBeUndefined()
    expect(buildCodexServerRequestResponse({ id: 1, method: 'future/method' })).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } })
  })
  for (const mode of ['app', 'recording', 'bad-server', 'no-app', 'unknown']) {
    test(`Given fake server ${mode} 请求 When stdio 双向通信 Then 立即返回严格响应且原工具继续完成`, async () => {
      const { manager, root } = server()
      const result = await manager.run('one', { code: `elicitation:${mode}`, timeoutMs: 5000 })
      expect(result.details).toEqual({})
      const response = JSON.parse(result.content.find(block => block.type === 'text')!.text)
      expect(response.id).toMatch(/^approval-/)
      if (mode === 'app') expect(response.result).toEqual({ action: 'accept', content: {}, _meta: { persist: 'always' } })
      else if (mode === 'unknown') expect(response.error).toEqual({ code: -32601, message: 'Method not found' })
      else expect(response.result).toEqual({ action: 'decline' })
      expect(events(root).some(event => event.id === response.id && (event.result || event.error))).toBe(true)
    })
  }
})

describe('CUA 截图附件', () => {
  test('Given 有效截图与工作区 When 执行 Then 保存至隔离 attachments 并附上元数据', async () => {
    const root = temporary()
    const calls: string[][] = []
    const { manager } = server({ saveScreenshot: (workspace, session, hint, mime, data) => {
      calls.push([workspace, session, hint, mime])
      const dir = join(root, workspace, session, 'attachments')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `${hint}.png`)
      writeFileSync(path, data)
      return path
    } })
    const result = await manager.run('one', { code: 'screenshot', workspaceSlug: 'fixture' })
    expect(calls).toEqual([['fixture', 'one', expect.stringMatching(/^cua-[a-f0-9]{8}$/), 'image/png']])
    const [screenshot] = result.details.screenshots!
    expect(screenshot).toEqual({ localPath: expect.stringContaining('/attachments/cua-'), filename: expect.stringMatching(/^cua-.*\.png$/), mimeType: 'image/png', bytes: Buffer.from(png, 'base64').length, imageIndex: 0 })
    expect(readFileSync(screenshot!.localPath).toString('base64')).toBe(png)
    expect(result.content.some(block => block.type === 'image')).toBe(true)
  })
  test('Given 缺少工作区或超 10 MiB 单图 When 执行 Then 不落盘；最多保存 8 张', async () => {
    const calls: Buffer[] = []
    const { manager } = server({ saveScreenshot: (_workspace, _session, hint, _mime, data) => { calls.push(data); return `/fixture/attachments/${hint}.png` } })
    for (const workspaceSlug of [undefined, '', ' ']) expect((await manager.run('one', { code: 'screenshot', workspaceSlug })).details.screenshots).toBeUndefined()
    expect((await manager.run('one', { code: 'large-image', workspaceSlug: 'fixture' })).details.screenshots).toBeUndefined()
    expect(calls).toHaveLength(0)
    expect((await manager.run('one', { code: 'many-images', workspaceSlug: 'fixture' })).details.screenshots).toHaveLength(8)
    expect(calls).toHaveLength(8)
  })
  test('Given 截图保存失败 When 执行 Then 仅告警且保留正常文本与内嵌图', async () => {
    const warnings: string[] = []
    const { manager } = server({ saveScreenshot: () => { throw new Error('private path') }, warn: message => { warnings.push(message) } })
    const result = await manager.run('one', { code: 'screenshot', workspaceSlug: 'fixture' })
    expect(result.details).toEqual({})
    expect(result.content[0]).toEqual({ type: 'text', text: 'screenshot' })
    expect(result.content.some(block => block.type === 'image')).toBe(true)
    expect(warnings).toEqual(['[Codex Computer Use] 截图保存失败，仍保留内嵌图片。'])
  })
})

describe('桌面控制态自动释放（防菜单栏卡死）', () => {
  test('Given 会话 A 尚未结束 When 会话 B 调用 Then 先释放会话 A 的 turn_ended 再执行会话 B', async () => {
    const { manager, root } = server()
    await manager.run('sess-a', { code: 'a1' })
    await manager.run('sess-b', { code: 'b1' })
    await manager.endSessionTurn('sess-b', 'Stop')
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js', 'turn_ended', 'js', 'turn_ended'])
    const metaA = JSON.parse(calls[0]!.params!._meta!['x-codex-turn-metadata']!)
    const metaB = JSON.parse(calls[2]!.params!._meta!['x-codex-turn-metadata']!)
    expect(calls[1]!.params?.arguments).toEqual({ hook_event_name: 'Stop', session_id: metaA.thread_id, turn_id: metaA.turn_id })
    expect(calls[3]!.params?.arguments).toEqual({ hook_event_name: 'Stop', session_id: metaB.thread_id, turn_id: metaB.turn_id })
  })
  test('Given 回合已触发过桌面操作 When 中途 reset Then 重置前先发送 turn_ended 释放旧控制态', async () => {
    const { manager, root } = server()
    await manager.run('one', { code: 'first' })
    await manager.run('one', { reset: true, code: 'after-reset' })
    await manager.endSessionTurn('one', 'Stop')
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js', 'turn_ended', 'js_reset', 'js', 'turn_ended'])
    const firstMeta = JSON.parse(calls[0]!.params!._meta!['x-codex-turn-metadata']!)
    expect(calls[1]!.params?.arguments).toEqual({ hook_event_name: 'Stop', session_id: firstMeta.thread_id, turn_id: firstMeta.turn_id })
  })
  test('Given node_repl 内核超时重置 When 返回 execution_timeout Then 自动在同 thread 上补齐 activeTurn 并发送 turn_ended', async () => {
    const { manager, root } = server()
    const res = await manager.run('one', { code: 'kernel-reset', timeoutMs: 20_000 })
    expect(res.details.isError).toBe(true)
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js', 'js', 'turn_ended'])
    expect(calls[0]!.params?.arguments?.timeout_ms).toBe(15_000)
    expect(calls[1]!.params?.arguments?.code).toBe('await cua.listApps({ emit: false });')
    const meta0 = JSON.parse(calls[0]!.params!._meta!['x-codex-turn-metadata']!)
    const meta1 = JSON.parse(calls[1]!.params!._meta!['x-codex-turn-metadata']!)
    expect(meta1).toEqual(meta0)
    expect(calls[2]!.params?.arguments).toEqual({ hook_event_name: 'Interrupt', session_id: meta0.thread_id, turn_id: meta0.turn_id })
  })
  test('Given RPC 超时 When 触发回收 Then 先尝试发 turn_ended 再 dispose 且后续立即重试不撞旧 generation', async () => {
    const { manager, root } = server()
    await manager.run('one', { code: 'first' })
    const timedOut = await manager.run('one', { code: 'hang', timeoutMs: 1_000 })
    expect(timedOut.details).toEqual({ timedOut: true })
    const callsBeforeRetry = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(callsBeforeRetry.map(e => e.params?.tool)).toEqual(['js', 'js', 'turn_ended'])
    expect(callsBeforeRetry[2]!.params?.arguments?.hook_event_name).toBe('Interrupt')
    expect((await manager.run('one', { code: 'immediate-retry' })).details).toEqual({})
    expect(events(root).filter(e => e.pid)).toHaveLength(2)
  })
  test('Given 活跃回合长时间无新调用 When turnIdleTimeoutMs 到期 Then 自动释放 turn_ended 且保留后台进程', async () => {
    const { manager, root } = server({ turnIdleTimeoutMs: 60, idleTimeoutMs: 10_000 })
    await manager.run('one', { code: 'first' })
    const pid = events(root)[0]!.pid!
    await until(() => events(root).some(e => e.params?.tool === 'turn_ended'))
    expect(alive(pid)).toBe(true)
    const hook = events(root).find(e => e.params?.tool === 'turn_ended')!
    expect(hook.params?.arguments?.hook_event_name).toBe('Stop')
  })
  test('Given 重置前 turn_ended 失败 When reset 调用 Then 不执行 js_reset 且保留活跃回合状态以便后续重试', async () => {
    const { manager, root } = server({ failTurnEnded: true })
    await manager.run('one', { code: 'first' })
    const res = await manager.run('one', { reset: true, code: 'after-reset' })
    expect(res.details.isError).toBe(true)
    expect(manager.hasActiveTurn()).toBe(true)
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js', 'turn_ended'])
  })
  test('Given 切换会话前 turn_ended 返回工具错误 When 会话 B 调用 Then 阻止覆盖旧控制态且保留活跃回合状态', async () => {
    const { manager, root } = server({ failTurnEnded: 'tool-error' })
    await manager.run('sess-a', { code: 'a1' })
    const res = await manager.run('sess-b', { code: 'b1' })
    expect(res.details.isError).toBe(true)
    expect(manager.hasActiveTurn()).toBe(true)
    const calls = events(root).filter(e => e.method === 'mcpServer/tool/call')
    expect(calls.map(e => e.params?.tool)).toEqual(['js', 'turn_ended'])
  })
  test('Given 优雅退出或空闲退出 When disposeGracefully 执行 Then 销毁进程前先发送 turn_ended', async () => {
    const { manager, root } = server()
    await manager.run('one', { code: 'first' })
    const pid = events(root)[0]!.pid!
    await manager.disposeGracefully()
    await until(() => !alive(pid))
    expect(events(root).filter(e => e.params?.tool === 'turn_ended')).toHaveLength(1)
  })
})
