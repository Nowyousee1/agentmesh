import fs from 'node:fs';
import path from 'node:path';
import * as X from './fsx.mjs';
import { expand } from './config.mjs';
import { parseFrontmatter, splitSections, oneLine, truncate, nowIso, recordId, sha256, stableStringify, stripGeneratedBlocks } from './util.mjs';
import { recordConflict, getConflict, reconcileConflict } from './conflicts.mjs';
import { upsertManagedBlock } from './store.mjs';

const META_KEYS = new Set(['id', 'title', 'kind', 'scope', 'tags', 'source', 'sources', 'created', 'updated', 'authority']);

export function normalizeBody(s) {
  return String(s ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

export function inferKind(title) {
  const t = String(title ?? '').toLowerCase();
  if (t.startsWith('milestone') || t.includes('里程碑')) return 'milestone';
  if (t.startsWith('lesson') || t.includes('教训')) return 'lesson';
  if (/preference|偏好/.test(t)) return 'preference';
  if (/decision|决定|结论/.test(t)) return 'decision';
  if (/rule|standard|规范|规则|约定/.test(t)) return 'rule';
  return 'note';
}

export function importanceOf(kind, title, body) {
  let score = 1;
  if (kind === 'milestone') score += 2;
  if (kind === 'lesson') score += 3;
  if (kind === 'rule' || kind === 'preference') score += 2;
  if (kind === 'decision') score += 1;
  if (String(body ?? '').length > 900) score += 1;
  if (/\*\*why:?\*\*/i.test(body ?? '')) score += 1;
  if (/(不能|务必|禁止|必须|踩坑|根因|教训)/.test(body ?? '')) score += 1;
  return Math.max(1, Math.min(5, score));
}

export function recordContentHash(rec) {
  return sha256(stableStringify({ kind: rec.kind, scope: rec.scope, tags: [...(rec.tags ?? [])].sort(), body: normalizeBody(rec.body) }));
}

export function makeRecord({ title, body, kind, scope, tags = [], source = 'user', sources, created, updated }) {
  const t = oneLine(title);
  const k = kind || inferKind(t);
  return {
    id: recordId(t),
    title: t,
    body: normalizeBody(body),
    kind: k,
    scope: scope || 'global',
    tags: [...new Set((tags ?? []).map((x) => oneLine(x)).filter(Boolean))],
    source,
    sources: [...new Set(sources ?? [source])],
    created: created || nowIso(),
    updated: updated || nowIso()
  };
}

function recordToMarkdown(rec) {
  const lines = [
    '---',
    `id: ${rec.id}`,
    `title: ${JSON.stringify(rec.title)}`,
    `kind: ${rec.kind}`,
    `scope: ${rec.scope}`,
    `tags: ${rec.tags.join(', ')}`,
    `source: ${rec.source}`,
    `sources: ${rec.sources.join(', ')}`,
    `created: ${rec.created}`,
    `updated: ${rec.updated}`,
    '---',
    '',
    rec.body,
    ''
  ];
  return lines.join('\n');
}

function parseRecordMarkdown(text, fallbackId) {
  const { data, body } = parseFrontmatter(text);
  const title = oneLine(data.title || '');
  if (!title) return null;
  return {
    id: data.id || fallbackId || recordId(title),
    title,
    body: normalizeBody(body),
    kind: data.kind || inferKind(title),
    scope: data.scope || 'global',
    tags: (data.tags || '').split(/[,，;；]/).map((s) => s.trim()).filter(Boolean),
    source: data.source || 'unknown',
    sources: (data.sources || data.source || 'unknown').split(/[,，;；]/).map((s) => s.trim()).filter(Boolean),
    created: data.created || null,
    updated: data.updated || null
  };
}

export function loadRecords(paths) {
  const out = [];
  if (!X.isDir(paths.records)) return out;
  for (const f of fs.readdirSync(paths.records).filter((n) => n.endsWith('.md')).sort()) {
    const rec = parseRecordMarkdown(X.readText(path.join(paths.records, f)), f.replace(/\.md$/, ''));
    if (rec && rec.body) out.push(rec);
  }
  return out;
}

export function saveRecord(paths, rec) {
  X.writeText(path.join(paths.records, `${rec.id}.md`), recordToMarkdown(rec));
}

export function parseAgentloomShared(text) {
  const out = [];
  for (const section of splitSections(text)) {
    const lines = section.body.split('\n');
    const meta = {};
    let i = 0;
    for (; i < lines.length; i += 1) {
      const m = /^-\s*([a-z_]+)\s*:\s*(.*)$/i.exec(lines[i]);
      if (!m || !META_KEYS.has(m[1].toLowerCase())) break;
      meta[m[1].toLowerCase()] = m[2].trim();
    }
    const body = normalizeBody(lines.slice(i).join('\n'));
    if (!body) continue;
    out.push({
      title: section.title,
      body,
      kind: meta.kind || inferKind(section.title),
      scope: meta.scope || 'global',
      tags: meta.tags ? meta.tags.split(/[,，;；\s]+/).filter(Boolean) : [],
      created: meta.created || null,
      updated: meta.updated || null,
      authority: meta.authority || null
    });
  }
  return out;
}

/** Insert a candidate record; returns 'created' | 'merged' | 'conflict' | 'skipped'. */
export function ingestCandidate(ctx, candidate, { allowConflict = true } = {}) {
  const records = ctx.records;
  const title = oneLine(candidate.title);
  const body = normalizeBody(candidate.body);
  if (!title || body.length < 8) return 'skipped';
  const id = recordId(title);
  const existing = records.find((r) => r.id === id);
  const hash = recordContentHash({ ...candidate, body, title, kind: candidate.kind || inferKind(title), scope: candidate.scope || 'global', tags: candidate.tags ?? [] });
  if (existing) {
    const existingHash = recordContentHash(existing);
    if (existingHash === hash) {
      reconcileConflict(ctx, 'memory', id, candidate.source, hash);
      const merged = [...new Set([...(existing.sources ?? [existing.source]), candidate.source])];
      if (merged.length !== (existing.sources ?? []).length) {
        existing.sources = merged;
        if (!ctx.dryRun) saveRecord(ctx.paths, existing);
      }
      return 'merged';
    }
    // Same title, different content.
    if (candidate.source === 'user') {
      // Hub-authored update wins.
      existing.body = body;
      existing.kind = candidate.kind || existing.kind;
      existing.scope = candidate.scope || existing.scope;
      existing.tags = [...new Set([...(existing.tags ?? []), ...(candidate.tags ?? [])])];
      existing.updated = nowIso();
      if (!ctx.dryRun) saveRecord(ctx.paths, existing);
      return 'created';
    }
    if (allowConflict) {
      // A previous canonical copy is still valid after an explicit merge. Bind the
      // exception to both the exact input and the current merged record.
      if (Object.values(ctx.conflictsDoc.conflicts).some(c => c.kind === 'memory' &&
          c.name === id && c.status === 'adapted' && c.mergedHash === existingHash &&
          c.previousCopies?.[candidate.source] === hash)) return 'merged';
      // Already resolved for this exact incoming version? Don't reopen the conflict.
      const existingConflict = getConflict(ctx, 'memory', id, candidate.source);
      if (existingConflict && ['adapted', 'skipped'].includes(existingConflict.status) && existingConflict.agents?.[candidate.source] === hash) {
        return existingConflict.status === 'adapted' ? 'merged' : 'skipped';
      }
      recordConflict(ctx, {
        kind: 'memory',
        name: id,
        agent: candidate.source,
        hashes: { hub: existingHash, [candidate.source]: hash },
        agents: { [candidate.source]: hash },
        detail: `记忆「${title}」在 ${candidate.source} 与总库内容不一致`
      });
    }
    return 'conflict';
  }
  // Deduplicate by identical body under a different title.
  const bodyHash = sha256(body);
  const sameBody = records.find((r) => sha256(r.body) === bodyHash);
  if (sameBody) {
    const merged = [...new Set([...(sameBody.sources ?? [sameBody.source]), candidate.source])];
    if (merged.length !== (sameBody.sources ?? []).length) {
      sameBody.sources = merged;
      if (!ctx.dryRun) saveRecord(ctx.paths, sameBody);
    }
    return 'merged';
  }
  const rec = makeRecord({ ...candidate, title, body });
  records.push(rec);
  if (!ctx.dryRun) saveRecord(ctx.paths, rec);
  return 'created';
}

export function importMemory(ctx) {
  // 1) Curated shared memories from agentloom (if the user migrated from it).
  const loomShared = expand('~/.agentloom/memory/shared.md');
  if (X.isFile(loomShared)) {
    for (const c of parseAgentloomShared(X.readText(loomShared))) {
      const action = ingestCandidate(ctx, { ...c, source: 'agentloom' });
      if (action === 'created') ctx.report.imported.memory.push({ title: c.title, from: 'agentloom', action });
    }
  }
  // 2) Agent-native instruction / memory files.
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.memory) continue;
    if (adapter.direction === 'push') continue;
    let sources = [];
    try {
      sources = adapter.memoryImportSources();
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'memory.read', error: String(err.message ?? err) });
      continue;
    }
    for (const src of sources) {
      for (const sec of src.sections) {
        const action = ingestCandidate(ctx, {
          title: sec.title,
          body: sec.body,
          kind: inferKind(sec.title),
          scope: 'global',
          tags: [],
          source: adapter.id
        });
        if (action === 'created') ctx.report.imported.memory.push({ title: sec.title, from: adapter.id, action });
      }
    }
  }
}

