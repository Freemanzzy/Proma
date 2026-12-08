import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CardActionRelay,
  buildCardActionTimeoutNotice,
  splitCardActionBatch,
  type CardActionRelayDeps,
  type CardActionRelayInput,
  type CardClickDeliveryResult,
  type RelayedCardClick,
} from './card-action-relay'

const APP_ID = 'cli_testapp123'
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmpRecordDir(): string {
  const base = mkdtempSync(join(tmpdir(), 'card-relay-test-'))
  dirs.push(base)
  return join(base, 'feishu-card-actions')
}

interface Harness {
  relay: CardActionRelay
  dir: string
  delivered: RelayedCardClick[]
  notices: Array<{ chatId: string; text: string }>
  busy: Set<string>
  clock: { now: number }
}

function harness(overrides: Partial<CardActionRelayDeps> = {}): Harness {
  const dir = overrides.recordDir ?? tmpRecordDir()
  const delivered: RelayedCardClick[] = []
  const notices: Array<{ chatId: string; text: string }> = []
  const busy = new Set<string>()
  const clock = { now: 1_765_000_000_000 }
  const relay = new CardActionRelay({
    appId: APP_ID,
    recordDir: dir,
    hasBinding: (chatId) => chatId === 'oc_bound',
    isBusy: (chatId) => busy.has(chatId),
    deliver: async (click): Promise<CardClickDeliveryResult> => {
      delivered.push(click)
      return 'delivered'
    },
    notify: async (chatId, text) => { notices.push({ chatId, text }) },
    now: () => clock.now,
    sleep: async (ms) => { clock.now += ms },
    ...overrides,
  })
  return { relay, dir, delivered, notices, busy, clock }
}

function click(overrides: Partial<CardActionRelayInput> = {}): CardActionRelayInput {
  return {
    messageId: 'om_card1',
    chatId: 'oc_bound',
    operatorOpenId: 'ou_operator1',
    value: { proma_relay: 1, text: '确认入账', ref: 'abc' },
    eventId: 'ev_1',
    eventAppId: APP_ID,
    ...overrides,
  }
}

function recordFile(dir: string): string {
  return join(dir, `${APP_ID}.jsonl`)
}

