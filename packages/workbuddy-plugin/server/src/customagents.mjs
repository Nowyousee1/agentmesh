import fs from 'node:fs';
import path from 'node:path';
import * as X from './fsx.mjs';
import { expand, hubPaths, homeDir, isInitialized } from './config.mjs';

/** Built-in adapter ids (native + generic). Used to avoid duplicate/custom shadowing. */
export const BUILTIN_AGENT_IDS = [
  'codex',
  'workbuddy',
  'dsh',
  'claude',
  'cursor',
  'gemini',
  'opencode',
  'windsurf',
  'qwen',
  'trae',
  'qoder',
  'qoder-cn',
  'zcode',
  'anythingllm',
  'cline',
  'roo',
  'kilo',
  'kiro'
];

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Directory names that are never candidate custom agents when scanning the home directory. */
const NOISY_NAMES = new Set([
  'agentmesh', 'agentloom', 'ssh', 'gnupg', 'aws', 'azure', 'kube', 'docker', 'git', 'npm', 'yarn', 'pnpm',
  'cache', 'local', 'config', 'vscode', 'vscode-insiders', 'idea', 'android', 'gradle', 'm2', 'cargo', 'rustup',
  'pyenv', 'nvm', 'conda', 'ipython', 'jupyter', 'matplotlib', 'node-gyp', 'nuget', 'dotnet', 'wget-hsts',
  'lesshst', 'python-history', 'node-repl-history', 'bashrc', 'zshrc', 'profile', 'npmrc', 'gitconfig',
  'claude', 'codex', 'dsh', 'qoder', 'qoder-cn', 'kiro', 'zcode', 'trae', 'cursor', 'gemini', 'qwen',
  'workbuddy-ai', 'workbuddy', 'anythingllm', 'anythingllm-desktop', 'cline', 'roo', 'kilo', 'kilocode',
  'templateengine', 'redhat', 'subversion', 'mozilla', 'thumbnails', 'vscode-oss', 'windows', 'appdata'
]);

export function agentsDDir() {
  return path.join(hubPaths().root, 'agents.d');
}

function toTildePath(p) {
  const s = String(p ?? '').trim();
  if (!s) return s;
  if (s.startsWith('~') || s.startsWith('%') || s.startsWith('${') || path.isAbsolute(s)) return s;
  return `~/${s.replace(/^\.\//, '')}`;
}

/** Validate + normalize a user-supplied custom agent descriptor. */
export function normalizeCustomDescriptor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('自定义 agent 配置必须是 JSON 对象');
  const id = String(raw.id ?? '').trim().toLowerCase();
  if (!ID_RE.test(id)) throw new Error(`自定义 agent id 不合法: ${JSON.stringify(raw.id ?? '')}（小写字母/数字/-/_，≤32 字符）`);
  const homes = Array.isArray(raw.homes) && raw.homes.length ? raw.homes.map((h) => toTildePath(h)) : undefined;
  const home = raw.home ? toTildePath(raw.home) : homes?.[0];
  if (!home) throw new Error(`自定义 agent ${id} 缺少 home 目录（--home=~/.myharness）`);
  const mcp = raw.mcp && raw.mcp.file ? { file: String(raw.mcp.file), format: String(raw.mcp.format ?? 'mcpServers') } : undefined;
  if (mcp && !['mcpServers', 'gemini', 'opencode', 'zcode'].includes(mcp.format)) {
    throw new Error(`自定义 agent ${id} 的 mcp.format 不支持: ${mcp.format}（可选 mcpServers | gemini | opencode | zcode）`);
  }
  const desc = {
    id,
    label: String(raw.label ?? id),
    custom: true,
    envVar: raw.envVar ? String(raw.envVar) : undefined,
    home,
    homes,
    skillsDir: raw.skillsDir ? String(raw.skillsDir) : undefined,
    memoryFile: raw.memoryFile ? String(raw.memoryFile) : undefined,
    memoryImportDirs: Array.isArray(raw.memoryImportDirs) && raw.memoryImportDirs.length ? raw.memoryImportDirs.map(String) : undefined,
    commandsDir: raw.commandsDir ? String(raw.commandsDir) : undefined,
    pluginsDir: raw.pluginsDir ? String(raw.pluginsDir) : undefined,
    pluginManifests: Array.isArray(raw.pluginManifests) && raw.pluginManifests.length ? raw.pluginManifests.map(String) : undefined,
    mcp
  };
  // Drop undefined keys so saved JSON stays clean.
  for (const k of Object.keys(desc)) if (desc[k] === undefined) delete desc[k];
  return desc;
}

