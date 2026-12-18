import fs from 'node:fs';
import path from 'node:path';
import * as X from './fsx.mjs';
import { hubPaths, homeDir } from './config.mjs';
import { nowIso } from './util.mjs';

export const MEM_START = '<!-- agentmesh:memory:start -->';
export const MEM_END = '<!-- agentmesh:memory:end -->';

export function loadState() {
  const p = hubPaths().state;
  const st = X.readConfigJson(p, null) ?? {};
  st.version = 1;
  st.lastSyncAt = st.lastSyncAt ?? null;
  st.managed = st.managed ?? {};
  st.observed = st.observed ?? {};
  st.hub = st.hub ?? { skills: {}, mcp: {}, records: {} };
  st.hub.skills = st.hub.skills ?? {};
  st.hub.mcp = st.hub.mcp ?? {};
  st.hub.records = st.hub.records ?? {};
  return st;
}

export function saveState(state) {
  X.writeJson(hubPaths().state, state);
  return state;
}

export function loadConflicts() {
  const p = hubPaths().conflicts;
  const doc = X.readConfigJson(p, null) ?? { version: 1, conflicts: {} };
  doc.version = 1;
  doc.conflicts = doc.conflicts ?? {};
  return doc;
}

export function saveConflicts(doc) {
  X.writeJson(hubPaths().conflicts, doc);
  return doc;
}

export function appendOperation(entry) {
  const p = hubPaths().operations;
  X.ensureDir(path.dirname(p));
  fs.appendFileSync(p, JSON.stringify({ at: nowIso(), ...entry }) + '\n', 'utf8');
}

export function stateFor(state, agentId) {
  state.managed[agentId] = state.managed[agentId] ?? {};
  const m = state.managed[agentId];
  m.skills = m.skills ?? {};
  m.mcp = m.mcp ?? {};
  m.files = m.files ?? {};
  m.commands = m.commands ?? {};
  m.agents = m.agents ?? {};
  if (m.memoryBlock === undefined) m.memoryBlock = null;
  state.observed[agentId] = state.observed[agentId] ?? {};
  const o = state.observed[agentId];
  o.skills = o.skills ?? {};
  o.mcp = o.mcp ?? {};
  o.memory = o.memory ?? {};
  o.commands = o.commands ?? {};
  o.agents = o.agents ?? {};
  return m;
}

/**
 * Performs managed writes into agent directories: backs up the existing file first,
 * writes atomically, and records what changed in the report.
 */
export class Writer {
  constructor({ agentId, syncTs, report, backup = true, dryRun = false }) {
    this.agentId = agentId;
    this.syncTs = syncTs;
    this.report = report;
    this.backupEnabled = backup;
    this.dryRun = dryRun;
    this.paths = hubPaths();
    this.report.changeCount = this.report.changeCount ?? 0;
  }

  recordChange(entry) {
    this.report.changeCount += 1;
    // Keep the detailed log bounded; large first syncs touch thousands of files.
    if (this.report.changes.length < 300) this.report.changes.push(entry);
  }

  backupPathFor(absPath) {
    let rel = path.relative(homeDir(), absPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) rel = absPath.replace(/[:\\/]+/g, '_');
    return path.join(this.paths.backups, this.syncTs, this.agentId, ...rel.split(/[\\/]/));
  }

  backupFile(absPath) {
    if (!this.backupEnabled || !X.isFile(absPath)) return null;
    const dst = this.backupPathFor(absPath);
    if (!X.isFile(dst)) {
      X.ensureDir(path.dirname(dst));
      fs.copyFileSync(absPath, dst, fs.constants.COPYFILE_EXCL);
      if (process.platform !== 'win32') fs.chmodSync(dst, 0o600);
    }
    return dst;
  }

