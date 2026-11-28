#!/usr/bin/env node

/**
 * orchestrator.js
 *
 * Unified MCP orchestrator: manages 6 MCPs (filesystem, drawio, awsdocs, onepassword,
 * docker, gcp) as stdio subprocesses, exposes each via an HTTP bridge on
 * ports 8088-8093, plus an aggregated health endpoint on HEALTH_PORT (default 8080).
 *
 * agentgateway connects to http://mcp-unified:8088/mcp ... :8093/mcp
 * // azure MCP is disabled (see DISABLED MCPs below) — re-enable by restoring the config entry.
 *
 * Usage:
 *   node orchestrator.js
 *
 * Environment:
 *   /run/secrets/op_service_account_token: 1Password service-account token (Swarm secret)
 *   OP_SERVICE_ACCOUNT_TOKEN: fallback for local dev if the secret file is absent
 *   GOOGLE_APPLICATION_CREDENTIALS: SA JSON path for the gcp MCP (skipped if unset/missing)
 *   MCP_WORKSPACE_DIR: filesystem MCP root (default /workspace)
 *   HEALTH_PORT: aggregated /health port (default 8080)
 *   DEBUG: set to 'mcp-unified:*' for verbose logging
 */

import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import express from 'express';
import Debug from 'debug';
import { fileURLToPath } from 'url';
import { MCPBridge } from './mcp-bridge.js';

const debug = Debug('mcp-unified:orchestrator');

const FS_ROOT = process.env.MCP_WORKSPACE_DIR || '/workspace';
const HEALTH_PORT = Number(process.env.HEALTH_PORT || 8080);

/**
 * 1Password service-account token: the Swarm secret mount wins (keeps it out of the
 * service env); OP_SERVICE_ACCOUNT_TOKEN is the local-dev / test fallback.
 * Returns { token, problem }; the token value and its length are never logged.
 */
const OP_TOKEN_FILE = process.env.OP_TOKEN_FILE || '/run/secrets/op_service_account_token';
function resolveOpToken() {
  let fileProblem = null;
  try {
    const fromFile = fs.readFileSync(OP_TOKEN_FILE, 'utf8').trim();
    if (fromFile) return { token: fromFile, problem: null };
    fileProblem = 'token file is empty';
  } catch (err) {
    fileProblem = err.code === 'ENOENT' ? 'token file missing' : `token file unreadable (${err.code || 'error'})`;
  }
  const fromEnv = (process.env.OP_SERVICE_ACCOUNT_TOKEN || '').trim();
  if (fromEnv) return { token: fromEnv, problem: null };
  return { token: '', problem: `no token: ${fileProblem} and OP_SERVICE_ACCOUNT_TOKEN unset` };
}
const OP_TOKEN = resolveOpToken();

// --- azure MCP: DISABLED (re-enable by uncommenting this block and the MCP_CONFIGS entry) ---
// const AZURE_ORG = process.env.AZURE_DEVOPS_ORG || '';
// const AZURE_EMAIL = process.env.AZURE_DEVOPS_EMAIL || '';
// const AZURE_PAT = process.env.AZURE_DEVOPS_PAT || '';
// const AZURE_READY = Boolean(AZURE_ORG && AZURE_EMAIL && AZURE_PAT);
// const AZURE_TOKEN = AZURE_READY ? Buffer.from(`${AZURE_EMAIL}:${AZURE_PAT}`).toString('base64') : '';

