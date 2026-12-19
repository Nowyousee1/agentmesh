import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  scanPlugins,
  bundlePortablePlugins,
  listBundles,
  buildPluginPackage,
  copyPortablePlugin
} from '../src/plugins.mjs';
import { inspectPluginDir } from '../src/adapters/common.mjs';
import { buildWorkbuddyPlugin, registerWorkbuddyPluginDir } from '../src/wbplugin.mjs';

function fixture(t, { license = 'Apache-2.0', args = ['server.js'] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-plugin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const put = (rel, data) => {
    const p = path.join(source, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  };
  put(
    '.codex-plugin/plugin.json',
    JSON.stringify({ name: 'demo', version: '1.0.0', author: { name: 'Original' }, ...(license ? { license } : {}) })
  );
  put('skills/hello/SKILL.md', '# hello');
  put('server.js', '// standalone runtime\n');
  put(
    '.mcp.json',
    JSON.stringify({ mcpServers: { demo: { command: 'node', args, env: { API_TOKEN: 'PRIVATE_PLUGIN_VALUE' } } } })
  );
  put('.env', 'LOCAL_TOKEN=PRIVATE_DOTENV_VALUE');
  put('unrelated-config.json', '{"password":"PRIVATE_LOCAL_VALUE"}');
  put('LICENSE', 'Apache license example\n');
  const paths = {
    pluginIndex: path.join(root, 'hub/plugins/index.json'),
    pluginBundles: path.join(root, 'hub/plugins/bundles'),
    exports: path.join(root, 'exports')
  };
  const ctx = {
    paths,
    cfg: {},
    report: { errors: [] },
    adapters: [
      {
        id: 'codex',
        capabilities: { plugins: true },
        listPlugins: () => [
          { ...inspectPluginDir(source, { manifestFiles: ['.codex-plugin/plugin.json'] }), path: source }
        ]
      }
    ]
  };
  const sync = () => {
    scanPlugins(ctx);
    return bundlePortablePlugins(ctx);
  };
  return { root, source, put, ctx, sync };
}

test('plugin hub/export/registration omit private configuration and retain source license', (t) => {
  const f = fixture(t);
  f.sync();
  const bundle = listBundles(f.ctx.paths)[0];
  const out = buildPluginPackage(f.ctx, bundle, 'workbuddy');
  const registered = path.join(f.root, 'registered');
  copyPortablePlugin(out.dir, registered);
  for (const dir of [bundle.contentDir, out.dir, registered]) {
    const mcp = fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8');
    assert.ok(!mcp.includes('PRIVATE_PLUGIN_VALUE'));
    assert.ok(mcp.includes('${env:DEMO_API_TOKEN}'));
    assert.equal(fs.existsSync(path.join(dir, '.env')), false);
    assert.equal(fs.existsSync(path.join(dir, 'unrelated-config.json')), false);
    assert.match(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), /Apache/);
    assert.equal(fs.existsSync(path.join(dir, 'server.js')), true);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(out.dir, '.codebuddy-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.license, 'Apache-2.0');
  assert.deepEqual(manifest.author, { name: 'Original' });
});

test('plugin export does not invent a license', (t) => {
  const f = fixture(t, { license: null });
  f.sync();
  const out = buildPluginPackage(f.ctx, listBundles(f.ctx.paths)[0], 'codex');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out.dir, '.codex-plugin/plugin.json'), 'utf8')).license, undefined);
});

