/**
 * Secret handling: agentmesh never copies secret values between agents.
 * Canonical definitions store a reference such as "${env:EASYEDA_TOKEN}";
 * when rendering to an agent, the target's own existing secret value is kept,
 * otherwise a placeholder is written and reported as missing.
 */

const STRONG_SECRET_KEY_RE = /(token|secret|password|passwd|passphrase|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key)|(^|[_-])(key|pass|pwd)($|[_-])/i;

export function isSecretKey(key) {
  return STRONG_SECRET_KEY_RE.test(String(key ?? ''));
}

export function isSecretValue(value) {
  const v = String(value ?? '').trim();
  if (!v) return false;
  if (/^(sk-|ghp_|gho_|ghu_|github_pat_|xox[baprs]-|glpat-|AKIA[0-9A-Z]{16})/.test(v)) return true;
  if (/^(Bearer|Basic|Token)\s+\S{8,}$/i.test(v)) return true;
  if (v.length >= 32 && !/\s/.test(v) && /^[A-Za-z0-9_\-./+=]+$/.test(v)) return true;
  return false;
}

export function envVarName(serverName, key) {
  return `${serverName}_${key}`
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'AGENTMESH_SECRET';
}

export function isPlaceholder(value) {
  const v = String(value ?? '').trim();
  if (!v) return true;
  return /^\$\{[^}]+\}$/.test(v) || /\$\{env:[^}]+\}/.test(v);
}

function splitHeaderPrefix(value) {
  const m = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(String(value ?? '').trim());
  if (m) return { prefix: m[1] + ' ', rest: m[2] };
  return { prefix: '', rest: String(value ?? '').trim() };
}

const SECRET_PREFIX_RE = /^(sk-|ghp_|gho_|ghu_|github_pat_|xox[baprs]-|glpat-|AKIA[0-9A-Z]{16})/;
const LAUNCHER_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh|bash|ps1|bat|cmd|rb|pl|php|jar|exe|bin|wasm|json|toml|ya?ml|lua)$/i;

/** Long descriptive directory or file names (kebab/snake/dotted words) are paths, not credentials. */
function pathComponentLooksSecret(part) {
  if (!isSecretValue(part)) return false;
  if (SECRET_PREFIX_RE.test(part)) return true;
  if (/^[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)+$/.test(part)) return false;
  return true;
}

