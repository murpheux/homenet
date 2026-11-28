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
    // Baked at build time (uv tool install ...==1.2.7); no runtime fetch.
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
    // Baked at build time (uv tool install mcp-server-docker==0.3.0); no runtime fetch.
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

class MCPOrchestrator {
  constructor() {
    this.mcps = new Map(); // id -> { process, bridge, config }
    this.bridges = [];
    this.state = new Map(); // id -> { state: 'up'|'skipped'|'failed', reason?, port }
    this.isShuttingDown = false;
    this.healthServer = null;
  }

  setState(config, state, reason) {
    this.state.set(config.id, { state, port: config.port, ...(reason ? { reason } : {}) });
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
   * Spawn a single MCP subprocess and bridge it to HTTP.
   * The bridge is only created after the process has really spawned.
   */
  async startMCP(config) {
    debug(`Starting ${config.name} (${config.id}) on port ${config.port}`);

    // Per-child env allowlist: nothing else from the container env reaches a child.
    const env = { ...baseEnv(), ...(config.env || {}) };

    const skip = this.skipReason(config, env);
    if (skip) {
      this.setState(config, 'skipped', skip);
      debug(`SKIPPED ${config.name}: ${skip}`);
      return false;
    }

    let child;
    try {
      if (config.prepare) config.prepare();
      child = await spawnAndWait(config.command, config.args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: false,
      });
    } catch (err) {
      const reason = err.code === 'ENOENT' ? `command '${config.command}' not found` : err.message;
      this.setState(config, 'failed', reason);
      debug(`FAILED ${config.name}: ${reason}`);
      return false;
    }

    debug(`${config.name} process spawned with PID ${child.pid}`);

    // stdout carries JSON-RPC payloads (may hold secrets): log byte counts only.
    child.stdout.on('data', (d) => debug(`[${config.id}/stdout] ${d.length} bytes`));
    child.stderr.on('data', (d) => debug(`[${config.id}/stderr] ${d.toString().trim().substring(0, 200)}`));
    child.on('error', (err) => {
      this.setState(config, 'failed', err.message);
    });
    child.on('exit', (code, signal) => {
      debug(`${config.name} exited with code ${code} signal ${signal}`);
      if (!this.isShuttingDown) {
        this.setState(config, 'failed', `exited (code ${code}, signal ${signal})`);
      }
    });

    try {
      const bridge = new MCPBridge(child, config.port, config.id);
      await bridge.start();
      this.mcps.set(config.id, { process: child, bridge, config });
      this.bridges.push(bridge);
      // Child may already have exited while the bridge was starting; don't overwrite that.
      if (this.state.get(config.id)?.state !== 'failed') this.setState(config, 'up');
      debug(`${config.name} bridge online at http://localhost:${config.port}/mcp`);
      return true;
    } catch (err) {
      child.kill('SIGTERM');
      this.setState(config, 'failed', `bridge: ${err.message}`);
      return false;
    }
  }

  async startAll() {
    debug(`Starting ${MCP_CONFIGS.length} MCPs...`);
    await Promise.all(MCP_CONFIGS.map((config) => this.startMCP(config)));
    this.printSummary();
  }

  /** Snapshot of per-MCP state and aggregate counts. */
  snapshot() {
    const mcps = {};
    let up = 0;
    let failed = 0;
    for (const config of MCP_CONFIGS) {
      const st = this.state.get(config.id) || { state: 'failed', reason: 'not started', port: config.port };
      mcps[config.id] = st;
      if (st.state === 'up') up++;
      if (st.state === 'failed') failed++;
    }
    return { up, failed, mcps };
  }

  printSummary() {
    const { mcps } = this.snapshot();
    const counts = { up: 0, skipped: 0, failed: 0 };
    console.log('\nMCP Unified summary:');
    for (const config of MCP_CONFIGS) {
      const st = mcps[config.id];
      counts[st.state]++;
      const detail = st.state === 'up' ? `(${st.port})` : `(${st.reason})`;
      console.log(`  ${config.id}: ${st.state} ${detail}`);
    }
    console.log(`${counts.up} up, ${counts.skipped} skipped, ${counts.failed} failed (of ${MCP_CONFIGS.length})\n`);
  }

  /** Aggregated health endpoint: 200 if >=1 bridge is up, else 503. */
  startHealthServer() {
    const app = express();
    app.get('/health', (req, res) => {
      const { up, failed, mcps } = this.snapshot();
      if (up > 0) {
        res.status(200).json({ status: failed > 0 ? 'degraded' : 'ok', mcps });
      } else {
        res.status(503).json({ status: 'down', mcps });
      }
    });
    return new Promise((resolve, reject) => {
      const server = app.listen(HEALTH_PORT, '0.0.0.0', () => {
        debug(`health server listening on ${HEALTH_PORT}`);
        resolve(server);
      });
      server.once('error', reject);
      this.healthServer = server;
    });
  }

  /**
   * Gracefully shut down all MCPs
   */
  async shutdown() {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    debug('Shutting down all MCPs...');

    if (this.healthServer) this.healthServer.close();

    // Stop bridges first
    await Promise.all(this.bridges.map((b) => b.stop().catch((e) => debug(`Bridge stop error: ${e.message}`))));

    // Kill child processes
    for (const [id, { process: child }] of this.mcps.entries()) {
      debug(`Killing ${id} (PID ${child.pid})`);
      child.kill('SIGTERM');
    }

    // Wait a bit for clean shutdown, then force-kill
    await new Promise((resolve) => setTimeout(resolve, 2000));

    for (const [id, { process: child }] of this.mcps.entries()) {
      if (child.exitCode === null && child.signalCode === null) {
        debug(`Force-killing ${id}`);
        child.kill('SIGKILL');
      }
    }

    debug('All MCPs shut down');
  }
}

// Global orchestrator instance
let orchestrator;

async function main() {
  console.log('\nMCP Unified Service Orchestrator\n');

  orchestrator = new MCPOrchestrator();

  // Set up graceful shutdown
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
    await orchestrator.startAll();
    console.log('Running. Press Ctrl+C to stop.\n');

    // Keep the process alive
    await new Promise(() => {}); // Never resolves
  } catch (err) {
    console.error('Fatal error:', err.message);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Startup error:', err);
  process.exit(1);
});
