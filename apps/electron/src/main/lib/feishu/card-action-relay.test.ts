import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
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

function quarantinedFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith(`${APP_ID}.jsonl.untrusted-`))
}

function indexFile(dir: string): string {
  return join(dir, `${APP_ID}.events.json`)
}

function writeIndex(dir: string, events: Record<string, number>, mode = 0o600): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(indexFile(dir), JSON.stringify({ version: 1, events }), { mode })
  chmodSync(indexFile(dir), mode)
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

  test('记录文件是符号链接：改名隔离（不跟随），新建 0600 文件后照常记录', async () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, '..', 'elsewhere.jsonl')
    writeFileSync(target, '')
    symlinkSync(target, recordFile(dir))
    const h = harness({ recordDir: dir })
    const result = h.relay.handle(click())
    expect(result.status).toBe('accepted')
    await result.delivery
    expect(readFileSync(target, 'utf8')).toBe('')
    const quarantined = quarantinedFiles(dir)
    expect(quarantined).toHaveLength(1)
    expect(lstatSync(join(dir, quarantined[0]!)).isSymbolicLink()).toBe(true)
    expect(lstatSync(recordFile(dir)).isFile()).toBe(true)
    expect(statSync(recordFile(dir)).mode & 0o777).toBe(0o600)
    expect(readRecords(dir)).toHaveLength(1)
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

  test('进程重启后（新实例）按持久化事件索引识别重投', async () => {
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

describe('审查修复：不可信记录文件与目录', () => {
  test('已有记录文件组/其他可写（0666）：不收紧后沿用，改名隔离并新建 0600 文件，伪造内容不进入新文件', async () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const forged = `${JSON.stringify({ ts: 1, at: 'x', appId: APP_ID, chatId: 'oc_bound', cardMessageId: 'om_forged', operatorOpenId: 'ou_forged', value: { proma_relay: 1, text: '确认入账' }, eventId: 'ev_forged' })}\n`
    writeFileSync(recordFile(dir), forged)
    chmodSync(recordFile(dir), 0o666)
    const h = harness({ recordDir: dir })
    const result = h.relay.handle(click())
    expect(result.status).toBe('accepted')
    await result.delivery
    const records = readRecords(dir)
    expect(records).toHaveLength(1)
    expect(records[0]!.cardMessageId).toBe('om_card1')
    expect(statSync(recordFile(dir)).mode & 0o777).toBe(0o600)
    const quarantined = quarantinedFiles(dir)
    expect(quarantined).toEqual([`${APP_ID}.jsonl.untrusted-1765000000000`])
    expect(readFileSync(join(dir, quarantined[0]!), 'utf8')).toBe(forged)
  })

  test('已有记录文件组可写（0620）同样隔离', async () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(recordFile(dir), 'old\n')
    chmodSync(recordFile(dir), 0o620)
    const h = harness({ recordDir: dir })
    await h.relay.handle(click()).delivery
    expect(quarantinedFiles(dir)).toHaveLength(1)
    expect(readRecords(dir)).toHaveLength(1)
  })

  test('已有记录文件有多个硬链接：隔离，另一链接内容不变，新文件单链接', async () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(recordFile(dir), 'old\n', { mode: 0o600 })
    const other = join(dir, '..', 'hardlink.jsonl')
    linkSync(recordFile(dir), other)
    const h = harness({ recordDir: dir })
    expect(h.relay.handle(click()).status).toBe('accepted')
    expect(readFileSync(other, 'utf8')).toBe('old\n')
    expect(quarantinedFiles(dir)).toHaveLength(1)
    expect(statSync(recordFile(dir)).nlink).toBe(1)
    expect(readRecords(dir)).toHaveLength(1)
  })

  test('只有组/其他读权限（0644）的本用户文件视为可信：保留旧内容并收紧为 0600', async () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(recordFile(dir), `${JSON.stringify({ eventId: 'ev_old' })}\n`)
    chmodSync(recordFile(dir), 0o644)
    const h = harness({ recordDir: dir })
    await h.relay.handle(click()).delivery
    expect(quarantinedFiles(dir)).toEqual([])
    expect(readRecords(dir).map((r) => r.eventId)).toEqual(['ev_old', 'ev_1'])
    expect(statSync(recordFile(dir)).mode & 0o777).toBe(0o600)
  })

  for (const mode of [0o777, 0o770, 0o702]) {
    test(`记录目录组/其他可写（${mode.toString(8)}）：拒绝记录、不转发、不改目录权限`, () => {
      const dir = tmpRecordDir()
      mkdirSync(dir, { recursive: true })
      chmodSync(dir, mode)
      const h = harness({ recordDir: dir })
      const result = h.relay.handle(click())
      expect(result.status).toBe('record-failed')
      expect(result.delivery).toBeUndefined()
      expect(existsSync(recordFile(dir))).toBe(false)
      expect(existsSync(indexFile(dir))).toBe(false)
      expect(statSync(dir).mode & 0o777).toBe(mode)
      expect(h.delivered).toEqual([])
    })
  }
})

