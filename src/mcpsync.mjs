import path from 'node:path';
import * as X from './fsx.mjs';
import { nowIso, sha256, stableStringify } from './util.mjs';
import { sanitizeServer, canonicalComparable, renderForTarget, maskServer } from './secrets.mjs';
import { recordConflict, getConflict, isPending, isSkippedFor } from './conflicts.mjs';

export function loadServersDoc(paths) {
  const doc = X.readJson(paths.mcpServers, null) ?? { version: 1, servers: {} };
  doc.version = 1;
  doc.servers = doc.servers ?? {};
  return doc;
}

export function saveServersDoc(paths, doc) {
  X.writeJson(paths.mcpServers, doc);
}

export function hashServer(canonical) {
  return sha256(stableStringify(canonicalComparable(canonical)));
}

function addSource(server, agentId) {
  const sources = [...new Set([...(server.sources ?? []), agentId])];
  if (sources.length !== (server.sources ?? []).length) {
    server.sources = sources;
    return true;
  }
  return false;
}

function markAgentMcp(ctx, agentId, name, hash) {
  ctx.state.observed[agentId].mcp[name] = hash;
  ctx.state.managed[agentId].mcp[name] = hash;
}

/** Phase 1: import MCP server definitions from agents into the hub. */
export function importMcp(ctx) {
  const doc = loadServersDoc(ctx.paths);
  ctx.serversDoc = doc;
  let dirty = false;
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.mcp || adapter.mcpMode === 'none') continue;
    if (adapter.direction === 'push') continue;
    let rawMap;
    try {
      rawMap = adapter.readMcp().servers ?? {};
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'mcp.read', error: String(err.message ?? err) });
      continue;
    }
    for (const [name, raw] of Object.entries(rawMap)) {
      const canonical = sanitizeServer(name, raw);
      const hash = hashServer(canonical);
      const existing = doc.servers[name];
      if (!existing) {
        doc.servers[name] = { ...canonical, sources: [adapter.id], updatedAt: nowIso() };
        dirty = true;
        ctx.state.hub.mcp[name] = { hash, updatedAt: nowIso() };
        markAgentMcp(ctx, adapter.id, name, hash);
        ctx.report.imported.mcp.push({ name, from: adapter.id, action: 'adopted', transport: canonical.transport });
        continue;
      }
      const hubHash = hashServer(existing);
      if (hash === hubHash) {
        if (addSource(existing, adapter.id)) dirty = true;
        markAgentMcp(ctx, adapter.id, name, hash);
        continue;
      }
      const observed = ctx.state.observed[adapter.id].mcp[name];
      const hubLast = ctx.state.hub.mcp[name]?.hash;
      if (observed !== undefined && hash === observed) continue; // unchanged copy, hub moved on
      if (observed !== undefined && observed === hubLast && hubLast === hubHash) {
        const sources = [...new Set([...(existing.sources ?? []), adapter.id])];
        doc.servers[name] = { ...canonical, sources, updatedAt: nowIso() };
        dirty = true;
        ctx.state.hub.mcp[name] = { hash, updatedAt: nowIso() };
        markAgentMcp(ctx, adapter.id, name, hash);
        ctx.report.imported.mcp.push({ name, from: adapter.id, action: 'updated-hub', transport: canonical.transport });
        continue;
      }
      recordConflict(ctx, {
        kind: 'mcp',
        name,
        agent: adapter.id,
        hashes: { hub: hubHash, [adapter.id]: hash },
        agents: { [adapter.id]: hash },
        detail: `MCP 服务器「${name}」在 ${adapter.label} 与总库定义不一致`
      });
    }
  }
  if (dirty && !ctx.dryRun) saveServersDoc(ctx.paths, doc);
  return doc;
}

