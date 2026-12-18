import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexMcpServers, upsertCodexMcpServer } from '../src/toml.mjs';
import { sanitizeServer, assertPortableServer, maskServer } from '../src/secrets.mjs';
import { exportMcp, hashServer } from '../src/mcpsync.mjs';

const cli = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-mcp-extra-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (rel) => path.join(home, rel);
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), text);
  };
  const read = (rel) => fs.readFileSync(file(rel), 'utf8');
  const run = (...args) => {
    const env = {
      HOME: home,
      USERPROFILE: home,
      APPDATA: file('roaming'),
      LOCALAPPDATA: file('local'),
      AGENTMESH_HOME: file('.agentmesh'),
      CODEX_HOME: file('.codex'),
      CLAUDE_CONFIG_DIR: file('.claude'),
      WORKBUDDY_CONFIG_DIR: file('.workbuddy-ai'),
      DSH_HOME: file('.dsh'),
      SystemRoot: process.env.SystemRoot
    };
    const result = spawnSync(process.execPath, [cli, ...args, '--json', '--with-report'], {
      cwd: home,
      env,
      encoding: 'utf8',
      timeout: 15000
    });
    assert.equal(result.status, 0, result.stderr);
    return { ...JSON.parse(result.stdout), output: result.stdout + result.stderr };
  };
  return { home, file, put, read, run, sync: (...args) => run('sync', ...args) };
}

test('MCP actual projections remain byte stable for three idle syncs', (t) => {
  const f = fixture(t);
  f.put(
    '.codex/config.toml',
    '[mcp_servers.demo]\ncommand = "node"\nstartup_timeout_sec = 73\ncustom_note = "retain"\n[mcp_servers.demo.env_http_headers]\nAuthorization = "DEMO_AUTH_ENV"\n[mcp_servers.demo.custom]\ncommand = "do not import"\n'
  );
  f.put('.cursor/mcp.json', '{}');
  f.put('.config/opencode/opencode.json', '{"mcp":{"demo":{"type":"local","command":["node"],"enabled":false}}}');
  f.sync();
  const paths = ['.codex/config.toml', '.cursor/mcp.json', '.config/opencode/opencode.json'];
  const snapshots = paths.map(f.read);
  for (let i = 0; i < 3; i += 1) {
    const result = f.sync();
    assert.equal(result.summary.conflicts, 0);
    assert.equal(result.summary.exported.mcp, 0);
    assert.deepEqual(paths.map(f.read), snapshots);
  }
  f.put('.cursor/mcp.json', '{"mcpServers":{"demo":{"command":"node2"}}}');
  f.sync();
  assert.match(f.read('.codex/config.toml'), /command = "node2"/);
  assert.match(f.read('.codex/config.toml'), /startup_timeout_sec = 73/);
  assert.match(f.read('.codex/config.toml'), /Authorization = "DEMO_AUTH_ENV"/);
  assert.match(f.read('.codex/config.toml'), /command = "do not import"/);
  assert.equal(JSON.parse(f.read('.config/opencode/opencode.json')).mcp.demo.enabled, false);
});

test('disabled source skips targets unable to represent disabled state', (t) => {
  const f = fixture(t);
  f.put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "node"\nenabled = false\n');
  f.put('.cursor/mcp.json', '{}');
  for (let i = 0; i < 3; i += 1) {
    const result = f.sync();
    assert.ok(result.report.skipped.some((s) => s.agent === 'cursor' && s.reason === 'disabled-unsupported'));
    assert.equal(f.read('.cursor/mcp.json'), '{}');
    assert.match(f.read('.codex/config.toml'), /enabled = false/);
  }
});

