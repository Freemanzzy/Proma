/**
 * 飞书 Bridge 卡片按钮转发的端到端测试（个人版）。
 *
 * 在子进程中加载真实 FeishuBridge：只替换飞书 SDK（假长连接与假 API 客户端）、
 * Agent 运行入口与会话/工作区元数据，验证 cardAction → 记录 → 普通消息链路的接线。
 * 子进程隔离 mock.module，避免影响其他测试文件。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFINED_BRIDGE_DENIED } from './personal-confined-workspace'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface ScenarioResult {
  records: Array<Record<string, unknown>>
  recordMode: number | null
  agentInputs: Array<{ sessionId: string; userMessage: string }>
  sent: Array<{ kind: string; receiveId?: string; replyTo?: string; text?: string }>
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('PROMA_')) delete env[key]
  return env
}

const mod = (name: string): string => new URL(name, import.meta.url).pathname

function runScenario(scenario: string): ScenarioResult {
  const home = mkdtempSync(join(tmpdir(), 'feishu-card-bridge-test-'))
  dirs.push(home)
  const output = execFileSync(process.execPath, ['--eval', `
    import { mock } from 'bun:test';
    import { writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
    import { join } from 'node:path';
    const scenario = ${JSON.stringify(scenario)};
    const home = process.env.HOME;
    const sent = [];
    const agentInputs = [];
    let handlers = {};
    let releaseFirst = null;
    const confined = scenario === 'confined-command';
    const chatType = scenario.startsWith('group') ? 'group' : 'p2p';

    mock.module('electron', () => ({
      app: { isPackaged: false, getPath: () => home },
      BrowserWindow: class {}, safeStorage: { isEncryptionAvailable: () => false },
      shell: { openExternal: async () => {}, openPath: async () => '' },
      ipcMain: { handle: () => {}, on: () => {} }, Notification: class {}, nativeImage: { createFromPath: () => ({}) },
      powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
    }));
    mock.module(${JSON.stringify(mod('./main-window-store.ts'))}, () => ({ getMainWindow: () => null }));
    mock.module(${JSON.stringify(mod('./feishu-config.ts'))}, () => ({ getDecryptedBotAppSecret: () => 'test-secret' }));
    mock.module(${JSON.stringify(mod('./agent-service.ts'))}, () => ({
      agentEventBus: { on: () => () => {} },
      runAgentHeadless: async (input) => {
        agentInputs.push({ sessionId: input.sessionId, userMessage: input.userMessage });
        // split-* 场景：首组运行挂起，直到测试在运行期间发出取消/切换后放行
        if (scenario.startsWith('split') && agentInputs.length === 1) await new Promise((r) => { releaseFirst = r; });
      },
      stopAgent: () => {},
    }));
    const session = { id: 'sess-1', workspaceId: 'ws-1', confinedOrigin: confined ? true : undefined, title: 't', createdAt: 1, updatedAt: 1 };
    mock.module(${JSON.stringify(mod('./agent-session-manager.ts'))}, () => ({
      createAgentSession: async () => session,
      listAgentSessions: () => [session],
      getAgentSessionMeta: (id) => (id === 'sess-1' ? session : id === 'sess-2' ? { ...session, id: 'sess-2' } : undefined),
      updateAgentSessionMeta: () => {},
    }));
    const workspace = { id: 'ws-1', slug: 'ws-one', name: 'WS', externalAccess: confined ? 'confined' : undefined, createdAt: 1, updatedAt: 1 };
    mock.module(${JSON.stringify(mod('./agent-workspace-manager.ts'))}, () => ({
      listAgentWorkspacesByUpdatedAt: () => [workspace],
      getAgentWorkspace: (id) => (id === 'ws-1' ? workspace : undefined),
      getProjectFilesPath: () => join(home, 'files'),
      getWorkspaceCapabilities: () => ({}),
    }));
    const call = (kind) => async (args) => {
      sent.push({ kind, receiveId: args?.data?.receive_id, replyTo: args?.path?.message_id,
        text: (() => { try { return JSON.parse(args?.data?.content ?? '{}').text; } catch { return undefined; } })() });
      return { data: { message_id: 'om_bot_' + sent.length } };
    };
    const rawClient = {
      request: async () => ({ bot: { open_id: 'ou_bot' } }),
      im: {
        message: { create: call('create'), reply: call('reply'), list: async () => ({ data: { items: [] } }), get: async () => ({ data: { items: [] } }) },
        chat: { get: async () => ({ data: { name: 'Group', user_count: '3' } }) },
        chatMembers: { get: async () => ({ data: { items: [] } }) },
      },
      contact: { user: { get: async () => ({ data: { user: { name: 'Operator' } } }) } },
      cardkit: { v1: { card: { create: async () => { throw new Error('no cardkit in test'); } } } },
    };
    mock.module('@larksuiteoapi/node-sdk', () => ({
      Domain: { Feishu: 0, Lark: 1 }, LoggerLevel: { warn: 2 },
      createLarkChannel: () => ({ rawClient, on: (h) => { handlers = { ...handlers, ...h }; }, connect: async () => {}, disconnect: async () => {} }),
    }));

    const configPaths = await import(${JSON.stringify(mod('./config-paths.ts'))});
    const botId = 'bot-1';
    writeFileSync(configPaths.getFeishuBotBindingsPath(botId), JSON.stringify([{
      chatId: 'oc_bound', botId, userId: 'ou_owner', sessionId: 'sess-1', workspaceId: 'ws-1', channelId: 'ch', chatType, createdAt: 1,
    }]));
    const { FeishuBridge } = await import(${JSON.stringify(mod('./feishu-bridge.ts'))});
    const bridge = new FeishuBridge({ id: botId, name: 'b', enabled: true, appId: 'cli_test1', appSecret: 'enc', defaultWorkspaceId: 'ws-1' });
    await bridge.start();
    if (bridge.getStatus().status !== 'connected') throw new Error('bridge not connected: ' + JSON.stringify(bridge.getStatus()));

    const evt = (value, eventId = 'ev_1', chatId = 'oc_bound') => ({
      messageId: 'om_card1', chatId, operator: { openId: 'ou_operator' },
      action: { value, tag: 'button' }, raw: { event_id: eventId, app_id: 'cli_test1' },
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const processing = Reflect.get(bridge, 'processingChats');

    const textMsg = (text, id) => ({ raw: {
      event_id: 'evm_' + id,
      message: { message_id: 'om_msg_' + id, chat_id: 'oc_bound', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_operator' } },
    } });

    if (scenario.startsWith('split')) {
      // 卡片点击与紧随其后的手打消息落入同一防抖批次，拆成两组依次运行
      handlers.cardAction(evt({ proma_relay: 1, text: '确认入账' }));
      await sleep(100);
      handlers.message(textMsg('hello', 1));
      for (let i = 0; i < 60 && agentInputs.length < 1; i++) await sleep(50);
      if (agentInputs.length !== 1) throw new Error('first group did not start');
      if (scenario === 'split-stop') {
        handlers.message(textMsg('/stop', 2));
        await sleep(300);
      } else if (scenario === 'split-binding') {
        bridge.updateBinding({ chatId: 'oc_bound', sessionId: 'sess-2' });
      } else if (scenario === 'split-calibrate') {
        // 模拟首组运行时把绑定的 workspaceId 自动校准为会话实际项目（会话不变）
        bridge.updateBinding({ chatId: 'oc_bound', workspaceId: 'ws-calibrated' });
      }
      releaseFirst();
      await sleep(1000);
    } else if (scenario === 'p2p-valid' || scenario === 'group-valid') {
      const r = handlers.cardAction(evt({ proma_relay: 1, text: '确认入账', ref: 'r1' }));
      if (r instanceof Promise) throw new Error('cardAction handler must not return a pending promise');
      handlers.cardAction(evt({ proma_relay: 1, text: '确认入账', ref: 'r1' })); // 同一 eventId 重投
      await sleep(1200);
    } else if (scenario === 'invalid') {
      handlers.cardAction(evt({ text: '确认入账' }));
      handlers.cardAction(evt({ proma_relay: 1, text: 'x'.repeat(101) }, 'ev_2'));
      handlers.cardAction(evt({ proma_relay: 1, text: 'a\\nb' }, 'ev_3'));
      handlers.cardAction(evt('确认入账', 'ev_4'));
      handlers.cardAction(evt({ proma_relay: 1, text: 'ok' }, 'ev_5', 'oc_unbound'));
      await sleep(1000);
    } else if (scenario === 'busy') {
      processing.add('oc_bound');
      handlers.cardAction(evt({ proma_relay: 1, text: '确认入账' }));
      await sleep(600);
      if (agentInputs.length !== 0) throw new Error('delivered while busy');
      processing.delete('oc_bound');
      await sleep(1500);
    } else if (scenario === 'confined-command') {
      handlers.cardAction(evt({ proma_relay: 1, text: '/model 1' }));
      await sleep(800);
    }
    bridge.stop();

    const file = join(configPaths.getConfigDir(), 'feishu-card-actions', 'cli_test1.jsonl');
    const records = existsSync(file) ? readFileSync(file, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const recordMode = existsSync(file) ? (statSync(file).mode & 0o777) : null;
    console.log('CARD_RESULT=' + JSON.stringify({ records, recordMode, agentInputs, sent }));
    process.exit(0);
  `], {
    encoding: 'utf8',
    env: { ...cleanEnv(), HOME: home, PROMA_DEV: '1' },
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const line = output.split('\n').find((l) => l.startsWith('CARD_RESULT='))
  if (!line) throw new Error(`Missing scenario result:\n${output}`)
  return JSON.parse(line.slice('CARD_RESULT='.length)) as ScenarioResult
}

describe('FeishuBridge cardAction 转发', () => {
  test('同批次的卡片点击与手打消息拆成两次运行，各自独立（对照组）', () => {
    const r = runScenario('split-control')
    expect(r.agentInputs).toHaveLength(2)
    expect(r.agentInputs[0]!.userMessage).toContain('message_source: card_action')
    expect(r.agentInputs[0]!.userMessage).toContain('<user_message>\n确认入账\n</user_message>')
    expect(r.agentInputs[1]!.userMessage).toContain('<user_message>\nhello\n</user_message>')
    expect(r.agentInputs[1]!.userMessage).not.toContain('message_source')
  })

  test('首组运行期间收到 /stop：剩余分组被丢弃，不再启动 Agent', () => {
    const r = runScenario('split-stop')
    expect(r.agentInputs).toHaveLength(1)
    expect(r.agentInputs[0]!.userMessage).toContain('message_source: card_action')
    expect(r.sent.some((s) => s.text === '已停止 Agent')).toBe(true)
    expect(r.records).toHaveLength(1)
  })

  test('首组运行期间绑定会话被切换：剩余分组被丢弃，不会交给新会话', () => {
    const r = runScenario('split-binding')
    expect(r.agentInputs).toHaveLength(1)
    expect(r.agentInputs[0]!.sessionId).toBe('sess-1')
    expect(r.records).toHaveLength(1)
  })

  test('首组运行期间仅 workspaceId 被自动校准（会话不变）：剩余分组照常运行', () => {
    const r = runScenario('split-calibrate')
    expect(r.agentInputs).toHaveLength(2)
    expect(r.agentInputs[1]!.userMessage).toContain('<user_message>\nhello\n</user_message>')
  })

  test('单聊合法点击：记录一次（0600）、以点击人身份进入 Agent，bridge_context 标明卡片来源', () => {
    const r = runScenario('p2p-valid')
    expect(r.records).toHaveLength(1)
    expect(r.records[0]).toMatchObject({
      appId: 'cli_test1', chatId: 'oc_bound', cardMessageId: 'om_card1', operatorOpenId: 'ou_operator',
      value: { proma_relay: 1, text: '确认入账', ref: 'r1' }, eventId: 'ev_1',
    })
    expect(r.recordMode).toBe(0o600)
    expect(r.agentInputs).toHaveLength(1)
    const msg = r.agentInputs[0]!.userMessage
    expect(msg).toContain('sender_id: ou_operator')
    expect(msg).toContain('message_source: card_action')
    expect(msg).toContain('card_message_id: om_card1')
    expect(msg).toContain('<user_message>\n确认入账\n</user_message>')
  })

  test('群聊合法点击：视为已 @Bot，回复锚点是卡片真实 messageId', () => {
    const r = runScenario('group-valid')
    expect(r.records).toHaveLength(1)
    expect(r.agentInputs).toHaveLength(1)
    expect(r.agentInputs[0]!.userMessage).toContain('sender_id: ou_operator')
    expect(r.agentInputs[0]!.userMessage).toContain('chat_type: group')
    // 流式卡创建失败的降级提示按群聊规则回复到卡片消息
    expect(r.sent.some((s) => s.kind === 'reply' && s.replyTo === 'om_card1')).toBe(true)
  })

  test('不符合约定或未绑定的点击：无记录、无转发、无消息', () => {
    const r = runScenario('invalid')
    expect(r.records).toEqual([])
    expect(r.agentInputs).toEqual([])
    expect(r.sent).toEqual([])
  })

  test('聊天忙碌时点击先记录，空闲后投递，不丢失', () => {
    const r = runScenario('busy')
    expect(r.records).toHaveLength(1)
    expect(r.agentInputs).toHaveLength(1)
    expect(r.agentInputs[0]!.userMessage).toContain('message_source: card_action')
  })

  test('受限工作区：按钮文本是非白名单命令时被拒绝，不进入 Agent', () => {
    const r = runScenario('confined-command')
    expect(r.records).toHaveLength(1)
    expect(r.agentInputs).toEqual([])
    expect(r.sent.map((s) => s.text)).toEqual([CONFINED_BRIDGE_DENIED])
  })
})
