import path from 'node:path';
import * as X from './fsx.mjs';
import { nowIso, sha256, stableStringify } from './util.mjs';
import { recordConflict, isPending, isSkippedFor, getConflict } from './conflicts.mjs';

function loadItems(paths) {
  const doc = X.readJson(path.join(paths.assets, 'commands.json'), null) ?? { version: 1, items: {} };
  doc.items = doc.items ?? {};
  return doc;
}

function saveItems(paths, doc) {
  X.writeJson(path.join(paths.assets, 'commands.json'), doc);
}

/* ------------------------------- commands / prompts ------------------------------- */

export function importCommands(ctx) {
  const doc = loadItems(ctx.paths);
  let dirty = false;
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.commands || adapter.direction === 'push') continue;
    let list = [];
    try {
      list = adapter.readCommands();
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'commands.read', error: String(err.message ?? err) });
      continue;
    }
    for (const { name, content } of list) {
      const hash = sha256(content);
      const item = doc.items[name];
      const hubFile = path.join(ctx.paths.commands, ...`${name}.md`.split('/'));
      if (!item || !X.isFile(hubFile)) {
        if (!ctx.dryRun) X.writeText(hubFile, content);
        doc.items[name] = { hash, sources: [adapter.id], updatedAt: nowIso() };
        dirty = true;
        ctx.state.observed[adapter.id].commands[name] = hash;
        ctx.state.managed[adapter.id].commands[name] = hash;
        ctx.report.imported.commands.push({ name, from: adapter.id, action: 'adopted' });
        continue;
      }
      const hubHash = sha256(X.readText(hubFile));
      if (hash === hubHash) {
        if (!(item.sources ?? []).includes(adapter.id)) {
          item.sources = [...new Set([...(item.sources ?? []), adapter.id])];
          dirty = true;
        }
        ctx.state.observed[adapter.id].commands[name] = hash;
        ctx.state.managed[adapter.id].commands[name] = hash;
        continue;
      }
      const observed = ctx.state.observed[adapter.id].commands[name];
      if (observed !== undefined && hash === observed) continue;
      if (observed !== undefined && observed === hubHash) {
        if (!ctx.dryRun) X.writeText(hubFile, content);
        doc.items[name] = { hash, sources: [...new Set([...(item.sources ?? []), adapter.id])], updatedAt: nowIso() };
        dirty = true;
        ctx.state.observed[adapter.id].commands[name] = hash;
        ctx.state.managed[adapter.id].commands[name] = hash;
        ctx.report.imported.commands.push({ name, from: adapter.id, action: 'updated-hub' });
        continue;
      }
      recordConflict(ctx, {
        kind: 'command',
        name,
        agent: adapter.id,
        hashes: { hub: hubHash, [adapter.id]: hash },
        agents: { [adapter.id]: hash },
        detail: `命令「${name}」在 ${adapter.label} 与总库内容不一致`
      });
    }
  }
  if (dirty && !ctx.dryRun) saveItems(ctx.paths, doc);
  return doc;
}

export function exportCommands(ctx) {
  const doc = loadItems(ctx.paths);
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.commands || adapter.direction === 'pull') continue;
    if (!adapter.writeCommand || typeof adapter.writeCommand !== 'function') continue;
    let existing = new Map();
    try {
      existing = new Map(adapter.readCommands().map((c) => [c.name, sha256(c.content)]));
    } catch {
      /* ignore */
    }
    for (const [name, item] of Object.entries(doc.items)) {
      const hubFile = path.join(ctx.paths.commands, ...`${name}.md`.split('/'));
      if (!X.isFile(hubFile)) continue;
      const content = X.readText(hubFile);
      const hubHash = sha256(content);
      const conflict = getConflict(ctx, 'command', name, adapter.id);
      const existingHash = existing.get(name);
      if (existingHash !== undefined) {
        if (existingHash === hubHash) {
          ctx.state.observed[adapter.id].commands[name] = hubHash;
          ctx.state.managed[adapter.id].commands[name] = hubHash;
          continue;
        }
        if (isPending(ctx, 'command', name, adapter.id)) continue;
        if (isSkippedFor(ctx, 'command', name, adapter.id, existingHash)) {
          ctx.report.skipped.push({ kind: 'command', name, agent: adapter.id, reason: 'conflict-skipped' });
          continue;
        }
        const observed = ctx.state.observed[adapter.id].commands[name];
        const managedHash = ctx.state.managed[adapter.id].commands[name];
        if (observed === existingHash || managedHash === existingHash) {
          adapter.writeCommand(ctx.writers.get(adapter.id), name, content);
          ctx.state.observed[adapter.id].commands[name] = hubHash;
          ctx.state.managed[adapter.id].commands[name] = hubHash;
          ctx.report.exported.commands.push({ name, to: adapter.id, action: 'updated' });
          continue;
        }
        recordConflict(ctx, {
          kind: 'command',
          name,
          agent: adapter.id,
          hashes: { hub: hubHash, [adapter.id]: existingHash },
          agents: { [adapter.id]: existingHash },
          detail: `命令「${name}」在 ${adapter.label} 与总库内容不一致`
        });
        continue;
      }
      if (isPending(ctx, 'command', name, adapter.id)) continue;
      if (conflict && conflict.status === 'skipped') {
        ctx.report.skipped.push({ kind: 'command', name, agent: adapter.id, reason: 'conflict-skipped' });
        continue;
      }
      adapter.writeCommand(ctx.writers.get(adapter.id), name, content);
      ctx.state.observed[adapter.id].commands[name] = hubHash;
      ctx.state.managed[adapter.id].commands[name] = hubHash;
      ctx.report.exported.commands.push({ name, to: adapter.id, action: 'created' });
    }
  }
}

