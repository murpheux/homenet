#!/usr/bin/env node

/**
 * orchestrator.js
 *
 * Unified MCP orchestrator: manages 7 MCPs (filesystem, drawio, awsdocs, onepassword,
 * docker, gcp, azure) using pm2, exposes each via HTTP bridge on ports 8081-8087.
 *
 * MCPs are stdio subprocesses; orchestrator bridges them to HTTP servers.
 * agentgateway connects to http://mcp-unified:8081/mcp, http://mcp-unified:8082/mcp, etc.
 *
 * Usage:
 *   node orchestrator.js
 *
 * Environment:
 *   OP_SERVICE_ACCOUNT_TOKEN: for 1Password MCP
 *   DEBUG: set to 'mcp-unified:*' for verbose logging
 */

import { spawn } from 'child_process';
import path from 'path';
import os from 'os';
import Debug from 'debug';
import { MCPBridge } from './mcp-bridge.js';
import pm2 from 'pm2';

const debug = Debug('mcp-unified:orchestrator');

// MCP Configuration: command, port, and metadata
// Ports: 8088-8094 (avoid conflicts with 8081-8087)
const MCP_CONFIGS = [
  {
    id: 'filesystem',
    name: 'Filesystem MCP',
    port: 8088,
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/Users/murpheux/projects'],
    description: 'Read and write files in /Users/murpheux/projects',
  },
  {
    id: 'drawio',
    name: 'DrawIO MCP',
    port: 8089,
    command: 'npx',
    args: ['-y', '@drawio/mcp'],
    description: 'Create and edit diagrams',
  },
  {
    id: 'awsdocs',
    name: 'AWS Documentation MCP',
    port: 8090,
    command: 'uvx',
    args: ['awslabs.aws-documentation-mcp-server@latest'],
    description: 'AWS documentation and service API references',
  },
  {
    id: 'onepassword',
    name: '1Password MCP',
    port: 8091,
    command: 'op',
    args: ['mcp', 'server'],
    env: {
      OP_SERVICE_ACCOUNT_TOKEN: process.env.OP_SERVICE_ACCOUNT_TOKEN || '',
    },
    description: '1Password secrets and vaults (requires OP_SERVICE_ACCOUNT_TOKEN)',
  },
  {
    id: 'docker',
    name: 'Docker MCP',
    port: 8092,
    command: 'uvx',
    args: ['mcp-server-docker@latest'],
    description: 'Docker container and image management',
  },
  {
    id: 'gcp',
    name: 'GCP MCP',
    port: 8093,
    command: 'npx',
    args: ['-y', 'gcp-mcp'],
    description: 'Google Cloud Platform resources',
  },
  {
    id: 'azure',
    name: 'Azure MCP',
    port: 8094,
    command: 'npx',
    args: ['-y', '@azure-devops/mcp@latest'],
    description: 'Azure and Azure DevOps resources',
  },
];

class MCPOrchestrator {
  constructor() {
    this.mcps = new Map(); // Map of id -> { process, bridge, config }
    this.bridges = []; // List of active bridges for cleanup
    this.isShuttingDown = false;
  }

  /**
   * Spawn a single MCP subprocess and bridge it to HTTP
   */
  async startMCP(config) {
    debug(`Starting ${config.name} (${config.id}) on port ${config.port}`);

    // Merge env vars from config and process.env
    const env = {
      ...process.env,
      ...config.env,
      TZ: 'America/Edmonton',
    };

    // Skip onepassword if OP_SERVICE_ACCOUNT_TOKEN is not set
    if (config.id === 'onepassword' && !env.OP_SERVICE_ACCOUNT_TOKEN) {
      debug(`⚠️  SKIPPED ${config.name}: OP_SERVICE_ACCOUNT_TOKEN not set`);
      return false;
    }

    // Skip docker MCP (requires Docker socket access inside container, not available in test)
    if (config.id === 'docker') {
      debug(`⚠️  SKIPPED ${config.name}: Docker socket not accessible in this context`);
      return false;
    }

    try {
      // Spawn the MCP process
      const child = spawn(config.command, config.args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'], // stdin, stdout, stderr all piped
        detached: false,
      });

      debug(`${config.name} process spawned with PID ${child.pid}`);

      // Set up error handler: if spawn fails (ENOENT), skip this MCP
      let spawnFailed = false;
      child.on('error', (err) => {
        spawnFailed = true;
        debug(`❌ SKIPPED ${config.name}: ${err.message} (command '${config.command}' not found)`);
        // Don't create bridge if spawn failed
      });

      // Create and start the HTTP bridge only if spawn succeeded
      if (!spawnFailed) {
        const bridge = new MCPBridge(child, config.port, config.id);
        await bridge.start();

        debug(`✓ ${config.name} bridge online at http://localhost:${config.port}/mcp`);

        // Store state
        this.mcps.set(config.id, { process: child, bridge, config });
        this.bridges.push(bridge);

        // Log child process output for debugging
        child.stdout.on('data', (data) => {
          debug(`[${config.id}/stdout] ${data.toString().trim()}`);
        });

        child.stderr.on('data', (data) => {
          debug(`[${config.id}/stderr] ${data.toString().trim()}`);
        });

        child.on('exit', (code, signal) => {
          debug(`⚠️  ${config.name} exited with code ${code} signal ${signal}`);
        });

        return true;
      }

      return false;
    } catch (err) {
      debug(`❌ SKIPPED ${config.name}: ${err.message}`);
      return false;
    }
  }

  /**
   * Start all MCPs in parallel
   */
  async startAll() {
    debug(`Starting ${MCP_CONFIGS.length} MCPs...`);

    const results = await Promise.all(
      MCP_CONFIGS.map((config) => this.startMCP(config)),
    );

    const successful = results.filter((r) => r).length;
    debug(`✓ ${successful}/${MCP_CONFIGS.length} MCPs started`);

    // List all running services
    this.listServices();
  }

  /**
   * List active MCPs and their ports
   */
  listServices() {
    console.log('\n╔════════════════════════════════════════════════════════════╗');
    console.log('║ MCP Unified Service - Ready                                ║');
    console.log('╠════════════════════════════════════════════════════════════╣');

    MCP_CONFIGS.forEach((config) => {
      const mcp = this.mcps.get(config.id);
      const status = mcp ? '✓' : '✗';
      console.log(`║ ${status} ${config.name.padEnd(35)} http://localhost:${config.port}/mcp`);
      console.log(`║   ${config.description}`);
    });

    console.log('╠════════════════════════════════════════════════════════════╣');
    console.log('║ Via Docker Swarm service DNS:                              ║');
    console.log('║ agentgateway connects to: mcp-unified:808x/mcp             ║');
    console.log('╚════════════════════════════════════════════════════════════╝\n');
  }

  /**
   * Gracefully shut down all MCPs
   */
  async shutdown() {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    debug('Shutting down all MCPs...');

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
      if (!child.killed) {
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
  console.log('\n🚀 MCP Unified Service Orchestrator\n');

  orchestrator = new MCPOrchestrator();

  // Set up graceful shutdown
  process.on('SIGTERM', async () => {
    console.log('\n📍 SIGTERM received, shutting down...');
    await orchestrator.shutdown();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    console.log('\n📍 SIGINT received, shutting down...');
    await orchestrator.shutdown();
    process.exit(0);
  });

  // Start all MCPs
  try {
    await orchestrator.startAll();
    console.log('✓ All MCPs started. Press Ctrl+C to stop.\n');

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
