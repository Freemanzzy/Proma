import { describe, expect, test } from 'bun:test'

/** Each child imports the real service with an isolated, sequence-aware fake runtime. */
function scenario(action: string): void {
  const script = `
    import { mock } from 'bun:test';
    import assert from 'node:assert/strict';
    let output, exit, inFlight = 0;
    const attempts = [], accepted = [];
    let next;
    const runtime = {
      onOutput(fn) { output = fn; }, onExit(fn) { exit = fn; },
      async create(input) { return { terminalId: input.terminalId, title: 'test', cwd: '.', profile: 'bash', pid: 1 }; },
      acknowledgeOutput(input) {
        attempts.push(input.sequence);
        if (inFlight !== input.sequence) return;
        accepted.push(input.sequence); inFlight = 0;
        if (next) { const event = next; next = undefined; emit(event.sequence); }
      },
      kill() {}, async stop() {}, async resize() {},
    };
    mock.module('./terminal-runtime-client', () => ({ terminalRuntimeClient: runtime }));
    mock.module('./main-window-store', () => ({ getMainWindow: () => ({ webContents: { send() {} } }) }));
    const service = await import('./terminal-service');
    await service.createTerminal({ terminalId: 'ack-test', sessionId: 'session-ack', cols: 80, rows: 24 });
    function emit(sequence) { inFlight = sequence; output({ terminalId: 'ack-test', sequence, data: 'part-' + sequence }); }
    const wait = () => new Promise(resolve => setTimeout(resolve, 360));
    ${action}
    await service.stopAllTerminals();
  `
  const child = Bun.spawnSync([process.execPath, '--eval', script], { cwd: import.meta.dir, env: { ...process.env, PROMA_DEV_DATA_DIR_NAME: undefined } })
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
}

describe('personal main-process terminal ACK fallback integration', () => {
  test('without renderer ACK, fallback advances the next output into the main replay buffer', () => {
    scenario(`next = { sequence: 2 }; emit(1); await wait(); assert.deepEqual(accepted, [1]); assert.equal(service.getTerminalSnapshot('ack-test').sequence, 2); assert.doesNotThrow(() => service.acknowledgeTerminalOutput({ terminalId: 'ack-test', sequence: 1 })); await wait(); assert.deepEqual(accepted, [1, 2]);`)
    expect(true).toBe(true)
  })
  test('desktop ACK cancels the fallback; late duplicate ACK is ignored by runtime sequence matching', () => {
    scenario(`emit(1); service.acknowledgeTerminalOutput({ terminalId: 'ack-test', sequence: 1 }); await wait(); assert.deepEqual(attempts, [1]); assert.doesNotThrow(() => service.acknowledgeTerminalOutput({ terminalId: 'ack-test', sequence: 1 })); assert.deepEqual(accepted, [1]);`)
    expect(true).toBe(true)
  })
  test('read-only terminal list reflects the main-process desktop dimensions table', () => {
    scenario(`assert.deepEqual(service.listSessionTerminals('session-ack').map(({cols, rows}) => ({cols, rows})), [{cols: 80, rows: 24}]); await service.resizeTerminal({terminalId: 'ack-test', cols: 92, rows: 31}); assert.deepEqual(service.listSessionTerminals('session-ack').map(({cols, rows}) => ({cols, rows})), [{cols: 92, rows: 31}]); assert.equal(service.getTerminalSnapshot('ack-test').cols, 92);`)
    expect(true).toBe(true)
  })
  for (const action of ['killTerminal', 'exit', 'stopAllTerminals', 'closeTerminalsForSession']) {
    test(`${action} clears pending ACK timers`, () => {
      const cleanup = action === 'exit' ? `exit({ terminalId: 'ack-test', exitCode: 0 })`
        : action === 'stopAllTerminals' ? 'await service.stopAllTerminals()'
        : action === 'closeTerminalsForSession' ? `service.closeTerminalsForSession('session-ack')`
        : `service.killTerminal('ack-test')`
      scenario(`emit(1); ${cleanup}; await wait(); assert.deepEqual(attempts, []);`)
      expect(true).toBe(true)
    })
  }
})
