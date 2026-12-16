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

/** Strip secrets out of a raw MCP server read from an agent. */
export function sanitizeServer(serverName, raw) {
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
    headerPrefixes: {},
    enabled: raw.enabled !== false
  };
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
  const { sources, updatedAt, startupTimeoutSec, toolTimeoutSec, ...rest } = canonical;
  return rest;
}

/**
 * Render a canonical server for a target agent, preserving the target's own secret values.
 * Returns { server, missingSecrets: [{key, where}] } where server uses the adapter's raw shape.
 */
export function renderForTarget(canonical, existingRaw) {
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
    headers,
    enabled: canonical.enabled !== false
  };
  if (canonical.envHttpHeaders) server.envHttpHeaders = canonical.envHttpHeaders;
  if (canonical.startupTimeoutSec !== undefined) server.startupTimeoutSec = canonical.startupTimeoutSec;
  if (canonical.toolTimeoutSec !== undefined) server.toolTimeoutSec = canonical.toolTimeoutSec;
  return { server, missingSecrets };
}

/** Mask secret values for display / reports. */
export function maskServer(canonical) {
  const clone = structuredClone(canonical);
  for (const k of clone.secretKeys?.env ?? []) clone.env[k] = '***';
  for (const k of clone.secretKeys?.headers ?? []) clone.headers[k] = '***';
  return clone;
}
