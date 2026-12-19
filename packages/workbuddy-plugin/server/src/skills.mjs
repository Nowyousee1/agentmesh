import fs from 'node:fs';
import path from 'node:path';
import * as X from './fsx.mjs';
import { parseFrontmatter, oneLine, nowIso, sha256 } from './util.mjs';
import { recordConflict, getConflict, isPending, isSkippedFor, reconcileConflict } from './conflicts.mjs';
import { parseSkillMeta } from './adapters/common.mjs';

export function hashSkillDir(dir) {
  if (!X.isDir(dir)) return null;
  const files = X.walkFiles(dir);
  const lines = files.map((f) => `${f.rel}\u0000${X.sha256File(f.abs)}`);
  return sha256(lines.join('\n'));
}

/** Fast structural signature (paths + sizes + mtimes), no file content read. */
export function treeSignature(dir) {
  return X.treeSignature(dir);
}

function realKey(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * Hash a skill directory, reusing a cached hash when the tree signature is unchanged.
 * Signatures are memoized per sync run (ctx.sigMemo) so the same physical directory is walked once per run.
 */
export function skillHash(ctx, dir) {
  if (!X.isDir(dir)) return null;
  if (!ctx.hashCache) ctx.hashCache = new Map();
  if (!ctx.sigMemo) ctx.sigMemo = new Map();
  const key = realKey(dir);
  const sig = ctx.sigMemo.has(key) ? ctx.sigMemo.get(key) : X.treeSignature(dir);
  ctx.sigMemo.set(key, sig);
  const mem = ctx.hashCache.get(key);
  if (mem && mem.sig === sig) return mem.hash;
  const persisted = ctx.state.hashCache?.[key];
  if (persisted && persisted.sig === sig) {
    ctx.hashCache.set(key, persisted);
    return persisted.hash;
  }
  const hash = hashSkillDir(dir);
  const entry = { sig, hash };
  ctx.hashCache.set(key, entry);
  ctx.state.hashCache = ctx.state.hashCache ?? {};
  ctx.state.hashCache[key] = entry;
  return hash;
}

function hubSkillPaths(paths, name) {
  const base = path.join(paths.skills, name);
  return { base, content: path.join(base, 'content'), meta: path.join(base, 'mesh.json') };
}

export function listHubSkills(paths, cache = null) {
  const out = [];
  if (!X.isDir(paths.skills)) return out;
  for (const name of X.listDirs(paths.skills)) {
    const hp = hubSkillPaths(paths, name);
    if (!X.isFile(hp.meta) || !X.isDir(hp.content)) continue;
    const meta = X.readConfigJson(hp.meta, {}) ?? {};
    const hash = cache?.has(name) ? cache.get(name) : hashSkillDir(hp.content);
    cache?.set(name, hash);
    out.push({ name, ...hp, meta, hash });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function hubHashOf(ctx, name, hp = hubSkillPaths(ctx.paths, name)) {
  if (!ctx.hubSkillHashCache) ctx.hubSkillHashCache = new Map();
  if (ctx.hubSkillHashCache.has(name)) return ctx.hubSkillHashCache.get(name);
  const h = skillHash(ctx, hp.content);
  ctx.hubSkillHashCache.set(name, h);
  return h;
}

function setHubHash(ctx, name, hash) {
  if (!ctx.hubSkillHashCache) ctx.hubSkillHashCache = new Map();
  ctx.hubSkillHashCache.set(name, hash);
}

function updateMeshMeta(ctx, name, patch) {
  const hp = hubSkillPaths(ctx.paths, name);
  const meta = { ...(X.readConfigJson(hp.meta, {}) ?? {}), ...patch };
  if (!ctx.dryRun) X.writeJson(hp.meta, meta);
  if (patch.hash) setHubHash(ctx, name, patch.hash);
  return meta;
}

function setVirtualSkill(ctx, name, contentDir, meta, hash) {
  if (!ctx.virtualSkills) ctx.virtualSkills = new Map();
  ctx.virtualSkills.set(name, { name, base: hubSkillPaths(ctx.paths, name).base, content: contentDir, meta, hash });
}

function adoptSkill(ctx, name, srcDir, agentId, hash) {
  const hp = hubSkillPaths(ctx.paths, name);
  const parsed = parseSkillMeta(srcDir);
  const meta = {
    name,
    description: parsed.description,
    source: agentId,
    sources: [agentId],
    hash,
    updatedAt: nowIso()
  };
  if (ctx.dryRun) {
    // Preview only: point the virtual hub entry at the agent's directory instead of copying it.
    setVirtualSkill(ctx, name, srcDir, meta, hash);
  } else {
    X.syncDir(srcDir, hp.content);
    X.writeJson(hp.meta, meta);
  }
  ctx.state.hub.skills[name] = { hash, source: agentId, updatedAt: nowIso() };
  setHubHash(ctx, name, hash);
  return hp;
}

function mergeSources(ctx, name, agentId) {
  const hp = hubSkillPaths(ctx.paths, name);
  const meta = ctx.virtualSkills?.get(name)?.meta ?? X.readConfigJson(hp.meta, null);
  if (!meta) return;
  const sources = [...new Set([...(meta.sources ?? [meta.source].filter(Boolean)), agentId])];
  if (sources.length !== (meta.sources ?? []).length) {
    meta.sources = sources;
    if (!ctx.dryRun) X.writeJson(hp.meta, meta);
  }
}

function markAgentSkill(ctx, agentId, name, hash, { managed = true } = {}) {
  const ms = ctx.state.managed[agentId];
  const ob = ctx.state.observed[agentId];
  ob.skills[name] = hash;
  if (managed) ms.skills[name] = hash;
}

/** Phase 1: adopt / import skills from agents into the hub, detect conflicts. */
export function importSkills(ctx) {
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.skills) continue;
    if (adapter.direction === 'push') continue; // push-only: never import from this agent
    let skills;
    try {
      skills = adapter.readSkills();
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'skills.read', error: String(err.message ?? err) });
      continue;
    }
    for (const { name, dir } of skills) {
      const agentHash = skillHash(ctx, dir);
      const hp = hubSkillPaths(ctx.paths, name);
      const hubExists = ctx.virtualSkills?.has(name) || (X.isFile(hp.meta) && X.isDir(hp.content));
      if (!hubExists) {
        adoptSkill(ctx, name, dir, adapter.id, agentHash);
        markAgentSkill(ctx, adapter.id, name, agentHash);
        ctx.report.imported.skills.push({ name, from: adapter.id, action: 'adopted' });
        continue;
      }
      const hubHash = hubHashOf(ctx, name, hp);
      if (agentHash === hubHash) {
        reconcileConflict(ctx, 'skill', name, adapter.id, agentHash);
        markAgentSkill(ctx, adapter.id, name, agentHash);
        mergeSources(ctx, name, adapter.id);
        continue;
      }
      const observed = ctx.state.observed[adapter.id].skills[name];
      const hubLast = ctx.state.hub.skills[name]?.hash;
      if (observed !== undefined && agentHash === observed) {
        // Agent copy unchanged since we last saw it; hub changed elsewhere → export phase will update it.
        continue;
      }
      if (observed !== undefined && observed === hubLast && hubLast === hubHash) {
        // Agent edited its copy while hub stayed the same → pull the edit into the hub.
        const parsed = parseSkillMeta(dir);
        const meta = {
          ...(X.readConfigJson(hp.meta, {}) ?? {}),
          description: parsed.description || X.readConfigJson(hp.meta, {})?.description || '',
          sources: [...new Set([...(X.readConfigJson(hp.meta, {})?.sources ?? []), adapter.id])],
          hash: agentHash,
          updatedAt: nowIso()
        };
        if (ctx.dryRun) {
          setVirtualSkill(ctx, name, dir, meta, agentHash);
        } else {
          X.syncDir(dir, hp.content);
        }
        updateMeshMeta(ctx, name, {
          description: meta.description,
          sources: meta.sources,
          hash: agentHash,
          updatedAt: nowIso()
        });
        ctx.state.hub.skills[name] = { hash: agentHash, updatedAt: nowIso() };
        setHubHash(ctx, name, agentHash);
        markAgentSkill(ctx, adapter.id, name, agentHash);
        ctx.report.imported.skills.push({ name, from: adapter.id, action: 'updated-hub' });
        continue;
      }
      // Diverged: first time we see this agent with a different version, or both sides changed.
      recordConflict(ctx, {
        kind: 'skill',
        name,
        agent: adapter.id,
        hashes: { hub: hubHash, [adapter.id]: agentHash },
        agents: { [adapter.id]: agentHash },
        detail: `技能「${name}」在 ${adapter.label} 与总库内容不一致`
      });
    }
  }
}

