import { describe, expect, test } from 'bun:test'

/** Each child imports the real service with an isolated, sequence-aware fake runtime. */
function scenario(action: string): void {
  const script = `
    import { mock } from 'bun:test';
    import assert from 'node:assert/strict';
    let output, exit, inFlight = 0, creates = 0;
    const attempts = [], accepted = [];
    let next;
    const runtime = {
      onOutput(fn) { output = fn; }, onExit(fn) { exit = fn; },
      async create(input) { creates++; return { terminalId: input.terminalId, title: 'test', cwd: '.', profile: 'bash', pid: 1 }; },
      acknowledgeOutput(input) {
        attempts.push(input.sequence);
        if (inFlight !== input.sequence) return;
        accepted.push(input.sequence); inFlight = 0;
        if (next) { const event = next; next = undefined; emit(event.sequence); }
      },
      kill() {}, async stop() {}, async resize() {},
    };
    mock.module('./terminal-runtime-client', () => ({ terminalRuntimeClient: runtime }));
    const mainWindow = { webContents: { send() {} } };
    mock.module('./main-window-store', () => ({ getMainWindow: () => mainWindow }));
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
  test('backpressure -> manual terminal exit -> scoped resync retains final output until desktop kill', () => {
    scenario(`
      const { EventEmitter } = await import('node:events');
      const { WebRemoteIpcBridge, EVENT_BACKPRESSURE_BYTES } = await import('./web-remote/full-ui/web-remote-ipc');
      const bridge = new WebRemoteIpcBridge({allowedWorkspaceIds: ['workspace-ack']}, {
        getSessionMeta: id => id === 'session-ack' ? {workspaceId: 'workspace-ack'} : undefined,
        getTerminalSessionId: service.getTerminalSessionId,
        listWorkspaces: () => [{id: 'workspace-ack', slug: 'ack', externalAccess: 'read-write'}],
      });
      const ws = new EventEmitter();
      ws.readyState = 1; ws.bufferedAmount = EVENT_BACKPRESSURE_BYTES + 1; ws.sent = [];
      ws.send = data => ws.sent.push(JSON.parse(data));
      bridge.attachWebSocket(ws, 'fixture-device'); ws.sent = [];
      try {
        next = {sequence: 2}; emit(1); await wait();
        assert.deepEqual(accepted, [1]);
        assert.equal(ws.sent.filter(frame => frame.channel === 'terminal:output').length, 0);
        exit({terminalId: 'ack-test', exitCode: 17});
        assert.equal(ws.sent.filter(frame => frame.channel === 'terminal:exit').length, 1);
        ws.bufferedAmount = 0;
        await wait();
        assert.deepEqual(ws.sent.filter(frame => frame.channel === 'web-remote:terminal-resync').map(frame => frame.value), [{terminalIds: ['ack-test']}]);
        ws.emit('message', JSON.stringify({type: 'invoke', id: 'final-snapshot', channel: 'terminal:snapshot', args: ['ack-test']}));
        await wait();
        const response = ws.sent.find(frame => frame.id === 'final-snapshot');
        assert.equal(response.ok, true);
        assert.deepEqual(response.value.state, {terminalId: 'ack-test', title: 'test', cwd: '.', profile: 'bash', pid: 0, status: 'exited', exitCode: 17});
        assert.equal(response.value.output, 'part-1part-2'); assert.equal(response.value.sequence, 2);
        assert.equal(response.value.cols, 80); assert.equal(response.value.rows, 24);
        assert.equal(service.getTerminalSessionId('ack-test'), 'session-ack');
        assert.deepEqual(service.listSessionTerminals('session-ack').map(({status, exitCode, agentOwned}) => ({status, exitCode, agentOwned})), [{status: 'exited', exitCode: 17, agentOwned: false}]);
        await assert.rejects(service.writeTerminal({terminalId: 'ack-test', data: 'must-not-write'}));
        assert.equal((await service.createTerminal({terminalId: 'ack-test', sessionId: 'session-ack', cols: 10, rows: 10})).pid, 0);
        assert.equal(creates, 1); // Desktop remount must not respawn this exited PTY.
        service.killTerminal('ack-test');
        exit({terminalId: 'ack-test', exitCode: 0}); // Late runtime exit cannot recreate a killed entry.
        assert.throws(() => service.getTerminalSnapshot('ack-test'));
        assert.equal(service.getTerminalSessionId('ack-test'), undefined);
        assert.deepEqual(service.listSessionTerminals('session-ack'), []);
        assert.deepEqual(attempts, [1]); // Exit cleared the pending sequence-2 ACK timer.
        await service.createTerminal({terminalId: 'ack-test', sessionId: 'session-ack', cols: 16, rows: 10});
        const fresh = service.getTerminalSnapshot('ack-test');
        assert.equal(fresh.state.pid, 1); assert.equal(fresh.output, ''); assert.equal(fresh.sequence, 0);
        assert.equal(fresh.cols, 16); assert.equal(fresh.rows, 10);
      } finally { ws.emit('close', 1000, Buffer.from('')); }
    `)
    expect(true).toBe(true)
  })
  for (const cleanup of ["service.killTerminal('ack-test')", "service.closeTerminalsForSession('session-ack')", 'await service.stopAllTerminals()']) {
    test(`exited manual terminal retains only bounded replay and is reclaimed by ${cleanup}`, () => {
      scenario(`output({terminalId: 'ack-test', sequence: 1, data: 'x'.repeat(1_000_100)}); exit({terminalId: 'ack-test', exitCode: 0}); assert.equal(service.getTerminalSnapshot('ack-test').output.length, 1_000_000); ${cleanup}; await wait(); assert.throws(() => service.getTerminalSnapshot('ack-test')); assert.equal(service.getTerminalSessionId('ack-test'), undefined); assert.deepEqual(service.listSessionTerminals('session-ack'), []); assert.deepEqual(attempts, []);`)
      expect(true).toBe(true)
    })
  }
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
