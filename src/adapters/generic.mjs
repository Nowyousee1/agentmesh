import path from 'node:path';
import * as X from '../fsx.mjs';
import { expand, agentHomeOverride } from '../config.mjs';
import {
  scanSkillDirs,
  pluginSkillNamesFromCache,
  scanPluginCache,
  readMarkdownSections,
  listMarkdownCommands
} from './common.mjs';

function normalizeGenericServer(name, s, format) {
  if (format === 'opencode') {
    if (s.type === 'remote' || s.url) {
      return { name, transport: 'http', url: String(s.url), headers: { ...(s.headers ?? {}) }, args: [], env: {} };
    }
    const cmd = Array.isArray(s.command) ? s.command.map(String) : [];
    return {
      name,
      transport: 'stdio',
      command: cmd[0],
      args: cmd.slice(1),
      env: { ...(s.environment ?? s.env ?? {}) },
      cwd: s.cwd ? String(s.cwd) : undefined
    };
  }
  if (s.url || s.httpUrl) {
    return {
      name,
      transport: 'http',
      url: String(s.url ?? s.httpUrl),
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

function toGenericShape(raw, format) {
  if (format === 'opencode') {
    if (raw.transport === 'stdio') {
      return {
        type: 'local',
        command: [raw.command, ...(raw.args ?? [])].filter((x) => x !== undefined),
        ...(raw.env && Object.keys(raw.env).length ? { environment: raw.env } : {}),
        enabled: raw.enabled !== false
      };
    }
    return { type: 'remote', url: raw.url, ...(raw.headers && Object.keys(raw.headers).length ? { headers: raw.headers } : {}) };
  }
  if (raw.transport === 'stdio') {
    const out = { command: raw.command };
    if (raw.args?.length) out.args = raw.args;
    if (raw.env && Object.keys(raw.env).length) out.env = raw.env;
    if (raw.cwd) out.cwd = raw.cwd;
    return out;
  }
  if (format === 'gemini') {
    const out = { httpUrl: raw.url };
    if (raw.headers && Object.keys(raw.headers).length) out.headers = raw.headers;
    return out;
  }
  const out = { url: raw.url };
  if (raw.headers && Object.keys(raw.headers).length) out.headers = raw.headers;
  return out;
}

/**
 * Generic adapter for agents whose config is JSON-based:
 *  - format 'mcpServers': { mcpServers: { name: {command,args,env} | {url,headers} } }
 *  - format 'gemini'    : { mcpServers: { name: {command,args,env} | {httpUrl,headers} } }
 *  - format 'opencode'  : { mcp: { name: {type:'local',command:[...],environment} | {type:'remote',url,headers} } }
 */
export function createGenericAdapter(desc, cfg) {
  const override = agentHomeOverride(cfg, desc.id);
  let home = override;
  if (!home) {
    const candidates = desc.homes ?? [desc.home];
    home = candidates.map((h) => expand(h)).find((h) => X.isDir(h)) ?? expand(candidates[0]);
  }
  const detected = X.isDir(home);
  const skillsDir = desc.skillsDir ? path.join(home, ...desc.skillsDir.split('/')) : null;
  const memoryFile = desc.memoryFile ? path.join(home, ...desc.memoryFile.split('/')) : null;
  const mcpCfg = desc.mcp ?? null;
  const mcpPath = mcpCfg ? path.join(home, ...mcpCfg.file.split('/')) : null;
  const commandsDir = desc.commandsDir ? path.join(home, ...desc.commandsDir.split('/')) : null;
  const pluginsDir = desc.pluginsDir ? path.join(home, ...desc.pluginsDir.split('/')) : null;
  const format = mcpCfg?.format ?? 'mcpServers';
  const key = mcpCfg?.key ?? (format === 'opencode' ? 'mcp' : 'mcpServers');

  return {
    id: desc.id,
    label: desc.label,
    kind: 'generic',
    home,
    detected,
    capabilities: {
      skills: Boolean(skillsDir),
      mcp: Boolean(mcpPath),
      memory: Boolean(memoryFile),
      plugins: Boolean(pluginsDir),
      commands: Boolean(commandsDir),
      agents: false,
      hooks: false
    },
    mcpMode: mcpPath ? 'rw' : 'none',
    skillsDir,
    mcpPath,
    readSkills() {
      return skillsDir ? scanSkillDirs(skillsDir) : [];
    },
    pluginSkillNames() {
      return pluginsDir ? pluginSkillNamesFromCache(pluginsDir) : new Set();
    },
    readMcp() {
      if (!mcpPath) return { servers: {}, configPath: null };
      const doc = X.readJson(mcpPath, {}) ?? {};
      const servers = {};
      for (const [name, s] of Object.entries(doc[key] ?? {})) servers[name] = normalizeGenericServer(name, s, format);
      return { servers, configPath: mcpPath };
    },
    writeMcp(writer, upserts) {
      if (!mcpPath) throw new Error(`${desc.id} 不支持写入 MCP 配置`);
      const doc = X.readJson(mcpPath, {}) ?? {};
      doc[key] = doc[key] ?? {};
      for (const raw of upserts) doc[key][raw.name] = toGenericShape(raw, format);
      writer.writeJson(mcpPath, doc);
    },
    memoryImportSources() {
      if (!memoryFile || !X.isFile(memoryFile)) return [];
      return [{ id: `${desc.id}:${desc.memoryFile}`, file: memoryFile, sections: readMarkdownSections(memoryFile) }];
    },
    memoryTarget() {
      if (!memoryFile) return null;
      return { path: memoryFile, mode: 'digest', placement: 'after-first-heading' };
    },
    listPlugins() {
      if (!pluginsDir) return [];
      return scanPluginCache(pluginsDir, {
        manifestFiles: desc.pluginManifests ?? ['plugin.json'],
        maxBytes: cfg?.policy?.pluginBundleMaxBytes
      });
    },
    readCommands() {
      return commandsDir ? listMarkdownCommands(commandsDir) : [];
    },
    writeCommand(writer, name, content) {
      if (!commandsDir) return;
      writer.writeText(path.join(commandsDir, ...`${name}.md`.split('/')), content);
    },
    readAgents() {
      return [];
    },
    writeAgent() {},
    hooksFiles() {
      return [];
    }
  };
}

export const GENERIC_AGENT_DESCRIPTORS = [
  {
    id: 'cursor',
    label: 'Cursor',
    home: '~/.cursor',
    skillsDir: 'skills',
    mcp: { file: 'mcp.json', format: 'mcpServers' }
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    home: '~/.gemini',
    skillsDir: 'skills',
    memoryFile: 'GEMINI.md',
    mcp: { file: 'settings.json', format: 'gemini' },
    commandsDir: 'commands'
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    homes: ['~/.config/opencode', '~/.opencode'],
    skillsDir: 'skills',
    memoryFile: 'AGENTS.md',
    mcp: { file: 'opencode.json', format: 'opencode' }
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    home: '~/.codeium/windsurf',
    mcp: { file: 'mcp_config.json', format: 'mcpServers' },
    memoryFile: 'memories/global_rules.md',
    commandsDir: 'global_workflows'
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    home: '~/.qwen',
    skillsDir: 'skills',
    memoryFile: 'QWEN.md',
    mcp: { file: 'settings.json', format: 'gemini' },
    commandsDir: 'commands'
  }
];
