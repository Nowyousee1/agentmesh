import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', 'bin', 'agentmesh.mjs');

const tempHomes = [];
after(() => {
  for (const dir of tempHomes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failures on Windows locks */
    }
  }
});

function mkFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmesh-test-'));
  tempHomes.push(home);
  const w = (rel, content) => {
    const p = path.join(home, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
    return p;
  };
  // ---- Codex ----
  w('.codex/skills/alpha/SKILL.md', '---\nname: alpha\ndescription: "Alpha skill"\n---\n\n# Alpha\n\nDo alpha things.\n');
  w('.codex/skills/beta/SKILL.md', '---\nname: beta\ndescription: "Beta skill from codex"\n---\n\n# Beta\n\nCodex only skill.\n');
  w('.codex/config.toml', `[mcp_servers.shared]
command = "node"
args = ["shared.js"]

[mcp_servers.shared.env]
API_TOKEN = "sk-codex-very-secret-1234567890"
PLAIN = "yes"

[mcp_servers.codexonly]
command = "npx"
args = ["-y", "codex-only-mcp"]
`);
  w('.codex/AGENTS.md', '# Global\n\n## Lesson one\n\nNever do X because Y.\n\n## Preference two\n\nAlways answer in Chinese.\n');
  w('.codex/prompts/deploy.md', '# Deploy\n\nDeploy the app.\n');
  w('.codex/agents/helper.toml', 'name = "helper"\ndescription = "Helper agent"\nmodel = "gpt-x"\ndeveloper_instructions = """\nHelp with tasks.\n"""\n');
  w('.codex/hooks.json', '{"hooks":[]}\n');
  w('.codex/plugins/cache/demo/skillpack/1.0.0/.codex-plugin/plugin.json', JSON.stringify({ name: 'skillpack', version: '1.0.0', description: 'Demo skill pack' }));
  w('.codex/plugins/cache/demo/skillpack/1.0.0/skills/packskill/SKILL.md', '---\nname: packskill\ndescription: "Pack skill"\n---\n\nPack body.\n');
  w('.codex/plugins/cache/demo/skillpack/1.0.0/pack.js', '// fixture entry point');
  w('.codex/plugins/cache/demo/skillpack/1.0.0/.mcp.json', JSON.stringify({ mcpServers: { packmcp: { command: 'node', args: ['pack.js'] } } }));

  // ---- WorkBuddy ----
  w('.workbuddy-ai/skills/alpha/SKILL.md', '---\nname: alpha\ndescription: "Alpha skill"\n---\n\n# Alpha\n\nDo alpha things.\n');
  w('.workbuddy-ai/mcp.json', JSON.stringify({
    mcpServers: {
      shared: { command: 'node', args: ['shared.js'], env: { API_TOKEN: 'wb-own-secret', PLAIN: 'yes' } },
      wbonly: { type: 'streamableHttp', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer wb-http-secret-token' } }
    }
  }, null, 2));
  w('.workbuddy-ai/user-abc-personal/MEMORY.md', '# User Memory\n\n## 用户\n\n用户是学生，做嵌入式开发。\n');
  w('.workbuddy-ai/plugins/cache/mkt/tool/2.0.0/.codebuddy-plugin/plugin.json', JSON.stringify({ name: 'tool', version: '2.0.0', description: 'WB tool' }));
  w('.workbuddy-ai/plugins/cache/mkt/tool/2.0.0/skills/toolskill/SKILL.md', '---\nname: toolskill\ndescription: "Tool skill"\n---\n\nTool body.\n');

  // ---- Claude ----
  w('.claude/skills/gamma/SKILL.md', '---\nname: gamma\ndescription: "Gamma from claude"\n---\n\nGamma body.\n');
  w('.claude/CLAUDE.md', '# Claude\n\n## Rule three\n\nUse tabs not spaces.\n');
  w('.claude.json', JSON.stringify({ mcpServers: { claudeonly: { type: 'http', url: 'https://claude.example/mcp', headers: { Authorization: 'Bearer claude-secret' } } } }, null, 2));
  w('.claude/commands/review.md', '# Review\n\nReview the diff.\n');
  w('.claude/agents/reviewer.md', '---\nname: reviewer\ndescription: "Reviews code"\n---\n\nReview carefully.\n');

  // ---- DSH ----
  w('.dsh/skills/dshskill/SKILL.md', '---\nname: dshskill\ndescription: "DSH skill"\n---\n\nDSH body.\n');
  w('.dsh/AGENTS.md', '# DSH\n\n## Milestone 2026-01-01\n\nShipped the thing.\n');
  w('.dsh/storages/mcp_connector.json', JSON.stringify({ tables: { connections: { 'json-dshonly': { key: 'json-dshonly', name: 'dshonly', transport: 'stdio', command: 'node', args: ['dsh.js'], env: { DSH_TOKEN: 'dsh-secret' } } } } }, null, 2));

  return home;
}

function run(home, args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGENTMESH_HOME: path.join(home, '.agentmesh'),
    WORKBUDDY_CONFIG_DIR: path.join(home, '.workbuddy-ai'),
    CODEX_HOME: path.join(home, '.codex'),
    DSH_HOME: path.join(home, '.dsh'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ...extraEnv
  };
  const res = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 120000 });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

