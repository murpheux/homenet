import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { MCPBridge } from './mcp-bridge.js';

/** Fake stdio child. autoReply: answer every request with {result:{echo: params.tag}}. */
function fakeChild({ autoReply = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.frames = [];
  child.stdin = {
    write(line, cb) {
      const msg = JSON.parse(line);
      child.frames.push(msg);
      if (autoReply && typeof msg.method === 'string' && msg.id !== undefined) {
        setImmediate(() =>
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.params?.tag ?? null } })}\n`)),
        );
      }
      if (cb) cb();
      return true;
    },
  };
  return child;
}

async function withBridge(opts, fn) {
  const { env = {}, child = fakeChild(opts) } = opts;
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const bridge = new MCPBridge(child, 0, 'test');
  await bridge.start();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const url = `http://127.0.0.1:${bridge.actualPort}`;
  try {
    await fn({ bridge, child, url });
  } finally {
    await bridge.stop();
  }
}

const post = (url, body, headers = { 'Content-Type': 'application/json' }) =>
  fetch(`${url}/mcp`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

/** Open a GET /mcp stream, collecting text; returns {text(), close()}. */
function openGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${url}/mcp`, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (buf += d));
      res.on('error', () => {});
      resolve({ text: () => buf, close: () => req.destroy() });
    });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('application/json POST returns the correlated response with the caller id', async () => {
  await withBridge({}, async ({ url }) => {
    const r = await post(url, { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { tag: 'a' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await r.json(), { jsonrpc: '2.0', id: 7, result: { echo: 'a' } });
  });
});

test('text/plain POST still works, string ids stay strings', async () => {
  await withBridge({}, async ({ url, child }) => {
    const r = await post(url, { jsonrpc: '2.0', id: 'abc', method: 'x', params: { tag: 'b' } }, { 'Content-Type': 'text/plain' });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { jsonrpc: '2.0', id: 'abc', result: { echo: 'b' } });
    assert.equal(typeof child.frames[0].id, 'number'); // child saw an integer global id
  });
});

test('notification returns 202 with empty body and is passed through untouched', async () => {
  await withBridge({}, async ({ url, child }) => {
    const r = await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(r.status, 202);
    assert.equal(await r.text(), '');
    assert.deepEqual(child.frames[0], { jsonrpc: '2.0', method: 'notifications/initialized' });
  });
});

test('two concurrent clients using id 1 each receive their own result', async () => {
  await withBridge({}, async ({ url, child }) => {
    const [a, b] = await Promise.all([
      post(url, { jsonrpc: '2.0', id: 1, method: 'x', params: { tag: 'client-A' } }).then((r) => r.json()),
      post(url, { jsonrpc: '2.0', id: 1, method: 'x', params: { tag: 'client-B' } }).then((r) => r.json()),
    ]);
    assert.deepEqual(a, { jsonrpc: '2.0', id: 1, result: { echo: 'client-A' } });
    assert.deepEqual(b, { jsonrpc: '2.0', id: 1, result: { echo: 'client-B' } });
    const ids = child.frames.map((f) => f.id);
    assert.equal(new Set(ids).size, 2);
  });
});

test('batch array returns an array of responses', async () => {
  await withBridge({}, async ({ url }) => {
    const r = await post(url, [
      { jsonrpc: '2.0', id: 1, method: 'x', params: { tag: 'one' } },
      { jsonrpc: '2.0', method: 'notifications/foo' },
      { jsonrpc: '2.0', id: 2, method: 'x', params: { tag: 'two' } },
    ]);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Array.isArray(body));
    assert.deepEqual(
      body.map((m) => [m.id, m.result.echo]),
      [
        [1, 'one'],
        [2, 'two'],
      ],
    );
  });
});

test('SSE Accept streams only the replies to that POST', async () => {
  await withBridge({}, async ({ url }) => {
    const r = await post(url, { jsonrpc: '2.0', id: 3, method: 'x', params: { tag: 's' } }, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    assert.equal(await r.text(), `data: ${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { echo: 's' } })}\n\n`);
  });
});

test('malformed JSON returns 400 JSON-RPC -32700, never HTML', async () => {
  await withBridge({}, async ({ url }) => {
    const r = await post(url, '{not json');
    assert.equal(r.status, 400);
    assert.match(r.headers.get('content-type'), /application\/json/);
    const body = await r.json();
    assert.equal(body.error.code, -32700);
    assert.equal(body.id, null);
  });
});

test('a frame split across three data events is reassembled', async () => {
  const child = fakeChild({ autoReply: false });
  await withBridge({ child }, async ({ url }) => {
    const p = post(url, { jsonrpc: '2.0', id: 5, method: 'x' }).then((r) => r.json());
    await sleep(30);
    const gid = child.frames[0].id;
    const full = `${JSON.stringify({ jsonrpc: '2.0', id: gid, result: { ok: 'héllo' } })}\n`;
    const buf = Buffer.from(full);
    child.stdout.emit('data', buf.subarray(0, 10));
    child.stdout.emit('data', buf.subarray(10, 30));
    child.stdout.emit('data', buf.subarray(30));
    assert.deepEqual(await p, { jsonrpc: '2.0', id: 5, result: { ok: 'héllo' } });
  });
});

test('timeout resolves as -32603 upstream timeout', async () => {
  const child = fakeChild({ autoReply: false });
  await withBridge({ child, env: { MCP_REQUEST_TIMEOUT_MS: '80' } }, async ({ url }) => {
    const r = await post(url, { jsonrpc: '2.0', id: 9, method: 'x' });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.id, 9);
    assert.equal(body.error.code, -32603);
    assert.equal(body.error.message, 'upstream timeout');
  });
});

test('child exit fails pending requests', async () => {
  const child = fakeChild({ autoReply: false });
  await withBridge({ child }, async ({ url }) => {
    const p = post(url, { jsonrpc: '2.0', id: 11, method: 'x' }).then((r) => r.json());
    await sleep(30);
    child.emit('exit', 1, null);
    const body = await p;
    assert.equal(body.id, 11);
    assert.equal(body.error.code, -32603);
    assert.equal(body.error.message, 'MCP process terminated');
    // Subsequent requests fail fast too.
    const again = await post(url, { jsonrpc: '2.0', id: 12, method: 'x' }).then((r) => r.json());
    assert.equal(again.error.message, 'MCP process terminated');
  });
});

test('stderr is never written to a client stream', async () => {
  await withBridge({}, async ({ url, child }) => {
    const g = await openGet(url);
    await sleep(30);
    child.stderr.emit('data', Buffer.from('SECRET-LOOKING stderr output\n'));
    await sleep(30);
    assert.ok(!g.text().includes('SECRET-LOOKING'));
    g.close();
  });
});

test('LEGACY_BROADCAST default: response not mirrored on GET stream; "true": mirrored', async () => {
  await withBridge({}, async ({ url }) => {
    const g = await openGet(url);
    await sleep(30);
    await post(url, { jsonrpc: '2.0', id: 1, method: 'x', params: { tag: 'dflt' } }).then((r) => r.json());
    await sleep(30);
    assert.ok(!g.text().includes('dflt'));
    g.close();
  });
  await withBridge({ env: { LEGACY_BROADCAST: 'true' } }, async ({ url }) => {
    const g = await openGet(url);
    await sleep(30);
    await post(url, { jsonrpc: '2.0', id: 1, method: 'x', params: { tag: 'legacy' } }).then((r) => r.json());
    await sleep(30);
    assert.ok(g.text().includes('legacy'));
    g.close();
  });
});

test('server notifications go to the GET stream only', async () => {
  await withBridge({}, async ({ url, child }) => {
    const g = await openGet(url);
    await sleep(30);
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`));
    await sleep(30);
    assert.ok(g.text().includes('list_changed'));
    g.close();
  });
});

test('initialize issues an Mcp-Session-Id; DELETE returns 204', async () => {
  await withBridge({}, async ({ url }) => {
    const r = await post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.ok(r.headers.get('mcp-session-id'));
    const d = await fetch(`${url}/mcp`, { method: 'DELETE' });
    assert.equal(d.status, 204);
  });
});
