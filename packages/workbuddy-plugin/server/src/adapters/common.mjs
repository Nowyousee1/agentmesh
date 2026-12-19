import fs from 'node:fs';
import path from 'node:path';
import * as X from '../fsx.mjs';
import { parseFrontmatter, splitSections, stripGeneratedBlocks, oneLine, compareSemver } from '../util.mjs';

const BINARY_EXT_RE = /\.(exe|dll|node|so|dylib|bin|msi|dmg|pkg|jar|wasm|zip|tar|gz|7z|rar|png|jpe?g|gif|webp|ico|mp4|mp3|pdf|woff2?|ttf|otf)$/i;

export function scanSkillDirs(dir, { skipHidden = true } = {}) {
  if (!dir || !X.isDir(dir)) return [];
  const out = [];
  for (const name of X.listDirs(dir)) {
    if (skipHidden && name.startsWith('.')) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
    const skillDir = path.join(dir, name);
    if (!X.isFile(path.join(skillDir, 'SKILL.md'))) continue;
    out.push({ name, dir: skillDir });
  }
  return out;
}

/** Names of skills bundled inside installed plugins (to avoid exporting duplicates to that agent). */
export function pluginSkillNamesFromCache(cacheDir) {
  const names = new Set();
  if (!cacheDir || !X.isDir(cacheDir)) return names;
  for (const marketplace of X.listDirs(cacheDir)) {
    for (const plugin of X.listDirs(path.join(cacheDir, marketplace))) {
      for (const version of X.listDirs(path.join(cacheDir, marketplace, plugin))) {
        const skillsDir = path.join(cacheDir, marketplace, plugin, version, 'skills');
        for (const skill of X.listDirs(skillsDir)) {
          if (X.isFile(path.join(skillsDir, skill, 'SKILL.md'))) names.add(skill);
        }
      }
    }
  }
  return names;
}

export function parseSkillMeta(skillDir) {
  const file = path.join(skillDir, 'SKILL.md');
  if (!X.isFile(file)) return { name: path.basename(skillDir), description: '' };
  const { data, body } = parseFrontmatter(X.readText(file));
  return { name: data.name || path.basename(skillDir), description: oneLine(data.description || ''), body };
}

/** Inspect a plugin directory: bundled skills / mcp servers / commands, portability. */
export function inspectPluginDir(dir, { manifestFiles = [], maxBytes = 5 * 1024 * 1024 } = {}) {
  let manifest = null;
  let manifestKind = null;
  for (const rel of manifestFiles) {
    const p = path.join(dir, ...rel.split('/'));
    if (X.isFile(p)) {
      manifest = X.readJson(p, null);
      manifestKind = rel;
      break;
    }
  }
  const skills = [];
  for (const name of X.listDirs(path.join(dir, 'skills'))) {
    if (X.isFile(path.join(dir, 'skills', name, 'SKILL.md'))) skills.push(name);
  }
  let mcpServers = [];
  for (const rel of ['mcp.json', '.mcp.json']) {
    const p = path.join(dir, rel);
    if (X.isFile(p)) {
      const doc = X.readJson(p, null);
      mcpServers = Object.keys(doc?.mcpServers ?? {});
      break;
    }
  }
  const files = X.walkFiles(dir);
  let sizeBytes = 0;
  let hasBinary = false;
  const commands = [];
  for (const f of files) {
    sizeBytes += f.size;
    if (!hasBinary && BINARY_EXT_RE.test(f.rel)) hasBinary = true;
    if (f.rel.startsWith('commands/') && f.rel.endsWith('.md')) commands.push(f.rel.slice('commands/'.length, -'.md'.length));
  }
  const sig = X.signatureOf(files);
  const portable = Boolean(manifest) && (skills.length > 0 || mcpServers.length > 0) && !hasBinary && sizeBytes <= maxBytes;
  return {
    manifest,
    manifestKind,
    name: manifest?.name || path.basename(dir),
    version: manifest?.version || '',
    description: manifest?.description || '',
    skills,
    mcpServers,
    commands,
    sizeBytes,
    portable,
    sig,
    fileCount: files.length
  };
}

/** Scan `<cache>/<marketplace>/<plugin>/<version>/` plugin caches. */
export function scanPluginCache(cacheDir, opts = {}) {
  const { manifestFiles = ['plugin.json'], maxBytes = 5 * 1024 * 1024 } = opts;
  const out = [];
  if (!cacheDir || !X.isDir(cacheDir)) return out;
  for (const marketplace of X.listDirs(cacheDir)) {
    for (const plugin of X.listDirs(path.join(cacheDir, marketplace))) {
      const versions = X.listDirs(path.join(cacheDir, marketplace, plugin));
      for (const version of versions) {
        const dir = path.join(cacheDir, marketplace, plugin, version);
        const info = inspectPluginDir(dir, { manifestFiles, maxBytes });
        if (!info.manifestKind) continue;
        out.push({
          name: info.name || plugin,
          dirName: plugin,
          version: info.version || version,
          description: info.description,
          author: info.manifest?.author,
          license: info.manifest?.license,
          marketplace,
          path: dir,
          manifestKind: info.manifestKind,
          skills: info.skills,
          mcpServers: info.mcpServers,
          commands: info.commands,
          sizeBytes: info.sizeBytes,
          sig: info.sig,
          portable: info.portable
        });
      }
    }
  }
  // Keep the highest version per plugin name.
  const best = new Map();
  for (const p of out) {
    const cur = best.get(p.name);
    if (!cur || compareSemver(p.version, cur.version) > 0) best.set(p.name, p);
  }
  return [...best.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Read H2 sections from a markdown file, stripping agentmesh/agentloom generated blocks. */
export function readMarkdownSections(file) {
  if (!X.isFile(file)) return [];
  const text = stripGeneratedBlocks(X.readText(file));
  return splitSections(text)
    .filter((s) => s.title && s.body.trim().length >= 8)
    .map((s) => ({ title: s.title, body: s.body.trim() }));
}

export function listMarkdownCommands(dir) {
  if (!dir || !X.isDir(dir)) return [];
  return X.listFiles(dir, (f) => f.endsWith('.md')).map((rel) => ({
    name: rel.replace(/\.md$/, ''),
    file: path.join(dir, ...rel.split('/')),
    content: X.readText(path.join(dir, ...rel.split('/')))
  }));
}

export function readMarkdownAgent(file) {
  const { data, body } = parseFrontmatter(X.readText(file));
  return {
    name: data.name || path.basename(file, path.extname(file)),
    description: data.description || '',
    model: data.model || '',
    instructions: body.trim()
  };
}

export function renderMarkdownAgent(agent) {
  const lines = ['---', `name: ${agent.name}`, `description: ${JSON.stringify(oneLine(agent.description || ''))}`];
  if (agent.model) lines.push(`model: ${agent.model}`);
  lines.push('---', '', String(agent.instructions ?? '').trim(), '');
  return lines.join('\n');
}

export function hasAnyFile(dir, names) {
  return names.some((n) => X.isFile(path.join(dir, n)));
}

export function safeReadJson(p, fallback = null) {
  return X.readJson(p, fallback);
}

export function fileExists(p) {
  return X.isFile(p);
}

export function dirExists(p) {
  return X.isDir(p);
}

export function readTextIfExists(p) {
  return X.isFile(p) ? X.readText(p) : null;
}

export function writeTextVia(writer, absPath, text) {
  return writer.writeText(absPath, text);
}

export function fsExists(p) {
  return fs.existsSync(p);
}