/** Phase 2: render hub skills into agents. */
export function exportSkills(ctx) {
  const hubMap = new Map(listHubSkills(ctx.paths, ctx.hubSkillHashCache).map((s) => [s.name, s]));
  // Dry-run previews may include skills adopted/updated in memory only.
  for (const [name, v] of ctx.virtualSkills ?? []) hubMap.set(name, v);
  const hubSkills = [...hubMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.skills) continue;
    if (adapter.direction === 'pull') continue; // pull-only: never write to this agent
    if (!adapter.skillsDir) continue;
    const pluginSkills = adapter.pluginSkillNames();
    for (const skill of hubSkills) {
      const { name } = skill;
      const targetDir = path.join(adapter.skillsDir, name);
      const exists = X.isDir(targetDir) && X.isFile(path.join(targetDir, 'SKILL.md'));
      const conflict = getConflict(ctx, 'skill', name, adapter.id);
      if (exists) {
        const agentHash = skillHash(ctx, targetDir);
        if (agentHash === skill.hash) {
          reconcileConflict(ctx, 'skill', name, adapter.id, agentHash);
          markAgentSkill(ctx, adapter.id, name, agentHash);
          mergeSources(ctx, name, adapter.id);
          continue;
        }
        if (isPending(ctx, 'skill', name, adapter.id)) continue;
        if (isSkippedFor(ctx, 'skill', name, adapter.id, agentHash)) {
          ctx.report.skipped.push({ kind: 'skill', name, agent: adapter.id, reason: 'conflict-skipped' });
          continue;
        }
        const observed = ctx.state.observed[adapter.id].skills[name];
        const managedHash = ctx.state.managed[adapter.id].skills[name];
        if (observed === agentHash || managedHash === agentHash) {
          // Safe to overwrite: the agent's copy has not changed since we last saw/exported it.
          ctx.writers.get(adapter.id).mirrorDir(targetDir, skill.content);
          markAgentSkill(ctx, adapter.id, name, skill.hash);
          ctx.report.exported.skills.push({ name, to: adapter.id, action: 'updated' });
          continue;
        }
        recordConflict(ctx, {
          kind: 'skill',
          name,
          agent: adapter.id,
          hashes: { hub: skill.hash, [adapter.id]: agentHash },
          agents: { [adapter.id]: agentHash },
          detail: `技能「${name}」在 ${adapter.label} 与总库内容不一致`
        });
        continue;
      }
      // Target does not have this skill yet.
      if (isPending(ctx, 'skill', name, adapter.id)) {
        ctx.report.skipped.push({ kind: 'skill', name, agent: adapter.id, reason: 'conflict-pending' });
        continue;
      }
      if (conflict && conflict.status === 'skipped') {
        ctx.report.skipped.push({ kind: 'skill', name, agent: adapter.id, reason: 'conflict-skipped' });
        continue;
      }
      if (pluginSkills.has(name)) {
        ctx.report.skipped.push({ kind: 'skill', name, agent: adapter.id, reason: 'provided-by-plugin' });
        continue;
      }
      ctx.writers.get(adapter.id).mirrorDir(targetDir, skill.content);
      markAgentSkill(ctx, adapter.id, name, skill.hash);
      ctx.report.exported.skills.push({ name, to: adapter.id, action: 'created' });
    }
  }
  for (const skill of hubSkills) {
    ctx.state.hub.skills[skill.name] = { ...(ctx.state.hub.skills[skill.name] ?? {}), hash: skill.hash };
  }
}