test('HTTP plugin header secrets stay placeholders with their authentication prefix', (t) => {
  const f = fixture(t);
  f.put(
    '.mcp.json',
    JSON.stringify({
      mcpServers: {
        demo: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer PRIVATE_HEADER_VALUE' } }
      }
    })
  );
  f.sync();
  const out = buildPluginPackage(f.ctx, listBundles(f.ctx.paths)[0], 'workbuddy');
  const mcp = JSON.parse(fs.readFileSync(path.join(out.dir, 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.demo.headers.Authorization, 'Bearer ${env:DEMO_AUTHORIZATION}');
});

test('relative JS dependencies, adjacent assets and ancestor package metadata travel together', (t) => {
  const f = fixture(t, { args: ['bin/start.js'] });
  f.put(
    'bin/start.js',
    "import '../lib/helper.js';\nconst asset = new URL('../assets/value.json', import.meta.url);\n"
  );
  f.put('lib/helper.js', 'export const value = 1;');
  f.put('assets/value.json', '{"value":1}');
  f.put('package.json', '{"type":"module"}');
  f.put('package-lock.json', '{"lockfileVersion":3}');
  f.sync();
  const out = buildPluginPackage(f.ctx, listBundles(f.ctx.paths)[0], 'workbuddy');
  for (const rel of ['bin/start.js', 'lib/helper.js', 'assets/value.json', 'package.json', 'package-lock.json'])
    assert.ok(fs.existsSync(path.join(out.dir, rel)), rel);
  const run = spawnSync(process.execPath, ['bin/start.js'], { cwd: out.dir, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('missing relative entry is rejected before any export is written', (t) => {
  const f = fixture(t, { args: ['missing.js'] });
  f.sync();
  assert.throws(() => buildPluginPackage(f.ctx, listBundles(f.ctx.paths)[0], 'workbuddy'), /dependency is missing/);
  assert.equal(fs.existsSync(f.ctx.paths.exports), false);
});

test('unsafe argument blocks plugin bundling without writing the value or logging it', (t) => {
  const f = fixture(t, { args: ['server.js', '--api-key', 'PRIVATE_ARG_VALUE'] });
  assert.deepEqual(f.sync(), []);
  assert.ok(f.ctx.report.errors.length > 0);
  assert.ok(!JSON.stringify(f.ctx.report).includes('PRIVATE_ARG_VALUE'));
  assert.deepEqual(listBundles(f.ctx.paths), []);
});

test('dynamic, external and escaping dependencies are rejected', (t) => {
  const f = fixture(t);
  for (const source of ['import(value);', "import 'external-package';", "import '../../outside.js';"]) {
    f.put('server.js', source);
    assert.throws(
      () => copyPortablePlugin(f.source, path.join(f.root, 'target')),
      /dynamic dependency|external dependency|outside the portable package/
    );
    assert.equal(fs.existsSync(path.join(f.root, 'target')), false);
  }
});

test('plugin dry run inventories and validates the same bundle without writing it', (t) => {
  const f = fixture(t);
  f.ctx.dryRun = true;
  const preview = f.sync();
  assert.equal(preview.length, 1);
  assert.equal(fs.existsSync(path.dirname(f.ctx.paths.pluginIndex)), false);
  f.ctx.dryRun = false;
  assert.equal(f.sync().length, preview.length);
  const bundle = listBundles(f.ctx.paths)[0];
  f.ctx.dryRun = true;
  const dry = buildPluginPackage(f.ctx, bundle, 'workbuddy');
  assert.equal(fs.existsSync(f.ctx.paths.exports), false);
  f.ctx.dryRun = false;
  assert.equal(buildPluginPackage(f.ctx, bundle, 'workbuddy').dir, dry.dir);
});

test('built-in WorkBuddy runtime starts from its registered package in isolation', (t) => {
  const f = fixture(t);
  const built = buildWorkbuddyPlugin();
  const registered = path.join(f.root, 'registered');
  copyPortablePlugin(built.pluginDir, registered, { builtInRuntime: true });
  const connector = JSON.parse(fs.readFileSync(path.join(registered, 'mcp.json'), 'utf8')).mcpServers.agentmesh;
  assert.equal(connector.type, 'stdio');
  assert.equal(connector.command, 'node');
  assert.equal(connector.args[0], '${PLUGIN_ROOT}/server/mcp/server.mjs');
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';
  const run = spawnSync(process.execPath, [connector.args[0].replace('${PLUGIN_ROOT}', registered)], {
    cwd: f.root,
    input,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, AGENTMESH_MCP_AUTOSYNC: '0', AGENTMESH_HOME: path.join(f.root, 'runtime-home') }
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout.trim()).result.serverInfo.name, 'agentmesh');
});

test('invalid WorkBuddy marketplace remains intact and no plugin is registered', (t) => {
  const f = fixture(t);
  f.sync();
  const out = buildPluginPackage(f.ctx, listBundles(f.ctx.paths)[0], 'workbuddy');
  const original = process.env.WORKBUDDY_CONFIG_DIR;
  process.env.WORKBUDDY_CONFIG_DIR = path.join(f.root, 'workbuddy');
  t.after(() => {
    if (original === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = original;
  });
  const market = path.join(
    process.env.WORKBUDDY_CONFIG_DIR,
    'plugins/marketplaces/workbuddy-plugins-local/.codebuddy-plugin/marketplace.json'
  );
  fs.mkdirSync(path.dirname(market), { recursive: true });
  fs.writeFileSync(market, '{invalid}');
  assert.throws(() => registerWorkbuddyPluginDir(out.dir));
  assert.equal(fs.readFileSync(market, 'utf8'), '{invalid}');
  assert.equal(fs.existsSync(path.join(path.dirname(path.dirname(market)), 'demo')), false);
});

test('native plugin exports retain one MCP file in each target schema', (t) => {
  const f = fixture(t);
  f.sync();
  const bundle = listBundles(f.ctx.paths)[0];
  for (const target of ['codex', 'claude', 'workbuddy']) {
    const out = buildPluginPackage(f.ctx, bundle, target);
    const native = target === 'workbuddy' ? 'mcp.json' : '.mcp.json';
    const files = fs.readdirSync(out.dir).filter((n) => /^\.?mcp\.json$/.test(n));
    assert.deepEqual(files, [native]);
    const doc = JSON.parse(fs.readFileSync(path.join(out.dir, native), 'utf8'));
    assert.equal(doc.mcpServers.demo.command, 'node');
    assert.equal(fs.existsSync(path.join(out.dir, 'server.js')), true);
    assert.ok(!JSON.stringify(doc).includes('PRIVATE_PLUGIN_VALUE'));
  }
});

test('native connector snapshots keep host bindings private and retire stale bundles', (t) => {
  const f = fixture(t);
  f.sync();
  assert.equal(listBundles(f.ctx.paths).length, 1);
  f.put('scripts/helper.js', 'console.log("ok")');
  f.put('scripts/credentials.js', 'PRIVATE_SENTINEL');
  f.put('.mcp.json', JSON.stringify({ mcpServers: { demo: {
    command: 'C:\\Host\\node.exe', args: ['C:\\Host\\start.js'], env: { API_TOKEN: 'PRIVATE_SENTINEL' }
  } } }));
  f.ctx.dryRun = true;
  assert.deepEqual(f.sync(), []);
  const local = path.join(f.root, 'hub/plugins/local-only/codex/demo/1.0.0');
  assert.ok(!fs.existsSync(local));
  f.ctx.dryRun = false;
  assert.deepEqual(f.sync(), []);
  assert.deepEqual(f.ctx.report.errors, []);
  assert.deepEqual(listBundles(f.ctx.paths), []);
  const manifest = fs.readFileSync(path.join(local, 'snapshot.json'), 'utf8');
  assert.doesNotMatch(manifest, /PRIVATE_SENTINEL|Host/);
  assert.ok(JSON.parse(manifest).bindings['.mcp.json']);
  assert.ok(!fs.existsSync(path.join(local, 'content/.mcp.json')));
  assert.ok(!fs.existsSync(path.join(local, 'content/scripts/credentials.js')));
  const helper = path.join(local, 'content/scripts/helper.js');
  fs.writeFileSync(helper, 'broken');
  f.sync();
  assert.equal(fs.readFileSync(helper, 'utf8'), 'console.log("ok")');
  f.put('.mcp.json', JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['server.js'] } } }));
  f.sync();
  assert.equal(listBundles(f.ctx.paths).length, 1);
});

for (const config of [
  { command: 'node', args: ['/opt/runtime/start.mjs'] },
  { command: 'node', cwd: '${CODEBUDDY_PLUGIN_ROOT}', args: ['dist/index.js'] },
  { command: 'cmd.exe', cwd: 'C:/client/cache', args: ['/c', 'start'] },
  { command: '/opt/vendor/native' }
]) test('host-specific launcher remains local: ' + JSON.stringify(config), (t) => {
  const f = fixture(t);
  f.put('.mcp.json', JSON.stringify({ mcpServers: { demo: config } }));
  assert.deepEqual(f.sync(), []);
  assert.deepEqual(f.ctx.report.errors, []);
  assert.equal(f.ctx.report.localSnapshots.length, 1);
  assert.equal(f.ctx.pluginIndex.plugins.demo.agents.codex.portable, false);
});

test('plugin-relative node entry remains portable', (t) => {
  const f = fixture(t, { args: ['${PLUGIN_ROOT}/server.js'] });
  assert.equal(f.sync().length, 1);
  assert.deepEqual(f.ctx.report.errors, []);
});

test('a connector without transferable files is explicitly bindings-only', (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.source, 'skills'), { recursive: true });
  fs.unlinkSync(path.join(f.source, 'LICENSE'));
  fs.unlinkSync(path.join(f.source, 'server.js'));
  f.put('.mcp.json', JSON.stringify({ mcpServers: { demo: { command: '/host/connector' } } }));
  f.sync();
  assert.equal(f.ctx.report.localSnapshots[0].bindingsOnly, true);
  assert.equal(f.ctx.report.errors.length, 0);
});

test('a previously portable plugin cannot be exported after failed repackaging', (t) => {
  const f = fixture(t);
  f.sync();
  f.put('server.js', "import 'missing-native-library';");
  f.sync();
  assert.equal(f.ctx.report.errors.length, 1);
  assert.deepEqual(listBundles(f.ctx.paths), []);
});
