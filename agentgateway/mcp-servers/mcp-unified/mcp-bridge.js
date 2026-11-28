/**
 * mcp-bridge.js
 *
 * Bridges a stdio MCP subprocess to an HTTP server using the MCP protocol.
 * Implements Server-Sent Events (SSE) for streaming and JSON POST for requests.
 *
 * Usage:
 *   const bridge = new MCPBridge(childProcess, 8081);
 *   await bridge.start();
 *   // Now http://localhost:8081/mcp is a streamable HTTP MCP server
 */

import express from 'express';
import { EventEmitter } from 'events';
import Debug from 'debug';

const debug = Debug('mcp-unified:bridge');

export class MCPBridge {
  constructor(childProcess, port, name = 'mcp') {
    this.childProcess = childProcess;
    this.port = port;
    this.name = name;
    this.app = express();
    this.clients = new Set();
    this.messageId = 0;
    this.pendingRequests = new Map();
    this.setupApp();
    this.setupChildProcessHandlers();
  }

  setupApp() {
    this.app.use(express.json());
    this.app.use(express.text());

    // Health check endpoint
    this.app.get('/health', (req, res) => {
      res.json({ status: 'ok', mcp: this.name, uptime: process.uptime() });
    });

    // MCP streamable HTTP endpoint (Server-Sent Events for server→client messages)
    this.app.get('/mcp', (req, res) => {
      debug(`[${this.name}] New SSE client connecting`);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });

      this.clients.add(res);

      res.on('close', () => {
        debug(`[${this.name}] SSE client disconnected`);
        this.clients.delete(res);
      });

      // Send initial connect message if MCP protocol requires it
      res.write(': connected\n\n');
    });

    // MCP request endpoint (client sends requests via POST)
    this.app.post('/mcp', express.text({ type: '*/*' }), (req, res) => {
      debug(`[${this.name}] POST request: ${req.body.substring(0, 100)}`);

      // Write request to child process stdin
      this.childProcess.stdin.write(req.body + '\n', (err) => {
        if (err) {
          debug(`[${this.name}] stdin write error: ${err.message}`);
          return res.status(500).json({ error: err.message });
        }
        // Response is sent via SSE; client will receive it on the SSE stream
        res.json({ status: 'queued' });
      });
    });

    // Fallback: simple JSON endpoint for compatibility
    this.app.post('/mcp/request', express.json(), (req, res) => {
      const message = JSON.stringify(req.body);
      debug(`[${this.name}] JSON request: ${message.substring(0, 100)}`);

      this.childProcess.stdin.write(message + '\n', (err) => {
        if (err) {
          debug(`[${this.name}] stdin write error: ${err.message}`);
          return res.status(500).json({ error: err.message });
        }
        res.json({ status: 'queued' });
      });
    });

    // Catch-all for debugging
    this.app.all('*', (req, res) => {
      debug(`[${this.name}] Unknown route: ${req.method} ${req.path}`);
      res.status(404).json({ error: 'Not found', path: req.path });
    });
  }

  setupChildProcessHandlers() {
    // Handle stdout: stream responses to all connected SSE clients
    this.childProcess.stdout.on('data', (data) => {
      const message = data.toString().trim();
      debug(`[${this.name}] stdout: ${message.substring(0, 100)}`);

      // Broadcast to all SSE clients
      this.clients.forEach((res) => {
        if (!res.destroyed) {
          res.write(`data: ${message}\n\n`);
        }
      });
    });

    // Handle stderr: log to debug and SSE clients
    this.childProcess.stderr.on('data', (data) => {
      const message = data.toString().trim();
      debug(`[${this.name}] stderr: ${message}`);

      this.clients.forEach((res) => {
        if (!res.destroyed) {
          res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
        }
      });
    });

    // Handle child process exit
    this.childProcess.on('exit', (code, signal) => {
      debug(`[${this.name}] child process exited with code ${code} signal ${signal}`);

      // Notify all clients
      this.clients.forEach((res) => {
        if (!res.destroyed) {
          res.write(`data: ${JSON.stringify({ error: 'MCP process terminated' })}\n\n`);
          res.end();
        }
      });
      this.clients.clear();
    });

    // Handle child process errors
    this.childProcess.on('error', (err) => {
      debug(`[${this.name}] child process error: ${err.message}`);
    });
  }

  async start() {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, '0.0.0.0', () => {
        debug(`[${this.name}] HTTP bridge listening on port ${this.port}`);
        resolve();
      });

      this.server.on('error', reject);
    });
  }

  async stop() {
    // Close all client connections
    this.clients.forEach((res) => {
      if (!res.destroyed) {
        res.end();
      }
    });
    this.clients.clear();

    // Close the server
    return new Promise((resolve, reject) => {
      if (this.server) {
        this.server.close((err) => {
          if (err) reject(err);
          else {
            debug(`[${this.name}] HTTP bridge stopped`);
            resolve();
          }
        });
      } else {
        resolve();
      }
    });
  }
}

export default MCPBridge;
