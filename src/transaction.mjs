import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as X from './fsx.mjs';
import { hubPaths, isInitialized, loadHub, defaultHubConfig } from './config.mjs';
import { activeAdapters } from './registry.mjs';

// CLI and MCP handlers are synchronous. Nested resolve -> sync shares the same lock and undo log.
let locked = false;
let active;
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

export function withLock(fn) {
  if (locked) return fn();
  const root = hubPaths().root;
  X.ensureDir(root);
  const lock = path.join(root, '.writer.lock');
  const ticket = path.join(root, '.ticket-' + randomUUID());
  const until = Date.now() + 30000;
  fs.mkdirSync(ticket);
  const token = process.pid + '-' + randomUUID();
  fs.writeFileSync(path.join(ticket, token), '', { flag: 'wx' });
  try {
    while (true) {
      // A non-empty directory cannot be replaced by another contender's rename.
      try {
        fs.renameSync(ticket, lock);
        break;
      } catch (e) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      }
      let entry;
      try {
        [entry] = fs.readdirSync(lock);
      } catch (e) {
        if (e.code === 'ENOENT' && Date.now() < until) continue;
        throw e;
      }
      const owner = Number(entry?.split('-')[0]);
      if (entry && Number.isSafeInteger(owner) && owner > 0 && !alive(owner)) {
        // Unique owner filename prevents removing a newer writer's ticket.
        try {
          fs.unlinkSync(path.join(lock, entry));
        } catch (e) {
          // Windows can report a sharing violation while another contender
          // deletes the stale ticket. Re-read ownership before retrying.
          if (['EPERM', 'EACCES', 'EBUSY'].includes(e.code) && Date.now() < until) {
            pause();
            continue;
          }
          if (e.code !== 'ENOENT') throw e;
        }
      }
      if (!entry || !fs.existsSync(path.join(lock, entry))) {
        try {
          fs.rmdirSync(lock);
        } catch (e) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM'].includes(e.code)) throw e;
        }
      }
      if (Date.now() >= until) throw new Error('AgentMesh writer busy (pid ' + owner + ')');
      pause();
    }
    locked = true;
    try {
      return fn();
    } finally {
      locked = false;
      fs.unlinkSync(path.join(lock, token));
      try {
        fs.rmdirSync(lock);
      } catch (e) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM'].includes(e.code)) throw e;
      }
    }
  } finally {
    if (fs.existsSync(ticket)) {
      fs.unlinkSync(path.join(ticket, token));
      fs.rmdirSync(ticket);
    }
  }
}