export function buildIndex(paths) {
  const records = loadRecords(paths);
  const byKind = {};
  const bySource = {};
  for (const r of records) {
    byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    for (const s of r.sources ?? [r.source]) bySource[s] = (bySource[s] ?? 0) + 1;
  }
  const index = {
    version: 1,
    builtAt: nowIso(),
    stats: { entries: records.length, byKind, bySource },
    entries: records
      .map((r) => ({
        id: r.id,
        title: r.title,
        kind: r.kind,
        scope: r.scope,
        tags: r.tags,
        source: r.source,
        sources: r.sources,
        created: r.created,
        updated: r.updated,
        chars: r.body.length,
        importance: importanceOf(r.kind, r.title, r.body)
      }))
      .sort((a, b) => b.importance - a.importance || String(b.updated ?? '').localeCompare(String(a.updated ?? '')))
  };
  X.writeJson(paths.memoryIndex, index);
  return index;
}

export function loadIndex(paths) {
  return X.readJson(paths.memoryIndex, null);
}

export function digestRecords(records, agentId, { maxChars = 6000 } = {}) {
  const pool = records.filter((r) => r.source === 'user' || !(r.sources ?? [r.source]).includes(agentId));
  pool.sort((a, b) => {
    const au = a.source === 'user' ? 1 : 0;
    const bu = b.source === 'user' ? 1 : 0;
    if (au !== bu) return bu - au;
    const ai = importanceOf(a.kind, a.title, a.body);
    const bi = importanceOf(b.kind, b.title, b.body);
    if (ai !== bi) return bi - ai;
    // First sync uses import order, later syncs load filenames in ID order.
    // Multiple records can share the same millisecond, including at the digest cutoff.
    const recent = String(b.updated ?? '').localeCompare(String(a.updated ?? ''));
    return recent || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  const lines = [];
  let used = 0;
  for (const r of pool) {
    const gist = truncate(r.body, 140);
    const line = `- [${r.kind}] **${r.title}** —— ${gist}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length;
  }
  return { lines, count: lines.length, total: pool.length, chars: used };
}

export function renderMemoryBlock({ agent, records, maxChars }) {
  const digest = digestRecords(records, agent.id, { maxChars });
  if (agent.memoryTarget()?.mode === 'pointer') {
    const block = [
      '<!-- agentmesh:memory:start -->',
      '## agentmesh 共享记忆（自动生成，勿手改）',
      '',
      `本机 agentmesh 已汇总 ${records.length} 条跨 agent 记忆（来自 Codex / DSH / Claude 等）。需要回忆用户偏好、既往结论或踩坑时，先调用 agentmesh 插件工具 \`mesh_memory_search\`（关键词）或 \`mesh_memory_list\`；要写入新结论用 \`mesh_memory_add\`。真源：\`~/.agentmesh/memory/\`。`,
      '<!-- agentmesh:memory:end -->'
    ].join('\n');
    return { block, count: 0, total: records.length };
  }
  const lines = [
    '<!-- agentmesh:memory:start -->',
    '## agentmesh 共享记忆（自动生成，来自其他 agent）',
    '',
    `共索引 ${records.length} 条；下面按重要度选了 ${digest.count} 条（预算 ${maxChars} 字符）。完整检索用 agentmesh MCP 工具 \`mesh_memory_search\` / \`mesh_memory_list\`，真源 \`~/.agentmesh/memory/\`。`,
    '',
    ...digest.lines,
    '<!-- agentmesh:memory:end -->'
  ];
  return { block: lines.join('\n'), count: digest.count, total: records.length };
}

/** Resolve a memory conflict with 'adapt': merge both bodies into the hub record. */
export function adaptMemoryConflict(ctx, id, adapterId) {
  const rec = ctx.records.find((r) => r.id === id);
  const conflict = getConflict(ctx, 'memory', id, adapterId);
  if (!rec || !conflict) return { pending: true, reason: 'memory-source-missing' };
  // Re-read complete native sources; a stored preview is never merge evidence.
  let candidates = [];
  try {
    if (adapterId === 'agentloom') {
      const file = expand('~/.agentloom/memory/shared.md');
      if (X.isFile(file)) candidates = parseAgentloomShared(X.readText(file));
    } else {
      const adapter = ctx.adapters.find((a) => a.id === adapterId);
      if (!adapter || adapter.direction === 'push') return { pending: true, reason: 'memory-source-unavailable' };
      candidates = adapter.memoryImportSources().flatMap((src) => src.sections.map((sec) => ({
        title: sec.title, body: sec.body, kind: inferKind(sec.title), scope: 'global', tags: []
      })));
    }
  } catch {
    return { pending: true, reason: 'memory-source-unreadable' };
  }
  const candidate = candidates.find((c) => recordId(oneLine(c.title)) === id && recordContentHash({
    ...c, kind: c.kind || inferKind(c.title), scope: c.scope || 'global', tags: c.tags ?? []
  }) === conflict.agents?.[adapterId]);
  if (!candidate || recordContentHash(rec) !== conflict.hashes?.hub) {
    return { pending: true, reason: 'memory-source-changed-or-missing' };
  }
  const other = normalizeBody(candidate.body);
  if (other && !rec.body.includes(other)) {
    rec.body = `${rec.body}\n\n---\n\n（以下合并自 ${adapterId} 的版本）\n\n${other}`;
  }
  // Carry the accepted source hashes forward when another client is merged later.
  const previous = Object.create(null);
  for (const source of rec.sources ?? [rec.source]) previous[source] = conflict.hashes.hub;
  for (const prior of Object.values(ctx.conflictsDoc.conflicts)) {
    if (prior.kind === 'memory' && prior.name === id && prior.status === 'adapted' &&
        prior.mergedHash === conflict.hashes.hub) Object.assign(previous, prior.previousCopies);
  }
  previous[adapterId] = conflict.agents[adapterId];
  conflict.previousCopies = previous;
  rec.sources = [...new Set([...(rec.sources ?? [rec.source]), adapterId])];
  rec.updated = nowIso();
  conflict.mergedHash = recordContentHash(rec);
  if (!ctx.dryRun) saveRecord(ctx.paths, rec);
  return { id, title: rec.title, merged: true };
}

/** Render the shared-memory block into each agent's instruction / memory file. */
export function exportMemory(ctx) {
  const records = ctx.records;
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.memory) continue;
    if (adapter.direction === 'pull') continue;
    const target = adapter.memoryTarget();
    if (!target || !target.path) continue;
    const { block, total } = renderMemoryBlock({
      agent: adapter,
      records,
      maxChars: ctx.cfg.policy?.memoryBlockMaxChars ?? 6000
    });
    const existing = X.isFile(target.path) ? X.readText(target.path) : '';
    let res;
    try {
      res = upsertManagedBlock(existing, block, { placement: target.placement ?? 'after-first-heading' });
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'memory.block', error: String(err.message ?? err) });
      continue;
    }
    if (res.action !== 'unchanged') {
      ctx.writers.get(adapter.id).writeText(target.path, res.text);
      ctx.report.exported.memory.push({ agent: adapter.id, file: target.path, action: res.action, records: total });
    }
    ctx.state.managed[adapter.id].memoryBlock = { file: target.path, hash: sha256(block) };
  }
}

