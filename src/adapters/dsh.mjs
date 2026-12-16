import path from 'node:path';
import * as X from '../fsx.mjs';
import { expand, agentHomeOverride } from '../config.mjs';
import { scanSkillDirs, readMarkdownSections } from './common.mjs';

function normalizeDshConnection(conn) {
  const remote = Boolean(conn.url);
  if (remote) {
    return {
      name: conn.name,
      transport: conn.transport === 'sse' ? 'sse' : 'http',
      url: String(conn.url),
      headers: { ...(conn.headers ?? {}) },
      args: [],
      env: {}
    };
  }
  return {
    name: conn.name,
    transport: 'stdio',
    command: conn.command ? String(conn.command) : undefined,
    args: Array.isArray(conn.args) ? conn.args.map(String) : [],
    env: { ...(conn.env ?? {}) },
    cwd: conn.cwd ? String(conn.cwd) : undefined
  };
}

export function createDshAdapter(cfg) {
  const home = agentHomeOverride(cfg, 'dsh') ?? expand(process.env.DSH_HOME || '~/.dsh');
  const detected = X.isDir(home);
  const skillsDir = path.join(home, 'skills');
  const mcpStore = path.join(home, 'storages', 'mcp_connector.json');

  return {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    kind: 'native',
    home,
    detected,
    capabilities: { skills: true, mcp: true, memory: true, plugins: true, commands: false, agents: false, hooks: false },
    mcpMode: 'manual',
    skillsDir,
    readSkills() {
      return scanSkillDirs(skillsDir);
    },
    pluginSkillNames() {
      const names = new Set();
      const pluginsDir = path.join(home, 'plugins');
      for (const plugin of X.listDirs(pluginsDir)) {
        const sd = path.join(pluginsDir, plugin, 'skills');
        for (const name of X.listDirs(sd)) if (X.isFile(path.join(sd, name, 'SKILL.md'))) names.add(name);
      }
      return names;
    },
    readMcp() {
      const doc = X.readJson(mcpStore, null);
      const servers = {};
      const conns = doc?.tables?.connections ?? {};
      for (const [key, conn] of Object.entries(conns)) {
        if (!conn || typeof conn !== 'object' || !conn.name) continue;
        servers[conn.name] = normalizeDshConnection({ ...conn, name: conn.name || key });
      }
      return { servers, configPath: mcpStore };
    },
    writeMcp() {
      throw new Error('DSH 的 MCP 连接由 dsh-mcp-connector 管理，agentmesh 只导出清单，不直接改写其存储');
    },
    memoryImportSources() {
      const out = [];
      const file = path.join(home, 'AGENTS.md');
      if (X.isFile(file)) out.push({ id: 'dsh:AGENTS.md', file, sections: readMarkdownSections(file) });
      return out;
    },
    memoryTarget() {
      return { path: path.join(home, 'AGENTS.md'), mode: 'digest', placement: 'after-first-heading' };
    },
    listPlugins() {
      const dir = path.join(home, 'plugins');
      const out = [];
      for (const name of X.listDirs(dir)) {
        const p = path.join(dir, name);
        const pkg = X.readJson(path.join(p, 'package.json'), null);
        if (!pkg) continue;
        const sd = path.join(p, 'skills');
        const skills = X.listDirs(sd).filter((n) => X.isFile(path.join(sd, n, 'SKILL.md')));
        out.push({
          name: pkg.name || name,
          version: pkg.version || '',
          description: pkg.description || '',
          marketplace: 'local',
          path: p,
          manifestKind: 'package.json',
          skills,
          mcpServers: [],
          commands: [],
          sizeBytes: X.dirSize(p),
          portable: false
        });
      }
      return out;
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
