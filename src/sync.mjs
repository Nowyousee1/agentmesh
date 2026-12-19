import { transaction } from './transaction.mjs';
import path from 'node:path';
import * as X from './fsx.mjs';
import { hubPaths, loadHub, initHub, defaultHubConfig, isInitialized } from './config.mjs';
import { loadState, saveState, loadConflicts, saveConflicts, stateFor, appendOperation, Writer } from './store.mjs';
import { findConflictById } from './conflicts.mjs';
import { activeAdapters, createAdapters, sortByPriority } from './registry.mjs';
import { nowIso, sha256 } from './util.mjs';
import { importSkills, exportSkills, adaptSkillConflict, listHubSkills } from './skills.mjs';
import { importMcp, exportMcp, adaptMcpConflict, loadServersDoc } from './mcpsync.mjs';
import { importMemory, exportMemory, loadRecords, buildIndex, adaptMemoryConflict } from './memory.mjs';
import { importCommands, exportCommands, importAgents, exportAgents, snapshotHooks } from './assets.mjs';
import { scanPlugins, bundlePortablePlugins, listBundles } from './plugins.mjs';

export function newReport(syncTs, dryRun) {
  return {
    syncTs,
    startedAt: nowIso(),
    finishedAt: null,
    dryRun,
    agents: [],
    imported: { skills: [], mcp: [], memory: [], commands: [], agents: [] },
    exported: { skills: [], mcp: [], memory: [], commands: [], agents: [] },
    skipped: [],
    conflicts: [],
    missingSecrets: [],
    manual: [],
    hooks: [],
    plugins: [],
    errors: [],
    changes: [],
    changeCount: 0
  };
}

export function createContext({ cfg, dryRun = false, syncTs = String(Date.now()) }) {
  const paths = hubPaths();
  const state = loadState();
  const conflictsDoc = loadConflicts();
  const report = newReport(syncTs, dryRun);
  const adapters = sortByPriority(cfg, activeAdapters(cfg));
  for (const a of adapters) stateFor(state, a.id);
  const ctx = {
    cfg,
    paths,
    state,
    conflictsDoc,
    report,
    adapters,
    dryRun,
    syncTs,
    records: loadRecords(paths),
    hubSkillHashCache: new Map(),
    writers: new Map()
  };
  for (const a of adapters) {
    if (a.direction === 'pull') continue;
    ctx.writers.set(a.id, new Writer({ agentId: a.id, syncTs, report, backup: cfg.policy?.backup !== false, dryRun }));
  }
  return ctx;
}

export function runSync({ dryRun = false } = {}) {
  if (dryRun) return syncImpl(true, String(Date.now()));
  return transaction('sync', id => syncImpl(false, id));
}

function syncImpl(dryRun, syncTs) {
  let cfg;
  if (dryRun) {
    // Preview only: never create or modify the hub directory.
    cfg = isInitialized() ? loadHub() : defaultHubConfig();
  } else {
    initHub();
    cfg = loadHub();
  }
  const ctx = createContext({ cfg, dryRun, syncTs });
  ctx.report.agents = ctx.adapters.map((a) => ({ id: a.id, label: a.label, kind: a.kind, home: a.home, direction: a.direction }));

  // Import everything first so hub is up to date before rendering back out.
  importSkills(ctx);
  importMcp(ctx);
  importMemory(ctx);
  importCommands(ctx);
  importAgents(ctx);

  // MCP has a format-specific readback step, so apply it before deferred file writes.
  exportMcp(ctx);
  const plan = [];
  for (const writer of ctx.writers.values()) writer.queue = plan;
  exportSkills(ctx);
  exportMemory(ctx);
  exportCommands(ctx);
  exportAgents(ctx);

  scanPlugins(ctx);
  ctx.report.bundledPlugins = bundlePortablePlugins(ctx);
  snapshotHooks(ctx);

  // Report the full set of conflicts that are still awaiting a user decision
  // (including ones carried over from earlier syncs), not just newly recorded ones.
  ctx.report.conflicts = Object.values(ctx.conflictsDoc.conflicts)
    .filter((c) => c.status === 'pending')
    .map((c) => ({ id: c.id, kind: c.kind, name: c.name, detail: c.detail }));

  if (!dryRun) {
    const writeErrors = ctx.report.errors.filter(e => /write|verify/i.test(e.phase));
    if (writeErrors.length) throw new Error('Sync write failed: ' + writeErrors.map(e => e.agent + '/' + e.phase).join(', '));
    for (const apply of plan) apply();
    buildIndex(ctx.paths);
    ctx.report.finishedAt = nowIso();
    ctx.state.lastSyncAt = ctx.report.finishedAt;
    if (!ctx.report.errors.length) ctx.state.lastSuccessAt = ctx.report.finishedAt;
    saveState(ctx.state);
    saveConflicts(ctx.conflictsDoc);
    const summary = summarizeReport(ctx.report);
    X.writeJson(ctx.paths.lastReport, { ...ctx.report, summary });
    appendOperation({
      op: dryRun ? 'sync-dry-run' : 'sync',
      syncTs,
      agents: ctx.adapters.map((a) => a.id),
      summary,
      changes: ctx.report.changeCount
    });
    return { report: ctx.report, summary };
  }
  ctx.report.finishedAt = nowIso();
  return { report: ctx.report, summary: summarizeReport(ctx.report) };
}