/** Phase 2: render hub MCP servers into agents. */
export function exportMcp(ctx) {
  // Reuse the in-memory doc from importMcp so dry-run previews see newly adopted servers.
  const doc = ctx.serversDoc ?? loadServersDoc(ctx.paths);
  ctx.serversDoc = doc;
  const names = Object.keys(doc.servers).sort();
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.mcp || adapter.mcpMode === 'none') continue;
    if (adapter.direction === 'pull') continue;
    if (adapter.mcpMode === 'manual') {
      const connections = names
        .filter((n) => !isPending(ctx, 'mcp', n, adapter.id) && !isSkippedFor(ctx, 'mcp', n, adapter.id))
        .map((n) => {
          const s = doc.servers[n];
          return {
            name: n,
            transport: s.transport,
            ...(s.transport === 'stdio'
              ? { command: s.command, args: s.args ?? [], env: s.env ?? {} }
              : { url: s.url, headers: s.headers ?? {} })
          };
        });
      const out = path.join(ctx.paths.exports, adapter.id, 'connections.json');
      if (!ctx.dryRun) X.writeJson(out, { generatedAt: nowIso(), note: '由 agentmesh 导出；请在 DSH 的 MCP 连接面板手动添加', connections });
      ctx.report.manual.push({ agent: adapter.id, kind: 'mcp', file: out, count: connections.length });
      continue;
    }
    let rawMap = {};
    try {
      rawMap = adapter.readMcp().servers ?? {};
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'mcp.read-for-export', error: String(err.message ?? err) });
      continue;
    }
    const upserts = [];
    for (const name of names) {
      const canonical = doc.servers[name];
      const hubHash = hashServer(canonical);
      const existingRaw = rawMap[name];
      const conflict = getConflict(ctx, 'mcp', name, adapter.id);
      if (existingRaw) {
        const existingHash = hashServer(sanitizeServer(name, existingRaw));
        if (existingHash === hubHash) {
          addSource(canonical, adapter.id);
          markAgentMcp(ctx, adapter.id, name, hubHash);
          continue;
        }
        if (isPending(ctx, 'mcp', name, adapter.id)) {
          ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: 'conflict-pending' });
          continue;
        }
        if (isSkippedFor(ctx, 'mcp', name, adapter.id, existingHash)) {
          ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: 'conflict-skipped' });
          continue;
        }
        const observed = ctx.state.observed[adapter.id].mcp[name];
        const managedHash = ctx.state.managed[adapter.id].mcp[name];
        if (observed === existingHash || managedHash === existingHash) {
          const { server, missingSecrets } = renderForTarget(canonical, existingRaw);
          upserts.push(server);
          markAgentMcp(ctx, adapter.id, name, hubHash);
          if (missingSecrets.length) ctx.report.missingSecrets.push({ agent: adapter.id, server: name, keys: missingSecrets.map((m) => m.key) });
          ctx.report.exported.mcp.push({ name, to: adapter.id, action: 'updated', transport: canonical.transport });
          continue;
        }
        recordConflict(ctx, {
          kind: 'mcp',
          name,
          agent: adapter.id,
          hashes: { hub: hubHash, [adapter.id]: existingHash },
          agents: { [adapter.id]: existingHash },
          detail: `MCP 服务器「${name}」在 ${adapter.label} 与总库定义不一致`
        });
        continue;
      }
      // Target has no such server yet.
      if (isPending(ctx, 'mcp', name, adapter.id)) {
        ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: 'conflict-pending' });
        continue;
      }
      if (conflict && conflict.status === 'skipped') {
        ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: 'conflict-skipped' });
        continue;
      }
      const { server, missingSecrets } = renderForTarget(canonical, null);
      upserts.push(server);
      markAgentMcp(ctx, adapter.id, name, hubHash);
      if (missingSecrets.length) ctx.report.missingSecrets.push({ agent: adapter.id, server: name, keys: missingSecrets.map((m) => m.key) });
      ctx.report.exported.mcp.push({ name, to: adapter.id, action: 'created', transport: canonical.transport });
    }
    if (upserts.length) {
      try {
        adapter.writeMcp(ctx.writers.get(adapter.id), upserts);
      } catch (err) {
        ctx.report.errors.push({ agent: adapter.id, phase: 'mcp.write', error: String(err.message ?? err) });
      }
    }
  }
  if (!ctx.dryRun) saveServersDoc(ctx.paths, doc);
  for (const [name, s] of Object.entries(doc.servers)) {
    ctx.state.hub.mcp[name] = { ...(ctx.state.hub.mcp[name] ?? {}), hash: hashServer(s) };
  }
}

/** Resolve a pending MCP conflict with strategy 'adapt': merge definitions, hub primary wins on conflicts. */
export function adaptMcpConflict(ctx, name, adapterId) {
  const doc = loadServersDoc(ctx.paths);
  const hub = doc.servers[name];
  const adapter = ctx.adapters.find((a) => a.id === adapterId);
  if (!hub || !adapter) return null;
  const rawMap = adapter.readMcp().servers ?? {};
  const existingRaw = rawMap[name];
  if (!existingRaw) return null;
  const other = sanitizeServer(name, existingRaw);
  const merged = structuredClone(hub);
  // Fill gaps from the other side; keep hub's non-empty values when both differ.
  for (const key of ['command', 'cwd', 'url']) {
    if (!merged[key] && other[key]) merged[key] = other[key];
  }
  if (!merged.args?.length && other.args?.length) merged.args = other.args;
  if (!merged.url && other.url) {
    merged.url = other.url;
    merged.transport = other.transport;
  }
  merged.env = { ...(other.env ?? {}), ...(hub.env ?? {}) };
  merged.headers = { ...(other.headers ?? {}), ...(hub.headers ?? {}) };
  merged.secretKeys = {
    env: [...new Set([...(hub.secretKeys?.env ?? []), ...(other.secretKeys?.env ?? [])])],
    headers: [...new Set([...(hub.secretKeys?.headers ?? []), ...(other.secretKeys?.headers ?? [])])]
  };
  merged.headerPrefixes = { ...(other.headerPrefixes ?? {}), ...(hub.headerPrefixes ?? {}) };
  merged.sources = [...new Set([...(hub.sources ?? []), adapterId])];
  merged.updatedAt = nowIso();
  doc.servers[name] = merged;
  const newHash = hashServer(merged);
  if (!ctx.dryRun) saveServersDoc(ctx.paths, doc);
  ctx.state.hub.mcp[name] = { hash: newHash, updatedAt: nowIso() };
  if (adapter.mcpMode === 'manual') {
    // Agent storage is read-only (e.g. DSH): the merged definition lands in the hub and the
    // next sync regenerates exports/<agent>/connections.json for manual import.
    ctx.report.exported.mcp.push({ name, to: adapterId, action: 'adapted', transport: merged.transport, manual: true });
    return { name, merged: newHash, adapterId, manual: true, preview: maskServer(merged) };
  }
  // Push the merged definition to the conflicting agent right away.
  const { server } = renderForTarget(merged, existingRaw);
  adapter.writeMcp(ctx.writers.get(adapterId), [server]);
  markAgentMcp(ctx, adapterId, name, newHash);
  ctx.report.exported.mcp.push({ name, to: adapterId, action: 'adapted', transport: merged.transport });
  return { name, merged: newHash, adapterId, preview: maskServer(merged) };
}
