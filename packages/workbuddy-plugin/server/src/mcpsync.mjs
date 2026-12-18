import path from 'node:path';
import * as X from './fsx.mjs';
import { nowIso, sha256, stableStringify } from './util.mjs';
import { sanitizeServer, canonicalComparable, renderForTarget, maskServer } from './secrets.mjs';
import { recordConflict, getConflict, isPending, isSkippedFor, reconcileConflict } from './conflicts.mjs';

export function loadServersDoc(paths) {
  const doc = X.readConfigJson(paths.mcpServers, { version: 1, servers: {} });
  doc.version = 1;
  doc.servers = doc.servers ?? {};
  return doc;
}
export function saveServersDoc(paths, doc) { X.writeJson(paths.mcpServers, doc); }
export function hashServer(canonical) { return sha256(stableStringify(canonicalComparable(canonical))); }
function addSource(server, agentId) {
  const sources = [...new Set([...(server.sources ?? []), agentId])];
  if (sources.length === (server.sources ?? []).length) return false;
  server.sources = sources;
  return true;
}
function baseline(ctx, agentId, name) { return ctx.state.mcpBaselines?.[agentId]?.[name]; }
function markAgentMcp(ctx, agentId, name, actual, hubHash) {
  const actualHash = hashServer(actual);
  ctx.state.observed[agentId].mcp[name] = actualHash;
  ctx.state.managed[agentId].mcp[name] = actualHash;
  ctx.state.mcpBaselines ??= {};
  ctx.state.mcpBaselines[agentId] ??= {};
  ctx.state.mcpBaselines[agentId][name] = { actualHash, hubHash, actual: structuredClone(actual) };
}
function error(ctx, adapter, phase, err, name) {
  ctx.report.errors.push({ agent: adapter.id, phase, ...(name ? { name } : {}), error: String(err.message ?? err) });
}
function conflict(ctx, adapter, name, hubHash, actualHash) {
  recordConflict(ctx, { kind: 'mcp', name, agent: adapter.id,
    hashes: { hub: hubHash, [adapter.id]: actualHash }, agents: { [adapter.id]: actualHash },
    detail: `MCP 服务器「${name}」在 ${adapter.label} 与总库定义不一致` });
}
function mergeLocalChange(hub, current, previous) {
  if (!previous) return { ...hub, ...current };
  const merged = structuredClone(hub);
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  for (const key of keys) {
    if (['name', 'sources', 'updatedAt', 'enabled'].includes(key)) continue;
    if (stableStringify(previous[key] ?? null) !== stableStringify(current[key] ?? null)) {
      if (current[key] === undefined) delete merged[key];
      else merged[key] = structuredClone(current[key]);
    }
  }
  return merged;
}

/** Import only edits relative to each endpoint's actual last projection. */
export function importMcp(ctx) {
  const doc = loadServersDoc(ctx.paths);
  ctx.serversDoc = doc;
  let dirty = false;
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.mcp || adapter.mcpMode === 'none' || adapter.direction === 'push') continue;
    let rawMap;
    try { rawMap = adapter.readMcp().servers ?? {}; }
    catch (err) { error(ctx, adapter, 'mcp.read', err); continue; }
    for (const [name, raw] of Object.entries(rawMap)) {
      let canonical;
      try { canonical = sanitizeServer(name, raw); }
      catch (err) { error(ctx, adapter, 'mcp.sanitize', err, name); continue; }
      const hash = hashServer(canonical);
      const existing = doc.servers[name];
      if (!existing) {
        doc.servers[name] = { ...canonical, sources: [adapter.id], updatedAt: nowIso() };
        dirty = true;
        ctx.state.hub.mcp[name] = { hash, updatedAt: nowIso() };
        markAgentMcp(ctx, adapter.id, name, canonical, hash);
        ctx.report.imported.mcp.push({ name, from: adapter.id, action: 'adopted', transport: canonical.transport });
        continue;
      }
      const hubHash = hashServer(existing);
      let projectionEqual = false;
      try { projectionEqual = hash === hashServer(planEntry(adapter, existing, raw).expected); }
      catch (err) { error(ctx, adapter, 'mcp.sanitize', err, name); continue; }
      if (hash === hubHash || projectionEqual) {
        if (addSource(existing, adapter.id)) dirty = true;
        markAgentMcp(ctx, adapter.id, name, canonical, hubHash);
        reconcileConflict(ctx, 'mcp', name, adapter.id, hubHash);
        continue;
      }
      const base = baseline(ctx, adapter.id, name);
      const observed = ctx.state.observed[adapter.id].mcp[name];
      if (hash === (base?.actualHash ?? observed)) continue;
      if ((base && base.hubHash === hubHash) || (!base && observed !== undefined && observed === hubHash)) {
        const updated = mergeLocalChange(existing, canonical, base?.actual);
        updated.sources = [...new Set([...(existing.sources ?? []), adapter.id])];
        updated.updatedAt = nowIso();
        doc.servers[name] = updated;
        const updatedHash = hashServer(updated);
        ctx.state.hub.mcp[name] = { hash: updatedHash, updatedAt: nowIso() };
        markAgentMcp(ctx, adapter.id, name, canonical, updatedHash);
        dirty = true;
        ctx.report.imported.mcp.push({ name, from: adapter.id, action: 'updated-hub', transport: canonical.transport });
        continue;
      }
      conflict(ctx, adapter, name, hubHash, hash);
    }
  }
  if (dirty && !ctx.dryRun) saveServersDoc(ctx.paths, doc);
  return doc;
}