const historyDir = () => path.join(hubPaths().root, 'history');
const blob = (hash) => path.join(historyDir(), 'objects', hash);
const digest = (file) => {
  try {
    return X.sha256File(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

function historyNames() {
  const dir = historyDir();
  if (!X.isDir(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => /^\d+-[\da-f-]+\.json$/.test(n))
    .sort()
    .reverse();
}

export function history() {
  return historyNames().map((name) => {
    const { files, ...row } = X.readConfigJson(path.join(historyDir(), name));
    return { ...row, count: files.length };
  });
}

export function diff(id) {
  const names = historyNames();
  const name = id ? names.find((n) => n === id + '.json') : names[0];
  if (!name) throw new Error('No matching history entry');
  return X.readConfigJson(path.join(historyDir(), name));
}

export function transaction(op, fn) {
  if (active) return fn(active);
  return withLock(() => {
    const id = Date.now() + '-' + randomUUID();
    const keep = !isInitialized() || loadHub().policy.backup !== false;
    const changes = new Map();
    const undo = new Map();
    const capture = (file, next) => {
      file = path.resolve(file);
      const after = next === null ? null : X.sha256(next);
      const old = changes.get(file);
      if (old) {
        if (digest(file) !== old.after) throw new Error('Concurrent edit: ' + file);
        old.after = after;
        return;
      }
      const before = digest(file);
      if (before === after) return;
      const mode = before === null ? undefined : fs.statSync(file).mode;
      if (before !== null) {
        if (keep) {
          const obj = blob(before);
          X.ensureDir(path.dirname(obj));
          if (!X.isFile(obj)) {
            fs.copyFileSync(file, obj, fs.constants.COPYFILE_EXCL);
            if (process.platform !== 'win32') fs.chmodSync(obj, 0o600);
          }
          if (digest(obj) !== before) throw new Error('Backup mismatch: ' + file);
        } else undo.set(file, fs.readFileSync(file));
      }
      changes.set(file, {
        file,
        before,
        after,
        mode,
        destination: path.join(fs.realpathSync(path.dirname(file)), path.basename(file))
      });
    };
    active = id;
    X.observeWrites(capture);
    try {
      const result = fn(id);
      X.observeWrites(null);
      const files = [...changes.values()].filter((c) => c.before !== c.after);
      for (const c of files) {
        c.action = c.before === null ? 'create' : c.after === null ? 'delete' : 'update';
        if (digest(c.file) !== c.after) throw new Error('Verification failed: ' + c.file);
      }
      if (files.length)
        X.writeJson(path.join(historyDir(), id + '.json'), {
          id,
          op,
          at: new Date().toISOString(),
          recoverable: keep,
          files
        });
      return result;
    } catch (err) {
      X.observeWrites(null);
      const failed = [];
      for (const c of [...changes.values()].reverse()) {
        try {
          const current = digest(c.file);
          if (current === c.before) continue;
          if (current !== c.after) throw new Error('Concurrent edit');
          if (c.before === null) X.removeFile(c.file);
          else X.writeText(c.file, undo.get(c.file) ?? fs.readFileSync(blob(c.before)), c.mode);
          if (digest(c.file) !== c.before) throw new Error('Restore mismatch');
        } catch {
          failed.push(c.file);
        }
      }
      if (failed.length) throw new Error(err.message + '; restore requires review: ' + failed.join(', '));
      throw err;
    } finally {
      active = null;
      X.observeWrites(null);
    }
  });
}

export function rollback(id) {
  if (!id) throw new Error('Usage: agentmesh rollback <id>');
  return transaction('rollback ' + id, (newId) => {
    const row = diff(id);
    if (!row.recoverable) throw new Error('Backups disabled for ' + id);
    const cfg = isInitialized() ? loadHub() : defaultHubConfig();
    const agents = activeAdapters(cfg).filter((a) => a.direction !== 'pull');
    const roots = [hubPaths().root, ...agents.map((a) => a.home)];
    // A junction may have been redirected after sync. Check the closest existing
    // directory for both restorations and removals before writing through it.
    const realPath = (file) => {
      let parent = path.dirname(file);
      while (!X.isDir(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
      return path.resolve(fs.realpathSync(parent), path.relative(parent, file));
    };
    const inside = (dir, file) => {
      const rel = path.relative(dir, file);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    for (const c of row.files) {
      if (
        !path.isAbsolute(c.file) ||
        inside(historyDir(), c.file) ||
        realPath(c.file) !== c.destination ||
        !(roots.some((r) => inside(r, c.file)) || agents.some((a) => a.claudeJsonPath === c.file))
      )
        throw new Error('Target outside current writable roots: ' + c.file);
      if (digest(c.file) !== c.after) throw new Error('Changed since sync: ' + c.file);
      if (c.before !== null && (!/^[a-f0-9]{64}$/.test(c.before) || digest(blob(c.before)) !== c.before))
        throw new Error('Invalid backup: ' + c.file);
    }
    for (const c of row.files.slice().reverse()) {
      if (digest(c.file) !== c.after) throw new Error('Changed during rollback: ' + c.file);
      if (c.before === null) X.removeFile(c.file);
      else X.writeText(c.file, fs.readFileSync(blob(c.before)), c.mode);
    }
    return { rolledBack: id, id: newId, files: row.files.length };
  });
}
