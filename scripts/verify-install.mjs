import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prefix = path.resolve(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh smoke 测试-'));
const at = (...parts) => path.join(root, ...parts);
const win = process.platform === 'win32';
const pkg = path.join(prefix, win ? '' : 'lib', 'node_modules', '@nowyousee1', 'agentmesh');
const cli = path.join(prefix, win ? 'agentmesh.cmd' : 'bin/agentmesh');
const version = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const expected = JSON.parse(version).version;
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  HOME: root, USERPROFILE: root, APPDATA: at('roaming'), LOCALAPPDATA: at('local'),
  AGENTMESH_HOME: at('hub'), CODEX_HOME: at('.codex'), WORKBUDDY_CONFIG_DIR: at('.workbuddy-ai'),
  AGENTMESH_MCP_AUTOSYNC: '0'
};
function run(command, args, input) {
  const r = spawnSync(command, args, { cwd: root, env, input, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  return r.stdout.trim();
}
function invoke(...args) {
  // The Windows npm shim is a batch file. Only pass the fixed test commands below.
  return win ? run(process.env.ComSpec, ['/d', '/c', 'agentmesh.cmd', ...args]) : run(cli, args);
}
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function rpc(server, name, args) {
  const requests = [
    { id: 1, method: 'initialize', params: {} },
    { id: 2, method: 'tools/call', params: { name, arguments: args } }
  ].map(req => JSON.stringify({ jsonrpc: '2.0', ...req })).join('\n') + '\n';
  const responses = run(process.execPath, [server], requests).split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(responses.find(x => x.id === 1).result.serverInfo.version, expected);
  const result = responses.find(x => x.id === 2).result;
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
try {
  assert.ok(fs.existsSync(cli));
  if (win) env.PATH = prefix + path.delimiter + env.PATH;
  assert.equal(invoke('--version'), expected);
  const codex = path.join(pkg, 'mcp/server.mjs');
  const registration = JSON.parse(invoke('install-workbuddy-plugin', '--json'));
  const buddy = path.join(registration.pluginDir, 'server/mcp/server.mjs');
  assert.ok(fs.existsSync(buddy));
  put(at('.codex/AGENTS.md'), '# Local rules\n');
  put(at('.workbuddy-ai/user-test-personal/MEMORY.md'), '# Local notes\n');
  put(at('.codex/skills/alpha/SKILL.md'), '# alpha\n');
  put(at('.workbuddy-ai/skills/beta/SKILL.md'), '# beta\n');
  const synced = rpc(codex, 'mesh_sync', { dry_run: false });
  assert.equal(synced.summary.errors, 0);
  assert.equal(synced.summary.pendingConflicts, 0);
  for (const client of ['.codex', '.workbuddy-ai']) {
    for (const name of ['alpha', 'beta'])
      assert.equal(fs.readFileSync(at(client, 'skills', name, 'SKILL.md'), 'utf8'), '# ' + name + '\n');
  }
  for (const [from, to, token] of [[buddy, codex, 'buddyproof'], [codex, buddy, 'codexproof']]) {
    rpc(from, 'mesh_memory_add', { title: token, body: 'Shared memory check ' + token, kind: 'note' });
    assert.ok(rpc(to, 'mesh_memory_search', { query: token }).hits.some(hit => hit.title === token));
  }
  const again = rpc(buddy, 'mesh_sync', { dry_run: false });
  for (const key of ['errors', 'pendingConflicts', 'changes']) assert.equal(again.summary[key], 0, key);
  assert.ok(fs.readFileSync(at('.codex/AGENTS.md'), 'utf8').includes('# Local rules'));
  assert.ok(fs.readFileSync(at('.workbuddy-ai/user-test-personal/MEMORY.md'), 'utf8').includes('# Local notes'));
  console.log(process.platform, process.arch, process.version, expected, 'CLI, registration, skills, memory and repeat sync passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