/** A launcher argument can legitimately exceed the generic token length. */
function isLocalPathArg(arg) {
  if (!arg || /[=?#\s]/.test(arg) || arg.startsWith('-')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(arg)) return false;
  const parts = arg.split('/');
  if (parts.length < 2) return false;
  const signal =
    /^(?:\.{0,2}|~)\/[^/]/.test(arg) ||
    /(?:^|\/)(?:node_modules|\.bin)\//.test(arg) ||
    /^@[^/]+\/[^/]+/.test(arg) ||
    LAUNCHER_EXT_RE.test(parts[parts.length - 1]);
  return signal && !parts.some((part) => part && pathComponentLooksSecret(part));
}

/** Reject credentials in fields for which no portable secret reference can be generated.
 * Errors deliberately contain field locations only, never the rejected value. */
export function assertPortableServer(raw) {
  const fail = (field) => { throw new Error(`MCP sensitive value blocked at ${field}`); };
  const reference = (value) => /^\$\{[^}]+\}$/.test(String(value ?? '').trim());
  const checkUrl = (value, field) => {
    const text = String(value ?? '');
    if (!text || reference(text)) return;
    try {
      const url = new URL(text);
      if (url.username || url.password) fail(field);
      for (const [key, val] of url.searchParams) {
        if ((isSecretKey(key) && val && !reference(val)) || (!reference(val) && isSecretValue(val))) fail(field);
      }
      for (const [key, val] of new URLSearchParams(url.hash.slice(1))) {
        if (isSecretKey(key) && val && !reference(val)) fail(field);
      }
      if (isSecretValue(url.hash.slice(1)) || url.pathname.split('/').some(isSecretValue)) fail(field);
    } catch (err) {
      if (err.message.startsWith('MCP sensitive')) throw err;
    }
  };
  const args = Array.isArray(raw?.args) ? raw.args.map(String) : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (reference(arg)) continue;
    const assignment = /^(?:--?)?([^=:\s]+)[=:](.*)$/.exec(arg);
    if (assignment && isSecretKey(assignment[1]) && assignment[2]) {
      if (reference(assignment[2])) continue;
      fail(`args[${i}]`);
    }
    if (i > 0 && /^--?/.test(args[i - 1]) && isSecretKey(args[i - 1].replace(/^--?/, '')) && !/^--?/.test(arg)) fail(`args[${i}]`);
    // A long local script path is common in stdio launchers. Still inspect its components.
    const sensitive = isLocalPathArg(arg) ? false : isSecretValue(arg);
    if (sensitive || /\b(?:Bearer|Basic|Token)\s+\S+/i.test(arg) || /(?:api[_-]?key|token|password|secret)\s*[=:]\s*[^\s"']+/i.test(arg)) fail(`args[${i}]`);
    checkUrl(arg, `args[${i}]`);
  }
  checkUrl(raw?.url, 'url');
  for (const key of ['command', 'cwd']) {
    const value = String(raw?.[key] ?? '');
    if (/(?:--?api[_-]?key|--?token|--?password|--?secret)(?:=|\s+)\S+/i.test(value)) fail(key);
    checkUrl(value, key);
  }
}

/** Strip secrets out of a raw MCP server read from an agent. */
export function sanitizeServer(serverName, raw) {
  assertPortableServer(raw);
  const canonical = {
    name: serverName,
    transport: raw.transport ?? (raw.url ? 'http' : 'stdio'),
    command: raw.command ?? null,
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    env: {},
    cwd: raw.cwd ?? null,
    url: raw.url ?? null,
    headers: {},
    secretKeys: { env: [], headers: [] },
    headerPrefixes: {}
  };
  if (raw.enabled !== undefined) canonical.enabled = raw.enabled !== false;
  if (canonical.transport === 'stdio') canonical.url = null;

  for (const [k, v] of Object.entries(raw.env ?? {})) {
    if (isSecretKey(k) || isSecretValue(v)) {
      canonical.env[k] = `\${env:${envVarName(serverName, k)}}`;
      canonical.secretKeys.env.push(k);
    } else {
      canonical.env[k] = String(v);
    }
  }
  for (const [k, v] of Object.entries(raw.headers ?? {})) {
    if (isSecretKey(k) || isSecretValue(v)) {
      const { prefix } = splitHeaderPrefix(v);
      canonical.headers[k] = `\${env:${envVarName(serverName, k)}}`;
      canonical.secretKeys.headers.push(k);
      if (prefix) canonical.headerPrefixes[k] = prefix;
    } else {
      canonical.headers[k] = String(v);
    }
  }
  if (raw.envHttpHeaders && Object.keys(raw.envHttpHeaders).length) {
    canonical.envHttpHeaders = { ...raw.envHttpHeaders };
  }
  if (raw.startupTimeoutSec !== undefined) canonical.startupTimeoutSec = raw.startupTimeoutSec;
  if (raw.toolTimeoutSec !== undefined) canonical.toolTimeoutSec = raw.toolTimeoutSec;
  return canonical;
}

/** Comparable hash payload: everything except bookkeeping fields and per-format tuning knobs. */
export function canonicalComparable(canonical) {
  // Timeouts only exist in some agent formats (e.g. Codex startup_timeout_sec). Excluding them
  // from identity keeps an agent that cannot store them from looking "diverged" on every sync.
  // Enable switches are local preferences, rather than shared transport identity.
  const { sources, updatedAt, startupTimeoutSec, toolTimeoutSec, enabled, ...rest } = canonical;
  return rest;
}

/**
 * Render a canonical server for a target agent, preserving the target's own secret values.
 * Returns { server, missingSecrets: [{key, where}] } where server uses the adapter's raw shape.
 */
export function renderForTarget(canonical, existingRaw) {
  assertPortableServer(canonical);
  const missingSecrets = [];
  const existingEnv = existingRaw?.env ?? {};
  const existingHeaders = existingRaw?.headers ?? {};
  const env = {};
  for (const [k, v] of Object.entries(canonical.env ?? {})) {
    if (canonical.secretKeys?.env?.includes(k)) {
      const cur = existingEnv[k];
      if (cur !== undefined && !isPlaceholder(cur)) env[k] = String(cur);
      else {
        env[k] = v; // "${env:NAME}" placeholder
        missingSecrets.push({ key: k, where: 'env' });
      }
    } else {
      env[k] = v;
    }
  }
  const headers = {};
  for (const [k, v] of Object.entries(canonical.headers ?? {})) {
    if (canonical.secretKeys?.headers?.includes(k)) {
      const cur = existingHeaders[k];
      if (cur !== undefined && !isPlaceholder(cur)) headers[k] = String(cur);
      else {
        const prefix = canonical.headerPrefixes?.[k] ?? '';
        headers[k] = `${prefix}${v}`;
        missingSecrets.push({ key: k, where: 'headers' });
      }
    } else {
      headers[k] = v;
    }
  }
  const server = {
    name: canonical.name,
    transport: canonical.transport,
    command: canonical.command ?? undefined,
    args: canonical.args ?? [],
    env,
    cwd: canonical.cwd ?? undefined,
    url: canonical.url ?? undefined,
    headers
  };
  if (existingRaw?.enabled !== undefined) server.enabled = existingRaw.enabled;
  else if (canonical.enabled !== undefined) server.enabled = canonical.enabled;
  if (canonical.envHttpHeaders) server.envHttpHeaders = canonical.envHttpHeaders;
  if (canonical.startupTimeoutSec !== undefined) server.startupTimeoutSec = canonical.startupTimeoutSec;
  if (canonical.toolTimeoutSec !== undefined) server.toolTimeoutSec = canonical.toolTimeoutSec;
  return { server, missingSecrets };
}

/** Mask secret values for display / reports. */
export function maskServer(canonical) {
  let clone;
  try { clone = { ...structuredClone(canonical), ...sanitizeServer(canonical.name, canonical) }; }
  catch {
    clone = structuredClone(canonical);
    for (const field of ['command', 'cwd', 'url']) if (clone[field]) clone[field] = '***';
    clone.args = clone.args?.length ? ['***'] : [];
  }
  for (const field of ['env', 'headers']) for (const [key, value] of Object.entries(clone[field] ?? {})) {
    if (isSecretKey(key) || isSecretValue(value)) clone[field][key] = '***';
  }
  for (const k of clone.secretKeys?.env ?? []) clone.env[k] = '***';
  for (const k of clone.secretKeys?.headers ?? []) clone.headers[k] = '***';
  return clone;
}