test('unsafe URL and argument credentials stay out of hub, preview and reports', (t) => {
  const f = fixture(t);
  f.put('.codex/config.toml', '[mcp_servers.demo]\nurl = "https://example.test/mcp?api_key=DEMO_PRIVATE_VALUE"\n');
  f.put('.cursor/mcp.json', '{}');
  for (const mode of [['--dry-run'], []]) {
    const result = f.sync(...mode);
    assert.equal(result.output.includes('DEMO_PRIVATE_VALUE'), false);
    assert.ok(result.report.errors.some((e) => e.error.includes('url')));
  }
  const hub = f.read('.agentmesh/mcp/servers.json');
  assert.equal(hub.includes('DEMO_PRIVATE_VALUE'), false);
  assert.equal(f.read('.agentmesh/last-sync.json').includes('DEMO_PRIVATE_VALUE'), false);
  assert.equal(f.read('.cursor/mcp.json'), '{}');
  for (const raw of [
    { args: ['--token=DEMO_PRIVATE_VALUE'] },
    { args: ['--password', 'DEMO_PRIVATE_VALUE'] },
    { url: 'https://user:DEMO_PRIVATE_VALUE@example.test/mcp' },
    { args: ['https://example.test/mcp?token=DEMO_PRIVATE_VALUE'] },
    { url: 'https://example.test/mcp?api_key=${env:SAFE}&token=DEMO_PRIVATE_VALUE' },
    { url: 'https://example.test/mcp#token=DEMO_PRIVATE_VALUE' }
  ])
    assert.throws(
      () => assertPortableServer(raw),
      (err) => !err.message.includes('DEMO_PRIVATE_VALUE')
    );
  assert.doesNotThrow(() => assertPortableServer({ args: ['--api-key=${env:DEMO_API_KEY}'] }));
  assert.equal(
    JSON.stringify(
      maskServer({ args: ['--api-key', 'DEMO_PRIVATE_VALUE'], url: 'https://example.test/?token=DEMO_PRIVATE_VALUE' })
    ).includes('DEMO_PRIVATE_VALUE'),
    false
  );
});

test('invalid JSON documents and MCP containers are retained verbatim', (t) => {
  const f = fixture(t);
  f.put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "node"\n');
  for (const text of ['{"theme":"keep",}', 'null', '[]', '{"mcpServers":[]}', '{"mcpServers":"invalid"}']) {
    f.put('.gemini/settings.json', text);
    const result = f.sync();
    assert.equal(f.read('.gemini/settings.json'), text);
    assert.ok(result.report.errors.some((e) => e.agent === 'gemini'));
  }
});