export function summarizeReport(report) {
  const count = (arr) => arr.length;
  return {
    syncTs: report.syncTs,
    dryRun: report.dryRun,
    agents: report.agents.map((a) => a.id),
    imported: {
      skills: count(report.imported.skills),
      mcp: count(report.imported.mcp),
      memory: count(report.imported.memory),
      commands: count(report.imported.commands),
      agents: count(report.imported.agents)
    },
    exported: {
      skills: count(report.exported.skills),
      mcp: count(report.exported.mcp),
      memory: count(report.exported.memory),
      commands: count(report.exported.commands),
      agents: count(report.exported.agents)
    },
    skipped: count(report.skipped),
    conflicts: report.conflicts.length,
    pendingConflicts: report.conflicts.length,
    missingSecrets: report.missingSecrets.length,
    manual: count(report.manual),
    plugins: report.plugins.length,
    localSnapshots: count(report.localSnapshots ?? []),
    bundledPlugins: count(report.bundledPlugins ?? []),
    hooks: count(report.hooks),
    errors: count(report.errors),
    changes: report.changeCount ?? count(report.changes)
  };
}

/* ------------------------------- conflict resolution ------------------------------- */

export function listConflicts({ pendingOnly = false } = {}) {
  const doc = loadConflicts();
  const all = Object.values(doc.conflicts ?? {});
  const filtered = pendingOnly ? all.filter((c) => c.status === 'pending') : all;
  return filtered.sort((a, b) => (a.status === b.status ? String(b.createdAt).localeCompare(String(a.createdAt)) : a.status === 'pending' ? -1 : 1));
}

function adaptGenericConflict(ctx, conflict) {
  // Commands / subagents: hub version wins; overwrite the conflicting agent copy with backup.
  const agentId = Object.keys(conflict.agents ?? {})[0];
  const adapter = ctx.adapters.find((a) => a.id === agentId);
  if (!adapter) return null;
  if (conflict.kind === 'command') {
    const hubFile = path.join(ctx.paths.commands, ...`${conflict.name}.md`.split('/'));
    if (!X.isFile(hubFile)) return null;
    const content = X.readText(hubFile);
    adapter.writeCommand(ctx.writers.get(agentId), conflict.name, content);
    ctx.state.observed[agentId].commands[conflict.name] = sha256(content);
    ctx.state.managed[agentId].commands[conflict.name] = sha256(content);
    return { kind: 'command', name: conflict.name };
  }
  if (conflict.kind === 'agent') {
    const hub = X.readJson(path.join(ctx.paths.agents, `${conflict.name}.json`), null);
    if (!hub) return null;
    adapter.writeAgent(ctx.writers.get(agentId), conflict.name, hub);
    return { kind: 'agent', name: conflict.name };
  }
  return null;
}

/**
 * Resolve a pending conflict.
 * strategy 'skip'  → 不装/不覆盖：keep both copies as they are, don't touch the target.
 * strategy 'adapt' → 自动改写兼容：merge/adapt into one canonical version and propagate.
 */
export function resolveConflict(id, strategy) {
  return transaction('resolve', syncTs => resolveImpl(id, strategy, syncTs));
}