// MCP Configuration: command, port, and metadata
// Ports: 8088-8093
const MCP_CONFIGS = [
  {
    id: 'filesystem',
    name: 'Filesystem MCP',
    port: 8088,
    command: 'mcp-server-filesystem',
    args: [FS_ROOT],
    prepare: () => fs.mkdirSync(FS_ROOT, { recursive: true }),
    description: `Read and write files in ${FS_ROOT}`,
  },
  {
    id: 'drawio',
    name: 'DrawIO MCP',
    port: 8089,
    command: 'drawio-mcp',
    args: [],
    description: 'Create and edit diagrams',
  },
  {
    id: 'awsdocs',
    name: 'AWS Documentation MCP',
    port: 8090,
    // Baked at build time (uv tool install ...==1.1.30); no runtime fetch.
    command: 'awslabs.aws-documentation-mcp-server',
    args: [],
    description: 'AWS documentation and service API references',
  },
  {
    id: 'onepassword',
    name: '1Password MCP',
    port: 8091,
    // onepassword-mcp-server@0.5.4 (baked at build; shells out to the `op` CLI).
    // It requires elicitation, which this headless bridge cannot provide, so elicitations
    // are skipped and the tool group is pinned to readonly; the real control is the
    // service account's vault scope. The two values below are hard-coded deliberately
    // (never read from process.env): the package treats an unrecognised tool-group value
    // as "enable everything", so a stray env var must not be able to widen the surface.
    command: 'onepassword-mcp-server',
    args: [],
    // Only the onepassword child receives these (per-child allowlist).
    env: {
      ...(OP_TOKEN.token ? { OP_SERVICE_ACCOUNT_TOKEN: OP_TOKEN.token } : {}),
      ENABLED_TOOLGROUPS: 'readonly',
      DANGEROUSLY_SKIP_ELICITATIONS: 'true',
    },
    description: '1Password secrets and vaults (requires the op_service_account_token secret or OP_SERVICE_ACCOUNT_TOKEN)',
  },
  {
    id: 'docker',
    name: 'Docker MCP',
    port: 8092,
    // Baked at build time (uv tool install mcp-server-docker==0.2.1); no runtime fetch.
    command: 'mcp-server-docker',
    args: [],
    env: { DOCKER_HOST: process.env.DOCKER_HOST || 'unix:///var/run/docker.sock' },
    description: 'Docker container and image management',
  },
  {
    id: 'gcp',
    name: 'GCP MCP',
    port: 8093,
    command: 'gcp-mcp',
    args: [],
    env: process.env.GOOGLE_APPLICATION_CREDENTIALS
      ? { GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS }
      : {},
    description: 'Google Cloud Platform resources',
  },
  // --- DISABLED MCPs: azure (re-enable: uncomment this entry + the AZURE_* consts above,
  // the skipReason branch below, the main.tf env block and the agentgateway.yaml target) ---
  // {
  //   id: 'azure',
  //   name: 'Azure MCP',
  //   port: 8094,
  //   command: 'mcp-server-azuredevops',
  //   args: AZURE_ORG ? [AZURE_ORG, '--authentication', 'pat'] : [],
  //   env: AZURE_READY ? { PERSONAL_ACCESS_TOKEN: AZURE_TOKEN } : {},
  //   description: 'Azure DevOps (requires AZURE_DEVOPS_ORG/EMAIL/PAT)',
  // },
];

/** Base env for every child; per-MCP extras come from config.env (explicit allowlist). */
function baseEnv() {
  const env = { TZ: 'America/Edmonton' };
  for (const k of ['PATH', 'HOME', 'NODE_ENV', 'LANG']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

/** Resolve on 'spawn', reject on 'error' (e.g. ENOENT). */
function spawnAndWait(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    child.once('error', reject);
    child.once('spawn', () => {
      child.removeListener('error', reject);
      // Keep an 'error' listener attached so an early error can't crash the process;
      // the real handler in startMCP records the failure.
      child.on('error', () => {});
      resolve(child);
    });
  });
}

