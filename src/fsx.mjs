import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function readText(p) {
  return fs.readFileSync(p, 'utf8');
}

export function readJson(p, fallback = null) {
  try {
    return JSON.parse(readText(p));
  } catch {
    return fallback;
  }
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

export function writeText(p, text) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.agentmesh-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, p);
}

export function writeJson(p, obj) {
  writeText(p, JSON.stringify(obj, null, 2) + '\n');
}

/** Directory names, following symlinks/junctions (DSH uses junctions for skills). */
export function listDirs(dir) {
  if (!isDir(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    try {
      if (fs.statSync(path.join(dir, entry.name)).isDirectory()) out.push(entry.name);
    } catch {
      /* broken link */
    }
  }
  return out.sort();
}

/**
 * Single-pass recursive file walk. Returns [{ rel, abs, size, mtimeMs }] sorted by rel (POSIX separators).
 * One stat per file, none for directories; realpath is only resolved when traversing a symlink/junction.
 */
export function walkFiles(dir, pred = () => true) {
  const out = [];
  if (!isDir(dir)) return out;
  const seen = new Set();
  const walk = (d, relBase, depth, viaLink) => {
    if (depth > 12) return;
    if (viaLink) {
      let real;
      try {
        real = fs.realpathSync(d);
      } catch {
        return;
      }
      if (seen.has(real)) return;
      seen.add(real);
    }
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const link = entry.isSymbolicLink();
      let isDirEntry = entry.isDirectory();
      let isFileEntry = entry.isFile();
      if (link || (!isDirEntry && !isFileEntry)) {
        // Symlink / junction / unknown dirent: resolve via stat once.
        try {
          const st = fs.statSync(full);
          isDirEntry = st.isDirectory();
          isFileEntry = st.isFile();
          if (isFileEntry) {
            if (pred(rel)) out.push({ rel, abs: full, size: st.size, mtimeMs: st.mtimeMs });
            continue;
          }
        } catch {
          continue;
        }
      }
      if (isDirEntry) {
        walk(full, rel, depth + 1, viaLink || link);
      } else if (isFileEntry) {
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (pred(rel)) out.push({ rel, abs: full, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(dir, '', 0, false);
  return out;
}

/** Recursive file listing relative to dir (POSIX separators). Follows directory symlinks with a depth cap. */
export function listFiles(dir, pred = () => true) {
  return walkFiles(dir, pred).map((f) => f.rel);
}

export function copyDir(src, dst, opts = {}) {
  if (!isDir(src)) return;
  const { skip = () => false } = opts;
  const files = walkFiles(src, (r) => !skip(r));
  if (!files.length) {
    ensureDir(dst);
    return;
  }
  ensureDir(dst);
  let lastDir = null;
  for (const f of files) {
    const to = path.join(dst, ...f.rel.split('/'));
    const dir = path.dirname(to);
    if (dir !== lastDir) {
      ensureDir(dir);
      lastDir = dir;
    }
    fs.copyFileSync(f.abs, to);
  }
}

/**
 * Make dst mirror src without ever recursively deleting a directory:
 * copy/overwrite files (skipping identical size+mtime), then delete stale files one by one.
 * This keeps updates safe under bulk-delete guards and preserves mtimes of unchanged files.
 */
export function syncDir(src, dst, opts = {}) {
  if (!isDir(src)) return;
  const { skip = () => false } = opts;
  const srcFiles = walkFiles(src, (r) => !skip(r));
  const srcSet = new Set(srcFiles.map((f) => f.rel));
  ensureDir(dst);
  let lastDir = null;
  for (const f of srcFiles) {
    const to = path.join(dst, ...f.rel.split('/'));
    const dir = path.dirname(to);
    if (dir !== lastDir) {
      ensureDir(dir);
      lastDir = dir;
    }
    let same = false;
    try {
      const st = fs.statSync(to);
      same = st.isFile() && st.size === f.size && Math.trunc(st.mtimeMs) === Math.trunc(f.mtimeMs);
    } catch {
      same = false;
    }
    if (!same) {
      fs.copyFileSync(f.abs, to);
      try {
        const t = new Date(f.mtimeMs);
        fs.utimesSync(to, t, t);
      } catch {
        /* best effort: mtime preservation only speeds up later syncs */
      }
    }
  }
  if (isDir(dst)) {
    for (const f of walkFiles(dst)) {
      if (!srcSet.has(f.rel)) {
        try {
          fs.rmSync(f.abs, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(p) {
  return sha256(fs.readFileSync(p));
}

export function dirSize(dir) {
  let total = 0;
  for (const f of walkFiles(dir)) total += f.size;
  return total;
}

/** Signature of a file list (rel + size + mtime). */
export function signatureOf(files) {
  return `${files.length}:${sha256(files.map((f) => `${f.rel}:${f.size}:${Math.trunc(f.mtimeMs)}`).join('|'))}`;
}

/** Fast structural signature of a directory tree (no file content read). */
export function treeSignature(dir) {
  if (!isDir(dir)) return null;
  return signatureOf(walkFiles(dir));
}
