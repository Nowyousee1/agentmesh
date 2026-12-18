/** Lossless TOML statement handling for Codex config and agent profiles.
 * Unrelated statements are preserved verbatim; unsupported shared values fail closed. */

function statements(text) {
  const source = String(text ?? '');
  const out = [];
  let start = 0, quote = null, triple = false, depth = 0, comment = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (comment) { if (ch !== '\n') continue; comment = false; }
    else if (quote) {
      if (ch === '\\' && quote === '"') { i += 1; continue; }
      if (triple && source.slice(i, i + 3) === quote.repeat(3)) { quote = null; triple = false; i += 2; }
      else if (!triple && ch === quote) quote = null;
      continue;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      triple = source.slice(i, i + 3) === ch.repeat(3);
      if (triple) i += 2;
      continue;
    } else if (ch === '#') comment = true;
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    if (ch === '\n' && depth === 0 && !quote) {
      out.push({ raw: source.slice(start, i + 1), start, end: i + 1 });
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new Error('Invalid TOML: unterminated string, array or table');
  if (start < source.length) out.push({ raw: source.slice(start), start, end: source.length });
  return out;
}

function withoutComments(text) {
  let out = '', quote = null, triple = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote === '"') { out += text[++i] ?? ''; continue; }
      if (triple && text.slice(i, i + 3) === quote.repeat(3)) { out += text.slice(i + 1, i + 3); i += 2; quote = null; triple = false; }
      else if (!triple && ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch; triple = text.slice(i, i + 3) === ch.repeat(3);
      out += ch;
      if (triple) { out += ch.repeat(2); i += 2; }
    } else if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      if (i < text.length) out += '\n';
    } else out += ch;
  }
  return out;
}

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
  let triple = false;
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
      if (triple && s.slice(i, i + 3) === quote.repeat(3)) {
        buf += s.slice(i + 1, i + 3); i += 2; quote = null; triple = false;
      } else if (!triple && ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      triple = s.slice(i, i + 3) === ch.repeat(3);
      if (triple) { buf += ch.repeat(2); i += 2; }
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
  if (s.startsWith('"""') && s.endsWith('"""')) return decodeBasicString(s.slice(3, -3).replace(/^\r?\n/, ''), true);
  if (s.startsWith("'''") && s.endsWith("'''")) return s.slice(3, -3).replace(/^\r?\n/, '');
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return decodeBasicString(s.slice(1, -1), false);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').filter((x) => x.trim()).map((x) => parseValue(x.trim()));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const piece of splitTopLevel(inner, ',')) {
      if (!piece.trim()) continue;
      const eq = piece.indexOf('=');
      if (eq <= 0) continue;
      const k = piece.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      obj[k] = parseValue(piece.slice(eq + 1));
    }
    return obj;
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  const n = Number(s.replace(/_/g, ''));
  return Number.isFinite(n) ? n : s;
}

function decodeBasicString(source, multiline) {
  let out = '';
  const escapes = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = source[++i];
    if (Object.hasOwn(escapes, next)) out += escapes[next];
    else if (next === 'u' || next === 'U') {
      const size = next === 'u' ? 4 : 8;
      const code = source.slice(i + 1, i + 1 + size);
      if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(code)) throw new Error('Invalid TOML unicode escape');
      const n = parseInt(code, 16);
      if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) throw new Error('Invalid TOML unicode codepoint');
      out += String.fromCodePoint(n); i += size;
    } else if (multiline && /\s/.test(next ?? '')) {
      while (i + 1 < source.length && /\s/.test(source[i + 1])) i += 1;
    } else throw new Error('Invalid TOML string escape');
  }
  return out;
}