function stripForFile(desc) {
  const { custom, ...rest } = desc;
  return rest;
}

/** Save a custom descriptor to ~/.agentmesh/agents.d/<id>.json. */
export function saveCustomDescriptor(raw) {
  const desc = normalizeCustomDescriptor(raw);
  const dir = agentsDDir();
  X.ensureDir(dir);
  const file = path.join(dir, `${desc.id}.json`);
  X.writeJson(file, stripForFile(desc));
  return { file, descriptor: desc };
}

/** Remove a custom descriptor file and any inline entry in hub.json. */
export function removeCustomDescriptor(id) {
  const file = path.join(agentsDDir(), `${id}.json`);
  let removed = false;
  if (X.isFile(file)) {
    fs.rmSync(file, { force: true });
    removed = true;
  }
  if (isInitialized()) {
    const p = hubPaths().hubJson;
    const cfg = X.readJson(p, null);
    if (cfg && Array.isArray(cfg.customAgents)) {
      const before = cfg.customAgents.length;
      cfg.customAgents = cfg.customAgents.filter((a) => String(a?.id ?? '').toLowerCase() !== id);
      if (cfg.customAgents.length !== before) {
        if (!cfg.customAgents.length) delete cfg.customAgents;
        X.writeJson(p, cfg);
        removed = true;
      }
    }
  }
  return removed;
}

/** Load custom agent descriptors from hub.json `customAgents` and ~/.agentmesh/agents.d/*.json. */
export function loadCustomAgentDescriptors(cfg) {
  const out = [];
  const seen = new Set();
  const push = (raw, from) => {
    try {
      const d = normalizeCustomDescriptor(raw);
      if (seen.has(d.id)) return;
      seen.add(d.id);
      d.from = from;
      out.push(d);
    } catch {
      /* ignore malformed definitions; doctor/agent list can surface them later */
    }
  };
  for (const raw of cfg?.customAgents ?? []) push(raw, 'hub.json');
  const dir = agentsDDir();
  if (X.isDir(dir)) {
    for (const rel of X.listFiles(dir, (r) => r.endsWith('.json'))) {
      const raw = X.readJson(path.join(dir, ...rel.split('/')), null);
      if (raw) push(raw, rel);
    }
  }
  return out;
}

/** Inspect a directory for agentmesh conventions. Returns null when nothing recognizable is found. */
export function inspectCustomHome(home) {
  if (!home || !X.isDir(home)) return null;
  const hints = {};
  const skillsPath = path.join(home, 'skills');
  if (X.isDir(skillsPath)) {
    for (const d of X.listDirs(skillsPath)) {
      if (X.isFile(path.join(skillsPath, d, 'SKILL.md'))) {
        hints.skillsDir = 'skills';
        break;
      }
    }
  }
  const mcpCandidates = [
    'mcp.json',
    '.mcp.json',
    'mcp_settings.json',
    'cline_mcp_settings.json',
    'settings/cline_mcp_settings.json',
    'settings/mcp.json',
    'config/mcp.json',
    'cli/config.json',
    'plugins/anythingllm_mcp_servers.json'
  ];
  for (const rel of mcpCandidates) {
    const p = path.join(home, ...rel.split('/'));
    if (!X.isFile(p)) continue;
    const doc = X.readJson(p, null);
    if (!doc || typeof doc !== 'object') continue;
    if (doc.mcp && typeof doc.mcp === 'object' && doc.mcp.servers && typeof doc.mcp.servers === 'object') {
      hints.mcp = { file: rel, format: 'zcode' };
      break;
    }
    if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
      hints.mcp = { file: rel, format: 'mcpServers' };
      break;
    }
  }
  for (const rel of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'MEMORY.md', 'QWEN.md']) {
    if (X.isFile(path.join(home, rel))) {
      hints.memoryFile = rel;
      break;
    }
  }
  const importDirs = [];
  for (const d of ['steering', 'rules', 'memories']) {
    const abs = path.join(home, d);
    if (X.isDir(abs) && X.listFiles(abs, (r) => r.endsWith('.md')).length) importDirs.push(d);
  }
  if (importDirs.length) {
    hints.memoryImportDirs = importDirs;
    if (!hints.memoryFile) hints.memoryFile = `${importDirs[0]}/agentmesh.md`;
  }
  if (X.isDir(path.join(home, 'commands'))) hints.commandsDir = 'commands';
  if (X.isDir(path.join(home, 'plugins', 'cache'))) hints.pluginsDir = 'plugins/cache';
  if (!hints.skillsDir && !hints.mcp && !hints.memoryFile && !hints.commandsDir) return null;
  return hints;
}