/** True if an executable named `bin` is on PATH. */
function binOnPath(bin) {
  return (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => {
      try {
        fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

const log = (msg) => console.log(`[orchestrator] ${msg}`);

/**
 * Fault isolation contract: every spawn, bridge start/stop, exit handler and respawn timer
 * below runs inside its own try/catch, so a fault is recorded as that one MCP's `failed`
 * state (+ reason) and can never escape to the top level and take the other MCPs down.
 */
/**
 * MCP protocol revisions the gateway's federation intersection can work with. 2026-07-28
 * (stateless, no `initialize`) is deliberately absent: a child advertising it collapses the
 * intersection and breaks every legacy client.
 */
export const LEGACY_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Real MCP handshake against a bridge: initialize (2025-06-18) then tools/list. Resolves to
 * { protocol, tools }; rejects with a descriptive Error on any failure (HTTP, JSON-RPC error,
 * malformed reply, timeout). Callers must catch.
 */
export async function probeBridge(port, timeoutMs = 5000) {
  const url = `http://localhost:${port}/mcp`;
  const signal = AbortSignal.timeout(timeoutMs);
  const post = async (body, sid) => {
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(sid ? { 'Mcp-Session-Id': sid } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { res, text };
  };
  const parse = (r, what) => {
    if (!r.res.ok) throw new Error(`${what}: HTTP ${r.res.status}`);
    let j;
    try {
      j = JSON.parse(r.text);
    } catch {
      throw new Error(`${what}: non-JSON reply`);
    }
    if (j && j.error) throw new Error(`${what}: ${j.error.code} ${String(j.error.message).slice(0, 160)}`);
    if (!j || typeof j.result !== 'object' || j.result === null) throw new Error(`${what}: no result`);
    return j.result;
  };
  try {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orchestrator-probe', version: '0' } },
    });
    const ir = parse(init, 'initialize');
    const sid = init.res.headers.get('mcp-session-id') || undefined;
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid).catch(() => {});
    const list = parse(await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sid), 'tools/list');
    return { protocol: ir.protocolVersion, tools: Array.isArray(list.tools) ? list.tools.length : 0 };
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`handshake timed out after ${timeoutMs}ms`);
    }
    if (err && (err.cause?.code === 'ECONNREFUSED' || err.code === 'ECONNREFUSED')) {
      throw Object.assign(new Error(`connection refused on port ${port}`), { retryable: true });
    }
    throw err;
  }
}

export class MCPOrchestrator {
  /**
   * @param {object} [opts] injectable for tests: configs, spawnFn, bridgeFactory,
   *   backoffBaseMs (1000), backoffMaxMs (60000), crashWindowMs (120000),
   *   maxFailures (6), stableMs (60000)
   */
  constructor(opts = {}) {
    this.configs = opts.configs || MCP_CONFIGS;
    this.spawnFn = opts.spawnFn || spawnAndWait;
    this.bridgeFactory = opts.bridgeFactory || ((child, port, id) => new MCPBridge(child, port, id));
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.backoffMaxMs = opts.backoffMaxMs ?? 60_000;
    this.crashWindowMs = opts.crashWindowMs ?? 120_000;
    // 8 failures can never fit in 2 minutes with 1,2,4,8,16,32,60s backoff (the 8th lands at
    // ~123s), so the guard trips at 6 failures within the window.
    this.maxFailures = opts.maxFailures ?? 6;
    this.stableMs = opts.stableMs ?? 60_000;
    this.probeFn = opts.probeFn || probeBridge;
    // One attempt with a generous timeout: slow-booting children (onepassword, gcp) just answer late.
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 30_000;
    this.probeRetries = opts.probeRetries ?? 3; // connection-refused only
    this.probeRetryDelayMs = opts.probeRetryDelayMs ?? 3000;
    this.reprobeMs = opts.reprobeMs ?? 60_000;
    this.mcps = new Map(); // id -> { process, bridge, config } (live ones only)
    this.state = new Map(); // id -> { state: 'up'|'skipped'|'failed', reason?, port, ... }
    this.respawns = new Map(); // id -> { attempts, restarts, failures[], streak, timer, gaveUp, upSince }
    this.isShuttingDown = false;
    this.healthServer = null;
  }

  info(id) {
    let r = this.respawns.get(id);
    if (!r) {
      r = { attempts: 0, restarts: 0, failures: [], streak: 0, timer: null, reprobeTimer: null, gaveUp: false, upSince: null };
      this.respawns.set(id, r);
    }
    return r;
  }

  setState(config, state, reason, extra) {
    const r = this.respawns.get(config.id);
    this.state.set(config.id, {
      state,
      port: config.port,
      ...(reason ? { reason } : {}),
      ...(extra || {}),
      ...(r && r.restarts > 0 ? { restarts: r.restarts } : {}),
      ...(r && state === 'failed' && r.attempts > 0 ? { respawn_attempts: r.attempts } : {}),
    });
  }