export function searchRecords(records, query, limit = 8) {
  const tokens = String(query ?? '').toLowerCase().split(/[\s,，;；、]+/).filter((t) => t.length >= 2);
  if (!tokens.length) return [];
  const hits = [];
  for (const r of records) {
    const title = r.title.toLowerCase();
    const body = r.body.toLowerCase();
    const tags = (r.tags ?? []).join(' ').toLowerCase();
    let score = 0;
    let matched = 0;
    for (const t of tokens) {
      let s = 0;
      if (title.includes(t)) s += 6;
      if (tags.includes(t)) s += 3;
      if (body.includes(t)) s += 1;
      if (s > 0) matched += 1;
      score += s;
    }
    if (!matched) continue;
    score += importanceOf(r.kind, r.title, r.body) * 0.5 + matched * 2;
    hits.push({ score, record: r });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit).map((h) => ({
    id: h.record.id,
    title: h.record.title,
    kind: h.record.kind,
    sources: h.record.sources,
    updated: h.record.updated,
    score: Number(h.score.toFixed(2)),
    gist: truncate(h.record.body, 240)
  }));
}

export function addUserMemory(ctx, input) {
  const title = oneLine(input.title);
  const body = normalizeBody(input.body);
  if (!title) throw new Error('title 不能为空');
  if (!body) throw new Error('body 不能为空');
  if (body.length > 4000) throw new Error('body 过长（>4000 字符）');
  const id = recordId(title);
  const existing = ctx.records.find((r) => r.id === id);
  if (existing) {
    existing.body = body;
    existing.kind = input.kind || existing.kind;
    existing.scope = input.scope || existing.scope;
    if (input.tags) existing.tags = [...new Set(input.tags.map(oneLine).filter(Boolean))];
    existing.updated = nowIso();
    existing.source = 'user';
    existing.sources = [...new Set([...(existing.sources ?? []), 'user'])];
    saveRecord(ctx.paths, existing);
    return { action: 'updated', id, title };
  }
  const rec = makeRecord({
    title,
    body,
    kind: input.kind || 'note',
    scope: input.scope || 'global',
    tags: input.tags ?? [],
    source: 'user'
  });
  saveRecord(ctx.paths, rec);
  ctx.records.push(rec);
  return { action: 'created', id: rec.id, title };
}