function normalizeSkillFrontmatter(skillMd, name, fallbackDescription) {
  const { data, body } = parseFrontmatter(skillMd);
  const desc = oneLine(data.description || fallbackDescription || name);
  const fm = ['---', `name: ${name}`, `description: ${JSON.stringify(desc)}`];
  for (const [k, v] of Object.entries(data)) {
    if (k === 'name' || k === 'description') continue;
    if (v === '') continue;
    fm.push(`${k}: ${/[\s:#"']/.test(String(v)) ? JSON.stringify(String(v)) : v}`);
  }
  fm.push('---', '');
  return fm.join('\n') + (body.startsWith('\n') ? body : '\n' + body);
}

/** Resolve a pending skill conflict with strategy 'adapt': merge both copies into a compatible version. */
export function adaptSkillConflict(ctx, name, adapterId) {
  const hp = hubSkillPaths(ctx.paths, name);
  const adapter = ctx.adapters.find((a) => a.id === adapterId);
  const otherDir = adapter && adapter.skillsDir ? path.join(adapter.skillsDir, name) : null;
  const conflict = getConflict(ctx, 'skill', name, adapterId);
  if (!conflict || !otherDir || adapter.direction === 'push' ||
      !X.isFile(path.join(otherDir, 'SKILL.md')) || !X.isFile(path.join(hp.content, 'SKILL.md'))) {
    return { pending: true, reason: 'skill-source-missing', name, adapterId };
  }
  // Bypass memoized hashes: resolution can occur long after conflict discovery.
  if (hashSkillDir(otherDir) !== conflict.agents?.[adapterId] || hashSkillDir(hp.content) !== conflict.hashes?.hub) {
    return { pending: true, reason: 'skill-source-changed', name, adapterId };
  }
  const resourceConflicts = X.listFiles(otherDir).filter((rel) => {
    if (rel === 'SKILL.md') return false;
    const hubFile = path.join(hp.content, ...rel.split('/'));
    return X.isFile(hubFile) && X.sha256File(hubFile) !== X.sha256File(path.join(otherDir, ...rel.split('/')));
  });
  if (resourceConflicts.length) {
    conflict.resourceConflicts = resourceConflicts;
    return { pending: true, reason: 'skill-resource-conflict', files: resourceConflicts, name, adapterId };
  }
  const meta = X.readConfigJson(hp.meta, {}) ?? {};
  const hubMd = X.readText(path.join(hp.content, 'SKILL.md'));
  let mergedMd = hubMd;
  const notes = [];
  if (otherDir && X.isDir(otherDir) && X.isFile(path.join(otherDir, 'SKILL.md'))) {
    const otherMd = X.readText(path.join(otherDir, 'SKILL.md'));
    const otherBody = parseFrontmatter(otherMd).body.trim();
    const hubBody = parseFrontmatter(hubMd).body.trim();
    // Union resources: copy files missing in hub.
    for (const rel of X.listFiles(otherDir)) {
      if (rel === 'SKILL.md') continue;
      const to = path.join(hp.content, ...rel.split('/'));
      if (!X.isFile(to)) {
        const from = path.join(otherDir, ...rel.split('/'));
        X.ensureDir(path.dirname(to));
        X.copyFile(from, to);
      }
    }
    if (otherBody && !hubBody.includes(otherBody)) {
      notes.push(`\n\n<!-- agentmesh:compat-merge source=${adapterId} -->\n## 兼容补充（合并自 ${adapter?.label ?? adapterId}）\n\n${otherBody}\n`);
      mergedMd = hubMd.replace(/\s*$/, '\n') + notes.join('');
    }
  }
  mergedMd = normalizeSkillFrontmatter(mergedMd, name, meta.description);
  X.writeText(path.join(hp.content, 'SKILL.md'), mergedMd);
  const newHash = hashSkillDir(hp.content);
  ctx.hashCache?.delete(realKey(hp.content));
  ctx.sigMemo?.delete(realKey(hp.content));
  setHubHash(ctx, name, newHash);
  const sources = [...new Set([...(meta.sources ?? []), adapterId])];
  X.writeJson(hp.meta, { ...meta, sources, hash: newHash, updatedAt: nowIso() });
  ctx.state.hub.skills[name] = { ...(ctx.state.hub.skills[name] ?? {}), hash: newHash };
  // Make the merged version win in the conflicting agent, then export everywhere in this same sync.
  const targetDir = adapter?.skillsDir ? path.join(adapter.skillsDir, name) : null;
  if (targetDir && adapter.direction !== 'pull' && X.isDir(targetDir)) {
    ctx.writers.get(adapterId).mirrorDir(targetDir, hp.content);
    markAgentSkill(ctx, adapterId, name, newHash);
  }
  return { name, merged: newHash, adapterId };
}
