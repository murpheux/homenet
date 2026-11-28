import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { MCPOrchestrator } from './orchestrator.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '0.0.0.0', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdin = Object.assign(new EventEmitter(), { write: (_l, cb) => cb && cb() });
  c.pid = Math.floor(Math.random() * 1e5);
  c.exitCode = null;
  c.signalCode = null;
  c.kill = () => {
    c.exitCode = 0;
    setImmediate(() => c.emit('exit', 0, 'SIGTERM'));
  };
  return c;
}

/** Orchestrator over fake children. `spawnPlan[id]` is a function (call number) -> child | throws. */
async function harness({ ids = ['a', 'b', 'c'], spawnPlan = {}, opts = {}, skip = [], ports } = {}) {
  const ps = ports || (await Promise.all(ids.map(() => freePort())));
  const configs = ids.map((id, i) => ({ id, name: id, port: ps[i], command: id, args: [] }));
  const children = Object.fromEntries(ids.map((id) => [id, []]));
  const calls = Object.fromEntries(ids.map((id) => [id, 0]));
  const spawnFn = async (command) => {
    calls[command]++;
    const plan = spawnPlan[command];
    const child = plan ? plan(calls[command]) : fakeChild();
    children[command].push(child);
    return child;
  };
  const orch = new MCPOrchestrator({
    configs,
    spawnFn,
    backoffBaseMs: 5,
    backoffMaxMs: 40,
    probeFn: async () => ({ protocol: '2025-06-18', tools: 3 }),
    probeRetries: 1,
    probeRetryDelayMs: 5,
    ...opts,
  });
  orch.skipReason = (config) => (skip.includes(config.id) ? 'deliberately skipped' : null);
  const realExit = process.exit;
  const exitCalls = [];
  process.exit = (code) => exitCalls.push(code);
  const cleanup = async () => {
    process.exit = realExit;
    orch.isShuttingDown = true;
    for (const r of orch.respawns.values()) {
      if (r.timer) clearTimeout(r.timer);
      if (r.reprobeTimer) clearTimeout(r.reprobeTimer);
    }
    for (const { bridge } of orch.mcps.values()) await bridge.stop().catch(() => {});
  };
  return { orch, configs, children, calls, exitCalls, cleanup };
}

const stateOf = (orch, id) => orch.state.get(id)?.state;
async function waitFor(fn, ms = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(10);
  }
  return false;
}

test('a child that exits after `up` is respawned and returns to up (same port)', async () => {
  const h = await harness({ ids: ['a', 'b'] });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'up');
    const port = h.configs[0].port;
    h.children.a[0].exitCode = 1;
    h.children.a[0].emit('exit', 1, null);
    assert.equal(stateOf(h.orch, 'a'), 'failed');
    assert.match(h.orch.state.get('a').reason, /exited \(code 1/);
    assert.ok(await waitFor(() => stateOf(h.orch, 'a') === 'up' && h.calls.a === 2));
    assert.equal(h.orch.state.get('a').restarts, 1);
    assert.equal(h.orch.state.get('a').port, port);
    assert.equal(stateOf(h.orch, 'b'), 'up');
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
  }
});

test('a skipped MCP is never respawned', async () => {
  const h = await harness({ ids: ['a', 'b'], skip: ['b'] });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'b'), 'skipped');
    await sleep(60);
    assert.equal(h.calls.b, 0);
    assert.equal(stateOf(h.orch, 'b'), 'skipped');
  } finally {
    await h.cleanup();
  }
});

test('crash-loop guard trips and stops respawning', async () => {
  // Every respawned child dies right after spawn (after bridge start).
  const h = await harness({
    ids: ['a', 'b'],
    opts: { maxFailures: 4 },
    spawnPlan: {
      a: (n) => {
        const c = fakeChild();
        if (n > 1) setTimeout(() => { c.exitCode = 1; c.emit('exit', 1, null); }, 15);
        return c;
      },
    },
  });
  try {
    await h.orch.startAll();
    h.children.a[0].exitCode = 1;
    h.children.a[0].emit('exit', 1, null);
    assert.ok(await waitFor(() => /crash-loop, giving up/.test(h.orch.state.get('a')?.reason || ''), 4000));
    const callsAtTrip = h.calls.a;
    await sleep(150);
    assert.equal(h.calls.a, callsAtTrip, 'no further respawns after giving up');
    assert.equal(stateOf(h.orch, 'a'), 'failed');
    assert.equal(stateOf(h.orch, 'b'), 'up');
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
  }
});

test('a spawn that throws or emits error leaves every other child up', async () => {
  const h = await harness({
    ids: ['a', 'b', 'c'],
    spawnPlan: {
      a: () => {
        throw Object.assign(new Error('boom'), { code: 'ENOENT' });
      },
      b: () => {
        const c = fakeChild();
        setImmediate(() => c.emit('error', new Error('async spawn failure')));
        return c;
      },
    },
  });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'failed');
    assert.match(h.orch.state.get('a').reason, /not found/);
    assert.equal(stateOf(h.orch, 'c'), 'up');
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
  }
});

