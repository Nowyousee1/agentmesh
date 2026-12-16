import path from 'node:path';
import * as X from './fsx.mjs';
import { nowIso, sha256, compareSemver, stableStringify } from './util.mjs';

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="14" fill="#1f2937"/>
  <circle cx="32" cy="18" r="7" fill="#60a5fa"/>
  <circle cx="15" cy="44" r="7" fill="#34d399"/>
  <circle cx="49" cy="44" r="7" fill="#f59e0b"/>
  <path d="M32 25 L17 38 M32 25 L47 38 M22 44 L42 44" stroke="#e5e7eb" stroke-width="2.5" fill="none" stroke-linecap="round"/>
</svg>
`;

/** Inventory plugins across agents into hub plugins/index.json. */
export function scanPlugins(ctx) {
  const index = { version: 1, scannedAt: nowIso(), plugins: {} };
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.plugins) continue;
    let list = [];
    try {
      list = adapter.listPlugins();
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'plugins.list', error: String(err.message ?? err) });
      continue;
    }
    for (const p of list) {
      const entry = (index.plugins[p.name] = index.plugins[p.name] ?? {
        name: p.name,
        description: p.description || '',
        agents: {},
        skills: [],
        mcpServers: [],
        commands: [],
        portable: false
      });
      entry.description = entry.description || p.description || '';
      entry.agents[adapter.id] = {
        version: p.version,
        path: p.path,
        marketplace: p.marketplace,
        manifestKind: p.manifestKind,
        skills: p.skills,
        mcpServers: p.mcpServers,
        commands: p.commands,
        sizeBytes: p.sizeBytes,
        sig: p.sig,
        portable: p.portable
      };
      entry.skills = [...new Set([...entry.skills, ...p.skills])];
      entry.mcpServers = [...new Set([...entry.mcpServers, ...p.mcpServers])];
      entry.commands = [...new Set([...entry.commands, ...p.commands])];
      entry.portable = entry.portable || p.portable;
    }
  }
  if (!ctx.dryRun) X.writeJson(ctx.paths.pluginIndex, index);
  ctx.report.plugins = summarizePlugins(index);
  return index;
}

export function summarizePlugins(index) {
  const out = [];
  for (const p of Object.values(index.plugins ?? {})) {
    out.push({
      name: p.name,
      description: p.description,
      skills: p.skills,
      mcpServers: p.mcpServers,
      portable: p.portable,
      agents: Object.fromEntries(Object.entries(p.agents).map(([id, a]) => [id, a.version]))
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Copy portable plugin bundles (skills + MCP only) into hub plugins/bundles/<name>/content. */
export function bundlePortablePlugins(ctx) {
  const index = X.readJson(ctx.paths.pluginIndex, null) ?? { plugins: {} };
  const bundled = [];
  for (const p of Object.values(index.plugins ?? {})) {
    const candidates = Object.entries(p.agents ?? {})
      .filter(([, a]) => a.portable)
      .sort(([a], [b]) => {
        const ia = ctx.cfg.policy?.priority?.indexOf(a) ?? 999;
        const ib = ctx.cfg.policy?.priority?.indexOf(b) ?? 999;
        return ia - ib;
      });
    if (!candidates.length) continue;
    const [agentId, info] = candidates[0];
    if (!X.isDir(info.path)) continue;
    const bundleDir = path.join(ctx.paths.pluginBundles, p.name);
    const contentDir = path.join(bundleDir, 'content');
    const meshFile = path.join(bundleDir, 'mesh.json');
    const existing = X.readJson(meshFile, null);
    if (existing && compareSemver(info.version, existing.version) < 0) continue;
    const sourceSig = info.sig ?? X.treeSignature(info.path);
    if (
      existing &&
      existing.sourceSig === sourceSig &&
      existing.version === info.version &&
      X.isDir(contentDir) &&
      X.isFile(meshFile)
    ) {
      // Source plugin unchanged since last bundle: reuse without re-copying.
      bundled.push({ name: p.name, version: info.version, from: agentId, reused: true });
      continue;
    }
    if (ctx.dryRun) {
      bundled.push({ name: p.name, version: info.version, from: agentId });
      continue;
    }
    X.rmrf(contentDir);
    X.copyDir(info.path, contentDir, { skip: (rel) => rel.startsWith('.in_use/') || rel.startsWith('.git/') });
    const files = X.walkFiles(contentDir);
    const hash = sha256(files.map((f) => `${f.rel}\u0000${X.sha256File(f.abs)}`).join('\n'));
    X.writeJson(meshFile, {
      name: p.name,
      version: info.version,
      description: p.description,
      sourceAgent: agentId,
      sourceSig,
      hash,
      skills: p.skills,
      mcpServers: p.mcpServers,
      updatedAt: nowIso()
    });
    bundled.push({ name: p.name, version: info.version, from: agentId });
  }
  return bundled;
}

export function listBundles(paths) {
  const out = [];
  if (!X.isDir(paths.pluginBundles)) return out;
  for (const name of X.listDirs(paths.pluginBundles)) {
    const mesh = X.readJson(path.join(paths.pluginBundles, name, 'mesh.json'), null);
    if (mesh) out.push({ ...mesh, contentDir: path.join(paths.pluginBundles, name, 'content') });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function readBundleMcp(contentDir) {
  for (const rel of ['mcp.json', '.mcp.json']) {
    const p = path.join(contentDir, rel);
    if (!X.isFile(p)) continue;
    const doc = X.readJson(p, null);
    const servers = {};
    for (const [name, s] of Object.entries(doc?.mcpServers ?? {})) {
      if (s.url) servers[name] = { transport: 'http', url: String(s.url), headers: { ...(s.headers ?? {}) } };
      else servers[name] = { transport: 'stdio', command: String(s.command ?? ''), args: (s.args ?? []).map(String), env: { ...(s.env ?? {}) }, cwd: s.cwd };
    }
    return servers;
  }
  return {};
}

function buildCommon(contentDir, outDir) {
  X.rmrf(outDir);
  X.ensureDir(outDir);
  const skillsSrc = path.join(contentDir, 'skills');
  if (X.isDir(skillsSrc)) X.copyDir(skillsSrc, path.join(outDir, 'skills'));
  const cmdsSrc = path.join(contentDir, 'commands');
  if (X.isDir(cmdsSrc)) X.copyDir(cmdsSrc, path.join(outDir, 'commands'));
}

/** Build a plugin package in the target agent's layout. Returns { dir, commands?, registered? }. */
export function buildPluginPackage(ctx, bundle, target) {
  const outRoot = path.join(ctx.paths.exports, target, target === 'codex' ? 'codex-marketplace' : target, 'plugins', bundle.name);
  const servers = readBundleMcp(bundle.contentDir);
  const version = bundle.version || '1.0.0';
  const description = bundle.description || `${bundle.name} shared by agentmesh`;
  if (target === 'workbuddy') {
    buildCommon(bundle.contentDir, outRoot);
    const connectors = Object.keys(servers).map((name) => ({
      id: `${bundle.name}.${name}`,
      name,
      displayName: { zh: name, en: name },
      provider: 'agentmesh'
    }));
    const mcp = {};
    for (const [name, s] of Object.entries(servers)) {
      if (s.transport === 'stdio') {
        const env = {};
        for (const [k, v] of Object.entries(s.env ?? {})) env[k] = /^\$\{env:/.test(v) ? '' : v;
        mcp[name] = { type: 'stdio', command: s.command, args: s.args ?? [], ...(Object.keys(env).length ? { env } : {}) };
      } else {
        mcp[name] = { type: 'streamable-http', url: s.url };
      }
    }
    X.writeJson(path.join(outRoot, '.codebuddy-plugin', 'plugin.json'), {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: bundle.name,
      version,
      description,
      author: { name: 'agentmesh' },
      license: 'MIT',
      keywords: ['agentmesh', 'shared'],
      extensions: {
        'ai.workbuddy': {
          schemaVersion: '1.0.0',
          display: { displayName: { zh: bundle.name, en: bundle.name }, description: { zh: description, en: description } },
          ...(connectors.length ? { connectors } : {})
        }
      }
    });
    if (Object.keys(mcp).length) {
      X.writeJson(path.join(outRoot, 'mcp.json'), {
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: mcp
      });
    }
    X.writeText(path.join(outRoot, 'ai.workbuddy', 'assets', 'icon.svg'), ICON_SVG);
    return { dir: outRoot };
  }
  if (target === 'codex') {
    buildCommon(bundle.contentDir, outRoot);
    const mcp = {};
    for (const [name, s] of Object.entries(servers)) {
      if (s.transport === 'stdio') mcp[name] = { command: s.command, args: s.args ?? [], ...(Object.keys(s.env ?? {}).length ? { env: s.env } : {}) };
      else mcp[name] = { url: s.url, ...(Object.keys(s.headers ?? {}).length ? { http_headers: s.headers } : {}) };
    }
    X.writeJson(path.join(outRoot, '.codex-plugin', 'plugin.json'), {
      name: bundle.name,
      version,
      description,
      author: { name: 'agentmesh' },
      license: 'MIT',
      keywords: ['agentmesh', 'shared'],
      skills: './skills/'
    });
    if (Object.keys(mcp).length) X.writeJson(path.join(outRoot, '.mcp.json'), { mcpServers: mcp });
    // Marketplace manifest
    const marketRoot = path.join(ctx.paths.exports, 'codex', 'codex-marketplace');
    const marketFile = path.join(marketRoot, '.agents', 'plugins', 'marketplace.json');
    const market = X.readJson(marketFile, null) ?? {
      name: 'agentmesh',
      interface: { displayName: 'agentmesh (local)' },
      plugins: []
    };
    market.plugins = (market.plugins ?? []).filter((p) => p.name !== bundle.name);
    market.plugins.push({ name: bundle.name, source: { source: 'local', path: `./plugins/${bundle.name}` }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' });
    X.writeJson(marketFile, market);
    return { dir: outRoot, commands: [`codex plugin marketplace add "${marketRoot}"`, `codex plugin add ${bundle.name}@agentmesh`] };
  }
  if (target === 'claude') {
    buildCommon(bundle.contentDir, outRoot);
    const mcp = {};
    for (const [name, s] of Object.entries(servers)) {
      if (s.transport === 'stdio') mcp[name] = { command: s.command, args: s.args ?? [], ...(Object.keys(s.env ?? {}).length ? { env: s.env } : {}) };
      else mcp[name] = { type: 'http', url: s.url, ...(Object.keys(s.headers ?? {}).length ? { headers: s.headers } : {}) };
    }
    X.writeJson(path.join(outRoot, '.claude-plugin', 'plugin.json'), { name: bundle.name, version, description });
    if (Object.keys(mcp).length) X.writeJson(path.join(outRoot, '.mcp.json'), { mcpServers: mcp });
    return { dir: outRoot };
  }
  throw new Error(`不支持的插件导出目标: ${target}`);
}

export function pluginInventoryHash(bundle) {
  return sha256(stableStringify({ name: bundle.name, version: bundle.version, skills: bundle.skills, mcpServers: bundle.mcpServers }));
}
