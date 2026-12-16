#!/usr/bin/env node
import { startMcpServer } from '../src/mcp-server.mjs';

startMcpServer({ autoSync: process.env.AGENTMESH_MCP_AUTOSYNC !== '0' });
