#!/usr/bin/env node

/**
 * MCP Server: Agent Instructions
 *
 * Exposes agent instructions from ~/.dotfiles/config/agents/.agents/ as MCP resources.
 * Clients can discover available agents and read their instruction files.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema,
  TextContent,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { promises as fs } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Configuration
const AGENTS_DIR = path.join(homedir(), ".dotfiles", "config", "agents", ".agents");
const CLAUDE_MD_PATH = path.join(homedir(), ".config", "claude", "CLAUDE.md");

// Initialize MCP server
const server = new Server(
  {
    name: "agent-instructions",
    version: "1.0.0",
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  }
);

/**
 * Load all .md agent instruction files from AGENTS_DIR
 * Gracefully handles missing directories (e.g., in container)
 */
async function loadAgentInstructions() {
  const agents = {};
  try {
    const files = await fs.readdir(AGENTS_DIR);
    for (const file of files) {
      if (file.endsWith(".md")) {
        const filePath = path.join(AGENTS_DIR, file);
        const content = await fs.readFile(filePath, "utf-8");
        agents[file.replace(".md", "")] = {
          name: file.replace(".md", ""),
          path: filePath,
          content,
          uri: `file://${filePath}`,
        };
      }
    }
  } catch (err) {
    // ENOENT is expected in containers where ~/.dotfiles is not mounted
    // Other errors should be logged but not crash the server
    if (err.code !== "ENOENT") {
      console.warn(`Warning: Failed to load agents from ${AGENTS_DIR}: ${err.message}`);
    }
    // Return empty agents object - server continues to work
  }
  return agents;
}

/**
 * Load the global CLAUDE.md instructions
 * Returns null if not found (graceful fallback)
 */
async function loadGlobalInstructions() {
  try {
    const content = await fs.readFile(CLAUDE_MD_PATH, "utf-8");
    return {
      name: "CLAUDE",
      path: CLAUDE_MD_PATH,
      content,
      uri: `file://${CLAUDE_MD_PATH}`,
    };
  } catch (err) {
    // Expected in containers where ~/.config is not mounted
    if (err.code !== "ENOENT") {
      console.warn(`Warning: Failed to load CLAUDE.md: ${err.message}`);
    }
    // Return null - server continues without global instructions
    return null;
  }
}

/**
 * Handle list_resources requests
 */
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const agents = await loadAgentInstructions();
  const globalInstructions = await loadGlobalInstructions();

  const resources = [];

  // Add agent instructions
  for (const [name, agent] of Object.entries(agents)) {
    resources.push({
      uri: agent.uri,
      name: `agent/${name}`,
      description: `Agent instructions for ${name}`,
      mimeType: "text/markdown",
    });
  }

  // Add global instructions
  if (globalInstructions) {
    resources.push({
      uri: globalInstructions.uri,
      name: "instructions/global",
      description: "Global CLAUDE.md system instructions",
      mimeType: "text/markdown",
    });
  }

  return { resources };
});

/**
 * Handle read_resource requests
 */
server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const agents = await loadAgentInstructions();
  const globalInstructions = await loadGlobalInstructions();

  const { uri } = request.params;

  // Check agent instructions
  for (const [name, agent] of Object.entries(agents)) {
    if (agent.uri === uri) {
      return {
        contents: [
          {
            uri,
            mimeType: "text/markdown",
            text: agent.content,
          },
        ],
      };
    }
  }

  // Check global instructions
  if (globalInstructions && globalInstructions.uri === uri) {
    return {
      contents: [
        {
          uri,
          mimeType: "text/markdown",
          text: globalInstructions.content,
        },
      ],
    };
  }

  throw new Error(`Resource not found: ${uri}`);
});

/**
 * Handle list_tools requests
 */
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools = [
    {
      name: "list_agents",
      description:
        "List all available agent instruction files from ~/.dotfiles/config/agents/.agents/",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "get_agent_instructions",
      description: "Get the full instructions for a specific agent",
      inputSchema: {
        type: "object",
        properties: {
          agent_name: {
            type: "string",
            description: "Name of the agent (without .md extension)",
          },
        },
        required: ["agent_name"],
      },
    },
  ];

  return { tools };
});

/**
 * Handle call_tool requests
 */
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === "list_agents") {
    const agents = await loadAgentInstructions();
    const agentList = Object.keys(agents).map((agentName) => ({
      name: agentName,
      path: agents[agentName].path,
    }));

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(agentList, null, 2),
        },
      ],
    };
  }

  if (name === "get_agent_instructions") {
    const { agent_name } = args;
    const agents = await loadAgentInstructions();

    if (!agents[agent_name]) {
      throw new Error(`Agent not found: ${agent_name}`);
    }

    return {
      content: [
        {
          type: "text",
          text: agents[agent_name].content,
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

/**
 * Start the server
 */
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