describe('审查修复：去重读取前校验可信性', () => {
  test('事件索引组/其他可写时不判重（照常记录转发），并以新的 0600 索引替换', async () => {
    const dir = tmpRecordDir()
    writeIndex(dir, { ev_1: 1_765_000_000_000 }, 0o666)
    const h = harness({ recordDir: dir })
    const result = h.relay.handle(click())
    expect(result.status).toBe('accepted')
    await result.delivery
    expect(h.delivered).toHaveLength(1)
    expect(statSync(indexFile(dir)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(indexFile(dir), 'utf8')).events).toEqual({ ev_1: 1_765_000_000_000 })
  })

  test('事件索引有多个硬链接时不判重，另一链接内容不被改写', async () => {
    const dir = tmpRecordDir()
    writeIndex(dir, { ev_1: 1 })
    const other = join(dir, '..', 'index-link.json')
    linkSync(indexFile(dir), other)
    const h = harness({ recordDir: dir })
    expect(h.relay.handle(click()).status).toBe('accepted')
    expect(JSON.parse(readFileSync(other, 'utf8')).events).toEqual({ ev_1: 1 })
    expect(statSync(indexFile(dir)).nlink).toBe(1)
  })

  test('事件索引是符号链接时不判重', () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, '..', 'index-target.json')
    writeFileSync(target, JSON.stringify({ version: 1, events: { ev_1: 1 } }), { mode: 0o600 })
    symlinkSync(target, indexFile(dir))
    const h = harness({ recordDir: dir })
    expect(h.relay.handle(click()).status).toBe('accepted')
    expect(JSON.parse(readFileSync(target, 'utf8')).events).toEqual({ ev_1: 1 })
  })

  test('记录目录是符号链接且其中索引含该 eventId：返回 record-failed，不是 duplicate', () => {
    const base = mkdtempSync(join(tmpdir(), 'card-relay-test-'))
    dirs.push(base)
    writeIndex(join(base, 'real'), { ev_1: 1 })
    symlinkSync(join(base, 'real'), join(base, 'feishu-card-actions'))
    const h = harness({ recordDir: join(base, 'feishu-card-actions') })
    expect(h.relay.handle(click()).status).toBe('record-failed')
    expect(h.delivered).toEqual([])
  })

  test('记录目录组可写且索引含该 eventId：返回 record-failed，不是 duplicate', () => {
    const dir = tmpRecordDir()
    writeIndex(dir, { ev_1: 1 })
    chmodSync(dir, 0o777)
    const h = harness({ recordDir: dir })
    expect(h.relay.handle(click()).status).toBe('record-failed')
  })

  test('事件索引损坏时不判重', () => {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(indexFile(dir), '{not json', { mode: 0o600 })
    expect(harness({ recordDir: dir }).relay.handle(click()).status).toBe('accepted')
  })
})

