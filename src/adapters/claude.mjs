import path from 'node:path';
import * as X from '../fsx.mjs';
import { expand, agentHomeOverride } from '../config.mjs';
import {
  scanSkillDirs,
  pluginSkillNamesFromCache,
  scanPluginCache,
  readMarkdownSections,
  listMarkdownCommands,
  readMarkdownAgent,
  renderMarkdownAgent
} from './common.mjs';

function serverMap(doc) {
  const value = doc.mcpServers;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MCP configuration object at mcpServers');
  return value;
}

function normalizeClaudeServer(name, s) {
  if (s.url) {
    return {
      name,
      transport: String(s.type ?? '').toLowerCase() === 'sse' ? 'sse' : 'http',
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

function toClaudeShape(raw) {
  if (raw.transport === 'stdio') {
    const out = { command: raw.command };
    if (raw.args?.length) out.args = raw.args;
    if (raw.env && Object.keys(raw.env).length) out.env = raw.env;
    if (raw.cwd) out.cwd = raw.cwd;
    return out;
  }
  const out = { type: raw.transport === 'sse' ? 'sse' : 'http', url: raw.url };
  if (raw.headers && Object.keys(raw.headers).length) out.headers = raw.headers;
  return out;
}

export function createClaudeAdapter(cfg) {
  const home = agentHomeOverride(cfg, 'claude') ?? expand(process.env.CLAUDE_CONFIG_DIR || '~/.claude');
  const claudeJsonPath = path.join(path.dirname(home), '.claude.json');
  const detected = X.isDir(home) || X.isFile(claudeJsonPath);
  const skillsDir = path.join(home, 'skills');

  return {
    id: 'claude',
    label: 'Claude Code',
    kind: 'native',
    home,
    detected,
    capabilities: { skills: true, mcp: true, memory: true, plugins: true, commands: true, agents: true, hooks: true },
    mcpMode: 'rw',
    projectMcp(raw) { return normalizeClaudeServer(raw.name, toClaudeShape(raw)); },
    skillsDir,
    claudeJsonPath,
    readSkills() {
      return scanSkillDirs(skillsDir);
    },
    pluginSkillNames() {
      return pluginSkillNamesFromCache(path.join(home, 'plugins', 'cache'));
    },
    readMcp() {
      const doc = X.readConfigJson(claudeJsonPath, {});
      const servers = {};
      for (const [name, s] of Object.entries(serverMap(doc))) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Invalid MCP server configuration');
        servers[name] = normalizeClaudeServer(name, s);
      }
      return { servers, configPath: claudeJsonPath };
    },
    writeMcp(writer, upserts) {
      const doc = X.readConfigJson(claudeJsonPath, {});
      doc.mcpServers = serverMap(doc);
      for (const raw of upserts) {
        const prev = { ...(doc.mcpServers[raw.name] ?? {}) };
        for (const key of ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers']) delete prev[key];
        doc.mcpServers[raw.name] = { ...prev, ...toClaudeShape(raw) };
      }
      writer.writeJson(claudeJsonPath, doc);
    },
    memoryImportSources() {
      const out = [];
      const file = path.join(home, 'CLAUDE.md');
      if (X.isFile(file)) out.push({ id: 'claude:CLAUDE.md', file, sections: readMarkdownSections(file) });
      return out;
    },
    memoryTarget() {
      return { path: path.join(home, 'CLAUDE.md'), mode: 'digest', placement: 'after-first-heading' };
    },
    listPlugins() {
      return scanPluginCache(path.join(home, 'plugins', 'cache'), {
        manifestFiles: ['.claude-plugin/plugin.json', 'plugin.json'],
        maxBytes: cfg?.policy?.pluginBundleMaxBytes
      });
    },
    readCommands() {
      return listMarkdownCommands(path.join(home, 'commands'));
    },
    writeCommand(writer, name, content) {
      writer.writeText(path.join(home, 'commands', ...`${name}.md`.split('/')), content);
    },
    readAgents() {
      const dir = path.join(home, 'agents');
      const out = [];
      if (!X.isDir(dir)) return out;
      for (const f of X.listFiles(dir, (r) => r.endsWith('.md'))) {
        const file = path.join(dir, ...f.split('/'));
        const agent = readMarkdownAgent(file);
        const name = agent.name || path.basename(f, '.md');
        out.push({ name, agent: { ...agent, name }, file });
      }
      return out;
    },
    writeAgent(writer, name, agent) {
      writer.writeText(path.join(home, 'agents', `${name}.md`), renderMarkdownAgent(agent));
    },
    hooksFiles() {
      const p = path.join(home, 'settings.json');
      return X.isFile(p) ? [p] : [];
    }
  };
}
