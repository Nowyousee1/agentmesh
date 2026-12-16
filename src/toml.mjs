/** Small TOML subset helpers for Codex config.toml [mcp_servers.*] and agent profiles. */

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function splitTopLevel(s, sep) {
  const out = [];
  let buf = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"') {
        buf += s[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') depth -= 1;
    if (ch === sep && depth === 0) {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out;
}

function splitSectionName(inner) {
  const parts = [];
  let buf = '';
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        buf += inner[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '.') {
      parts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  parts.push(buf.trim());
  return parts.filter((p) => p.length > 0);
}

function parseValue(raw) {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((x) => parseValue(x.trim()));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const piece of splitTopLevel(inner, ',')) {
      const eq = piece.indexOf('=');
      if (eq <= 0) continue;
      const k = piece.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      obj[k] = parseValue(piece.slice(eq + 1));
    }
    return obj;
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  const n = Number(s);
  return Number.isFinite(n) ? n : s;
}

export function parseTomlSections(text) {
  const sections = {};
  const order = [];
  let current = '';
  sections[''] = {};
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']') && !line.startsWith('[[')) {
      const parts = splitSectionName(line.slice(1, -1));
      current = parts.join('\u0001');
      if (!sections[current]) {
        sections[current] = {};
        order.push(parts);
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    sections[current][key] = parseValue(line.slice(eq + 1));
  }
  return { sections, order };
}

/** Parse `[mcp_servers.*]` blocks out of Codex config.toml into raw server shapes. */
export function parseCodexMcpServers(text) {
  const { sections, order } = parseTomlSections(text);
  const servers = {};
  for (const parts of order) {
    if (parts[0] !== 'mcp_servers' || !parts[1]) continue;
    const name = parts[1];
    const kind = parts[2] ?? 'server';
    const data = sections[parts.join('\u0001')] ?? {};
    servers[name] = servers[name] ?? { name, transport: 'stdio', args: [], env: {}, headers: {} };
    const target = servers[name];
    if (kind === 'env') {
      Object.assign(target.env, data);
    } else if (kind === 'http_headers') {
      Object.assign(target.headers, data);
    } else if (kind === 'env_http_headers') {
      target.envHttpHeaders = { ...(target.envHttpHeaders ?? {}), ...data };
    } else {
      if (data.url) {
        target.url = String(data.url);
        target.transport = 'http';
      }
      if (data.command) target.command = String(data.command);
      if (Array.isArray(data.args)) target.args = data.args.map(String);
      if (data.cwd) target.cwd = String(data.cwd);
      if (data.enabled !== undefined) target.enabled = data.enabled !== false;
      if (data.startup_timeout_sec !== undefined) target.startupTimeoutSec = data.startup_timeout_sec;
      if (data.tool_timeout_sec !== undefined) target.toolTimeoutSec = data.tool_timeout_sec;
      if (data.bearer_token_env_var) target.bearerTokenEnvVar = String(data.bearer_token_env_var);
    }
  }
  return servers;
}

function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function tomlValue(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return '[' + v.map(tomlValue).join(', ') + ']';
  return JSON.stringify(String(v));
}

/** Render one server as Codex config.toml blocks (raw shape from renderForTarget). */
export function renderCodexMcpBlock(server) {
  const key = tomlKey(server.name);
  const lines = [`# agentmesh-managed: ${server.name}`, `[mcp_servers.${key}]`];
  if (server.transport === 'stdio') {
    if (server.command) lines.push(`command = ${tomlValue(server.command)}`);
    if (server.args?.length) lines.push(`args = [${server.args.map(tomlValue).join(', ')}]`);
    if (server.cwd) lines.push(`cwd = ${tomlValue(server.cwd)}`);
  } else if (server.url) {
    lines.push(`url = ${tomlValue(server.url)}`);
  }
  if (server.enabled === false) lines.push('enabled = false');
  if (server.startupTimeoutSec !== undefined) lines.push(`startup_timeout_sec = ${Number(server.startupTimeoutSec)}`);
  if (server.toolTimeoutSec !== undefined) lines.push(`tool_timeout_sec = ${Number(server.toolTimeoutSec)}`);
  if (server.env && Object.keys(server.env).length) {
    lines.push('', `[mcp_servers.${key}.env]`);
    for (const [k, v] of Object.entries(server.env)) lines.push(`${tomlKey(k)} = ${tomlValue(String(v))}`);
  }
  if (server.headers && Object.keys(server.headers).length) {
    lines.push('', `[mcp_servers.${key}.http_headers]`);
    for (const [k, v] of Object.entries(server.headers)) lines.push(`${tomlKey(k)} = ${tomlValue(String(v))}`);
  }
  if (server.envHttpHeaders && Object.keys(server.envHttpHeaders).length) {
    lines.push('', `[mcp_servers.${key}.env_http_headers]`);
    for (const [k, v] of Object.entries(server.envHttpHeaders)) lines.push(`${tomlKey(k)} = ${tomlValue(String(v))}`);
  }
  return lines.join('\n') + '\n';
}

/** Remove all `[mcp_servers.<name>]` and sub-table blocks from config.toml text. */
export function removeCodexMcpServer(text, name) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let skipping = false;
  let skippedManagedComment = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']') && !trimmed.startsWith('[[')) {
      const parts = splitSectionName(trimmed.slice(1, -1));
      skipping = parts[0] === 'mcp_servers' && parts[1] === name;
    }
    if (skipping) {
      if (trimmed === `# agentmesh-managed: ${name}`) skippedManagedComment = true;
      continue;
    }
    // Drop our own header comment directly above a removed block.
    if (trimmed === `# agentmesh-managed: ${name}` && !skippedManagedComment) {
      const idx = out.length;
      if (idx > 0 && out[idx - 1].trim() === '') out.pop();
      skippedManagedComment = true;
      continue;
    }
    skippedManagedComment = false;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n');
}

export function upsertCodexMcpServer(text, server) {
  const cleaned = removeCodexMcpServer(text, server.name);
  return cleaned.replace(/\s*$/, '\n') + '\n' + renderCodexMcpBlock(server);
}

/* ---------- Codex subagent profiles (name/description/model/developer_instructions) ---------- */

export function parseCodexAgentToml(text) {
  const src = String(text ?? '');
  const out = { name: '', description: '', model: '', instructions: '' };
  const simple = (key) => {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`, 'm').exec(src);
    if (!m) return '';
    return parseValue(m[1]);
  };
  out.name = simple('name');
  out.description = simple('description');
  out.model = simple('model');
  const tri = /developer_instructions\s*=\s*(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/.exec(src);
  if (tri) out.instructions = (tri[1] ?? tri[2] ?? '').trim();
  else out.instructions = simple('developer_instructions');
  return out;
}

export function renderCodexAgentToml(agent) {
  const lines = [
    `name = ${JSON.stringify(agent.name)}`,
    `description = ${JSON.stringify(agent.description ?? '')}`
  ];
  if (agent.model) lines.push(`model = ${JSON.stringify(agent.model)}`);
  lines.push('developer_instructions = """');
  lines.push(String(agent.instructions ?? '').trim());
  lines.push('"""');
  return lines.join('\n') + '\n';
}