  /** Returns a skip reason string, or null if the MCP may start. */
  skipReason(config, env) {
    if (config.id === 'onepassword') {
      if (!env.OP_SERVICE_ACCOUNT_TOKEN) return OP_TOKEN.problem || 'no token';
      if (!binOnPath('onepassword-mcp-server')) return 'no onepassword-mcp-server binary';
    }
    if (config.id === 'docker' && !fs.existsSync('/var/run/docker.sock')) {
      return 'no /var/run/docker.sock';
    }
    // azure (disabled):
    // if (config.id === 'azure' && !AZURE_READY) {
    //   const missing = [
    //     ['AZURE_DEVOPS_ORG', AZURE_ORG],
    //     ['AZURE_DEVOPS_EMAIL', AZURE_EMAIL],
    //     ['AZURE_DEVOPS_PAT', AZURE_PAT],
    //   ]
    //     .filter(([, v]) => !v)
    //     .map(([k]) => k);
    //   return `${missing.join(', ')} not set`;
    // }
    if (config.id === 'gcp') {
      const cred = env.GOOGLE_APPLICATION_CREDENTIALS;
      if (!cred) return 'GOOGLE_APPLICATION_CREDENTIALS not set';
      if (!fs.existsSync(cred)) return `credentials file ${cred} not found`;
    }
    return null;
  }

  /**
   * Spawn one MCP subprocess and bridge it to HTTP. Never throws: any fault becomes this
   * MCP's `failed` state. Returns true only if the MCP is genuinely `up`.
   */
  async startMCP(config, { isRespawn = false } = {}) {
    try {
      return await this.doStartMCP(config, isRespawn);
    } catch (err) {
      this.setState(config, 'failed', `unexpected: ${err && err.message}`);
      log(`${config.id}: unexpected fault: ${err && err.message}`);
      return false;
    }
  }

  async doStartMCP(config, isRespawn) {
    debug(`Starting ${config.name} (${config.id}) on port ${config.port}`);
    this.clearReprobe(config.id);

    // Per-child env allowlist: nothing else from the container env reaches a child.
    const env = { ...baseEnv(), ...(config.env || {}) };

    // A deliberately skipped MCP stays skipped (and is never respawned).
    if (!isRespawn) {
      const skip = this.skipReason(config, env);
      if (skip) {
        this.setState(config, 'skipped', skip);
        debug(`SKIPPED ${config.name}: ${skip}`);
        return false;
      }
    }

    let child;
    try {
      if (config.prepare) config.prepare();
      child = await this.spawnFn(config.command, config.args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: false,
      });
    } catch (err) {
      const reason = err && err.code === 'ENOENT' ? `command '${config.command}' not found` : String(err && err.message);
      this.setState(config, 'failed', reason);
      debug(`FAILED ${config.name}: ${reason}`);
      return false;
    }

    debug(`${config.name} process spawned with PID ${child.pid}`);

    let reachedUp = false;
    let exited = false;
    let intentionalKill = false;
    const killChild = () => {
      intentionalKill = true;
      try {
        child.kill('SIGTERM');
      } catch (e) {
        debug(`kill error: ${e.message}`);
      }
    };

    // Error listeners on every stream/child: EPIPE and friends are handled, never thrown.
    const swallow = (what) => (err) => debug(`[${config.id}/${what}] error: ${err && err.message}`);
    for (const [name, s] of [
      ['stdin', child.stdin],
      ['stdout', child.stdout],
      ['stderr', child.stderr],
    ]) {
      if (s && typeof s.on === 'function') s.on('error', swallow(name));
    }
    // stdout carries JSON-RPC payloads (may hold secrets): log byte counts only.
    child.stdout.on('data', (d) => debug(`[${config.id}/stdout] ${d.length} bytes`));
    child.stderr.on('data', (d) => debug(`[${config.id}/stderr] ${d.toString().trim().substring(0, 200)}`));
    child.on('error', (err) => {
      try {
        this.setState(config, 'failed', String(err && err.message));
      } catch (e) {
        debug(`child error handler: ${e.message}`);
      }
    });
    child.on('exit', (code, signal) => {
      try {
        exited = true;
        debug(`${config.name} exited with code ${code} signal ${signal}`);
        if (this.isShuttingDown || intentionalKill) return;
        const cur = this.mcps.get(config.id);
        if (cur && cur.process !== child) return; // stale child
        this.setState(config, 'failed', `exited (code ${code}, signal ${signal})`);
        if (reachedUp) {
          this.handleChildDeath(config, child).catch((e) => log(`${config.id}: respawn scheduling fault: ${e && e.message}`));
        }
      } catch (e) {
        log(`${config.id}: exit handler fault: ${e && e.message}`);
      }
    });

    let bridge;
    try {
      bridge = this.bridgeFactory(child, config.port, config.id);
      await bridge.start();
    } catch (err) {
      killChild();
      if (bridge) await bridge.stop().catch(() => {});
      this.setState(config, 'failed', `bridge: ${err && err.message}`);
      return false;
    }

