import { sha256, stableStringify, nowIso } from './util.mjs';

/**
 * Conflicts are tracked per (kind, name, agent): the same skill or MCP server can conflict
 * in several agents at once, and each agent's copy needs its own pending/skipped/adapted state.
 */
export function conflictId(kind, name, agentId) {
  return agentId ? `${kind}:${name}@${agentId}` : `${kind}:${name}`;
}

/**
 * Record a conflict. A resolution only applies to the exact content fingerprint it was made for;
 * if the content changes, the conflict reopens as pending.
 */
export function recordConflict(ctx, { kind, name, agent, hashes, detail, agents = {} }) {
  const agentId = agent ?? Object.keys(agents)[0] ?? null;
  const id = conflictId(kind, name, agentId);
  const agentHashes = Object.keys(agents).length || !agentId ? agents : { [agentId]: hashes?.[agentId] };
  // Fingerprint binds the decision to the agent's own content version only: if the hub moves on
  // (e.g. another agent's copy was adapted) an existing skip/adapt for this unchanged copy still holds.
  const fingerprint = sha256(stableStringify({ agent: agentId, agents: agentHashes }));
  const prev = ctx.conflictsDoc.conflicts[id];
  if (prev && prev.fingerprint === fingerprint && prev.status !== 'converged') {
    // Refresh pending source versions as the hub may have advanced since discovery.
    // Explicit skip/adapt decisions remain bound to the unchanged incoming copy.
    if (prev.status === 'pending') {
      prev.hashes = hashes;
      prev.detail = detail;
    }
    return prev;
  }
  const entry = {
    id,
    kind,
    name,
    agent: agentId,
    detail,
    hashes,
    agents: agentHashes,
    fingerprint,
    status: 'pending',
    createdAt: nowIso(),
    resolvedAt: null
  };
  ctx.conflictsDoc.conflicts[id] = entry;
  if (!ctx.report.conflicts.some((c) => c.id === id)) {
    ctx.report.conflicts.push({ id, kind, name, agent: agentId, detail });
  }
  return entry;
}

/** Close historical conflicts only after the two current copies compare equal. */
export function reconcileConflict(ctx, kind, name, agentId, hash) {
  const entry = getConflict(ctx, kind, name, agentId);
  if (!entry || entry.status === 'converged') return;
  entry.status = 'converged';
  entry.hashes = { hub: hash, [agentId]: hash };
  entry.agents = { [agentId]: hash };
  entry.resolvedAt = nowIso();
}

export function getConflict(ctx, kind, name, agentId) {
  const doc = ctx.conflictsDoc.conflicts;
  if (agentId) {
    const direct = doc[conflictId(kind, name, agentId)];
    if (direct) return direct;
    // Backward compatibility with pre-0.1 per-name entries.
    const legacy = doc[conflictId(kind, name)];
    if (legacy && legacy.agents?.[agentId] !== undefined) return legacy;
    return null;
  }
  return doc[conflictId(kind, name)] ?? null;
}

export function isPending(ctx, kind, name, agentId) {
  const c = getConflict(ctx, kind, name, agentId);
  return Boolean(c && c.status === 'pending');
}

/** True when this agent's specific copy was explicitly skipped by the user. */
export function isSkippedFor(ctx, kind, name, agentId, currentHash) {
  const c = getConflict(ctx, kind, name, agentId);
  if (!c || c.status !== 'skipped') return false;
  const recorded = c.agents?.[agentId];
  if (recorded === undefined) return c.agent === agentId;
  if (currentHash === undefined) return true;
  return recorded === currentHash;
}

/** Find a conflict by its id, accepting a legacy `<kind>:<name>` id when it maps to a single entry. */
export function findConflictById(doc, id) {
  if (doc.conflicts?.[id]) return doc.conflicts[id];
  const matches = Object.values(doc.conflicts ?? {}).filter((c) => `${c.kind}:${c.name}` === id);
  return matches.length === 1 ? matches[0] : null;
}
