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

function configMap(value, field) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid MCP configuration object at ${field}`);
  return value;
}

function normalizeGenericServer(name, s, format) {
  const local = s.enabled !== undefined ? { enabled: s.enabled !== false } : s.disabled !== undefined ? { enabled: !s.disabled } : {};
  if (format === 'opencode') {
    if (s.type === 'remote' || s.url) {
      return { name, transport: 'http', url: String(s.url), headers: { ...(s.headers ?? {}) }, args: [], env: {}, ...local };
    }
    const cmd = Array.isArray(s.command) ? s.command.map(String) : [];
    return {
      name, ...local,
      transport: 'stdio',
      command: cmd[0],
      args: cmd.slice(1),
      env: { ...(s.environment ?? s.env ?? {}) },
      cwd: s.cwd ? String(s.cwd) : undefined
    };
  }
  if (s.url || s.httpUrl) {
    return {
      name, ...local,
      transport: 'http',
      url: String(s.url ?? s.httpUrl),
      headers: { ...(s.headers ?? {}) },
      args: [],
      env: {}
    };
  }
  return {
    name, ...local,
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
        ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {})
      };
    }
    return { type: 'remote', url: raw.url, ...(raw.headers && Object.keys(raw.headers).length ? { headers: raw.headers } : {}), ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}) };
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

/** Keys that describe the transport itself; other keys (disabled, timeout, autoApprove, anythingllm...) are user prefs. */
const TRANSPORT_KEYS = ['command', 'args', 'env', 'cwd', 'url', 'httpUrl', 'headers', 'environment', 'type'];

function mergeEntry(prev, shape) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return shape;
  const extras = { ...prev };
  for (const k of TRANSPORT_KEYS) delete extras[k];
  const out = { ...extras, ...shape };
  for (const key of ['enabled', 'disabled']) if (Object.hasOwn(prev, key)) out[key] = prev[key];
  return out;
}

function cleanCandidates(list) {
  return list
    .map((h) => expand(h))
    .filter((p) => p && !/%[A-Za-z_][A-Za-z0-9_]*%/.test(p) && !/\$\{[^}]+\}/.test(p));
}

/**
 * Generic adapter for agents whose config is file/dir based:
 *  - mcp formats: 'mcpServers' | 'gemini' (httpUrl) | 'opencode' (mcp map) | 'zcode' (mcp.servers)
 *  - optional skillsDir / commandsDir / pluginsDir (plugin cache)
 *  - optional memoryFile (rendered digest) and memoryImportDirs (extra .md sections to import)
 * Used by built-in JSON agents and by user-defined custom agents (~/.agentmesh/agents.d/*.json).
 */
export function createGenericAdapter(desc, cfg) {
  const override = agentHomeOverride(cfg, desc.id);
  const envHome = desc.envVar && process.env[desc.envVar] ? expand(process.env[desc.envVar]) : null;
  const candidates = cleanCandidates(desc.homes ?? [desc.home]);
  let home = envHome ?? override;
  if (!home) home = candidates.find((h) => X.isDir(h)) ?? candidates[0] ?? expand(desc.home ?? '~/.agentmesh-unset');
  const detected = X.isDir(home);
  const at = (rel) => (rel ? path.join(home, ...rel.split('/')) : null);
  const skillsDir = at(desc.skillsDir);
  const memoryFile = at(desc.memoryFile);
  const memoryImportDirs = (desc.memoryImportDirs ?? []).map((d) => ({ rel: d, abs: at(d) }));
  const mcpCfg = desc.mcp ?? null;
  const mcpPath = mcpCfg ? at(mcpCfg.file) : null;
  const commandsDir = at(desc.commandsDir);
  const pluginsDir = at(desc.pluginsDir);
  const format = mcpCfg?.format ?? 'mcpServers';
  const key = format === 'opencode' ? 'mcp' : 'mcpServers';

  function serversContainer(doc) {
    if (format === 'zcode') {
      doc.mcp = configMap(doc.mcp, 'mcp');
      doc.mcp.servers = configMap(doc.mcp.servers, 'mcp.servers');
      return doc.mcp.servers;
    }
    doc[key] = configMap(doc[key], key);
    return doc[key];
  }

  return {
    id: desc.id,
    label: desc.label,
    kind: desc.custom ? 'custom' : 'generic',
    custom: Boolean(desc.custom),
    home,
    detected,
    capabilities: {
      skills: Boolean(skillsDir),
      mcp: Boolean(mcpPath),
      memory: Boolean(memoryFile || memoryImportDirs.length),
      plugins: Boolean(pluginsDir),
      commands: Boolean(commandsDir),
      agents: false,
      hooks: false
    },
    mcpMode: mcpPath ? 'rw' : 'none',
    canWriteDisabledMcp: format === 'opencode' || ['cline', 'roo'].includes(desc.id),
    projectMcp(raw, previous) {
      const shape = toGenericShape(raw, format);
      if (['cline', 'roo'].includes(desc.id) && raw.enabled !== undefined) shape.disabled = !raw.enabled;
      const local = previous?.enabled !== undefined ? { enabled: previous.enabled } : {};
      return { ...normalizeGenericServer(raw.name, shape, format), ...local };
    },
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
      const doc = X.readConfigJson(mcpPath, {});
      const container = format === 'zcode' ? configMap(configMap(doc.mcp, 'mcp').servers, 'mcp.servers') : configMap(doc[key], key);
      const servers = {};
      for (const [name, s] of Object.entries(container)) servers[name] = normalizeGenericServer(name, configMap(s, `server ${name}`), format);
      return { servers, configPath: mcpPath };
    },
    writeMcp(writer, upserts) {
      if (!mcpPath) throw new Error(`${desc.id} 不支持写入 MCP 配置`);
      const doc = X.readConfigJson(mcpPath, {});
      const container = serversContainer(doc);
      for (const raw of upserts) {
        const shape = toGenericShape(raw, format);
        if (['cline', 'roo'].includes(desc.id) && raw.enabled !== undefined) shape.disabled = !raw.enabled;
        container[raw.name] = mergeEntry(container[raw.name], shape);
      }
      writer.writeJson(mcpPath, doc);
    },
    memoryImportSources() {
      const sources = [];
      if (memoryFile && X.isFile(memoryFile)) {
        sources.push({ id: `${desc.id}:${desc.memoryFile}`, file: memoryFile, sections: readMarkdownSections(memoryFile) });
      }
      for (const d of memoryImportDirs) {
        if (!X.isDir(d.abs)) continue;
        for (const f of X.listFiles(d.abs, (r) => r.endsWith('.md'))) {
          const abs = path.join(d.abs, ...f.split('/'));
          if (memoryFile && path.resolve(abs) === path.resolve(memoryFile)) continue; // avoid importing our own digest block twice
          const sections = readMarkdownSections(abs);
          if (sections.length) sources.push({ id: `${desc.id}:${d.rel}/${f}`, file: abs, sections });
        }
      }
      return sources;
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
  },
  /* ---------------------------- more built-in agents ---------------------------- */
  {
    id: 'trae',
    label: 'TRAE',
    envVar: 'TRAE_HOME',
    homes: [
      '%APPDATA%/Trae CN/User',
      '%APPDATA%/Trae/User',
      '~/Library/Application Support/Trae CN/User',
      '~/Library/Application Support/Trae/User',
      '~/.config/Trae CN/User',
      '~/.config/Trae/User',
      '~/.trae'
    ],
    mcp: { file: 'mcp.json', format: 'mcpServers' }
  },
  {
    id: 'qoder',
    label: 'Qoder',
    envVar: 'QODER_HOME',
    home: '~/.qoder',
    skillsDir: 'skills',
    commandsDir: 'commands',
    mcp: { file: 'mcp.json', format: 'mcpServers' }
  },
  {
    id: 'qoder-cn',
    label: 'Qoder CN CLI',
    envVar: 'QODER_CN_HOME',
    home: '~/.qoder-cn',
    memoryFile: 'AGENTS.md',
    memoryImportDirs: ['rules']
  },
  {
    id: 'zcode',
    label: 'ZCode',
    envVar: 'ZCODE_HOME',
    home: '~/.zcode',
    mcp: { file: 'cli/config.json', format: 'zcode' }
  },
  {
    id: 'anythingllm',
    label: 'AnythingLLM',
    envVar: 'ANYTHINGLLM_HOME',
    homes: [
      '%APPDATA%/anythingllm-desktop/storage',
      '~/Library/Application Support/anythingllm-desktop/storage',
      '~/.config/anythingllm-desktop/storage',
      '~/.anythingllm/storage'
    ],
    mcp: { file: 'plugins/anythingllm_mcp_servers.json', format: 'mcpServers' }
  },
  {
    id: 'cline',
    label: 'Cline',
    envVar: 'CLINE_HOME',
    homes: [
      '~/.cline/data',
      '%APPDATA%/Code/User/globalStorage/saoudrizwan.claude-dev',
      '~/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev',
      '~/.config/Code/User/globalStorage/saoudrizwan.claude-dev',
      '%APPDATA%/Code - Insiders/User/globalStorage/saoudrizwan.claude-dev'
    ],
    mcp: { file: 'settings/cline_mcp_settings.json', format: 'mcpServers' }
  },
  {
    id: 'roo',
    label: 'Roo Code',
    envVar: 'ROO_HOME',
    homes: [
      '%APPDATA%/Code/User/globalStorage/rooveterinaryinc.roo-cline',
      '~/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline',
      '~/.config/Code/User/globalStorage/rooveterinaryinc.roo-cline',
      '%APPDATA%/Code - Insiders/User/globalStorage/rooveterinaryinc.roo-cline'
    ],
    mcp: { file: 'settings/cline_mcp_settings.json', format: 'mcpServers' }
  },
  {
    id: 'kilo',
    label: 'Kilo Code',
    envVar: 'KILO_HOME',
    home: '~/.kilocode',
    mcp: { file: 'mcp.json', format: 'mcpServers' }
  },
  {
    id: 'kiro',
    label: 'Kiro',
    envVar: 'KIRO_HOME',
    home: '~/.kiro',
    skillsDir: 'skills',
    mcp: { file: 'settings/mcp.json', format: 'mcpServers' },
    memoryFile: 'steering/agentmesh.md',
    memoryImportDirs: ['steering']
  }
];