  // The same operations drive preview and execution. Recheck before applying a
  // deferred write so an editor change made during planning is never overwritten.
  plan(absPath, content, mode) {
    const before = X.isFile(absPath) ? X.sha256File(absPath) : null;
    const after = content === null ? null : X.sha256(content);
    if (before === after) return { changed: false, backup: null };
    const entry = {
      agent: this.agentId, path: absPath, before, after, backup: null,
      action: before === null ? 'create' : after === null ? 'delete' : 'update'
    };
    this.recordChange(entry);
    if (this.dryRun) {
      entry.dryRun = true;
      return { changed: true, backup: null, dryRun: true };
    }
    const apply = () => {
      const current = X.isFile(absPath) ? X.sha256File(absPath) : null;
      if (current !== before) throw new Error('Changed during sync: ' + absPath);
      if (before !== null) entry.backup = this.backupFile(absPath);
      if (content === null) X.removeFile(absPath);
      else X.writeText(absPath, content, mode);
    };
    if (this.queue) this.queue.push(apply);
    else apply();
    return { changed: true, backup: entry.backup };
  }

  writeText(absPath, content) {
    return this.plan(absPath, content);
  }

  writeJson(absPath, obj) {
    return this.writeText(absPath, JSON.stringify(obj, null, 2) + '\n');
  }

  writeBuffer(absPath, buffer, mode) {
    return this.plan(absPath, buffer, mode);
  }

  /** Mirror a directory tree into absDir using managed writes (backs up changed files, removes stale ones). */
  mirrorDir(absDir, srcDir) {
    const srcFiles = X.listFiles(srcDir);
    const srcSet = new Set(srcFiles);
    for (const rel of srcFiles) {
      const from = path.join(srcDir, ...rel.split('/'));
      const to = path.join(absDir, ...rel.split('/'));
      this.writeBuffer(to, fs.readFileSync(from), fs.statSync(from).mode);
    }
    if (X.isDir(absDir)) {
      for (const rel of X.listFiles(absDir)) {
        if (!srcSet.has(rel)) this.removeFile(path.join(absDir, ...rel.split('/')));
      }
    }
  }

  removeFile(absPath) {
    return this.plan(absPath, null);
  }
}


/**
 * Insert or replace a marker-delimited block in a markdown file.
 * placement: 'after-first-heading' (default) or 'end'.
 * Throws when markers are duplicated or out of order (never silently rewrites).
 */
export function upsertManagedBlock(text, block, { start = MEM_START, end = MEM_END, placement = 'after-first-heading' } = {}) {
  const src = String(text ?? '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = block.replace(/\r?\n/g, eol);
  const si = src.indexOf(start);
  const ei = src.indexOf(end);
  if ((si !== -1 || ei !== -1) && (si < 0 || ei < si || src.indexOf(start, si + start.length) !== -1 || src.indexOf(end, ei + end.length) !== -1)) {
    throw new Error('agentmesh 标记损坏或重复，拒绝改写');
  }
  if (si !== -1 && ei > si) {
    const next = src.slice(0, si) + normalizedBlock + src.slice(ei + end.length);
    return { text: next, action: next === src ? 'unchanged' : 'updated' };
  }
  if (!src.trim()) return { text: normalizedBlock + eol, action: 'created' };
  let next;
  if (placement === 'end') {
    next = src.replace(/\s*$/, '') + eol + eol + normalizedBlock + eol;
  } else {
    const nl = src.indexOf('\n');
    if (nl === -1) {
      next = src + eol + eol + normalizedBlock + eol;
    } else {
      next = src.slice(0, nl + 1) + eol + normalizedBlock + eol + src.slice(nl + 1);
    }
  }
  return { text: next, action: 'inserted' };
}

export function removeManagedBlock(text, { start = MEM_START, end = MEM_END } = {}) {
  const src = String(text ?? '');
  const si = src.indexOf(start);
  const ei = src.indexOf(end);
  if (si === -1 || ei < si) return { text: src, action: 'none' };
  const next = (src.slice(0, si) + src.slice(ei + end.length)).replace(/\n{3,}/g, '\n\n');
  return { text: next, action: 'removed' };
}

export function hasManagedBlock(text, { start = MEM_START, end = MEM_END } = {}) {
  const s = String(text ?? '');
  return s.includes(start) && s.includes(end);
}