    if (exited) {
      // Child died while the bridge was starting: don't report a false `up`.
      await bridge.stop().catch(() => {});
      if (this.state.get(config.id)?.state !== 'failed') this.setState(config, 'failed', 'exited during startup');
      return false;
    }

    const info = this.info(config.id);
    if (isRespawn) info.restarts++;
    info.upSince = Date.now();
    this.mcps.set(config.id, { process: child, bridge, config });
    reachedUp = true;
    this.setState(config, 'up');
    debug(`${config.name} bridge online at http://localhost:${config.port}/mcp`);
    await this.verifyHandshake(config, child);
    return true;
  }

  clearReprobe(id) {
    const r = this.respawns.get(id);
    if (r && r.reprobeTimer) {
      clearTimeout(r.reprobeTimer);
      r.reprobeTimer = null;
    }
  }

  /**
   * One probe round for a specific child incarnation. Returns null if the incarnation went
   * stale (child exited/respawned, shutdown) at any point: callers must then write NOTHING.
   * Otherwise { protocol, tools } on success or { error } on failure. Retries ONLY on
   * connection-refused (retryable); never after a timeout, because the timed-out `initialize`
   * is still in flight on the shared stdio session and a second one would be rejected.
   */
  async probeRound(config, child, retries) {
    const live = () => !this.isShuttingDown && this.mcps.get(config.id)?.process === child;
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await this.probeFn(config.port, this.probeTimeoutMs);
        if (!live()) return null;
        return res;
      } catch (err) {
        if (!live()) return null;
        lastErr = err;
        if (!(err && err.retryable) || attempt >= retries) break;
        await new Promise((r) => setTimeout(r, this.probeRetryDelayMs));
        if (!live()) return null;
      }
    }
    return { error: lastErr };
  }

  /**
   * Protocol-validity probe, keyed to the child incarnation `child`. Never throws, never exits,
   * never touches respawn state: on failure the (still running) child is marked `degraded`
   * with the reason, and a low-frequency re-probe is scheduled so it can recover.
   */
  async verifyHandshake(config, child, { retries = this.probeRetries, reprobe = false } = {}) {
    try {
      const live = (st) => !this.isShuttingDown && this.mcps.get(config.id)?.process === child && this.state.get(config.id)?.state === st;
      const want = reprobe ? 'degraded' : 'up';
      if (!live(want)) return;
      const out = await this.probeRound(config, child, retries);
      if (out === null || !live(want)) return;
      let reason;
      if (out.error) {
        reason = `handshake failed: ${(out.error && out.error.message) || out.error}`;
      } else if (!LEGACY_PROTOCOLS.includes(out.protocol)) {
        reason = `unsupported protocol version ${out.protocol} (gateway federation needs one of ${LEGACY_PROTOCOLS.join(', ')})`;
      }
      if (!reason) {
        this.clearReprobe(config.id);
        this.setState(config, 'up', undefined, { protocol: out.protocol, tools: out.tools });
        debug(`${config.id}: handshake ok (protocol ${out.protocol}, ${out.tools} tools)`);
        if (reprobe) log(`${config.id}: re-probe ok, recovered to up`);
        return;
      }
      this.setState(config, 'degraded', reason, out.protocol ? { protocol: out.protocol, tools: out.tools } : undefined);
      if (!reprobe) log(`${config.id}: ${reason}`);
      this.scheduleReprobe(config, child);
    } catch (e) {
      log(`${config.id}: handshake bookkeeping fault: ${e && e.message}`);
    }
  }

  /** Single unref'd timer per child (never stacked); cancelled on respawn/death/shutdown. */
  scheduleReprobe(config, child) {
    if (this.isShuttingDown) return;
    this.clearReprobe(config.id);
    const r = this.info(config.id);
    r.reprobeTimer = setTimeout(() => {
      r.reprobeTimer = null;
      this.verifyHandshake(config, child, { retries: 1, reprobe: true }).catch(() => {});
    }, this.reprobeMs);
    if (typeof r.reprobeTimer.unref === 'function') r.reprobeTimer.unref();
  }

  /** A child that had reached `up` died: tear down its bridge, then schedule a respawn. */
  async handleChildDeath(config, child) {
    this.clearReprobe(config.id);
    const entry = this.mcps.get(config.id);
    if (entry && entry.process === child) {
      this.mcps.delete(config.id);
      try {
        await entry.bridge.stop();
      } catch (e) {
        debug(`bridge stop error for ${config.id}: ${e && e.message}`);
      }
    }
    this.recordFailureAndSchedule(config);
  }

  /** Count a failure; either give up (crash loop) or schedule the next respawn with backoff. */
  recordFailureAndSchedule(config) {
    if (this.isShuttingDown) return;
    try {
      const r = this.info(config.id);
      const now = Date.now();
      if (r.upSince && now - r.upSince >= this.stableMs) r.streak = 0;
      r.upSince = null;
      r.failures = r.failures.filter((t) => now - t < this.crashWindowMs);
      r.failures.push(now);
      const lastReason = this.state.get(config.id)?.reason || 'unknown';
      if (r.failures.length >= this.maxFailures) {
        r.gaveUp = true;
        this.setState(
          config,
          'failed',
          `crash-loop, giving up (${r.failures.length} failures in ${Math.round(this.crashWindowMs / 1000)}s; last: ${lastReason})`,
        );
        log(`${config.id}: crash-loop, giving up`);
        return;
      }
      const delay = Math.min(this.backoffBaseMs * 2 ** r.streak, this.backoffMaxMs);
      r.streak++;
      const n = r.attempts + 1;
      if (n <= 3 || n % 10 === 0) log(`${config.id}: respawn attempt ${n} in ${delay}ms (${lastReason})`);
      r.timer = setTimeout(() => {
        this.runRespawn(config).catch((e) => log(`${config.id}: respawn fault: ${e && e.message}`));
      }, delay);
      if (typeof r.timer.unref === 'function') r.timer.unref();
    } catch (e) {
      log(`${config.id}: could not schedule respawn: ${e && e.message}`);
    }
  }

  async runRespawn(config) {
    const r = this.info(config.id);
    r.timer = null;
    if (this.isShuttingDown || r.gaveUp) return;
    r.attempts++;
    const ok = await this.startMCP(config, { isRespawn: true });
    if (ok) {
      log(`${config.id}: respawned, state ${this.state.get(config.id)?.state} (restarts=${r.restarts})`);
    } else if (!this.isShuttingDown && this.state.get(config.id)?.state === 'failed') {
      this.recordFailureAndSchedule(config);
    }
  }

  /** Start every MCP independently: one failure/rejection never aborts the others. */
  async startAll() {
    debug(`Starting ${this.configs.length} MCPs...`);
    const results = await Promise.allSettled(this.configs.map((config) => this.startMCP(config)));
    results.forEach((res, i) => {
      if (res.status === 'rejected') {
        this.setState(this.configs[i], 'failed', `unexpected: ${res.reason && res.reason.message}`);
      }
    });
    this.printSummary();
  }

  /** Snapshot of per-MCP state and aggregate counts. */
  snapshot() {
    const mcps = {};
    let up = 0;
    let failed = 0;
    let degraded = 0;
    for (const config of this.configs) {
      const st = this.state.get(config.id) || { state: 'failed', reason: 'not started', port: config.port };
      mcps[config.id] = st;
      if (st.state === 'up') up++;
      if (st.state === 'degraded') {
        up++; // serving (bridge up) but not protocol-valid
        degraded++;
      }
      if (st.state === 'failed') failed++;
    }
    return { up, failed, degraded, mcps };
  }

  printSummary() {
    const { mcps } = this.snapshot();
    const counts = { up: 0, degraded: 0, skipped: 0, failed: 0 };
    console.log('\nMCP Unified summary:');
    for (const config of this.configs) {
      const st = mcps[config.id];
      counts[st.state]++;
      const detail = st.state === 'up' ? `(${st.port}, ${st.protocol || '?'}, ${st.tools ?? '?'} tools)` : `(${st.reason})`;
      console.log(`  ${config.id}: ${st.state} ${detail}`);
    }
    console.log(`${counts.up} up, ${counts.degraded} degraded, ${counts.skipped} skipped, ${counts.failed} failed (of ${this.configs.length})\n`);
  }

  /**
   * Aggregated health endpoint. 200 whenever >=1 MCP is up (including while others are down
   * or mid-respawn): `ok` if all up, else `degraded` with per-MCP state/reason/restarts.
   * 503 only if nothing at all is up.
   */
  startHealthServer() {
    const app = express();
    app.get('/health', (req, res) => {
      try {
        const { up, failed, degraded, mcps } = this.snapshot();
        if (up > 0) {
          res.status(200).json({ status: failed > 0 || degraded > 0 ? 'degraded' : 'ok', mcps });
        } else {
          res.status(503).json({ status: 'down', mcps });
        }
      } catch {
        res.status(500).json({ status: 'error', error: 'health snapshot failed' });
      }
    });
    return new Promise((resolve, reject) => {
      const server = app.listen(HEALTH_PORT, '0.0.0.0', () => {
        debug(`health server listening on ${HEALTH_PORT}`);
        server.removeListener('error', reject);
        server.on('error', (err) => log(`health server error: ${err.message}`));
        resolve(server);
      });
      server.once('error', reject);
      this.healthServer = server;
    });
  }

  /**
   * Last-resort fault handler (uncaughtException / unhandledRejection). Logs message+stack
   * only, marks the affected MCP failed when attributable, and NEVER exits the process.
   */
  handleFatal(kind, err) {
    try {
      const msg = err && err.message ? err.message : String(err);
      log(`${kind}: ${msg}`);
      if (err && err.stack) log(String(err.stack).split('\n').slice(0, 8).join('\n'));
      let config;
      if (err && err.mcpId) config = this.configs.find((c) => c.id === err.mcpId);
      if (!config && err && err.code === 'EADDRINUSE' && err.port) config = this.configs.find((c) => c.port === err.port);
      if (config) this.setState(config, 'failed', `${kind}: ${msg}`.slice(0, 300));
    } catch {
      // never throw from the safety net
    }
  }

  /** Gracefully shut down all MCPs */
  async shutdown() {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    debug('Shutting down all MCPs...');
    for (const r of this.respawns.values()) {
      if (r.timer) clearTimeout(r.timer);
      if (r.reprobeTimer) clearTimeout(r.reprobeTimer);
      r.reprobeTimer = null;
    }
    if (this.healthServer) this.healthServer.close();

    const entries = [...this.mcps.entries()];
    await Promise.all(entries.map(([id, { bridge }]) => bridge.stop().catch((e) => debug(`Bridge stop error ${id}: ${e.message}`))));

    for (const [id, { process: child }] of entries) {
      debug(`Killing ${id} (PID ${child.pid})`);
      try {
        child.kill('SIGTERM');
      } catch (e) {
        debug(`kill error: ${e.message}`);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));

    for (const [id, { process: child }] of entries) {
      if (child.exitCode === null && child.signalCode === null) {
        debug(`Force-killing ${id}`);
        try {
          child.kill('SIGKILL');
        } catch (e) {
          debug(`kill error: ${e.message}`);
        }
      }
    }

    debug('All MCPs shut down');
  }
}

