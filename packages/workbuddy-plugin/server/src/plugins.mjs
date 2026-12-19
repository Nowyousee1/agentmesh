import path from 'node:path';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import * as X from './fsx.mjs';
import { nowIso, sha256, compareSemver, stableStringify } from './util.mjs';
import { sanitizeServer, renderForTarget } from './secrets.mjs';

const PACKAGING_VERSION = 2;
const PRIVATE_FILE = /(^|\/)(\.env(?:\..*)?|\.npmrc|\.git|\.in_use|credentials?(?:\..*)?|secrets?(?:\..*)?)($|\/)/i;
const MANIFESTS = ['.codebuddy-plugin/plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json'];

function safeName(name) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name ?? '') || name === '..') throw new Error('Invalid portable plugin name');
  return name;
}

function sourceManifest(dir) {
  for (const rel of MANIFESTS) {
    const file = path.join(dir, rel);
    if (X.isFile(file)) return { rel, doc: X.readConfigJson(file) };
  }
  return { rel: null, doc: {} };
}

/** Build an allowlisted plan before writing anything: local configs never enter a package. */
function portablePlan(dir, { allowMissing = false, builtInRuntime = false } = {}) {
  const files = new Map();
  const root = fs.realpathSync(dir);
  const add = (rel) => {
    rel = rel.replaceAll('\\', '/').replace(/^\.\//, '');
    const abs = path.resolve(dir, rel);
    const relative = path.relative(path.resolve(dir), abs);
    const builtInCode = builtInRuntime && /^server\/(src|bin|mcp)\/.*\.mjs$/.test(rel);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || (PRIVATE_FILE.test(rel) && !builtInCode)) throw new Error('Plugin dependency is outside the portable package');
    if (!X.isFile(abs)) {
      if (allowMissing) return false;
      throw new Error(`Plugin dependency is missing: ${rel}`);
    }
    const realRelative = path.relative(root, fs.realpathSync(abs));
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw new Error('Plugin dependency links outside its source');
    files.set(rel, { source: abs });
    return true;
  };
  for (const f of X.walkFiles(dir)) {
    if (/^(skills|commands|ai\.workbuddy\/assets)\//.test(f.rel) && !PRIVATE_FILE.test(f.rel)) add(f.rel);
    if (/^(licen[cs]e|copying|notice)([.-].*)?$/i.test(f.rel)) add(f.rel);
    if (builtInRuntime && /^server\/(src\/.*\.mjs$|bin\/.*\.mjs$|mcp\/.*\.mjs$|package\.json$)/.test(f.rel)) add(f.rel);
  }
  const manifest = sourceManifest(dir);
  if (manifest.rel) {
    // Preserve public metadata, never copy arbitrary local manifest configuration.
    const doc = Object.fromEntries(['$schema', 'name', 'version', 'description', 'author', 'license', 'homepage', 'repository', 'keywords', 'skills', 'extensions'].filter((k) => manifest.doc[k] !== undefined).map((k) => [k, manifest.doc[k]]));
    files.set(manifest.rel, { text: JSON.stringify(doc, null, 2) + '\n' });
  }
  const servers = readBundleMcp(dir);
  const queue = [];
  const runtime = (value) => {
    const rel = String(value).replace(/^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CODEX_PLUGIN_ROOT)\}[\\/]?/, '').replaceAll('\\', '/');
    if (/\$\{|^[a-zA-Z]:|^\//.test(rel)) throw new Error('Plugin runtime uses a nonportable local path');
    if (add(rel)) queue.push(rel);
    return /^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CODEX_PLUGIN_ROOT)\}/.test(String(value)) ? String(value) : rel;
  };
  for (const s of Object.values(servers)) {
    if (s.transport !== 'stdio') continue;
    if (s.cwd && s.cwd !== '.' && !/^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CODEX_PLUGIN_ROOT)\}$/.test(s.cwd)) throw new Error('Plugin runtime cwd is not portable');
    s.cwd = undefined;
    const command = path.basename(s.command).replace(/\.exe$/i, '');
    if (/[\\/]/.test(s.command) || /^\$\{/.test(s.command)) s.command = runtime(s.command);
    else if (['node', 'python', 'python3', 'ruby', 'deno', 'bun'].includes(command)) {
      let entry = -1;
      for (let i = 0; i < s.args.length; i++) {
        if (['-e', '--eval', '-c', '--command', '-m', '--module', '-r', '--require', '--import', '--loader'].includes(s.args[i])) throw new Error('Plugin inline or injected runtime cannot be packaged safely');
        if (!s.args[i].startsWith('-')) { entry = i; break; }
      }
      if (entry < 0) throw new Error('Plugin runtime has no portable entry');
      s.args[entry] = runtime(s.args[entry]);
    } else if (!['npx', 'uvx', 'docker'].includes(command)) throw new Error('Plugin runtime cannot be verified as portable');
  }
  const visited = new Set();
  for (let i = 0; !builtInRuntime && i < queue.length; i++) {
    const rel = queue[i];
    if (visited.has(rel)) continue;
    visited.add(rel);
    const abs = path.join(dir, rel);
    if (!/\.[cm]?js$/.test(rel)) {
      if (allowMissing) continue;
      throw new Error('Plugin runtime dependency analysis only supports JavaScript');
    }
    const source = X.readText(abs);
    if (/\b(?:require|import)\s*\(\s*[^'"\s]/.test(source)) throw new Error(`Plugin has a dynamic dependency: ${rel}`);
    const refs = [...source.matchAll(/(?:\b(?:import|export)\s+(?:[^;'"]*?\s+from\s*)?|\brequire\s*\(|\bimport\s*\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (isBuiltin(ref)) continue;
      if (!ref.startsWith('.')) throw new Error(`Plugin external dependency requires a verified installation: ${rel}`);
      let dep = path.posix.normalize(path.posix.join(path.posix.dirname(rel), ref));
      if (!X.isFile(path.join(dir, dep))) {
        const found = [dep + '.js', dep + '.mjs', dep + '.cjs', dep + '/index.js'].find((p) => X.isFile(path.join(dir, p)));
        if (found) dep = found;
      }
      if (add(dep) && /\.[cm]?js$/.test(dep)) queue.push(dep);
    }
    // Static adjacent assets (e.g. new URL('./template.json', import.meta.url)).
    for (const m of source.matchAll(/new\s+URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url/g)) add(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
    let pkgDir = path.posix.dirname(rel);
    while (pkgDir !== '.' && !X.isFile(path.join(dir, pkgDir, 'package.json'))) pkgDir = path.posix.dirname(pkgDir);
    const pkg = path.posix.join(pkgDir, 'package.json');
    if (X.isFile(path.join(dir, pkg))) {
      const doc = X.readConfigJson(path.join(dir, pkg));
      if (Object.keys(doc.dependencies ?? {}).length || Object.keys(doc.optionalDependencies ?? {}).length) throw new Error(`Plugin external dependencies require a verified installation: ${pkg}`);
      add(pkg);
      for (const lock of ['package-lock.json', 'npm-shrinkwrap.json']) {
        const lockRel = path.posix.join(pkgDir, lock);
        if (X.isFile(path.join(dir, lockRel))) add(lockRel);
      }
    }
  }
  if (Object.keys(servers).length) files.set('mcp.json', { text: JSON.stringify({ mcpServers: servers }, null, 2) + '\n' });
  return { files, servers, manifest: manifest.doc };
}

function writePlan(plan, outDir, { dryRun = false } = {}) {
  if (dryRun) return;
  for (const [rel, file] of plan.files) {
    const target = path.join(outDir, rel);
    if (file.text !== undefined) X.writeText(target, file.text);
    else X.copyFile(file.source, target);
  }
  for (const file of X.walkFiles(outDir)) if (!plan.files.has(file.rel)) X.removeFile(file.abs);
}

/** Used by local registration too; do not create a transient raw-secret copy. */
export function copyPortablePlugin(source, target, options = {}) {
  const plan = portablePlan(source, options);
  // The WorkBuddy registry consumes the native connector schema, not the hub transport model.
  if (Object.keys(plan.servers).length) {
    const mcpServers = Object.fromEntries(Object.entries(plan.servers).map(([name, {transport, ...config}]) =>
      [name, { type: transport === 'stdio' ? 'stdio' : 'streamable-http', ...config }]));
    const doc = { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers };
    plan.files.set('mcp.json', { text: JSON.stringify(doc, null, 2) + '\n' });
  }
  writePlan(plan, target, options);
  return plan;
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="14" fill="#1f2937"/>
  <circle cx="32" cy="18" r="7" fill="#60a5fa"/>
  <circle cx="15" cy="44" r="7" fill="#34d399"/>
  <circle cx="49" cy="44" r="7" fill="#f59e0b"/>
  <path d="M32 25 L17 38 M32 25 L47 38 M22 44 L42 44" stroke="#e5e7eb" stroke-width="2.5" fill="none" stroke-linecap="round"/>
</svg>
`;

/** Local runtimes stay with their host. Never invoke or copy the external executable. */
function needsHost(servers) {
  const local = value => /^(?:[a-z]:[\\/]|[\\/]|~[\\/]|%[^%]+%|\$\{)/i.test(value ?? '') &&
    !/^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CODEX_PLUGIN_ROOT)\}(?:[\\/]|$)/.test(value);
  return Object.values(servers).some(s => s.transport === 'stdio' &&
    (local(s.command) || local(s.cwd) || s.args.some(local)));
}

// Keep a verified local copy of public assets and code. Bindings stay in the native installation.
function snapshotNative(ctx, agent, plugin) {
  const root = fs.realpathSync(plugin.path);
  const name = safeName(plugin.name);
  const version = safeName(plugin.version || 'unknown');
  const out = path.join(path.dirname(ctx.paths.pluginIndex), 'local-only', safeName(agent), name, version);
  const content = path.join(out, 'content');
  const files = Object.create(null);
  const bindings = Object.create(null);
  const plan = new Map();
  for (const f of X.walkFiles(root)) {
    const binding = /^\.?mcp\.json$/i.test(f.rel);
    if (!binding && (PRIVATE_FILE.test(f.rel) ||
        !(/^(?:skills|commands|dist|assets|scripts|server)\/.+\.(?:[cm]?js|md|svg|css|png)$/i.test(f.rel) ||
          /^(?:server\.[cm]?js|license(?:\.md)?)$/i.test(f.rel)))) continue;
    if (path.relative(root, fs.realpathSync(f.abs)) !== path.normalize(f.rel))
      throw new Error('Native snapshot source links outside its plugin');
    if (binding) bindings[f.rel] = X.sha256File(f.abs);
    else {
      files[f.rel] = X.sha256File(f.abs);
      plan.set(f.rel, { source: f.abs });
    }
  }
  if (!Object.keys(bindings).length) throw new Error('Missing native connector configuration');
  const manifest = {
    format: 'local-only-v2', agent, name, version, files, bindings,
    requiresNativeInstall: true, bindingsOnly: plan.size === 0
  };
  if (!ctx.dryRun) {
    const dest = path.join(out, 'snapshot.json');
    const same = stableStringify(X.readJson(dest, null)) === stableStringify(manifest);
    const verified = () => Object.entries(files).every(([rel, hash]) => {
      const target = path.join(content, rel);
      return X.isFile(target) && X.sha256File(target) === hash;
    });
    if (!same || !verified()) {
      writePlan({ files: plan }, content);
      if (!verified()) throw new Error('Native snapshot verification failed');
      X.writeJson(dest, manifest);
    }
  }
  (ctx.report.localSnapshots ??= []).push({ agent, name, version, files: plan.size, bindingsOnly: manifest.bindingsOnly });
}


/** Inventory plugins across agents into hub plugins/index.json. */
export function scanPlugins(ctx) {
  const index = { version: 1, scannedAt: nowIso(), plugins: Object.create(null) };
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.plugins) continue;
    let list = [];
    try {
      list = adapter.listPlugins();
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'plugins.list', error: String(err.message ?? err) });
      continue;
    }
    for (const item of list) {
      const p = { ...item };
      if (p.portable && p.mcpServers?.length) {
        try {
          if (needsHost(readBundleMcp(p.path))) {
            p.portable = false;
            snapshotNative(ctx, adapter.id, p);
            p.localOnly = true;
          }
        } catch (err) {
          p.portable = false;
          ctx.report.errors.push({ agent: adapter.id, name: p.name, phase: 'plugins.bundle', error: err.message });
        }
      }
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
        author: p.author,
        license: p.license,
        skills: p.skills,
        mcpServers: p.mcpServers,
        commands: p.commands,
        sizeBytes: p.sizeBytes,
        sig: p.sig,
        localOnly: Boolean(p.localOnly),
        portable: p.portable
      };
      entry.skills = [...new Set([...entry.skills, ...p.skills])];
      entry.mcpServers = [...new Set([...entry.mcpServers, ...p.mcpServers])];
      entry.commands = [...new Set([...entry.commands, ...p.commands])];
      entry.portable = entry.portable || p.portable;
    }
  }
  if (!ctx.dryRun) X.writeJson(ctx.paths.pluginIndex, index);
  ctx.pluginIndex = index;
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
  const index = ctx.pluginIndex ?? X.readJson(ctx.paths.pluginIndex, null) ?? { plugins: {} };
  const bundled = [];
  for (const p of Object.values(index.plugins ?? {})) {
    const candidates = Object.entries(p.agents ?? {})
      .filter(([, a]) => a.portable)
      .sort(([a], [b]) => {
        const ia = ctx.cfg.policy?.priority?.indexOf(a) ?? -1;
        const ib = ctx.cfg.policy?.priority?.indexOf(b) ?? 999;
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
      });
    if (!candidates.length) continue;
    const [agentId, info] = candidates[0];
    if (!X.isDir(info.path)) continue;
    let pluginName;
    try { pluginName = safeName(p.name); }
    catch (err) {
      ctx.report.errors.push({ agent: agentId, phase: 'plugins.bundle', error: err.message });
      continue;
    }
    const bundleDir = path.join(ctx.paths.pluginBundles, pluginName);
    const contentDir = path.join(bundleDir, 'content');
    const meshFile = path.join(bundleDir, 'mesh.json');
    const existing = X.readJson(meshFile, null);
    if (existing && compareSemver(info.version, existing.version) < 0) continue;
    const sourceSig = info.sig ?? X.treeSignature(info.path);
    if (
      existing &&
      existing.sourceAgent === agentId &&
      existing.packagingVersion === PACKAGING_VERSION &&
      existing.sourceSig === sourceSig &&
      existing.version === info.version &&
      X.isDir(contentDir) &&
      X.isFile(meshFile)
    ) {
      // Source plugin unchanged since last bundle: reuse without re-copying.
      bundled.push({ name: p.name, version: info.version, from: agentId, reused: true });
      continue;
    }
    let plan;
    try { plan = portablePlan(info.path, { allowMissing: true }); }
    catch (err) {
      ctx.report.errors.push({ agent: agentId, phase: 'plugins.bundle', name: p.name, error: String(err.message ?? err) });
      continue;
    }
    if (ctx.dryRun) {
      bundled.push({ name: p.name, version: info.version, from: agentId });
      continue;
    }
    writePlan(plan, contentDir);
    const files = X.walkFiles(contentDir);
    const hash = sha256(files.map((f) => `${f.rel}\u0000${X.sha256File(f.abs)}`).join('\n'));
    X.writeJson(meshFile, {
      name: p.name,
      packagingVersion: PACKAGING_VERSION,
      version: info.version,
      description: p.description,
      ...(plan.manifest.author !== undefined ? { author: plan.manifest.author } : {}),
      ...(plan.manifest.license !== undefined ? { license: plan.manifest.license } : {}),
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
  const index = paths.pluginIndex ? X.readConfigJson(paths.pluginIndex, null) : null;
  for (const name of X.listDirs(paths.pluginBundles)) {
    // Retain old files for recovery, but never offer a superseded native binding for export.
    const current = index?.plugins?.[name];
    if (current && !current.portable) continue;
    const mesh = X.readJson(path.join(paths.pluginBundles, name, 'mesh.json'), null);
    if (mesh && current) {
      const source = current.agents?.[mesh.sourceAgent];
      if (!source?.portable || source.version !== mesh.version || (source.sig && source.sig !== mesh.sourceSig)) continue;
    }
    if (mesh && mesh.name === name) out.push({ ...mesh, contentDir: path.join(paths.pluginBundles, name, 'content') });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function readBundleMcp(contentDir) {
  for (const rel of ['mcp.json', '.mcp.json']) {
    const p = path.join(contentDir, rel);
    if (!X.isFile(p)) continue;
    const doc = X.readConfigJson(p, null);
    if (!doc?.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) throw new Error('Invalid plugin MCP configuration');
    const servers = {};
    for (const [name, s] of Object.entries(doc?.mcpServers ?? {})) {
      if (!s || typeof s !== 'object' || (!s.command && !s.url) || (s.args !== undefined && !Array.isArray(s.args)))
        throw new Error('Invalid plugin server configuration');
      const raw = s.url ? { transport: 'http', url: String(s.url), headers: { ...(s.headers ?? s.http_headers ?? {}) } }
        : { transport: 'stdio', command: String(s.command ?? ''), args: (s.args ?? []).map(String), env: { ...(s.env ?? {}) }, cwd: s.cwd };
      const canonical = sanitizeServer(name, raw);
      const { server } = renderForTarget(canonical, null);
      servers[name] = { transport: server.transport, ...(server.transport === 'http' ? { url: server.url, headers: server.headers } : { command: server.command, args: server.args, env: server.env, ...(server.cwd ? { cwd: server.cwd } : {}) }) };
    }
    return servers;
  }
  return {};
}

/** Build a plugin package in the target agent's layout. Returns { dir, commands?, registered? }. */
export function buildPluginPackage(ctx, bundle, target) {
  const writeJson = (file, doc) => { if (!ctx.dryRun) X.writeJson(file, doc); };
  const writeText = (file, value) => { if (!ctx.dryRun) X.writeText(file, value); };
  if (!['workbuddy', 'codex', 'claude'].includes(target)) throw new Error(`不支持的插件导出目标: ${target}`);
  const outRoot = path.join(ctx.paths.exports, target, target === 'codex' ? 'codex-marketplace' : target, 'plugins', safeName(bundle.name));
  const plan = portablePlan(bundle.contentDir);
  const marketRoot = target === 'codex' ? path.join(ctx.paths.exports, 'codex', 'codex-marketplace') : null;
  const marketFile = marketRoot ? path.join(marketRoot, '.agents', 'plugins', 'marketplace.json') : null;
  const market = marketFile ? X.readConfigJson(marketFile, null) ?? {
    name: 'agentmesh', interface: { displayName: 'agentmesh (local)' }, plugins: []
  } : null;
  const servers = plan.servers;
  const metadata = {};
  for (const key of ['author', 'license', 'homepage', 'repository']) {
    const value = plan.manifest[key] ?? bundle[key];
    if (value !== undefined) metadata[key] = value;
  }
  // Target manifests are generated below; include only content and sanitized MCP here.
  for (const rel of MANIFESTS) plan.files.delete(rel);
  plan.files.delete('mcp.json');
  writePlan(plan, outRoot, ctx);
  const version = bundle.version || '1.0.0';
  const description = bundle.description || `${bundle.name} shared by agentmesh`;
  if (target === 'workbuddy') {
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
        for (const [k, v] of Object.entries(s.env ?? {})) env[k] = v;
        mcp[name] = { type: 'stdio', command: s.command, args: s.args ?? [], ...(Object.keys(env).length ? { env } : {}) };
      } else {
        mcp[name] = { type: 'streamable-http', url: s.url, ...(Object.keys(s.headers ?? {}).length ? { headers: s.headers } : {}) };
      }
    }
    writeJson(path.join(outRoot, '.codebuddy-plugin', 'plugin.json'), {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: bundle.name,
      version,
      description,
      ...metadata,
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
      writeJson(path.join(outRoot, 'mcp.json'), {
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: mcp
      });
    }
    writeText(path.join(outRoot, 'ai.workbuddy', 'assets', 'icon.svg'), ICON_SVG);
    return { dir: outRoot };
  }
  if (target === 'codex') {
    const mcp = {};
    for (const [name, s] of Object.entries(servers)) {
      if (s.transport === 'stdio') mcp[name] = { command: s.command, args: s.args ?? [], ...(Object.keys(s.env ?? {}).length ? { env: s.env } : {}) };
      else mcp[name] = { url: s.url, ...(Object.keys(s.headers ?? {}).length ? { http_headers: s.headers } : {}) };
    }
    writeJson(path.join(outRoot, '.codex-plugin', 'plugin.json'), {
      name: bundle.name,
      version,
      description,
      ...metadata,
      keywords: ['agentmesh', 'shared'],
      skills: './skills/'
    });
    if (Object.keys(mcp).length) writeJson(path.join(outRoot, '.mcp.json'), { mcpServers: mcp });
    // Marketplace manifest
    market.plugins = (market.plugins ?? []).filter((p) => p.name !== bundle.name);
    market.plugins.push({ name: bundle.name, source: { source: 'local', path: `./plugins/${bundle.name}` }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' });
    writeJson(marketFile, market);
    return { dir: outRoot, commands: [`codex plugin marketplace add "${marketRoot}"`, `codex plugin add ${bundle.name}@agentmesh`] };
  }
  if (target === 'claude') {
    const mcp = {};
    for (const [name, s] of Object.entries(servers)) {
      if (s.transport === 'stdio') mcp[name] = { command: s.command, args: s.args ?? [], ...(Object.keys(s.env ?? {}).length ? { env: s.env } : {}) };
      else mcp[name] = { type: 'http', url: s.url, ...(Object.keys(s.headers ?? {}).length ? { headers: s.headers } : {}) };
    }
    writeJson(path.join(outRoot, '.claude-plugin', 'plugin.json'), { name: bundle.name, version, description, ...metadata });
    if (Object.keys(mcp).length) writeJson(path.join(outRoot, '.mcp.json'), { mcpServers: mcp });
    return { dir: outRoot };
  }
  throw new Error(`不支持的插件导出目标: ${target}`);
}

export function pluginInventoryHash(bundle) {
  return sha256(stableStringify({ name: bundle.name, version: bundle.version, skills: bundle.skills, mcpServers: bundle.mcpServers }));
}