function readRecords(dir: string): Array<Record<string, unknown>> {
  if (!existsSync(recordFile(dir))) return []
  return readFileSync(recordFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

describe('不符合约定的点击：不记录、不转发', () => {
  const invalidValues: Array<[string, unknown]> = [
    ['value 不是对象（字符串）', '确认入账'],
    ['value 为 null', null],
    ['value 为数组', [{ proma_relay: 1, text: 'x' }]],
    ['缺少 proma_relay', { text: '确认入账' }],
    ['proma_relay 不是数字 1', { proma_relay: '1', text: '确认入账' }],
    ['proma_relay 为 true', { proma_relay: true, text: '确认入账' }],
    ['text 缺失', { proma_relay: 1 }],
    ['text 不是字符串', { proma_relay: 1, text: 1 }],
    ['text 为空', { proma_relay: 1, text: '' }],
    ['text 只有空白', { proma_relay: 1, text: '   ' }],
    ['text 超过 100 字', { proma_relay: 1, text: '账'.repeat(101) }],
    ['text 含换行', { proma_relay: 1, text: '确认\n入账' }],
    ['text 含制表符', { proma_relay: 1, text: '确认\t入账' }],
    ['text 含 NUL', { proma_relay: 1, text: '确认\u0000' }],
    ['text 含 DEL', { proma_relay: 1, text: '确认\u007f' }],
    ['text 含 C1 控制字符', { proma_relay: 1, text: '确认\u0085' }],
    ['text 含行分隔符', { proma_relay: 1, text: '确认\u2028' }],
    ['value 序列化超过 2KB', { proma_relay: 1, text: '确认入账', pad: 'x'.repeat(2100) }],
  ]
  for (const [name, value] of invalidValues) {
    test(name, async () => {
      const h = harness()
      const result = h.relay.handle(click({ value }))
      expect(result.status).toBe('ignored')
      expect(result.delivery).toBeUndefined()
      expect(existsSync(h.dir)).toBe(false)
      expect(h.delivered).toEqual([])
    })
  }

  const invalidEvents: Array<[string, Partial<CardActionRelayInput>]> = [
    ['点击人 openId 格式不符', { operatorOpenId: 'on_union' }],
    ['点击人 openId 为空', { operatorOpenId: '' }],
    ['点击人 openId 含非法字符', { operatorOpenId: 'ou_a/b' }],
    ['chatId 不是 oc_', { chatId: 'xx_bound' }],
    ['卡片 messageId 不是 om_', { messageId: 'fake_1' }],
    ['事件 app_id 与本 Bot 不一致', { eventAppId: 'cli_other' }],
    ['聊天没有本 Bot 的绑定会话', { chatId: 'oc_unbound' }],
  ]
  for (const [name, patch] of invalidEvents) {
    test(name, () => {
      const h = harness()
      expect(h.relay.handle(click(patch)).status).toBe('ignored')
      expect(existsSync(h.dir)).toBe(false)
      expect(h.delivered).toEqual([])
    })
  }

  test('100 字恰好通过、2KB 内通过（边界）', async () => {
    const h = harness()
    const result = h.relay.handle(click({ value: { proma_relay: 1, text: '账'.repeat(100) } }))
    expect(result.status).toBe('accepted')
    await result.delivery
    expect(h.delivered[0]!.text).toBe('账'.repeat(100))
  })
})

describe('合法点击：先记录再转发', () => {
  test('记录字段与契约完全一致，目录 0700、文件 0600，转发发送人为点击人', async () => {
    const h = harness()
    const value = { proma_relay: 1, text: ' 确认入账 ', ref: 'abc', n: 2 }
    const result = h.relay.handle(click({ value }))
    expect(result.status).toBe('accepted')
    // 记录在 handle 同步返回前已写入
    const records = readRecords(h.dir)
    expect(records).toHaveLength(1)
    const rec = records[0]!
    expect(Object.keys(rec)).toEqual(['ts', 'at', 'appId', 'chatId', 'cardMessageId', 'operatorOpenId', 'value', 'eventId'])
    expect(rec).toEqual({
      ts: 1_765_000_000_000,
      at: new Date(1_765_000_000_000).toISOString(),
      appId: APP_ID,
      chatId: 'oc_bound',
      cardMessageId: 'om_card1',
      operatorOpenId: 'ou_operator1',
      value,
      eventId: 'ev_1',
    })
    expect(typeof rec.ts).toBe('number')
    expect(statSync(h.dir).mode & 0o777).toBe(0o700)
    expect(statSync(recordFile(h.dir)).mode & 0o777).toBe(0o600)

    expect(await result.delivery).toBe('delivered')
    expect(h.delivered).toEqual([{
      chatId: 'oc_bound',
      cardMessageId: 'om_card1',
      operatorOpenId: 'ou_operator1',
      text: '确认入账',
      eventId: 'ev_1',
    }])
  })

  test('缺少 eventId 时记录为 null，仍转发', async () => {
    const h = harness()
    const result = h.relay.handle(click({ eventId: null }))
    expect(result.status).toBe('accepted')
    await result.delivery
    expect(readRecords(h.dir)[0]!.eventId).toBeNull()
    expect(h.delivered).toHaveLength(1)
  })

  test('追加写：多次点击逐行追加，已有文件权限被收紧为 0600', async () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    writeFileSync(recordFile(dir), '', { mode: 0o644 })
    const h = harness({ recordDir: dir })
    await h.relay.handle(click({ eventId: 'ev_a' })).delivery
    await h.relay.handle(click({ eventId: 'ev_b' })).delivery
    expect(readRecords(dir).map((r) => r.eventId)).toEqual(['ev_a', 'ev_b'])
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(recordFile(dir)).mode & 0o777).toBe(0o600)
  })

  test('记录文件是符号链接时拒绝写入，也不转发', () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, '..', 'elsewhere.jsonl')
    writeFileSync(target, '')
    symlinkSync(target, recordFile(dir))
    const h = harness({ recordDir: dir })
    const result = h.relay.handle(click())
    expect(result.status).toBe('record-failed')
    expect(readFileSync(target, 'utf8')).toBe('')
    expect(h.delivered).toEqual([])
  })

  test('记录目录是符号链接时拒绝写入', () => {
    const base = mkdtempSync(join(tmpdir(), 'card-relay-test-'))
    dirs.push(base)
    mkdirSync(join(base, 'real'))
    symlinkSync(join(base, 'real'), join(base, 'feishu-card-actions'))
    const h = harness({ recordDir: join(base, 'feishu-card-actions') })
    expect(h.relay.handle(click()).status).toBe('record-failed')
    expect(existsSync(join(base, 'real', `${APP_ID}.jsonl`))).toBe(false)
  })
})