function slugify(name) {
  const s = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s && /^[a-z0-9]/.test(s) ? s.slice(0, 32) : '';
}

/**
 * Suggest custom agents for harnesses that follow common conventions but have no built-in adapter.
 * Scans dot-directories in the home directory and (on Windows) top-level APPDATA folders.
 * Read-only: never registers anything automatically.
 */
export function discoverCustomAgents({ knownIds = [], knownHomes = [] } = {}) {
  const knownIdSet = new Set([...BUILTIN_AGENT_IDS, ...knownIds]);
  const knownHomeSet = new Set(knownHomes.filter(Boolean).map((h) => path.resolve(h).toLowerCase()));
  const roots = [];
  const home = homeDir();
  try {
    for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
      if (!entry.name.startsWith('.')) continue;
      const name = entry.name.slice(1);
      if (!name || NOISY_NAMES.has(name.toLowerCase())) continue;
      const abs = path.join(home, entry.name);
      if (X.isDir(abs)) roots.push({ abs, name: entry.name, from: 'home' });
    }
  } catch {
    /* ignore */
  }
  const appdata = process.env.APPDATA;
  if (appdata && X.isDir(appdata)) {
    try {
      for (const entry of fs.readdirSync(appdata, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (NOISY_NAMES.has(entry.name.toLowerCase())) continue;
        const abs = path.join(appdata, entry.name);
        if (X.isDir(abs)) roots.push({ abs, name: entry.name, from: 'appdata' });
      }
    } catch {
      /* ignore */
    }
  }
  const out = [];
  const usedIds = new Set();
  for (const r of roots) {
    const resolved = path.resolve(r.abs).toLowerCase();
    if (knownHomeSet.has(resolved)) continue;
    let id = slugify(r.name);
    if (!id || knownIdSet.has(id) || usedIds.has(id)) continue;
    const hints = inspectCustomHome(r.abs);
    if (!hints) continue;
    usedIds.add(id);
    out.push({
      id,
      label: r.name.replace(/^\./, ''),
      home: r.abs,
      from: r.from,
      hints,
      descriptor: normalizeCustomDescriptor({ id, label: r.name.replace(/^\./, ''), home: r.abs, ...hints })
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Build a descriptor from CLI flags + optional auto-detected hints for a home directory. */
export function descriptorFromFlags(id, flags) {
  const home = flags.home ? toTildePath(flags.home) : '';
  if (!home) throw new Error('请提供 --home=<目录>（例如 --home=~/.myharness）');
  const auto = Boolean(flags.auto);
  let hints = {};
  if (auto) {
    const abs = expand(home);
    const found = inspectCustomHome(abs);
    if (found) hints = found;
  }
  const raw = {
    id,
    label: flags.label ?? flags.name ?? id,
    home,
    envVar: flags.env ?? flags.envVar,
    skillsDir: flags.skills ?? hints.skillsDir,
    mcp: flags.mcp ? { file: flags.mcp, format: flags['mcp-format'] ?? 'mcpServers' } : hints.mcp,
    memoryFile: flags.memory ?? hints.memoryFile,
    memoryImportDirs: flags['memory-dir'] ? String(flags['memory-dir']).split(',').map((s) => s.trim()).filter(Boolean) : hints.memoryImportDirs,
    commandsDir: flags.commands ?? hints.commandsDir,
    pluginsDir: flags.plugins ?? hints.pluginsDir,
    pluginManifests: flags.manifests ? String(flags.manifests).split(',').map((s) => s.trim()).filter(Boolean) : undefined
  };
  return normalizeCustomDescriptor(raw);
}
