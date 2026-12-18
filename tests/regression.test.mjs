import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

// Run from the agentmesh checkout with node --test <path-to-this-file>.
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-review-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = (x) => path.join(home, x);
  const put = (x, s) => {
    fs.mkdirSync(path.dirname(p(x)), { recursive: true });
    fs.writeFileSync(p(x), s);
  };
  const read = (x) => fs.readFileSync(p(x), 'utf8');
  const run = (...args) => {
    const env = {
      HOME: home,
      USERPROFILE: home,
      APPDATA: p('roaming'),
      LOCALAPPDATA: p('local'),
      AGENTMESH_HOME: p('.agentmesh'),
      CODEX_HOME: p('.codex'),
      CLAUDE_CONFIG_DIR: p('.claude'),
      WORKBUDDY_CONFIG_DIR: p('.workbuddy-ai'),
      DSH_HOME: p('.dsh'),
      SystemRoot: process.env.SystemRoot
    };
    const r = spawnSync(process.execPath, [path.resolve('bin/agentmesh.mjs'), ...args, '--json'], {
      cwd: home,
      env,
      encoding: 'utf8',
      timeout: 15000
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const sync = (...a) => run('sync', ...a);
  const server = (cmd = 'node') => put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "' + cmd + '"\n');
  return { p, put, read, run, sync, server };
}
test('memory adapt retains both bodies', (t) => {
  const { p, put, read, run, sync } = fixture(t);
  put('.codex/AGENTS.md', '# Global\n\n## Same title\n\nFirst distinct body.\n');
  put('.claude/CLAUDE.md', '# Global\n\n## Same title\n\nSecond distinct body.\n');
  sync();
  const c = Object.values(JSON.parse(read('.agentmesh/conflicts.json')).conflicts).find((x) => x.kind === 'memory');
  assert.ok(c);
  run('resolve', c.id, '--adapt');
  const body = read('.agentmesh/memory/records/' + c.name + '.md');
  assert.match(body, /First distinct body/);
  assert.match(body, /Second distinct body/);
});
test('invalid existing JSON stays intact', (t) => {
  const { put, read, sync, server } = fixture(t);
  server();
  const x = '.gemini/settings.json',
    s = '{"theme":"keep",}';
  put(x, s);
  sync();
  assert.equal(read(x), s);
});
test('dry run predicts command exports', (t) => {
  const { put, sync } = fixture(t);
  put('.codex/prompts/sample.md', 'sample');
  put('.claude/CLAUDE.md', '# Global');
  const preview = sync('--dry-run').summary.exported.commands,
    actual = sync().summary.exported.commands;
  assert.ok(actual > 0);
  assert.equal(preview, actual);
});
test('OpenCode local disabled preference survives update', (t) => {
  const { put, read, sync, server } = fixture(t);
  server();
  const x = '.config/opencode/opencode.json';
  put(x, JSON.stringify({ mcp: { demo: { type: 'local', command: ['node'], enabled: false } } }));
  sync();
  server('node2');
  sync();
  const d = JSON.parse(read(x)).mcp.demo;
  assert.equal(d.command[0], 'node2');
  assert.equal(d.enabled, false);
});
test('pull-only skill source stays intact during adapt', (t) => {
  const { put, read, sync, run } = fixture(t);
  sync();
  const x = '.agentmesh/hub.json',
    cfg = JSON.parse(read(x));
  cfg.agents.claude = { direction: 'pull' };
  put(x, JSON.stringify(cfg));
  const y = '.claude/skills/demo/SKILL.md';
  put(y, '# Claude original');
  put('.codex/skills/demo/SKILL.md', '# Codex original');
  sync();
  run('resolve', 'skill:demo@claude', '--adapt');
  assert.equal(read(y), '# Claude original');
});
test('resolved by hand clears pending skill', (t) => {
  const { put, sync } = fixture(t);
  const y = '.claude/skills/demo/SKILL.md';
  put(y, '# Claude original');
  put('.codex/skills/demo/SKILL.md', '# Codex original');
  assert.equal(sync().summary.conflicts, 1);
  put(y, '# Codex original');
  assert.equal(sync().summary.conflicts, 0);
});
test('synthetic sensitive argument stays out of hub and other client', (t) => {
  const { put, read, sync } = fixture(t);
  put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "node"\nargs = ["--api-key","DEMO_PRIVATE_VALUE"]\n');
  put('.cursor/mcp.json', '{}');
  sync();
  assert.deepEqual(
    ['.agentmesh/mcp/servers.json', '.cursor/mcp.json'].map((x) => read(x).includes('DEMO_PRIVATE_VALUE')),
    [false, false]
  );
});

test('multiline Codex args survive import', (t) => {
  const { put, read, sync } = fixture(t);
  put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "node"\nargs = [\n  "demo.js",\n  "--stdio",\n]\n');
  put('.cursor/mcp.json', '{}');
  sync();
  assert.deepEqual(JSON.parse(read('.cursor/mcp.json')).mcpServers.demo.args, ['demo.js', '--stdio']);
});
test('Codex local fields survive remote command change', (t) => {
  const { put, read, sync } = fixture(t);
  put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "node"\nstartup_timeout_sec = 73\ncustom_note = "retain"\n');
  put('.cursor/mcp.json', '{}');
  sync();
  put('.cursor/mcp.json', '{"mcpServers":{"demo":{"command":"node2"}}}');
  sync();
  const s = read('.codex/config.toml');
  assert.match(s, /node2/);
  assert.match(s, /startup_timeout_sec = 73/);
  assert.match(s, /custom_note/);
});
test('disabled Codex server remains disabled after idle sync through Cursor', (t) => {
  const { put, read, sync } = fixture(t);
  put('.codex/config.toml', '[mcp_servers.demo]\ncommand = "node"\nenabled = false\n');
  put('.cursor/mcp.json', '{}');
  sync();
  sync();
  assert.match(read('.codex/config.toml'), /enabled = false/);
});
function plugin(f) {
  const base = '.codex/plugins/cache/demo/pack/1.0.0/';
  f.put(
    base + '.codex-plugin/plugin.json',
    JSON.stringify({ name: 'pack', version: '1.0.0', license: 'Apache-2.0', author: { name: 'Example' } })
  );
  f.put(base + 'skills/hello/SKILL.md', '# hello');
  f.put(
    base + '.mcp.json',
    JSON.stringify({
      mcpServers: { demo: { command: 'node', args: ['server.js'], env: { API_TOKEN: 'DEMO_PRIVATE_VALUE' } } }
    })
  );
  f.put(base + 'server.js', '// example only');
  f.sync();
  return f.run('plugin', 'export', 'pack', '--to=workbuddy')[0].dir;
}
test('plugin export omits private environment values', (t) => {
  const dir = plugin(fixture(t));
  assert.equal(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8').includes('DEMO_PRIVATE_VALUE'), false);
});
test('plugin export retains declared license', (t) => {
  const dir = plugin(fixture(t));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, '.codebuddy-plugin/plugin.json'), 'utf8')).license,
    'Apache-2.0'
  );
});
test('exported relative command has its entry file', (t) => {
  const dir = plugin(fixture(t));
  const arg = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8')).mcpServers.demo.args[0];
  assert.ok(fs.existsSync(path.resolve(dir, arg)), 'missing ' + arg);
});
test('skill adapt retains divergent resource or keeps conflict pending', (t) => {
  const { put, read, sync, run, p } = fixture(t);
  for (const a of ['codex', 'claude']) {
    put('.' + a + '/skills/demo/SKILL.md', '# demo');
    put('.' + a + '/skills/demo/guide.md', 'guide for ' + a);
  }
  sync();
  run('resolve', 'skill:demo@claude', '--adapt');
  const c = JSON.parse(read('.agentmesh/conflicts.json')).conflicts['skill:demo@claude'];
  const dir = '.claude/skills/demo/';
  assert.ok(
    c.status === 'pending' || fs.readdirSync(p(dir)).some((x) => read(dir + x).includes('guide for claude')),
    'status=' + c.status + '; active guide=' + read(dir + 'guide.md')
  );
});