describe('eventId 去重', () => {
  test('同一 eventId 重投只记一次、只转发一次', async () => {
    const h = harness()
    const first = h.relay.handle(click())
    const second = h.relay.handle(click())
    expect(first.status).toBe('accepted')
    expect(second.status).toBe('duplicate')
    await first.delivery
    expect(readRecords(h.dir)).toHaveLength(1)
    expect(h.delivered).toHaveLength(1)
  })

  test('进程重启后（新实例）仍按记录文件识别重投', async () => {
    const dir = tmpRecordDir()
    await harness({ recordDir: dir }).relay.handle(click()).delivery
    const restarted = harness({ recordDir: dir })
    expect(restarted.relay.handle(click()).status).toBe('duplicate')
    expect(readRecords(dir)).toHaveLength(1)
    expect(restarted.delivered).toEqual([])
  })

  test('同一张卡片的新事件（不同 eventId）各记一次', async () => {
    const h = harness()
    await h.relay.handle(click({ eventId: 'ev_1' })).delivery
    await h.relay.handle(click({ eventId: 'ev_2' })).delivery
    expect(readRecords(h.dir).map((r) => r.eventId)).toEqual(['ev_1', 'ev_2'])
    expect(h.delivered).toHaveLength(2)
  })

  test('value 里伪造的 eventId 字段不会让其他事件被误判为重复', async () => {
    const h = harness()
    await h.relay.handle(click({ eventId: 'ev_x', value: { proma_relay: 1, text: 'a', eventId: 'ev_y' } })).delivery
    const restarted = harness({ recordDir: h.dir })
    expect(restarted.relay.handle(click({ eventId: 'ev_y' })).status).toBe('accepted')
  })
})

describe('聊天忙碌时不丢失', () => {
  test('忙碌期间先写记录，空闲后再投递', async () => {
    const h = harness()
    h.busy.add('oc_bound')
    let sleeps = 0
    const relay = new CardActionRelay({
      appId: APP_ID,
      recordDir: h.dir,
      hasBinding: () => true,
      isBusy: (chatId) => h.busy.has(chatId),
      deliver: async (c) => { h.delivered.push(c); return 'delivered' },
      notify: async (chatId, text) => { h.notices.push({ chatId, text }) },
      now: () => h.clock.now,
      sleep: async (ms) => {
        h.clock.now += ms
        if (++sleeps === 3) h.busy.delete('oc_bound')
      },
    })
    const result = relay.handle(click())
    expect(result.status).toBe('accepted')
    expect(readRecords(h.dir)).toHaveLength(1)
    expect(h.delivered).toEqual([])
    expect(await result.delivery).toBe('delivered')
    expect(h.delivered).toHaveLength(1)
    expect(h.notices).toEqual([])
  })

  test('投递方在异步查询后发现被占用（返回 busy）时继续等待重试', async () => {
    const h = harness()
    let attempts = 0
    const relay = new CardActionRelay({
      appId: APP_ID,
      recordDir: h.dir,
      hasBinding: () => true,
      isBusy: () => false,
      deliver: async (c) => {
        attempts += 1
        if (attempts < 3) return 'busy'
        h.delivered.push(c)
        return 'delivered'
      },
      notify: async () => {},
      now: () => h.clock.now,
      sleep: async (ms) => { h.clock.now += ms },
    })
    expect(await relay.handle(click()).delivery).toBe('delivered')
    expect(attempts).toBe(3)
    expect(h.delivered).toHaveLength(1)
  })

  test('一直忙碌超过上限：不转发，给聊天发可见提示，记录仍在', async () => {
    const h = harness({ waitTimeoutMs: 120_000, pollIntervalMs: 250 })
    h.busy.add('oc_bound')
    const start = h.clock.now
    const result = h.relay.handle(click())
    expect(await result.delivery).toBe('timeout')
    expect(h.clock.now - start).toBeGreaterThanOrEqual(120_000)
    expect(h.clock.now - start).toBeLessThan(121_000)
    expect(h.delivered).toEqual([])
    expect(h.notices).toEqual([{ chatId: 'oc_bound', text: buildCardActionTimeoutNotice('确认入账') }])
    expect(readRecords(h.dir)).toHaveLength(1)
  })
})

describe('splitCardActionBatch', () => {
  const m = (id: string, card = false) => ({ id, msgCtx: card ? { messageSource: 'card_action' as const } : {} })
  test('卡片点击单独成组，相邻普通消息仍合并，顺序不变', () => {
    const groups = splitCardActionBatch([m('a'), m('b'), m('c1', true), m('c2', true), m('d')])
    expect(groups.map((g) => g.map((x) => x.id))).toEqual([['a', 'b'], ['c1'], ['c2'], ['d']])
  })
  test('没有卡片点击时整批不拆', () => {
    expect(splitCardActionBatch([m('a'), m('b')]).map((g) => g.length)).toEqual([2])
  })
})
