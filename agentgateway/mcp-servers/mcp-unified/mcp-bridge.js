/**
 * mcp-bridge.js
 *
 * Bridges ONE stdio MCP subprocess to an HTTP server speaking MCP Streamable HTTP.
 *
 *  - POST /mcp   : JSON-RPC request / notification / batch. The reply is delivered ON the
 *                  POST (application/json, or text/event-stream when the client's Accept
 *                  lists it). Notifications and client->server responses get 202.
 *  - GET  /mcp   : SSE stream for server-initiated messages (notifications / requests).
 *  - DELETE /mcp : ends a session (204).
 *
 * The child is a single stdio session shared by every HTTP client, so each outbound request
 * is given a globally monotonic integer id and the caller's original id is restored on the
 * reply. stdout is line-buffered; stderr goes to the debug log only (never to clients).
 *
 * Usage:
 *   const bridge = new MCPBridge(childProcess, 8081, 'name');
 *   await bridge.start();   // port 0 => ephemeral; bound port in bridge.actualPort
 */

import express from 'express';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import Debug from 'debug';

const debug = Debug('mcp-unified:bridge');

const MAX_FRAME_BYTES = 10 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Log-safe summary of a JSON-RPC message: method, id and size only. Never message
 * content (params/results can carry secrets, e.g. 1Password or Docker env data).
 */