test('TOML multiline args, escapes, comments and inline tables survive import and patch', () => {
  const text =
    '# before\r\n[mcp_servers."a.b"] # root\r\ncommand = "node" # command note\r\nargs = [\r\n  "demo\\u002ejs", # entry\r\n  \'--stdio\',\r\n]\r\nenv = { TEST = "a#b", COUNT = "2" }\r\nstartup_timeout_sec = 73 # local\r\ncustom_note = \'retain\'\r\n[mcp_servers."a.b".custom]\r\ncommand = "do not import"\r\n';
  const before = parseCodexMcpServers(text)['a.b'];
  assert.deepEqual(before.args, ['demo.js', '--stdio']);
  assert.deepEqual(before.env, { TEST: 'a#b', COUNT: '2' });
  const output = upsertCodexMcpServer(text, { ...before, command: 'node2' });
  assert.match(output, /command = "node2" # command note\r\n/);
  assert.ok(output.includes('startup_timeout_sec = 73 # local\r\n'));
  assert.ok(output.includes("custom_note = 'retain'\r\n"));
  assert.ok(output.includes('[mcp_servers."a.b".custom]\r\ncommand = "do not import"\r\n'));
  assert.deepEqual(parseCodexMcpServers(output)['a.b'].args, before.args);
  assert.deepEqual(parseCodexMcpServers(output)['a.b'].env, before.env);
  const triple =
    '[mcp_servers.demo]\ncommand = "node"\nargs = ["""line1\nline2, "quoted" # literal""", "--stdio"]\n[[plugins.entries]]\ncommand = "unrelated"\n';
  assert.deepEqual(parseCodexMcpServers(triple).demo.args, ['line1\nline2, "quoted" # literal', '--stdio']);
  assert.equal(parseCodexMcpServers(triple).demo.command, 'node');
});

test('explicit enabled=true in Codex survives a remote command update and readback', (t) => {
  const f = fixture(t);
  f.put(
    '.codex/config.toml',
    '[mcp_servers.demo]\ncommand = "node"\nenabled = true # keep explicit local preference\n'
  );
  f.put('.cursor/mcp.json', '{}');
  f.sync();
  f.put('.cursor/mcp.json', '{"mcpServers":{"demo":{"command":"node2"}}}');
  const result = f.sync();
  assert.equal(result.summary.errors, 0);
  assert.match(f.read('.codex/config.toml'), /command = "node2"/);
  assert.match(f.read('.codex/config.toml'), /enabled = true # keep explicit local preference/);
  assert.ok(result.report.exported.mcp.some((e) => e.to === 'codex' && e.name === 'demo'));
});

test('write failure and failed readback never advance successful target baseline', (t) => {
  const f = fixture(t);
  for (const behavior of ['throw', 'drop']) {
    const canonical = sanitizeServer('demo', { command: 'node', args: [] });
    const adapter = {
      id: 'fake',
      label: 'fake',
      capabilities: { mcp: true },
      mcpMode: 'rw',
      readMcp: () => ({ servers: {} }),
      writeMcp: () => {
        if (behavior === 'throw') throw new Error('simulated write failure');
      }
    };
    const ctx = {
      paths: { mcpServers: f.file(`servers-${behavior}.json`) },
      state: { observed: { fake: { mcp: {} } }, managed: { fake: { mcp: {} } }, hub: { mcp: {} } },
      serversDoc: { servers: { demo: canonical } },
      adapters: [adapter],
      writers: new Map(),
      conflictsDoc: { conflicts: {} },
      report: { errors: [], exported: { mcp: [] }, skipped: [], missingSecrets: [], manual: [] },
      dryRun: false
    };
    exportMcp(ctx);
    assert.equal(ctx.report.exported.mcp.length, 0);
    assert.equal(ctx.report.errors.length, 1);
    assert.equal(ctx.state.observed.fake.mcp.demo, undefined);
    assert.equal(ctx.state.mcpBaselines?.fake?.demo, undefined);
    assert.equal(ctx.state.hub.mcp.demo.hash, hashServer(canonical));
  }
});

test('long local launcher paths remain portable, including relative paths', () => {
  for (const prefix of ['/home/', './', '../']) {
    const script = prefix + 'development/project/node_modules/example/bin/server.mjs';
    assert.doesNotThrow(() => assertPortableServer({ args: [script] }));
    assert.throws(() => assertPortableServer({ args: ['--api-key', script] }), /blocked/);
  }
  for (const script of [
    'node_modules/example-server/bin/server.js',
    'dist/agentmesh-server-bundle-standalone.js',
    'node_modules/@example/very-long-package-name-with-many-words/index.js',
    '@example/package-name-longer-than-thirty-two-chars'
  ]) {
    assert.doesNotThrow(() => assertPortableServer({ args: [script] }));
    assert.throws(() => assertPortableServer({ args: ['--token', script] }), /blocked/);
  }
  assert.throws(() => assertPortableServer({ args: ['./sk-1234567890abcdef1234567890abcdef.js'] }), /blocked/);
  assert.throws(
    () => assertPortableServer({ args: ['YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw/YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw'] }),
    /blocked/
  );
});

test('Codex update separates appended keys from a final line without a newline', () => {
  const text = '[mcp_servers.demo]\r\ncommand = "node"\r\ntimeout = 25 # keep';
  const result = upsertCodexMcpServer(text, { name: 'demo', transport: 'stdio', command: 'node', args: ['x'] });
  assert.ok(result.startsWith(text + '\r\n'));
  assert.deepEqual(parseCodexMcpServers(result).demo.args, ['x']);
});
