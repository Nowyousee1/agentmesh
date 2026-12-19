import path from 'node:path';
import * as X from '../fsx.mjs';
import { agentHomeOverride, workbuddyConfigDir } from '../config.mjs';
import {
  scanSkillDirs,
  pluginSkillNamesFromCache,
  scanPluginCache,
  readMarkdownSections
} from './common.mjs';

function serverMap(doc) {
  const value = doc.mcpServers;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MCP configuration object at mcpServers');
  return value;
}

function normalizeWorkbuddyServer(name, s) {
  const type = String(s.type ?? '').toLowerCase();
  const remote = Boolean(s.url);
  if (remote) {
    return {
      name,
      transport: type.includes('sse') ? 'sse' : 'http',
      url: String(s.url),
      headers: { ...(s.headers ?? {}) },
      args: [],
      env: {}
    };
  }
  return {
    name,
    transport: 'stdio',
    command: s.command ? String(s.command) : undefined,
    args: Array.isArray(s.args) ? s.args.map(String) : [],
    env: { ...(s.env ?? {}) },
    cwd: s.cwd ? String(s.cwd) : undefined
  };
}

function toWorkbuddyShape(raw) {
  if (raw.transport === 'stdio') {
    const out = { command: raw.command };
    if (raw.args?.length) out.args = raw.args;
    if (raw.env && Object.keys(raw.env).length) out.env = raw.env;
    if (raw.cwd) out.cwd = raw.cwd;
    return out;
  }
  const out = { type: raw.transport === 'sse' ? 'sse' : 'streamableHttp', url: raw.url };
  if (raw.headers && Object.keys(raw.headers).length) out.headers = raw.headers;
  return out;
}

export function createWorkbuddyAdapter(cfg) {
  const home = agentHomeOverride(cfg, 'workbuddy') ?? workbuddyConfigDir();
  const detected = X.isDir(home);
  const skillsDir = path.join(home, 'skills');
  const mcpPath = path.join(home, 'mcp.json');

  function userMemoryFile() {
    if (!X.isDir(home)) return null;
    const dirs = X.listDirs(home).filter((d) => /^user-.*-personal$/.test(d));
    for (const d of dirs) {
      const f = path.join(home, d, 'MEMORY.md');
      if (X.isFile(f)) return f;
    }
    return null;
  }

  return {
    id: 'workbuddy',
    label: 'WorkBuddy',
    kind: 'native',
    home,
    detected,
    capabilities: { skills: true, mcp: true, memory: true, plugins: true, commands: false, agents: false, hooks: false },
    mcpMode: 'rw',
    projectMcp(raw) { return normalizeWorkbuddyServer(raw.name, toWorkbuddyShape(raw)); },
    skillsDir,
    mcpPath,
    readSkills() {
      return scanSkillDirs(skillsDir);
    },
    pluginSkillNames() {
      return pluginSkillNamesFromCache(path.join(home, 'plugins', 'cache'));
    },
    readMcp() {
      const doc = X.readConfigJson(mcpPath, { mcpServers: {} });
      const servers = {};
      for (const [name, s] of Object.entries(serverMap(doc))) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Invalid MCP server configuration');
        servers[name] = normalizeWorkbuddyServer(name, s);
      }
      return { servers, configPath: mcpPath };
    },
    writeMcp(writer, upserts) {
      const doc = X.readConfigJson(mcpPath, { mcpServers: {} });
      doc.mcpServers = serverMap(doc);
      for (const raw of upserts) {
        const prev = { ...(doc.mcpServers[raw.name] ?? {}) };
        for (const key of ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers']) delete prev[key];
        doc.mcpServers[raw.name] = { ...prev, ...toWorkbuddyShape(raw) };
      }
      writer.writeJson(mcpPath, doc);
    },
    memoryImportSources() {
      const out = [];
      const f = userMemoryFile();
      if (f) out.push({ id: 'workbuddy:user-memory', file: f, sections: readMarkdownSections(f) });
      return out;
    },
    memoryTarget() {
      const f = userMemoryFile();
      if (!f) return null;
      return { path: f, mode: 'pointer', placement: 'end' };
    },
    listPlugins() {
      return scanPluginCache(path.join(home, 'plugins', 'cache'), {
        manifestFiles: ['.codebuddy-plugin/plugin.json', 'plugin.json'],
        maxBytes: cfg?.policy?.pluginBundleMaxBytes
      });
    },
    readCommands() {
      return [];
    },
    writeCommand() {},
    readAgents() {
      return [];
    },
    writeAgent() {},
    hooksFiles() {
      return [];
    }
  };
}