function disabledUnsupported(adapter, canonical, existing) {
  return !adapter.canWriteDisabledMcp && (existing?.enabled ?? canonical.enabled) === false;
}
function planEntry(adapter, canonical, existing) {
  const rendered = renderForTarget(canonical, existing);
  const projection = adapter.projectMcp ? adapter.projectMcp(rendered.server, existing) : rendered.server;
  return { ...rendered, canonical, expected: sanitizeServer(canonical.name, projection), action: existing ? 'updated' : 'created' };
}
function commitEntries(ctx, adapter, plans) {
  if (!plans.length) return;
  try {
    adapter.writeMcp(ctx.writers.get(adapter.id), plans.map((p) => p.server));
    const actualMap = ctx.dryRun ? null : adapter.readMcp().servers ?? {};
    for (const plan of plans) {
      try {
        const name = plan.canonical.name;
        const actual = ctx.dryRun ? plan.expected : actualMap[name] ? sanitizeServer(name, actualMap[name]) : null;
        if (!actual || hashServer(actual) !== hashServer(plan.expected) || actual.enabled !== plan.expected.enabled) throw new Error('MCP write verification failed');
        markAgentMcp(ctx, adapter.id, name, actual, hashServer(plan.canonical));
        addSource(plan.canonical, adapter.id);
        if (plan.missingSecrets.length) ctx.report.missingSecrets.push({ agent: adapter.id, server: name, keys: plan.missingSecrets.map((m) => m.key) });
        ctx.report.exported.mcp.push({ name, to: adapter.id, action: plan.action, transport: plan.canonical.transport });
      } catch (err) { error(ctx, adapter, 'mcp.verify', err, plan.canonical.name); }
    }
  } catch (err) { error(ctx, adapter, 'mcp.write', err); }
}