test('bootstrap sync adopts everything, shares skills/mcp/memory, never copies secrets', () => {
  const home = mkFixture();
  const r = run(home, ['sync', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const hub = path.join(home, '.agentmesh');

  // Skills: union in hub
  for (const name of ['alpha', 'beta', 'gamma', 'dshskill']) {
    assert.ok(fs.existsSync(path.join(hub, 'skills', name, 'content', 'SKILL.md')), `hub skill ${name}`);
  }
  // Exported to agents lacking them
  assert.ok(fs.existsSync(path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.workbuddy-ai', 'skills', 'gamma', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.codex', 'skills', 'gamma', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'beta', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.dsh', 'skills', 'gamma', 'SKILL.md')));

  // MCP: canonical hub never stores raw secrets
  const serversRaw = fs.readFileSync(path.join(hub, 'mcp', 'servers.json'), 'utf8');
  for (const secret of ['sk-codex-very-secret', 'wb-own-secret', 'wb-http-secret-token', 'claude-secret', 'dsh-secret']) {
    assert.ok(!serversRaw.includes(secret), `hub must not contain secret ${secret}`);
  }
  const servers = JSON.parse(serversRaw).servers;
  assert.ok(servers.shared && servers.codexonly && servers.wbonly && servers.claudeonly && servers.dshonly);
  assert.deepEqual(servers.shared.secretKeys.env, ['API_TOKEN']);
  assert.equal(servers.shared.env.PLAIN, 'yes');

  // WorkBuddy keeps its own secret for shared, gets claudeonly with placeholder header
  const wbMcp = readJson(path.join(home, '.workbuddy-ai', 'mcp.json'));
  assert.equal(wbMcp.mcpServers.shared.env.API_TOKEN, 'wb-own-secret');
  assert.equal(wbMcp.mcpServers.codexonly.command, 'npx');
  assert.match(wbMcp.mcpServers.claudeonly.headers.Authorization, /^Bearer \$\{env:/);
  assert.equal(JSON.stringify(wbMcp.mcpServers).includes('claude-secret'), false);
  // Claude got codexonly with placeholder, not raw secret
  const claudeJson = readJson(path.join(home, '.claude.json'));
  assert.ok(claudeJson.mcpServers.codexonly);
  assert.equal(JSON.stringify(claudeJson.mcpServers).includes('sk-codex-very-secret'), false);
  // Codex config still has its original secret and got wbonly/claudeonly
  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('sk-codex-very-secret-1234567890'));
  assert.ok(codexToml.includes('[mcp_servers.wbonly]'));
  assert.ok(codexToml.includes('https://example.com/mcp'));
  assert.equal(codexToml.includes('wb-http-secret-token'), false);
  // DSH manual export
  const dshExport = readJson(path.join(hub, 'exports', 'dsh', 'connections.json'));
  assert.ok(dshExport.connections.some((c) => c.name === 'shared'));

  // Memory: records from all agents, blocks rendered
  const records = fs.readdirSync(path.join(hub, 'memory', 'records'));
  assert.ok(records.length >= 5, `records=${records.length}`);
  const codexAgents = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.ok(codexAgents.includes('<!-- agentmesh:memory:start -->'));
  const codexBlock = codexAgents.slice(codexAgents.indexOf('<!-- agentmesh:memory:start -->'), codexAgents.indexOf('<!-- agentmesh:memory:end -->'));
  assert.ok(codexBlock.includes('Rule three')); // from claude
  assert.ok(!codexBlock.includes('Lesson one')); // codex's own record excluded from its block
  assert.ok(codexAgents.includes('## Lesson one')); // original content untouched
  const claudeMd = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.ok(claudeMd.includes('<!-- agentmesh:memory:start -->'));
  assert.ok(claudeMd.includes('Lesson one'));
  const dshAgents = fs.readFileSync(path.join(home, '.dsh', 'AGENTS.md'), 'utf8');
  assert.ok(dshAgents.includes('<!-- agentmesh:memory:start -->'));
  const wbMemory = fs.readFileSync(path.join(home, '.workbuddy-ai', 'user-abc-personal', 'MEMORY.md'), 'utf8');
  assert.ok(wbMemory.includes('agentmesh 共享记忆'));
  assert.ok(wbMemory.includes('mesh_memory_search'));

  // Commands / agents
  assert.ok(fs.existsSync(path.join(hub, 'assets', 'commands', 'deploy.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'commands', 'deploy.md')));
  assert.ok(fs.existsSync(path.join(home, '.codex', 'prompts', 'review.md')));
  assert.ok(fs.existsSync(path.join(home, '.codex', 'agents', 'reviewer.toml')));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'agents', 'helper.md')));

  // Plugins inventory + portable bundles
  const pluginIndex = readJson(path.join(hub, 'plugins', 'index.json'));
  assert.ok(pluginIndex.plugins.skillpack);
  assert.ok(pluginIndex.plugins.tool);
  assert.ok(fs.existsSync(path.join(hub, 'plugins', 'bundles', 'skillpack', 'content', 'skills', 'packskill', 'SKILL.md')));

  // Second sync is idempotent: no changes
  const r2 = run(home, ['sync', '--json']);
  assert.equal(r2.code, 0, r2.stderr);
  const s2 = JSON.parse(r2.stdout).summary;
  assert.equal(s2.changes, 0, `expected no changes, got ${JSON.stringify(s2)}`);
  assert.equal(s2.conflicts, 0);
});

test('skill edit in one agent propagates to hub and other agents', () => {
  const home = mkFixture();
  assert.equal(run(home, ['sync', '--json']).code, 0);
  const wbSkill = path.join(home, '.workbuddy-ai', 'skills', 'alpha', 'SKILL.md');
  fs.writeFileSync(wbSkill, '---\nname: alpha\ndescription: "Alpha skill v2"\n---\n\n# Alpha v2\n\nUpdated in WorkBuddy.\n');
  const r = run(home, ['sync', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const codexAlpha = fs.readFileSync(path.join(home, '.codex', 'skills', 'alpha', 'SKILL.md'), 'utf8');
  assert.ok(codexAlpha.includes('Updated in WorkBuddy'));
  const hubAlpha = fs.readFileSync(path.join(home, '.agentmesh', 'skills', 'alpha', 'content', 'SKILL.md'), 'utf8');
  assert.ok(hubAlpha.includes('Updated in WorkBuddy'));
  assert.equal(run(home, ['sync', '--json']).stdout.includes('"changes": 0'), true);
});

test('conflict: pending → skip keeps both sides; adapt merges and propagates', () => {
  const home = mkFixture();
  // Diverging copy in workbuddy before first sync
  const wbBetaFile = path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md');
  fs.mkdirSync(path.dirname(wbBetaFile), { recursive: true });
  fs.writeFileSync(wbBetaFile, '---\nname: beta\ndescription: "Beta skill from workbuddy"\n---\n\n# Beta WB\n\nWorkBuddy variant.\n');
  const r = run(home, ['sync', '--json']);
  assert.equal(r.code, 0, r.stderr);
  let conflicts = run(home, ['conflicts', '--json']);
  let list = JSON.parse(conflicts.stdout).filter((c) => c.status === 'pending');
  assert.equal(list.length, 1, JSON.stringify(list));
  assert.equal(list[0].id, 'skill:beta@workbuddy');
  // Pending: workbuddy copy untouched
  const wbBeta = () => fs.readFileSync(path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md'), 'utf8');
  assert.ok(wbBeta().includes('WorkBuddy variant'));

  // Resolve with skip
  const skip = run(home, ['resolve', 'skill:beta@workbuddy', '--skip']);
  assert.equal(skip.code, 0, skip.stderr);
  assert.equal(run(home, ['sync', '--json']).code, 0);
  assert.ok(wbBeta().includes('WorkBuddy variant'));
  list = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending');
  assert.equal(list.length, 0, 'skip must not reopen conflict');
});

test('conflict: adapt merges skill content, backs up target, and propagates', () => {
  const home = mkFixture();
  const wbBetaFile = path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md');
  fs.mkdirSync(path.dirname(wbBetaFile), { recursive: true });
  fs.writeFileSync(wbBetaFile, '---\nname: beta\ndescription: "Beta skill from workbuddy"\n---\n\n# Beta WB\n\nWorkBuddy variant.\n');
  assert.equal(run(home, ['sync', '--json']).code, 0);
  const adapt = run(home, ['resolve', 'skill:beta@workbuddy', '--adapt']);
  assert.equal(adapt.code, 0, adapt.stderr);
  const merged = fs.readFileSync(path.join(home, '.agentmesh', 'skills', 'beta', 'content', 'SKILL.md'), 'utf8');
  assert.ok(merged.includes('Codex only skill'));
  assert.ok(merged.includes('WorkBuddy variant'));
  assert.ok(merged.includes('agentmesh:compat-merge'));
  const wbBeta = fs.readFileSync(path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md'), 'utf8');
  assert.ok(wbBeta.includes('agentmesh:compat-merge'));
  // Backup of overwritten file exists
  const backups = fs.readdirSync(path.join(home, '.agentmesh', 'backups'));
  assert.ok(backups.length >= 1);
  const pending = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending');
  assert.equal(pending.length, 0);
});

test('MCP conflict: adapt merges definitions; skipped conflict stays untouched', () => {
  const home = mkFixture();
  // Make workbuddy's "shared" definition diverge in a non-secret field
  const wbPath = path.join(home, '.workbuddy-ai', 'mcp.json');
  const wb = readJson(wbPath);
  wb.mcpServers.shared.args = ['shared-wb.js'];
  fs.writeFileSync(wbPath, JSON.stringify(wb, null, 2));
  assert.equal(run(home, ['sync', '--json']).code, 0);
  const pending = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending');
  assert.ok(pending.some((c) => c.id === 'mcp:shared@workbuddy'));
  assert.equal(run(home, ['resolve', 'mcp:shared@workbuddy', '--adapt']).code, 0);
  const after = readJson(wbPath);
  assert.deepEqual(after.mcpServers.shared.args, ['shared.js']);
  assert.equal(after.mcpServers.shared.env.API_TOKEN, 'wb-own-secret'); // own secret still preserved
  const hubServers = readJson(path.join(home, '.agentmesh', 'mcp', 'servers.json')).servers;
  assert.deepEqual(hubServers.shared.sources.sort(), ['claude', 'codex', 'workbuddy']);
});

test('memory add + search work and render into blocks', () => {
  const home = mkFixture();
  assert.equal(run(home, ['sync', '--json']).code, 0);
  const add = run(home, ['memory', 'add', '--title=测试结论', '--body=所有 agent 共享同一份记忆', '--kind=rule']);
  assert.equal(add.code, 0, add.stderr);
  const search = JSON.parse(run(home, ['memory', 'search', '共享', '--json']).stdout);
  assert.ok(search.some((h) => h.title === '测试结论'));
  const codexAgents = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.ok(codexAgents.includes('测试结论'));
});

test('plugin export builds WorkBuddy package with manifest, mcp.json, skills', () => {
  const home = mkFixture();
  assert.equal(run(home, ['sync', '--json']).code, 0);
  const exp = run(home, ['plugin', 'export', 'skillpack', '--to=workbuddy']);
  assert.equal(exp.code, 0, exp.stderr);
  const out = JSON.parse(exp.stdout)[0];
  const manifest = readJson(path.join(out.dir, '.codebuddy-plugin', 'plugin.json'));
  assert.equal(manifest.name, 'skillpack');
  assert.equal(manifest.extensions['ai.workbuddy'].connectors[0].name, 'packmcp');
  const mcp = readJson(path.join(out.dir, 'mcp.json'));
  assert.ok(mcp.mcpServers.packmcp);
  assert.ok(fs.existsSync(path.join(out.dir, 'skills', 'packskill', 'SKILL.md')));
  // Registered into WorkBuddy local marketplace
  const market = readJson(path.join(home, '.workbuddy-ai', 'plugins', 'marketplaces', 'workbuddy-plugins-local', '.codebuddy-plugin', 'marketplace.json'));
  assert.ok(market.plugins.some((p) => p.name === 'skillpack'));
});

test('install-workbuddy-plugin registers the plugin into local marketplace', () => {
  const home = mkFixture();
  const res = run(home, ['install-workbuddy-plugin', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const reg = JSON.parse(res.stdout);
  assert.equal(reg.name, 'agentmesh');
  const target = path.join(home, '.workbuddy-ai', 'plugins', 'marketplaces', 'workbuddy-plugins-local', 'agentmesh');
  assert.ok(fs.existsSync(path.join(target, '.codebuddy-plugin', 'plugin.json')));
  assert.ok(fs.existsSync(path.join(target, 'mcp.json')));
  assert.ok(fs.existsSync(path.join(target, 'server', 'mcp', 'server.mjs')));
  assert.ok(fs.existsSync(path.join(target, 'skills', 'agentmesh', 'SKILL.md')));
  const market = readJson(path.join(home, '.workbuddy-ai', 'plugins', 'marketplaces', 'workbuddy-plugins-local', '.codebuddy-plugin', 'marketplace.json'));
  assert.ok(market.plugins.some((p) => p.name === 'agentmesh' && p.source === './agentmesh'));
});

test('MCP server: initialize, tools/list, auto-sync, mesh_status / mesh_memory_search', () => {
  const home = mkFixture();
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGENTMESH_HOME: path.join(home, '.agentmesh'),
    WORKBUDDY_CONFIG_DIR: path.join(home, '.workbuddy-ai'),
    CODEX_HOME: path.join(home, '.codex'),
    DSH_HOME: path.join(home, '.dsh'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local')
  };
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mesh_status', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mesh_memory_search', arguments: { query: 'tabs spaces' } } })
  ].join('\n') + '\n';
  const res = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'mcp', 'server.mjs')], { env, input, encoding: 'utf8', timeout: 120000 });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  assert.ok(byId[1].result.serverInfo.name === 'agentmesh');
  const tools = byId[2].result.tools.map((t) => t.name);
  assert.ok(tools.includes('mesh_sync') && tools.includes('mesh_resolve') && tools.includes('mesh_memory_search'));
  assert.equal(byId[2].result.tools.find((t) => t.name === 'mesh_status').annotations.readOnlyHint, true);
  const status = JSON.parse(byId[3].result.content[0].text);
  assert.equal(status.initialized, true);
  assert.ok(status.hubCounts.skills >= 4, JSON.stringify(status.hubCounts));
  assert.ok(fs.existsSync(path.join(home, '.agentmesh', 'memory', 'index.json')));
  const search = JSON.parse(byId[4].result.content[0].text);
  assert.ok(search.hits.some((h) => h.title === 'Rule three'));
});

test('same skill conflicting in two agents is tracked per agent (skip sticks, adapt propagates)', () => {
  const home = mkFixture();
  const wbBeta = path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md');
  fs.mkdirSync(path.dirname(wbBeta), { recursive: true });
  fs.writeFileSync(wbBeta, '---\nname: beta\ndescription: "Beta skill from workbuddy"\n---\n\n# Beta WB\n\nWorkBuddy variant.\n');
  const claudeBeta = path.join(home, '.claude', 'skills', 'beta', 'SKILL.md');
  fs.mkdirSync(path.dirname(claudeBeta), { recursive: true });
  fs.writeFileSync(claudeBeta, '---\nname: beta\ndescription: "Beta skill from claude"\n---\n\n# Beta Claude\n\nClaude variant.\n');
  assert.equal(run(home, ['sync', '--json']).code, 0);
  let pending = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending');
  assert.deepEqual(pending.map((c) => c.id).sort(), ['skill:beta@claude', 'skill:beta@workbuddy']);
  assert.equal(run(home, ['resolve', 'skill:beta@workbuddy', '--skip']).code, 0);
  assert.equal(run(home, ['resolve', 'skill:beta@claude', '--adapt']).code, 0);
  for (let i = 0; i < 2; i++) {
    const r = run(home, ['sync', '--json']);
    assert.equal(r.code, 0, r.stderr);
    pending = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending');
    assert.equal(pending.length, 0, JSON.stringify(pending));
  }
  // Skipped copy untouched; merged hub + adapted agent carry both versions
  assert.ok(fs.readFileSync(wbBeta, 'utf8').includes('WorkBuddy variant'));
  const merged = fs.readFileSync(path.join(home, '.agentmesh', 'skills', 'beta', 'content', 'SKILL.md'), 'utf8');
  assert.ok(merged.includes('Codex only skill') && merged.includes('Claude variant'));
  assert.ok(fs.readFileSync(claudeBeta, 'utf8').includes('agentmesh:compat-merge'));
  // Legacy id without @agent still resolves when unambiguous
  const pendingCount = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending').length;
  assert.equal(pendingCount, 0);
});

test('dry-run previews exports without touching any agent directory or the hub', () => {
  const home = mkFixture();
  const r = run(home, ['sync', '--dry-run', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.summary.dryRun, true);
  assert.ok(j.summary.exported.skills > 0, `expected preview exports, got ${JSON.stringify(j.summary)}`);
  assert.ok(j.summary.imported.skills >= 4);
  assert.ok(j.summary.changes > 0);
  // Nothing written: no hub directory, no exported skills, no memory block, no MCP edits
  assert.equal(fs.existsSync(path.join(home, '.agentmesh')), false);
  assert.equal(fs.existsSync(path.join(home, '.workbuddy-ai', 'skills', 'beta')), false);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'beta')), false);
  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.equal(codexToml.includes('wbonly'), false);
  const codexAgents = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.equal(codexAgents.includes('agentmesh:memory:start'), false);
  // A real sync afterwards still performs the full bootstrap
  const real = JSON.parse(run(home, ['sync', '--json']).stdout);
  assert.ok(real.summary.dryRun === false && real.summary.changes > 0, JSON.stringify(real.summary));
  assert.ok(fs.existsSync(path.join(home, '.workbuddy-ai', 'skills', 'beta', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.agentmesh', 'skills', 'beta', 'content', 'SKILL.md')));
});

test('format-specific MCP tuning fields (startup timeout) do not cause sync oscillation', () => {
  const home = mkFixture();
  const codexTomlPath = path.join(home, '.codex', 'config.toml');
  fs.writeFileSync(codexTomlPath, fs.readFileSync(codexTomlPath, 'utf8').replace('[mcp_servers.shared]\ncommand = "node"', '[mcp_servers.shared]\ncommand = "node"\nstartup_timeout_sec = 120'));
  const r1 = run(home, ['sync', '--json']);
  assert.equal(r1.code, 0, r1.stderr);
  const s1 = JSON.parse(r1.stdout).summary;
  assert.equal(s1.conflicts, 0, JSON.stringify(s1));
  // Hub keeps the timeout; Claude/WorkBuddy copies simply don't carry it
  const hubShared = readJson(path.join(home, '.agentmesh', 'mcp', 'servers.json')).servers.shared;
  assert.equal(hubShared.startupTimeoutSec, 120);
  // Second sync must be a no-op (no "updated-hub" ping-pong between formats)
  const r2 = run(home, ['sync', '--json']);
  assert.equal(r2.code, 0, r2.stderr);
  const s2 = JSON.parse(r2.stdout).summary;
  assert.equal(s2.changes, 0, JSON.stringify(s2));
  assert.equal(s2.imported.mcp, 0, JSON.stringify(s2));
  assert.equal(s2.exported.mcp, 0, JSON.stringify(s2));
  assert.ok(fs.readFileSync(codexTomlPath, 'utf8').includes('startup_timeout_sec = 120'));
});

test('DSH read-only MCP conflict: adapt merges into hub + manual export, never writes DSH storage', () => {
  const home = mkFixture();
  assert.equal(run(home, ['sync', '--json']).code, 0);
  // Both sides diverge: hub definition and DSH's internal connector
  const hubFile = path.join(home, '.agentmesh', 'mcp', 'servers.json');
  const hubDoc = readJson(hubFile);
  hubDoc.servers.dshonly.args = ['hub-v2.js'];
  fs.writeFileSync(hubFile, JSON.stringify(hubDoc, null, 2));
  const dshPath = path.join(home, '.dsh', 'storages', 'mcp_connector.json');
  const dshDoc = readJson(dshPath);
  dshDoc.tables.connections['json-dshonly'].args = ['dsh-edited.js'];
  const dshText = JSON.stringify(dshDoc, null, 2);
  fs.writeFileSync(dshPath, dshText);
  assert.equal(run(home, ['sync', '--json']).code, 0);
  const pending = JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending');
  assert.ok(pending.some((c) => c.id === 'mcp:dshonly@dsh'), JSON.stringify(pending.map((c) => c.id)));
  const adapt = run(home, ['resolve', 'mcp:dshonly@dsh', '--adapt']);
  assert.equal(adapt.code, 0, adapt.stderr);
  // DSH storage untouched, hub keeps hub version, manual export file carries merged server
  assert.equal(fs.readFileSync(dshPath, 'utf8'), dshText);
  assert.deepEqual(readJson(hubFile).servers.dshonly.args, ['hub-v2.js']);
  const conn = readJson(path.join(home, '.agentmesh', 'exports', 'dsh', 'connections.json'));
  const exported = conn.connections.find((c) => c.name === 'dshonly');
  assert.ok(exported, JSON.stringify(conn.connections.map((c) => c.name)));
  assert.deepEqual(exported.args, ['hub-v2.js']);
  assert.equal(JSON.parse(run(home, ['conflicts', '--json']).stdout).filter((c) => c.status === 'pending').length, 0);
});

test('more built-in agents: TRAE / Qoder / ZCode / AnythingLLM / Kiro / Cline sync without oscillation', () => {
  const home = mkFixture();
  const w = (rel, content) => {
    const p = path.join(home, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  };
  // TRAE (Windows AppData user-level mcp.json, with a secret env)
  w('AppData/Roaming/Trae CN/User/mcp.json', {
    mcpServers: { traemcp: { command: 'node', args: ['trae.js'], env: { TRAE_KEY: 'trae-secret-1234567890' } } }
  });
  // Qoder (skills + commands + mcp.json)
  w('.qoder/skills/qoderskill/SKILL.md', '---\nname: qoderskill\ndescription: "Qoder skill"\n---\n\nQoder body.\n');
  w('.qoder/commands/qcmd.md', '# Q command\n\nRun qcmd.\n');
  w('.qoder/mcp.json', { mcpServers: { qodermcp: { command: 'npx', args: ['qoder-mcp'] } } });
  // ZCode (nested mcp.servers + unrelated config keys that must survive)
  w('.zcode/cli/config.json', { theme: 'dark', mcp: { servers: { zcodemcp: { command: 'node', args: ['z.js'] } } } });
  // AnythingLLM (desktop storage plugins, entry carries app-specific metadata)
  w('AppData/Roaming/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json', {
    mcpServers: { llmmcp: { command: 'node', args: ['llm.js'], anythingllm: { autoStart: false } } }
  });
  // Kiro (skills + settings/mcp.json + steering memory)
  w('.kiro/skills/kiroskill/SKILL.md', '---\nname: kiroskill\ndescription: "Kiro skill"\n---\n\nKiro body.\n');
  w('.kiro/settings/mcp.json', { mcpServers: { kiromcp: { command: 'node', args: ['k.js'] } } });
  w('.kiro/steering/tech.md', '# Tech\n\n## Kiro steering rule\n\nAlways use Kiro style conventions.\n');
  // Cline (new shared ~/.cline/data settings with a local disabled flag)
  w('.cline/data/settings/cline_mcp_settings.json', { mcpServers: { clinemcp: { command: 'node', args: ['c.js'], disabled: false, timeout: 60 } } });

  const r = run(home, ['sync', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const summary = JSON.parse(r.stdout).summary;
  for (const id of ['trae', 'qoder', 'zcode', 'anythingllm', 'kiro', 'cline']) {
    assert.ok(summary.agents.includes(id), `agent ${id} not active: ${JSON.stringify(summary.agents)}`);
  }
  const hub = path.join(home, '.agentmesh');
  const serversRaw = fs.readFileSync(path.join(hub, 'mcp', 'servers.json'), 'utf8');
  for (const s of ['traemcp', 'qodermcp', 'zcodemcp', 'llmmcp', 'kiromcp', 'clinemcp']) assert.ok(serversRaw.includes(`"${s}"`), `hub missing ${s}`);
  assert.equal(serversRaw.includes('trae-secret-1234567890'), false);
  // ZCode nested config: unrelated key preserved, exported servers live under mcp.servers
  const zcode = readJson(path.join(home, '.zcode', 'cli', 'config.json'));
  assert.equal(zcode.theme, 'dark');
  assert.ok(zcode.mcp.servers.zcodemcp && zcode.mcp.servers.shared, JSON.stringify(Object.keys(zcode.mcp.servers)));
  // AnythingLLM keeps app-specific metadata on entries
  const llm = readJson(path.join(home, 'AppData', 'Roaming', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'));
  assert.deepEqual(llm.mcpServers.llmmcp.anythingllm, { autoStart: false });
  assert.ok(llm.mcpServers.shared);
  // Cline keeps its local prefs
  const cline = readJson(path.join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'));
  assert.equal(cline.mcpServers.clinemcp.timeout, 60);
  assert.ok(cline.mcpServers.shared);
  // Skills / commands exported into Qoder & Kiro
  assert.ok(fs.existsSync(path.join(home, '.qoder', 'skills', 'beta', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.kiro', 'skills', 'beta', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.qoder', 'commands', 'deploy.md')));
  // Kiro steering: imported into hub memory and receives a managed digest file
  const records = fs.readdirSync(path.join(hub, 'memory', 'records')).map((f) => fs.readFileSync(path.join(hub, 'memory', 'records', f), 'utf8'));
  assert.ok(records.some((t) => t.includes('Kiro steering rule')), 'kiro steering section not imported');
  const kiroDigest = fs.readFileSync(path.join(home, '.kiro', 'steering', 'agentmesh.md'), 'utf8');
  assert.ok(kiroDigest.includes('agentmesh:memory:start') && kiroDigest.includes('Rule three'));
  // Idempotent
  const r2 = run(home, ['sync', '--json']);
  assert.equal(r2.code, 0, r2.stderr);
  const s2 = JSON.parse(r2.stdout).summary;
  assert.equal(s2.changes, 0, JSON.stringify(s2));
  assert.equal(s2.conflicts, 0, JSON.stringify(s2));
});

test('custom harness: discover → agent add --auto → sync shares skills/MCP/memory', () => {
  const home = mkFixture();
  const w = (rel, content) => {
    const p = path.join(home, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  };
  w('.myharness/skills/customskill/SKILL.md', '---\nname: customskill\ndescription: "Custom harness skill"\n---\n\nCustom harness body.\n');
  w('.myharness/mcp.json', { mcpServers: { custommcp: { command: 'node', args: ['custom.js'] } } });
  w('.myharness/AGENTS.md', '# My Harness\n\n## Custom harness rule\n\nKeep the custom harness tidy.\n');

  // Read-only discovery finds the convention-following harness
  const disc = run(home, ['agent', 'discover', '--json']);
  assert.equal(disc.code, 0, disc.stderr);
  const cands = JSON.parse(disc.stdout);
  const cand = cands.find((c) => c.id === 'myharness');
  assert.ok(cand, JSON.stringify(cands.map((c) => c.id)));
  assert.equal(cand.hints.skillsDir, 'skills');
  assert.equal(cand.hints.mcp.file, 'mcp.json');
  assert.equal(cand.hints.memoryFile, 'AGENTS.md');

  // Declare it (writes only ~/.agentmesh/agents.d/<id>.json)
  const add = run(home, ['agent', 'add', 'myharness', '--home=~/.myharness', '--auto', '--json']);
  assert.equal(add.code, 0, add.stderr);
  assert.ok(fs.existsSync(path.join(home, '.agentmesh', 'agents.d', 'myharness.json')));
  const agents = JSON.parse(run(home, ['agents', '--json']).stdout);
  const mine = agents.find((a) => a.id === 'myharness');
  assert.ok(mine && mine.detected && mine.kind === 'custom', JSON.stringify(mine));
  assert.equal(mine.capabilities.skills && mine.capabilities.mcp && mine.capabilities.memory, true);

  // Sync: adopt from custom harness and render shared content back into it
  const r = run(home, ['sync', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const hub = path.join(home, '.agentmesh');
  assert.ok(fs.existsSync(path.join(hub, 'skills', 'customskill', 'content', 'SKILL.md')));
  assert.ok(readJson(path.join(hub, 'mcp', 'servers.json')).servers.custommcp);
  assert.ok(fs.existsSync(path.join(home, '.myharness', 'skills', 'beta', 'SKILL.md')));
  const myMcp = readJson(path.join(home, '.myharness', 'mcp.json'));
  assert.ok(myMcp.mcpServers.custommcp && myMcp.mcpServers.shared);
  const myAgents = fs.readFileSync(path.join(home, '.myharness', 'AGENTS.md'), 'utf8');
  assert.ok(myAgents.includes('agentmesh:memory:start') && myAgents.includes('Rule three'));
  const records = fs.readdirSync(path.join(hub, 'memory', 'records')).map((f) => fs.readFileSync(path.join(hub, 'memory', 'records', f), 'utf8'));
  assert.ok(records.some((t) => t.includes('Custom harness rule')));

  const r2 = run(home, ['sync', '--json']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).summary.changes, 0, JSON.stringify(JSON.parse(r2.stdout).summary));

  // Remove custom agent
  const rm = run(home, ['agent', 'remove', 'myharness', '--json']);
  assert.equal(rm.code, 0, rm.stderr);
  assert.equal(fs.existsSync(path.join(home, '.agentmesh', 'agents.d', 'myharness.json')), false);
  const after = JSON.parse(run(home, ['agents', '--json']).stdout);
  assert.equal(after.some((a) => a.id === 'myharness'), false);
});

test('MCP drains large queued replies after stdin closes', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-stdio-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const requests = Array.from({ length: 64 }, (_, id) =>
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }));
  const result = spawnSync(process.execPath, [path.resolve('mcp/server.mjs')], {
    input: requests.join('\n') + '\n', encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: home, AGENTMESH_MCP_AUTOSYNC: '0' }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, requests.length);
  replies.forEach((reply, i) => {
    assert.equal(reply.id, i);
    assert.ok(reply.result.tools.some(tool => tool.name === 'mesh_sync'));
  });
});
