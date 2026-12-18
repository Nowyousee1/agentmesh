import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as X from './fsx.mjs';

export function homeDir() {
  return os.homedir();
}

/** Expand ${VAR}, %VAR%, ~ and resolve to an absolute path. */
export function expand(p) {
  if (!p || typeof p !== 'string') return p;
  let s = p;
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => process.env[k] ?? m);
  s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => process.env[k] ?? m);
  if (s === '~') s = homeDir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(homeDir(), s.slice(2));
  return path.resolve(s);
}

export function hubRoot() {
  return expand(process.env.AGENTMESH_HOME || '~/.agentmesh');
}

export function hubPaths() {
  const root = hubRoot();
  return {
    root,
    hubJson: path.join(root, 'hub.json'),
    state: path.join(root, 'state.json'),
    conflicts: path.join(root, 'conflicts.json'),
    operations: path.join(root, 'operations.jsonl'),
    lastReport: path.join(root, 'last-sync.json'),
    backups: path.join(root, 'backups'),
    skills: path.join(root, 'skills'),
    mcp: path.join(root, 'mcp'),
    mcpServers: path.join(root, 'mcp', 'servers.json'),
    memory: path.join(root, 'memory'),
    records: path.join(root, 'memory', 'records'),
    memoryIndex: path.join(root, 'memory', 'index.json'),
    plugins: path.join(root, 'plugins'),
    pluginIndex: path.join(root, 'plugins', 'index.json'),
    pluginBundles: path.join(root, 'plugins', 'bundles'),
    assets: path.join(root, 'assets'),
    commands: path.join(root, 'assets', 'commands'),
    agents: path.join(root, 'assets', 'agents'),
    hooks: path.join(root, 'assets', 'hooks'),
    exports: path.join(root, 'exports')
  };
}

export function defaultHubConfig() {
  return {
    version: 1,
    name: 'agentmesh',
    createdAt: new Date().toISOString(),
    agents: {},
    policy: {
      onConflict: 'ask',
      secrets: 'refs',
      backup: true,
      memoryBlockMaxChars: 6000,
      pluginBundleMaxBytes: 5 * 1024 * 1024,
      priority: ['codex', 'workbuddy', 'dsh', 'claude', 'cursor', 'gemini', 'opencode', 'windsurf', 'qwen', 'trae', 'qoder', 'qoder-cn', 'zcode', 'anythingllm', 'cline', 'roo', 'kilo', 'kiro']
    }
  };
}

export function isInitialized() {
  return X.isFile(hubPaths().hubJson);
}

export function loadHub() {
  const p = hubPaths().hubJson;
  const raw = X.readConfigJson(p, null);
  if (!raw) throw new Error(`agentmesh 尚未初始化：${p} 不存在（先运行 agentmesh init）`);
  raw.agents = raw.agents ?? {};
  raw.policy = { ...defaultHubConfig().policy, ...(raw.policy ?? {}) };
  return raw;
}

export function saveHub(cfg) {
  X.writeJson(hubPaths().hubJson, cfg);
  return cfg;
}

export function initHub({ force = false } = {}) {
  const paths = hubPaths();
  if (X.isFile(paths.hubJson) && !force) return { created: false, root: paths.root };
  X.ensureDir(paths.root);
  for (const d of [paths.skills, paths.mcp, paths.memory, paths.records, paths.plugins, paths.pluginBundles, paths.commands, paths.agents, paths.hooks, paths.exports, paths.backups]) {
    X.ensureDir(d);
  }
  if (!X.isFile(paths.hubJson)) saveHub(defaultHubConfig());
  if (!X.isFile(paths.mcpServers)) X.writeJson(paths.mcpServers, { version: 1, servers: {} });
  if (!X.isFile(paths.pluginIndex)) X.writeJson(paths.pluginIndex, { version: 1, scannedAt: null, plugins: {} });
  if (!X.isFile(paths.conflicts)) X.writeJson(paths.conflicts, { version: 1, conflicts: {} });
  return { created: true, root: paths.root };
}

export function agentDirection(cfg, agentId) {
  const override = cfg?.agents?.[agentId] ?? {};
  return override.direction ?? 'both'; // both | pull | push | off
}

export function agentEnabled(cfg, agentId) {
  const override = cfg?.agents?.[agentId] ?? {};
  if (override.enabled === false) return false;
  return true;
}

export function agentHomeOverride(cfg, agentId) {
  const h = cfg?.agents?.[agentId]?.home;
  return h ? expand(h) : null;
}

export function workbuddyConfigDir() {
  if (process.env.WORKBUDDY_CONFIG_DIR) return expand(process.env.WORKBUDDY_CONFIG_DIR);
  const modern = expand('~/.workbuddy-ai');
  if (fs.existsSync(modern)) return modern;
  return expand('~/.workbuddy');
}