function rpcMeta(msg, size) {
  const method = msg && typeof msg.method === 'string' ? msg.method.slice(0, 64) : '-';
  const id =
    msg && (typeof msg.id === 'number' || typeof msg.id === 'string') ? String(msg.id).slice(0, 32) : '-';
  return `method=${method} id=${id} bytes=${size}`;
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export class MCPBridge {
  constructor(childProcess, port, name = 'mcp') {
    this.childProcess = childProcess;
    this.port = port;
    this.name = name;
    this.actualPort = null;
    this.app = express();
    this.clients = new Set(); // open GET /mcp SSE responses
    this.streams = new Set(); // every open SSE response (GET + POST), for teardown
    this.messageId = 0;
    this.pendingRequests = new Map(); // globalId -> {origId, resolve, timer, sessionId}
    this.exited = false;
    this.stdoutBuf = '';
    this.dropping = false;
    this.decoder = new StringDecoder('utf8');

    const t = Number(process.env.MCP_REQUEST_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT_MS;
    // Transitional flag: when exactly 'true', additionally mirror every response onto the
    // open GET /mcp SSE streams (the pre-1.2.3 behaviour some clients relied on). Default OFF.
    this.legacyBroadcast = process.env.LEGACY_BROADCAST === 'true';

    this.setupApp();
    this.setupChildProcessHandlers();
  }

  // ---------------------------------------------------------------- HTTP

  setupApp() {
    this.app.get('/health', (req, res) => {
      res.json({ status: 'ok', mcp: this.name, uptime: process.uptime() });
    });

    // Server->client stream.
    this.app.get('/mcp', (req, res) => {
      debug(`[${this.name}] SSE client connecting`);
      this.openSse(res);
      this.clients.add(res);
      res.on('close', () => {
        debug(`[${this.name}] SSE client disconnected`);
        this.clients.delete(res);
      });
      res.write(': connected\n\n');
    });

    const raw = express.raw({ type: '*/*', limit: '10mb' });
    const handler = (req, res) => this.handlePost(req, res);
    this.app.post('/mcp', raw, handler);
    // Deprecated alias of POST /mcp.
    this.app.post('/mcp/request', raw, handler);

    this.app.delete('/mcp', (req, res) => {
      res.status(204).end();
    });

    this.app.all('*', (req, res) => {
      debug(`[${this.name}] Unknown route: ${req.method} ${req.path}`);
      res.status(404).json({ error: 'Not found', path: req.path });
    });

    // Nothing may ever render HTML.
    // eslint-disable-next-line no-unused-vars
    this.app.use((err, req, res, next) => {
      debug(`[${this.name}] middleware error: ${String(err && err.message).slice(0, 200)}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
      res.status(status).json(rpcError(null, -32603, 'Internal error'));
    });
  }

  /** Open an SSE response: headers, flush, heartbeat, teardown tracking. */
  openSse(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    this.streams.add(res);
    const hb = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    hb.unref();
    res.on('close', () => {
      clearInterval(hb);
      this.streams.delete(res);
    });
  }

  writeEvent(res, message) {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  handlePost(req, res) {
    const sessionHeader = req.get('mcp-session-id') || undefined;

    let parsed;
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new Error('empty body');
      parsed = JSON.parse(req.body.toString('utf8'));
    } catch {
      res
        .status(400)
        .type('application/json')
        .send(JSON.stringify(rpcError(null, -32700, 'Parse error')));
      return;
    }

    const isBatch = Array.isArray(parsed);
    const msgs = isBatch ? parsed : [parsed];
    if (msgs.length === 0 || !msgs.every(isObject)) {
      res
        .status(400)
        .type('application/json')
        .send(JSON.stringify(rpcError(null, -32600, 'Invalid Request')));
      return;
    }

    // Session id: issued on initialize, echoed afterwards; permissive on input.
    let sessionId = sessionHeader;
    if (msgs.some((m) => m.method === 'initialize')) sessionId = randomUUID();
    if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);

    const waits = [];
    for (const msg of msgs) {
      const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;
      debug(`[${this.name}] POST ${rpcMeta(msg, 0)}`);
      if (isRequest) {
        waits.push(this.sendRequest(msg, sessionId));
      } else {
        // Notification or client->server response: pass through untouched.
        this.writeChild(msg, (err) => {
          if (err) debug(`[${this.name}] stdin write error: ${err.message}`);
        });
      }
    }

    if (waits.length === 0) {
      res.status(202).end();
      return;
    }

    const wantsSse = String(req.get('accept') || '').includes('text/event-stream');
    let finished = false;
    res.on('close', () => {
      if (!finished) this.cancelSession(waits);
    });

    if (wantsSse) {
      this.openSse(res);
      Promise.all(
        waits.map((w) =>
          w.promise.then((reply) => {
            this.writeEvent(res, reply);
          }),
        ),
      ).then(() => {
        finished = true;
        res.end();
      });
    } else {
      Promise.all(waits.map((w) => w.promise)).then((replies) => {
        finished = true;
        if (res.destroyed || res.headersSent) return;
        res
          .status(200)
          .type('application/json')
          .send(JSON.stringify(isBatch ? replies : replies[0]));
      });
    }
  }

  // ------------------------------------------------------------- child I/O

  writeChild(message, cb) {
    const stdin = this.childProcess.stdin;
    if (this.exited || !stdin || stdin.destroyed || stdin.writableEnded) {
      cb(new Error('MCP process terminated'));
      return;
    }
    try {
      this.childProcess.stdin.write(`${JSON.stringify(message)}\n`, cb);
    } catch (err) {
      cb(err);
    }
  }

  /** Rewrite the id to a global integer, write to the child, return {globalId, promise}. */
  sendRequest(msg, sessionId) {
    const origId = msg.id;
    if (this.exited) {
      return { globalId: null, promise: Promise.resolve(rpcError(origId, -32603, 'MCP process terminated')) };
    }
    const globalId = ++this.messageId;
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingRequests.delete(globalId)) {
          debug(`[${this.name}] request ${globalId} timed out`);
          resolve(rpcError(origId, -32603, 'upstream timeout'));
        }
      }, this.timeoutMs);
      timer.unref();
      this.pendingRequests.set(globalId, { origId, resolve, timer, sessionId });
    });
    this.writeChild({ ...msg, id: globalId }, (err) => {
      if (!err) return;
      debug(`[${this.name}] stdin write error: ${err.message}`);
      const p = this.pendingRequests.get(globalId);
      if (p) {
        this.pendingRequests.delete(globalId);
        clearTimeout(p.timer);
        p.resolve(rpcError(p.origId, -32603, 'upstream write failed'));
      }
    });
    return { globalId, promise };
  }

  /** Client went away before its replies arrived: drop their pending entries. */
  cancelSession(waits) {
    for (const w of waits) {
      const p = w.globalId === null ? undefined : this.pendingRequests.get(w.globalId);
      if (p) {
        this.pendingRequests.delete(w.globalId);
        clearTimeout(p.timer);
      }
    }
  }

  setupChildProcessHandlers() {
    const { stdout, stderr, stdin } = this.childProcess;

    // Stream errors (EPIPE on a dead child, etc.) are handled here, never thrown.
    for (const [name, s] of [['stdin', stdin], ['stdout', stdout], ['stderr', stderr]]) {
      if (s && typeof s.on === 'function') {
        s.on('error', (err) => debug(`[${this.name}] ${name} error: ${err && err.message}`));
      }
    }

    stdout.on('data', (chunk) => {
      this.stdoutBuf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
      let idx;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx);
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (this.dropping) {
          this.dropping = false; // tail of an oversized frame
          continue;
        }
        this.handleLine(line);
      }
      if (this.stdoutBuf.length > MAX_FRAME_BYTES) {
        debug(`[${this.name}] stdout frame exceeds ${MAX_FRAME_BYTES} bytes; dropping`);
        this.stdoutBuf = '';
        this.dropping = true;
      }
    });

    stderr.on('data', (data) => {
      // Debug log only, truncated; never forwarded to clients.
      debug(`[${this.name}] stderr: ${data.toString().trim().slice(0, 200)}`);
    });

    this.childProcess.on('exit', (code, signal) => {
      debug(`[${this.name}] child process exited with code ${code} signal ${signal}`);
      this.exited = true;
      for (const [id, p] of this.pendingRequests) {
        clearTimeout(p.timer);
        p.resolve(rpcError(p.origId, -32603, 'MCP process terminated'));
        this.pendingRequests.delete(id);
      }
      for (const res of this.streams) {
        if (!res.destroyed && !res.writableEnded) res.end();
      }
      this.clients.clear();
    });

    this.childProcess.on('error', (err) => {
      debug(`[${this.name}] child process error: ${err.message}`);
    });
  }

  handleLine(line) {
    const text = line.trim();
    if (!text) return;
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) {
      debug(`[${this.name}] oversized frame dropped`);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      debug(`[${this.name}] unparseable stdout line (${Buffer.byteLength(text)} bytes) ignored`);
      return;
    }
    if (!isObject(msg)) {
      debug(`[${this.name}] non-object stdout frame ignored`);
      return;
    }
    debug(`[${this.name}] stdout ${rpcMeta(msg, Buffer.byteLength(text))}`);

    if (typeof msg.method === 'string') {
      // Notification or server->client request: GET /mcp streams only.
      for (const res of this.clients) this.writeEvent(res, msg);
      return;
    }

    if (msg.id !== undefined && msg.id !== null) {
      const p = this.pendingRequests.get(msg.id);
      if (!p) {
        debug(`[${this.name}] unmatched response id=${String(msg.id).slice(0, 32)} dropped`);
        return;
      }
      this.pendingRequests.delete(msg.id);
      clearTimeout(p.timer);
      const reply = { ...msg, id: p.origId };
      if (this.legacyBroadcast) {
        for (const res of this.clients) this.writeEvent(res, reply);
      }
      p.resolve(reply);
      return;
    }
    debug(`[${this.name}] frame without id/method ignored`);
  }

  // -------------------------------------------------------------- lifecycle

  async start() {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, '0.0.0.0', () => {
        this.actualPort = this.server.address().port;
        debug(`[${this.name}] HTTP bridge listening on port ${this.actualPort}`);
        resolve();
      });
      // Persistent listener: EADDRINUSE at bind rejects start(); later server errors are
      // logged, never thrown.
      this.server.on('error', (err) => {
        debug(`[${this.name}] server error: ${err && err.message}`);
        reject(err);
      });
    });
  }

  async stop() {
    for (const p of this.pendingRequests.values()) clearTimeout(p.timer);
    this.pendingRequests.clear();
    for (const res of this.streams) {
      if (!res.destroyed && !res.writableEnded) res.end();
    }
    this.clients.clear();

    return new Promise((resolve, reject) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close((err) => {
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
        else {
          debug(`[${this.name}] HTTP bridge stopped`);
          resolve();
        }
      });
      if (typeof this.server.closeAllConnections === 'function') this.server.closeAllConnections();
    });
  }
}

export default MCPBridge;