async function main() {
  console.log('\nMCP Unified Service Orchestrator\n');

  const orchestrator = new MCPOrchestrator();

  // Safety net: a stray throw/rejection (from any MCP's path) must not kill the other MCPs.
  process.on('uncaughtException', (err) => orchestrator.handleFatal('uncaughtException', err));
  process.on('unhandledRejection', (reason) => orchestrator.handleFatal('unhandledRejection', reason));

  // Deliberate, operator-initiated shutdown only (not a child-failure path).
  process.on('SIGTERM', async () => {
    console.log('\nSIGTERM received, shutting down...');
    await orchestrator.shutdown();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    console.log('\nSIGINT received, shutting down...');
    await orchestrator.shutdown();
    process.exit(0);
  });

  try {
    await orchestrator.startHealthServer();
  } catch (err) {
    // Startup misconfiguration of the health port itself (no MCP involved): the task is
    // unusable without its health endpoint, so this exit is deliberate.
    console.error('Fatal error: health server could not start:', err.message);
    process.exit(1);
  }
  await orchestrator.startAll();
  console.log('Running. Press Ctrl+C to stop.\n');
  await new Promise(() => {}); // Never resolves
}

// Only run when executed directly (so tests can import MCPOrchestrator).
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    // main() only rejects on a startup bug before the MCPs are serving.
    console.error('Startup error:', err);
    process.exit(1);
  });
}
