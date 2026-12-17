import { describe, expect, test } from 'bun:test'
import type { AgentProviderAdapter } from '@proma/shared'
import { personalActiveSessionIds, personalCanReleaseStaleRun } from './personal-agent-run-state'

function adapter(ids?: string[]): AgentProviderAdapter {
  return {
    async *query() {}, abort() {}, dispose() {},
    ...(ids ? { getActiveSessionIds: () => ids } : {}),
  }
}
const stale = Object.assign(new Error('Agent session is not active'), { code: 'agent.query.not_active' })

describe('personal run lifecycle witness', () => {
  test('queue rejection during a long tool is not proof of completion', () => {
    expect(personalCanReleaseStaleRun(stale, adapter(['a']), 'a', 1, 1)).toBe(false)
  })
  test('unknown adapters fail closed', () => {
    expect(personalCanReleaseStaleRun(stale, adapter(), 'a', 1, 1)).toBe(false)
  })
  test('confirmed drained queries can release a stale slot', () => {
    expect(personalCanReleaseStaleRun(stale, adapter([]), 'a', 1, 1)).toBe(true)
  })
  test('late queue failures cannot release a replacement generation', () => {
    expect(personalCanReleaseStaleRun(stale, adapter([]), 'a', 1, 2)).toBe(false)
    expect(personalCanReleaseStaleRun(stale, adapter([]), 'a', undefined, undefined)).toBe(false)
  })
  test('unrelated errors cannot release even a drained slot', () => {
    expect(personalCanReleaseStaleRun(new Error('request failed'), adapter([]), 'a', 1, 1)).toBe(false)
  })
  test('runtime-only and draining sessions stay visible and block admission', () => {
    expect(personalActiveSessionIds(new Map([['a', 1]]), adapter(['a', 'orphan', 'draining']))).toEqual(['a', 'orphan', 'draining'])
    expect(personalActiveSessionIds(new Map(), adapter())).toEqual([])
  })
})
