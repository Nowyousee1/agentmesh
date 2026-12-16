import crypto from 'node:crypto';

export function oneLine(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

export function truncate(s, max) {
  const flat = oneLine(s);
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function nowIso() {
  return new Date().toISOString();
}

/** Deterministic JSON stringify (sorted object keys) for hashing. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

export function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

/** Split YAML-ish frontmatter from markdown. Returns { data, body }. */
export function parseFrontmatter(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (!m) return { data: {}, body: src };
  const data = {};
  let lastKey = null;
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (value === '|' || value === '>') {
      data[key] = '';
      lastKey = key;
      continue;
    }
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const q = value[0];
      value = value.slice(1, -1);
      if (q === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    }
    data[key] = value;
    lastKey = key;
  }
  void lastKey;
  return { data, body: src.slice(m[0].length) };
}

/** Split a markdown document into H2 sections. */
export function splitSections(text) {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim()
    .split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      if (current) sections.push(current);
      current = { title: h2[1].trim(), lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) sections.push(current);
  return sections
    .map((s) => ({ title: s.title, body: s.lines.join('\n').trim() }))
    .filter((s) => s.body.length > 0);
}

/** Remove generated blocks (agentmesh + agentloom) from markdown before importing. */
const GENERATED_RES = [
  /<!--\s*agentmesh:memory:start\s*-->[\s\S]*?<!--\s*agentmesh:memory:end\s*-->/g,
  /<!--\s*agentloom:shared:start\s*-->[\s\S]*?<!--\s*agentloom:shared:end\s*-->/g
];

export function stripGeneratedBlocks(text) {
  let out = String(text ?? '');
  for (const re of GENERATED_RES) out = out.replace(re, '');
  return out;
}

/** Record ids: readable ASCII slug when possible, hash suffix for CJK etc. */
export function recordId(title) {
  const norm = oneLine(title).toLowerCase();
  const ascii = norm.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
  const h = sha1(norm).slice(0, 10);
  return ascii ? `${ascii}-${h}` : h;
}

export function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
