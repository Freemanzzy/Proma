import { describe, expect, test } from 'bun:test'
import { isPersonalRoutingMutation, invokePersonalRoutingRemoteAction } from './personal-routing-remote-action'
const channel = 'agent:move-session-to-workspace'
describe('strict routing mutations and one-time confirmation', () => {
  test('only routing mutations opt out of generic safe-null denial', () => {
    for (const name of [channel, 'agent:personal-workspace-move-dismiss', 'agent:personal-workspace-move-create']) expect(isPersonalRoutingMutation(name)).toBe(true)
    expect(isPersonalRoutingMutation('settings:update')).toBe(false)
  })
  test('accepted confirmation retries exactly once with the provided token', async () => {
    const calls: Array<string | undefined> = []; let prompts = 0
    const value = await invokePersonalRoutingRemoteAction(async token => { calls.push(token); if (!token) throw { needsConfirm: true, token: 'synthetic-token', summary: 'Confirm move' }; return { id: 'moved' } }, summary => { prompts++; expect(summary).toBe('Confirm move'); return true }, channel)
    expect(calls).toEqual([undefined, 'synthetic-token']); expect(prompts).toBe(1); expect(value).toEqual({ id: 'moved' })
  })
  test('cancelled/suppressed confirmation rejects visibly and does not send a retry', async () => {
    let calls = 0
    await expect(invokePersonalRoutingRemoteAction(async () => { calls++; throw { needsConfirm: true, token: 'synthetic-token' } }, () => false, channel)).rejects.toThrow('确认已取消或未显示')
    expect(calls).toBe(1)
  })
  test('scope denial throws its reason instead of null and never asks for confirmation', async () => {
    let prompts = 0
    await expect(invokePersonalRoutingRemoteAction(async () => { throw { denied: true, reason: 'outside authorized scope' } }, () => { prompts++; return true }, channel)).rejects.toThrow('outside authorized scope')
    expect(prompts).toBe(0)
  })
  test('revocation during confirmation is propagated, not swallowed or retried again', async () => {
    let calls = 0
    await expect(invokePersonalRoutingRemoteAction(async token => { calls++; if (!token) throw { needsConfirm: true, token: 'synthetic-token' }; throw { denied: true, reason: 'revoked' } }, () => true, channel)).rejects.toThrow('revoked')
    expect(calls).toBe(2)
  })
  test('expired confirmation and timeout remain explicit failures', async () => {
    await expect(invokePersonalRoutingRemoteAction(async token => { throw { needsConfirm: true, token: token ? 'replacement' : 'original' } }, () => true, channel)).rejects.toThrow('确认已失效')
    await expect(invokePersonalRoutingRemoteAction(async () => { throw new Error('timeout') }, () => true, channel)).rejects.toThrow('timeout')
  })
})