/* ---------------------------------- subagents ---------------------------------- */

function agentHash(agent) {
  return sha256(stableStringify({ description: agent.description ?? '', model: agent.model ?? '', instructions: agent.instructions ?? '' }));
}

export function importAgents(ctx) {
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.agents || adapter.direction === 'push') continue;
    let list = [];
    try {
      list = adapter.readAgents();
    } catch (err) {
      ctx.report.errors.push({ agent: adapter.id, phase: 'agents.read', error: String(err.message ?? err) });
      continue;
    }
    for (const { name, agent } of list) {
      const hash = agentHash(agent);
      const hubFile = path.join(ctx.paths.agents, `${name}.json`);
      const existing = X.readJson(hubFile, null);
      if (!existing) {
        if (!ctx.dryRun) X.writeJson(hubFile, { ...agent, name, sources: [adapter.id], updatedAt: nowIso() });
        ctx.state.observed[adapter.id].agents[name] = hash;
        ctx.state.managed[adapter.id].agents[name] = hash;
        ctx.report.imported.agents.push({ name, from: adapter.id, action: 'adopted' });
        continue;
      }
      const hubHash = agentHash(existing);
      if (hash === hubHash) {
        ctx.state.observed[adapter.id].agents[name] = hash;
        ctx.state.managed[adapter.id].agents[name] = hash;
        continue;
      }
      const observed = ctx.state.observed[adapter.id].agents[name];
      if (observed !== undefined && hash === observed) continue;
      if (observed !== undefined && observed === hubHash) {
        if (!ctx.dryRun) X.writeJson(hubFile, { ...agent, name, sources: [...new Set([...(existing.sources ?? []), adapter.id])], updatedAt: nowIso() });
        ctx.state.observed[adapter.id].agents[name] = hash;
        ctx.state.managed[adapter.id].agents[name] = hash;
        ctx.report.imported.agents.push({ name, from: adapter.id, action: 'updated-hub' });
        continue;
      }
      recordConflict(ctx, {
        kind: 'agent',
        name,
        agent: adapter.id,
        hashes: { hub: hubHash, [adapter.id]: hash },
        agents: { [adapter.id]: hash },
        detail: `子代理「${name}」在 ${adapter.label} 与总库内容不一致`
      });
    }
  }
}

export function exportAgents(ctx) {
  const names = X.isDir(ctx.paths.agents) ? X.listFiles(ctx.paths.agents, (f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')) : [];
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.agents || adapter.direction === 'pull') continue;
    let existing = new Map();
    try {
      existing = new Map(adapter.readAgents().map((a) => [a.name, agentHash(a.agent)]));
    } catch {
      /* ignore */
    }
    for (const name of names) {
      const hub = X.readJson(path.join(ctx.paths.agents, `${name}.json`), null);
      if (!hub) continue;
      const hubHash = agentHash(hub);
      const existingHash = existing.get(name);
      const conflict = getConflict(ctx, 'agent', name, adapter.id);
      if (existingHash !== undefined) {
        if (existingHash === hubHash) {
          ctx.state.observed[adapter.id].agents[name] = hubHash;
          ctx.state.managed[adapter.id].agents[name] = hubHash;
          continue;
        }
        if (isPending(ctx, 'agent', name, adapter.id)) continue;
        if (isSkippedFor(ctx, 'agent', name, adapter.id, existingHash)) {
          ctx.report.skipped.push({ kind: 'agent', name, agent: adapter.id, reason: 'conflict-skipped' });
          continue;
        }
        const observed = ctx.state.observed[adapter.id].agents[name];
        const managedHash = ctx.state.managed[adapter.id].agents[name];
        if (observed === existingHash || managedHash === existingHash) {
          adapter.writeAgent(ctx.writers.get(adapter.id), name, hub);
          ctx.state.observed[adapter.id].agents[name] = hubHash;
          ctx.state.managed[adapter.id].agents[name] = hubHash;
          ctx.report.exported.agents.push({ name, to: adapter.id, action: 'updated' });
          continue;
        }
        recordConflict(ctx, {
          kind: 'agent',
          name,
          agent: adapter.id,
          hashes: { hub: hubHash, [adapter.id]: existingHash },
          agents: { [adapter.id]: existingHash },
          detail: `子代理「${name}」在 ${adapter.label} 与总库内容不一致`
        });
        continue;
      }
      if (isPending(ctx, 'agent', name, adapter.id)) continue;
      if (conflict && conflict.status === 'skipped') {
        ctx.report.skipped.push({ kind: 'agent', name, agent: adapter.id, reason: 'conflict-skipped' });
        continue;
      }
      adapter.writeAgent(ctx.writers.get(adapter.id), name, hub);
      ctx.state.observed[adapter.id].agents[name] = hubHash;
      ctx.state.managed[adapter.id].agents[name] = hubHash;
      ctx.report.exported.agents.push({ name, to: adapter.id, action: 'created' });
    }
  }
}

/* ------------------------------------ hooks ------------------------------------ */

/** Hooks have agent-specific semantics: snapshot them into the hub for backup, never auto-apply. */
export function snapshotHooks(ctx) {
  for (const adapter of ctx.adapters) {
    if (!adapter.capabilities.hooks) continue;
    for (const file of adapter.hooksFiles()) {
      const rel = `${adapter.id}__${path.basename(file)}`;
      const dst = path.join(ctx.paths.hooks, rel);
      if (!ctx.dryRun) {
        X.ensureDir(ctx.paths.hooks);
        X.writeText(dst, X.readText(file));
      }
      ctx.report.hooks.push({ agent: adapter.id, source: file, snapshot: dst, note: '仅备份，不跨端自动应用' });
    }
  }
}