function resolveImpl(id, strategy, syncTs) {
  if (!['skip', 'adapt'].includes(strategy)) throw new Error(`未知处理方式: ${strategy}（可选 skip | adapt）`);
  initHub();
  const cfg = loadHub();
  const ctx = createContext({ cfg, dryRun: false, syncTs });
  const conflict = findConflictById(ctx.conflictsDoc, id);
  if (!conflict) throw new Error(`没有这个冲突: ${id}`);
  const conflictKey = conflict.id ?? id;
  if (conflict.status !== 'pending') {
    return { id: conflictKey, status: conflict.status, noop: true };
  }
  if (strategy === 'skip') {
    conflict.status = 'skipped';
    conflict.resolvedAt = nowIso();
    saveConflicts(ctx.conflictsDoc);
    appendOperation({ op: 'resolve', id: conflictKey, strategy: 'skip' });
    return { id: conflictKey, status: 'skipped' };
  }
  const agentId = conflict.agent ?? Object.keys(conflict.agents ?? {})[0];
  const target = ctx.adapters.find(a => a.id === agentId);
  const loomMemory = conflict.kind === 'memory' && agentId === 'agentloom';
  if ((!target && !loomMemory) || (target?.direction === 'pull' && !['skill','memory','mcp'].includes(conflict.kind))) {
    return { id, status: 'pending', reason: 'Target unavailable or read-only' };
  }
  let detail = null;
  if (conflict.kind === 'skill') detail = adaptSkillConflict(ctx, conflict.name, agentId);
  else if (conflict.kind === 'mcp') detail = adaptMcpConflict(ctx, conflict.name, agentId);
  else if (conflict.kind === 'memory') {
    detail = adaptMemoryConflict(ctx, conflict.name, agentId);
  } else {
    detail = adaptGenericConflict(ctx, conflict);
  }
  if (!detail || detail.pending) {
    saveConflicts(ctx.conflictsDoc);
    return { id, status: 'pending', detail };
  }
  conflict.status = 'adapted';
  conflict.resolvedAt = nowIso();
  saveConflicts(ctx.conflictsDoc);
  saveState(ctx.state);
  appendOperation({ op: 'resolve', id, strategy: 'adapt', detail });
  // Propagate the merged canonical version to every agent.
  const follow = runSync({ dryRun: false });
  return { id, status: 'adapted', detail, followUp: follow.summary };
}

/* --------------------------------- status helpers --------------------------------- */

export function collectStatus() {
  const paths = hubPaths();
  const initialized = X.isFile(paths.hubJson);
  const cfg = initialized ? loadHub() : defaultHubConfig();
  const agents = createAdapters(cfg).map((a) => {
    let skillCount = 0;
    try {
      skillCount = a.detected && a.capabilities.skills ? a.readSkills().length : 0;
    } catch {
      skillCount = -1;
    }
    return {
      id: a.id,
      label: a.label,
      kind: a.kind,
      home: a.home,
      detected: a.detected,
      enabled: a.enabled,
      direction: a.direction,
      capabilities: a.capabilities,
      mcpMode: a.mcpMode,
      skills: skillCount
    };
  });
  const hubSkills = initialized ? listHubSkills(paths).length : 0;
  const servers = initialized ? Object.keys(loadServersDoc(paths).servers ?? {}).length : 0;
  const records = initialized ? loadRecords(paths).length : 0;
  const pluginIndex = initialized ? X.readJson(paths.pluginIndex, { plugins: {} }) : { plugins: {} };
  const bundles = initialized ? listBundles(paths) : [];
  const conflicts = initialized ? listConflicts() : [];
  const state = initialized ? loadState() : { lastSyncAt: null };
  const lastReport = initialized ? X.readJson(paths.lastReport, null) : null;
  return {
    hub: paths.root,
    initialized,
    lastSyncAt: state.lastSyncAt,
    lastSuccessAt: state.lastSuccessAt ?? null,
    failedAgents: [...new Set((lastReport?.errors ?? []).map(e => e.agent).filter(Boolean))],
    triggers: ['sync', 'MCP startup unless AGENTMESH_MCP_AUTOSYNC=0', 'explicit tool calls'],
    agents,
    hubCounts: {
      skills: hubSkills,
      mcpServers: servers,
      memoryRecords: records,
      plugins: Object.keys(pluginIndex.plugins ?? {}).length,
      pluginBundles: bundles.length
    },
    conflicts: {
      pending: conflicts.filter((c) => c.status === 'pending').length,
      skipped: conflicts.filter((c) => c.status === 'skipped').length,
      adapted: conflicts.filter((c) => c.status === 'adapted').length
    },
    lastSummary: lastReport?.summary ?? null
  };
}