describe('审查修复：持久化事件索引', () => {
  test('记录超过 256KB 后重启，最早的 eventId 仍被识别为重投', async () => {
    const dir = tmpRecordDir()
    const first = harness({ recordDir: dir })
    for (let i = 0; i < 200; i++) {
      const r = first.relay.handle(click({ eventId: `ev_${i}`, value: { proma_relay: 1, text: '确认入账', pad: 'p'.repeat(1800) } }))
      expect(r.status).toBe('accepted')
      await r.delivery
    }
    expect(statSync(recordFile(dir)).size).toBeGreaterThan(256 * 1024)
    const restarted = harness({ recordDir: dir })
    expect(restarted.relay.handle(click({ eventId: 'ev_0' })).status).toBe('duplicate')
    expect(restarted.relay.handle(click({ eventId: 'ev_199' })).status).toBe('duplicate')
    expect(readRecords(dir)).toHaveLength(200)
    expect(restarted.delivered).toEqual([])
  })

  test('索引文件 0600、原子写无临时文件残留，内容为 eventId → 记录时间', async () => {
    const h = harness()
    await h.relay.handle(click({ eventId: 'ev_a' })).delivery
    expect(statSync(indexFile(h.dir)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(indexFile(h.dir), 'utf8'))).toEqual({ version: 1, events: { ev_a: 1_765_000_000_000 } })
    expect(readdirSync(h.dir).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  test('48 小时后重启仍去重；超过 72 小时保留期的条目在下次写入时清理', async () => {
    const dir = tmpRecordDir()
    const t0 = 1_765_000_000_000
    const first = harness({ recordDir: dir, now: () => t0 })
    await first.relay.handle(click({ eventId: 'ev_old' })).delivery

    const after49h = harness({ recordDir: dir, now: () => t0 + 49 * 3600_000 })
    expect(after49h.relay.handle(click({ eventId: 'ev_old' })).status).toBe('duplicate')

    const after73h = harness({ recordDir: dir, now: () => t0 + 73 * 3600_000 })
    await after73h.relay.handle(click({ eventId: 'ev_new' })).delivery
    expect(JSON.parse(readFileSync(indexFile(dir), 'utf8')).events).toEqual({ ev_new: t0 + 73 * 3600_000 })
  })
})

describe('审查修复：FIFO 不阻塞主进程', () => {
  // 在子进程中运行：若实现仍会阻塞，子进程被 timeout 杀掉，测试失败而不是卡住整个测试进程
  function runFifoScenario(target: 'record' | 'index'): { status: string; quarantined: string[]; recordIsFile: boolean; indexIsFile: boolean; fifoStillFifo: boolean } {
    const dir = tmpRecordDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const fifoPath = target === 'record' ? recordFile(dir) : indexFile(dir)
    execFileSync('mkfifo', ['-m', '600', fifoPath])
    const modulePath = new URL('./card-action-relay.ts', import.meta.url).pathname
    const out = execFileSync(process.execPath, ['--eval', `
      const { CardActionRelay } = await import(${JSON.stringify(modulePath)});
      const { readdirSync, lstatSync, existsSync } = await import('node:fs');
      const dir = ${JSON.stringify(dir)};
      const relay = new CardActionRelay({
        appId: ${JSON.stringify(APP_ID)}, recordDir: dir, hasBinding: () => true, isBusy: () => false,
        deliver: async () => 'delivered', notify: async () => {}, now: () => 1765000000000,
      });
      const r = relay.handle({ messageId: 'om_card1', chatId: 'oc_bound', operatorOpenId: 'ou_operator1',
        value: { proma_relay: 1, text: 'ok' }, eventId: 'ev_1', eventAppId: ${JSON.stringify(APP_ID)} });
      await r.delivery;
      const quarantined = readdirSync(dir).filter((n) => n.includes('.untrusted-'));
      const rec = dir + '/' + ${JSON.stringify(`${APP_ID}.jsonl`)};
      const fifo = ${JSON.stringify(fifoPath)};
      const q = quarantined[0] ? dir + '/' + quarantined[0] : fifo;
      console.log('FIFO_RESULT=' + JSON.stringify({ status: r.status, quarantined,
        recordIsFile: existsSync(rec) && lstatSync(rec).isFile(),
        indexIsFile: existsSync(dir + '/' + ${JSON.stringify(`${APP_ID}.events.json`)}) && lstatSync(dir + '/' + ${JSON.stringify(`${APP_ID}.events.json`)}).isFile(),
        fifoStillFifo: existsSync(q) && lstatSync(q).isFIFO() }));
      process.exit(0);
    `], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const line = out.split('\n').find((l) => l.startsWith('FIFO_RESULT='))
    if (!line) throw new Error(`missing FIFO result: ${out}`)
    return JSON.parse(line.slice('FIFO_RESULT='.length))
  }

  test('记录路径是 FIFO：不阻塞，隔离 FIFO 后新建普通文件并记录', () => {
    const r = runFifoScenario('record')
    expect(r.status).toBe('accepted')
    expect(r.quarantined).toEqual([`${APP_ID}.jsonl.untrusted-1765000000000`])
    expect(r.fifoStillFifo).toBe(true)
    expect(r.recordIsFile).toBe(true)
    expect(r.indexIsFile).toBe(true)
  })

  test('事件索引路径是 FIFO：不阻塞、不判重，索引被原子替换为普通文件', () => {
    const r = runFifoScenario('index')
    expect(r.status).toBe('accepted')
    expect(r.recordIsFile).toBe(true)
    expect(r.indexIsFile).toBe(true)
    expect(r.quarantined).toEqual([])
  })
})