test('one bridge failing to bind does not prevent the others from starting', async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '0.0.0.0', r));
  const busy = blocker.address().port;
  const [p1, p3] = await Promise.all([freePort(), freePort()]);
  const h = await harness({ ids: ['a', 'b', 'c'], ports: [p1, busy, p3] });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'up');
    assert.equal(stateOf(h.orch, 'b'), 'failed');
    assert.match(h.orch.state.get('b').reason, /bridge: .*EADDRINUSE/);
    assert.equal(stateOf(h.orch, 'c'), 'up');
    // The child of the failed bridge was terminated, not leaked.
    assert.equal(h.children.b[0].exitCode, 0);
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
    await new Promise((r) => blocker.close(r));
  }
});

test('a respawn that itself fails is recorded and retried with backoff, without unhandled rejection', async () => {
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  const h = await harness({
    ids: ['a', 'b'],
    spawnPlan: {
      a: (n) => {
        if (n === 2 || n === 3) throw new Error(`respawn ${n} failed`);
        return fakeChild();
      },
    },
  });
  try {
    await h.orch.startAll();
    h.children.a[0].exitCode = 1;
    h.children.a[0].emit('exit', 1, null);
    assert.ok(await waitFor(() => h.calls.a === 3 && /respawn 3 failed/.test(h.orch.state.get('a')?.reason || '')));
    assert.equal(stateOf(h.orch, 'a'), 'failed'); // never a false up
    assert.ok(await waitFor(() => stateOf(h.orch, 'a') === 'up' && h.calls.a === 4));
    assert.equal(stateOf(h.orch, 'b'), 'up');
    await sleep(30);
    assert.deepEqual(rejections, []);
    assert.deepEqual(h.exitCalls, []);
  } finally {
    process.off('unhandledRejection', onRej);
    await h.cleanup();
  }
});

test('/health logic: degraded (still serving) while a child is down; fatal handler never exits', async () => {
  const h = await harness({ ids: ['a', 'b'] });
  try {
    await h.orch.startAll();
    h.children.a[0].exitCode = 1;
    h.children.a[0].emit('exit', 1, null);
    const snap = h.orch.snapshot();
    assert.equal(snap.up, 1);
    assert.equal(snap.failed, 1);
    assert.ok(snap.mcps.a.reason);

    // Safety net: attributes EADDRINUSE by port, marks that MCP failed, does not exit.
    h.orch.handleFatal('uncaughtException', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE', port: h.configs[1].port }));
    assert.equal(stateOf(h.orch, 'b'), 'failed');
    h.orch.handleFatal('unhandledRejection', 'not an error object');
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
  }
});

test('writes to a dead child stdin are caught, not thrown', async () => {
  const h = await harness({ ids: ['a'] });
  try {
    await h.orch.startAll();
    const child = h.children.a[0];
    child.stdin.write = () => {
      throw new Error('EPIPE');
    };
    const { bridge } = h.orch.mcps.get('a');
    let cbErr;
    bridge.writeChild({ jsonrpc: '2.0', method: 'x' }, (e) => (cbErr = e));
    assert.match(cbErr.message, /EPIPE/);
    child.stdin.emit('error', new Error('EPIPE async')); // listener present: must not throw
  } finally {
    await h.cleanup();
  }
});

test('handshake failure marks only that child degraded, others up with protocol/tools, never exits', async () => {
  const h = await harness({
    ids: ['a', 'b', 'c'],
    opts: {
      probeFn: async (port) => {
        if (port === h_ports[1]) throw new Error('initialize: -32022 modern-only');
        return { protocol: '2025-06-18', tools: 7 };
      },
    },
  });
  const h_ports = h.configs.map((c) => c.port);
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'up');
    assert.equal(h.orch.state.get('a').protocol, '2025-06-18');
    assert.equal(h.orch.state.get('a').tools, 7);
    assert.equal(stateOf(h.orch, 'b'), 'degraded');
    assert.match(h.orch.state.get('b').reason, /-32022/);
    assert.equal(stateOf(h.orch, 'c'), 'up');
    const snap = h.orch.snapshot();
    assert.equal(snap.degraded, 1);
    assert.equal(snap.failed, 0);
    assert.equal(h.orch.respawns.get('b')?.attempts ?? 0, 0);
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
  }
});

test('a hanging handshake times out and does not hang startup (real probe against a silent bridge)', async () => {
  const h = await harness({ ids: ['a', 'b'], opts: { probeFn: undefined, probeTimeoutMs: 150 } });
  // bridges are real but the fake children never answer, so the real probe must time out
  try {
    const t0 = Date.now();
    await h.orch.startAll();
    assert.ok(Date.now() - t0 < 3000, 'startup bounded by probe timeout');
    assert.equal(stateOf(h.orch, 'a'), 'degraded');
    assert.match(h.orch.state.get('a').reason, /timed out|handshake/);
    assert.equal(stateOf(h.orch, 'b'), 'degraded');
    assert.deepEqual(h.exitCalls, []);
  } finally {
    await h.cleanup();
  }
});