export function parseTomlSections(text) {
  const sections = {};
  const order = [];
  let current = '';
  sections[''] = {};
  for (const statement of statements(text)) {
    const line = withoutComments(statement.raw).trim();
    if (!line) continue;
    if (line.startsWith('[[') && line.endsWith(']]')) {
      // Arrays of tables outside the MCP map are opaque and cannot change the
      // active MCP table. Their original text is retained by the patcher.
      current = `\u0002array:${order.length}:${statement.start}`;
      sections[current] = {};
      continue;
    }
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
    } else if (parts.length === 2) {
      if (data.url) {
        target.url = String(data.url);
        target.transport = 'http';
      }
      if (data.command) target.command = String(data.command);
      if (Array.isArray(data.args)) target.args = data.args.map(String);
      if (data.env && typeof data.env === 'object') Object.assign(target.env, data.env);
      if (data.http_headers && typeof data.http_headers === 'object') Object.assign(target.headers, data.http_headers);
      if (data.env_http_headers && typeof data.env_http_headers === 'object') target.envHttpHeaders = { ...data.env_http_headers };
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
  if (server.enabled !== undefined) lines.push(`enabled = ${server.enabled !== false}`);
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
  const source = String(text ?? '');
  const original = parseCodexMcpServers(source)[server.name];
  if (!original) return source.replace(/\s*$/, '\n') + '\n' + renderCodexMcpBlock(server);
  // Only managed transport fields are patched. Local timeouts, flags, comments and
  // unknown nested tables stay byte-for-byte intact.
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const key = tomlKey(server.name);
  const updates = new Map();
  const root = new Map();
  for (const field of ['command', 'args', 'cwd', 'url']) root.set(field, undefined);
  if (server.transport === 'stdio') {
    root.set('command', server.command);
    root.set('args', server.args?.length ? server.args : undefined);
    root.set('cwd', server.cwd);
  } else root.set('url', server.url);
  if (original.enabled === undefined && server.enabled !== undefined) root.set('enabled', server.enabled);
  updates.set('server', root);
  for (const [section, inline, values] of [['env', 'env', server.env], ['http_headers', 'http_headers', server.headers], ['env_http_headers', 'env_http_headers', server.envHttpHeaders]]) {
    // Inline and ordinary tables cannot coexist in TOML.
    root.set(inline, undefined);
    updates.set(section, new Map(Object.entries(values ?? {})));
  }
  let current = null;
  let output = '';
  const seen = new Set();
  const flush = () => {
    if (!current || !updates.has(current)) return;
    const pending = updates.get(current);
    if (output && !output.endsWith('\n') && [...pending.values()].some((v) => v !== undefined)) output += eol;
    for (const [field, value] of pending) if (value !== undefined) output += `${tomlKey(field)} = ${tomlValue(value)}${eol}`;
    pending.clear();
  };
  for (const statement of statements(source)) {
    const clean = withoutComments(statement.raw).trim();
    if (clean.startsWith('[') && clean.endsWith(']')) {
      flush();
      const parts = splitSectionName(clean.slice(1, -1));
      current = parts[0] === 'mcp_servers' && parts[1] === server.name ? (parts.length === 2 ? 'server' : parts.length === 3 ? parts[2] : null) : null;
      if (current) seen.add(current);
      output += statement.raw;
      continue;
    }
    const eq = clean.indexOf('=');
    const field = eq > 0 ? clean.slice(0, eq).trim().replace(/^["']|["']$/g, '') : null;
    const pending = updates.get(current);
    if (!field || !pending || (current === 'server' && !pending.has(field))) { output += statement.raw; continue; }
    const value = pending.get(field);
    pending.delete(field);
    if (value !== undefined) {
      // Keep an existing statement and its comments when its value did not change.
      const before = parseValue(clean.slice(eq + 1));
      if (JSON.stringify(before) === JSON.stringify(value)) output += statement.raw;
      else {
        const comment = /\s+(#[^\r\n]*)\r?\n?$/.exec(statement.raw)?.[1];
        output += `${tomlKey(field)} = ${tomlValue(value)}${comment ? ' ' + comment : ''}${eol}`;
      }
    }
  }
  flush();
  for (const [section, pending] of updates) {
    if (seen.has(section) || ![...pending.values()].some((v) => v !== undefined)) continue;
    output = output.replace(/\s*$/, eol) + eol + `[mcp_servers.${key}${section === 'server' ? '' : '.' + section}]${eol}`;
    for (const [field, value] of pending) if (value !== undefined) output += `${tomlKey(field)} = ${tomlValue(value)}${eol}`;
  }
  return output;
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