/** Plan, write and read back before recording each target's successful baseline. */
export function exportMcp(ctx) {
  const doc = ctx.serversDoc ?? loadServersDoc(ctx.paths);
  ctx.serversDoc = doc;
  const names = Object.keys(doc.servers).sort();
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.mcp || adapter.mcpMode === 'none' || adapter.direction === 'pull') continue;
    if (adapter.mcpMode === 'manual') {
      const connections = [];
      for (const name of names) {
        const canonical = doc.servers[name];
        if (isPending(ctx, 'mcp', name, adapter.id) || isSkippedFor(ctx, 'mcp', name, adapter.id)) continue;
        if (disabledUnsupported(adapter, canonical)) {
          ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: 'disabled-unsupported' }); continue;
        }
        try {
          const { server } = renderForTarget(canonical, null);
          connections.push({ name, transport: server.transport, ...(server.transport === 'stdio'
            ? { command: server.command, args: server.args, env: server.env }
            : { url: server.url, headers: server.headers }) });
        } catch (err) { error(ctx, adapter, 'mcp.sanitize', err, name); }
      }
      const out = path.join(ctx.paths.exports, adapter.id, 'connections.json');
      if (!ctx.dryRun) X.writeJson(out, { generatedAt: nowIso(), note: '由 agentmesh 导出；请在 DSH 的 MCP 连接面板手动添加', connections });
      ctx.report.manual.push({ agent: adapter.id, kind: 'mcp', file: out, count: connections.length });
      continue;
    }
    let rawMap;
    try { rawMap = adapter.readMcp().servers ?? {}; }
    catch (err) { error(ctx, adapter, 'mcp.read-for-export', err); continue; }
    const plans = [];
    for (const name of names) {
      const canonical = doc.servers[name];
      const hubHash = hashServer(canonical);
      const existingRaw = rawMap[name];
      let existingHash;
      try { if (existingRaw) existingHash = hashServer(sanitizeServer(name, existingRaw)); }
      catch (err) { error(ctx, adapter, 'mcp.sanitize', err, name); continue; }
      const base = baseline(ctx, adapter.id, name);
      let projectionEqual = false;
      try { if (existingRaw) projectionEqual = existingHash === hashServer(planEntry(adapter, canonical, existingRaw).expected); }
      catch (err) { error(ctx, adapter, 'mcp.sanitize', err, name); continue; }
      if (existingRaw && (existingHash === hubHash || projectionEqual)) {
        addSource(canonical, adapter.id);
        markAgentMcp(ctx, adapter.id, name, sanitizeServer(name, existingRaw), hubHash);
        reconcileConflict(ctx, 'mcp', name, adapter.id, hubHash);
        continue;
      }
      if (isPending(ctx, 'mcp', name, adapter.id) || isSkippedFor(ctx, 'mcp', name, adapter.id, existingHash)) {
        ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: isPending(ctx, 'mcp', name, adapter.id) ? 'conflict-pending' : 'conflict-skipped' }); continue;
      }
      if (base && base.actualHash === existingHash && base.hubHash === hubHash) continue;
      if (disabledUnsupported(adapter, canonical, existingRaw)) {
        ctx.report.skipped.push({ kind: 'mcp', name, agent: adapter.id, reason: 'disabled-unsupported' }); continue;
      }
      if (existingRaw && existingHash !== (base?.actualHash ?? ctx.state.observed[adapter.id].mcp[name]) && existingHash !== ctx.state.managed[adapter.id].mcp[name]) {
        conflict(ctx, adapter, name, hubHash, existingHash); continue;
      }
      try { plans.push(planEntry(adapter, canonical, existingRaw)); }
      catch (err) { error(ctx, adapter, 'mcp.sanitize', err, name); }
    }
    commitEntries(ctx, adapter, plans);
  }
  if (!ctx.dryRun) saveServersDoc(ctx.paths, doc);
  for (const [name, server] of Object.entries(doc.servers)) ctx.state.hub.mcp[name] = { ...(ctx.state.hub.mcp[name] ?? {}), hash: hashServer(server) };
}

/** Merge into the hub; only writable targets receive a verified projection. */
export function adaptMcpConflict(ctx, name, adapterId) {
  const doc = loadServersDoc(ctx.paths);
  const hub = doc.servers[name];
  const adapter = ctx.adapters.find((a) => a.id === adapterId);
  if (!hub || !adapter) return null;
  const existingRaw = adapter.readMcp().servers?.[name];
  if (!existingRaw) return null;
  const other = sanitizeServer(name, existingRaw);
  const pending = getConflict(ctx, 'mcp', name, adapterId);
  if (pending && (pending.hashes?.hub !== hashServer(hub) || pending.agents?.[adapterId] !== hashServer(other))) throw new Error('MCP source changed since conflict; sync again before adaptation');
  const merged = structuredClone(hub);
  for (const key of ['command', 'cwd', 'url']) if (!merged[key] && other[key]) merged[key] = other[key];
  if (!merged.args?.length && other.args?.length) merged.args = other.args;
  merged.env = { ...(other.env ?? {}), ...(hub.env ?? {}) };
  merged.headers = { ...(other.headers ?? {}), ...(hub.headers ?? {}) };
  merged.secretKeys = {
    env: [...new Set([...(hub.secretKeys?.env ?? []), ...(other.secretKeys?.env ?? [])])],
    headers: [...new Set([...(hub.secretKeys?.headers ?? []), ...(other.secretKeys?.headers ?? [])])]
  };
  merged.headerPrefixes = { ...(other.headerPrefixes ?? {}), ...(hub.headerPrefixes ?? {}) };
  merged.sources = [...new Set([...(hub.sources ?? []), adapterId])];
  merged.updatedAt = nowIso();
  const newHash = hashServer(merged);
  const hubOnly = adapter.direction === 'pull' || adapter.mcpMode === 'manual' || disabledUnsupported(adapter, merged, existingRaw);
  if (!hubOnly) {
    const plan = planEntry(adapter, merged, existingRaw);
    plan.action = 'adapted';
    const before = ctx.report.errors.length;
    commitEntries(ctx, adapter, [plan]);
    if (ctx.report.errors.length !== before) throw new Error('MCP adaptation write failed; conflict remains pending');
  }
  doc.servers[name] = merged;
  if (!ctx.dryRun) saveServersDoc(ctx.paths, doc);
  ctx.state.hub.mcp[name] = { hash: newHash, updatedAt: nowIso() };
  return { name, merged: newHash, adapterId, ...(hubOnly ? { hubOnly: true } : {}), preview: maskServer(merged) };
}