test('a child that dies after a failed handshake is still respawned', async () => {
  const h = await harness({
    ids: ['a'],
    opts: { probeFn: async () => { throw new Error('boom'); } },
  });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'degraded');
    h.children.a[0].exitCode = 1;
    h.children.a[0].emit('exit', 1, null);
    assert.ok(await waitFor(() => h.calls.a >= 2), 'respawn attempted');
  } finally {
    await h.cleanup();
  }
});

test('a slow-booting child that is refused at first the first probe recovers to up on retry', async () => {
  let n = 0;
  const h = await harness({
    ids: ['a'],
    opts: {
      probeRetries: 3,
      probeFn: async () => {
        if (++n < 3) throw Object.assign(new Error('connection refused'), { retryable: true });
        return { protocol: '2025-06-18', tools: 2 };
      },
    },
  });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'up');
    assert.equal(h.orch.state.get('a').tools, 2);
    assert.equal(n, 3);
  } finally {
    await h.cleanup();
  }
});

test('a timed-out probe is NOT retried (would re-send initialize on the same stdio session)', async () => {
  let n = 0;
  const h = await harness({
    ids: ['a'],
    opts: { probeRetries: 4, probeFn: async () => { n++; throw new Error('handshake timed out after 30000ms'); } },
  });
  try {
    await h.orch.startAll();
    assert.equal(n, 1);
    assert.equal(stateOf(h.orch, 'a'), 'degraded');
  } finally {
    await h.cleanup();
  }
});

test('stale probe from a killed incarnation never degrades the respawned child', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let calls = 0;
  const h = await harness({
    ids: ['a'],
    opts: {
      probeFn: async () => {
        // 1st incarnation's probe hangs, then fails; the respawn's probe succeeds immediately
        if (++calls === 1) {
          await gate;
          throw new Error('stale failure');
        }
        return { protocol: '2025-06-18', tools: 4 };
      },
    },
  });
  try {
    const started = h.orch.startAll();
    assert.ok(await waitFor(() => calls === 1));
    h.children.a[0].exitCode = 1;
    h.children.a[0].emit('exit', 1, null);
    assert.ok(await waitFor(() => h.calls.a >= 2 && stateOf(h.orch, 'a') === 'up' && h.orch.state.get('a').tools === 4));
    release();
    await started;
    await sleep(50);
    assert.equal(stateOf(h.orch, 'a'), 'up');
    assert.equal(h.orch.state.get('a').tools, 4);
    assert.deepEqual(h.exitCalls, []);
  } finally {
    release();
    await h.cleanup();
  }
});

test('a non-legacy protocolVersion is degraded with the version named and kept in state', async () => {
  const h = await harness({
    ids: ['a', 'b'],
    opts: { probeFn: async (port) => ({ protocol: port === h.configs[0].port ? '2026-07-28' : '2025-03-26', tools: 1 }) },
  });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'degraded');
    assert.match(h.orch.state.get('a').reason, /2026-07-28/);
    assert.equal(h.orch.state.get('a').protocol, '2026-07-28');
    assert.equal(stateOf(h.orch, 'b'), 'up');
    assert.equal(h.orch.snapshot().degraded, 1);
  } finally {
    await h.cleanup();
  }
});

test('a degraded child that becomes valid is recovered by the re-probe (single timer, no stacking)', async () => {
  let n = 0;
  const h = await harness({
    ids: ['a'],
    opts: {
      reprobeMs: 30,
      probeFn: async () => {
        if (++n < 3) throw new Error('not yet');
        return { protocol: '2025-06-18', tools: 9 };
      },
    },
  });
  try {
    await h.orch.startAll();
    assert.equal(stateOf(h.orch, 'a'), 'degraded');
    assert.ok(await waitFor(() => stateOf(h.orch, 'a') === 'up', 2000));
    assert.equal(h.orch.state.get('a').tools, 9);
    assert.equal(h.orch.respawns.get('a').reprobeTimer, null);
    const before = n;
    await sleep(100);
    assert.equal(n, before, 'no further probing once up');
  } finally {
    await h.cleanup();
  }
});

test('shutdown cancels a pending re-probe', async () => {
  const h = await harness({ ids: ['a'], opts: { reprobeMs: 20, probeFn: async () => { throw new Error('x'); } } });
  try {
    await h.orch.startAll();
    assert.ok(h.orch.respawns.get('a').reprobeTimer);
    h.orch.healthServer = null;
    const p = h.orch.shutdown();
    assert.equal(h.orch.respawns.get('a').reprobeTimer, null);
    await p;
  } finally {
    await h.cleanup();
  }
});
