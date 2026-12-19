import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmesh-transaction-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = (rel) => path.join(home, rel);
  const env = {
    HOME: home,
    USERPROFILE: home,
    AGENTMESH_HOME: p('hub'),
    APPDATA: p('roaming'),
    LOCALAPPDATA: p('local'),
    SystemRoot: process.env.SystemRoot
  };
  const put = (rel, s) => {
    fs.mkdirSync(path.dirname(p(rel)), { recursive: true });
    fs.writeFileSync(p(rel), s);
  };
  const raw = (...args) =>
    spawnSync(process.execPath, [bin, ...args, '--json'], { env, cwd: home, encoding: 'utf8', timeout: 45000 });
  const run = (...args) => {
    const r = raw(...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const concurrent = async (...args) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [bin, ...args, '--json'], { cwd: home, env, timeout: 45000 })).stdout
    );
  put('.codex/skills/sample/SKILL.md', '# sample');
  put('.claude/CLAUDE.md', '# My instructions');
  return { p, put, run, raw, concurrent, read: (rel) => fs.readFileSync(p(rel), 'utf8') };
}

test('history, content-free diff, binary rollback, deletion and undo rollback', (t) => {
  const { put, p, run, read } = fixture(t);
  const src = '.codex/skills/sample/',
    dst = '.claude/skills/sample/';
  put(src + 'a.bin', Buffer.from([255, 0, 127]));
  run('sync');
  fs.unlinkSync(p(src + 'a.bin'));
  put(src + 'SKILL.md', '# changed source');
  put(src + 'b.txt', 'new resource');
  const id = run('sync').summary.syncTs;
  assert.equal(run('history')[0].id, id);
  const delta = run('diff', id);
  assert.ok(delta.files.some((c) => c.action === 'delete' && c.file === p(dst + 'a.bin')));
  assert.ok(!JSON.stringify(delta).includes('changed source'));
  const undo = run('rollback', id);
  assert.equal(read(dst + 'SKILL.md'), '# sample');
  assert.deepEqual(fs.readFileSync(p(dst + 'a.bin')), Buffer.from([255, 0, 127]));
  assert.ok(!fs.existsSync(p(dst + 'b.txt')));
  run('rollback', undo.id);
  assert.equal(read(dst + 'SKILL.md'), '# changed source');
  assert.equal(read(dst + 'b.txt'), 'new resource');
});

test('rollback preflights all targets before modifying any', (t) => {
  const { put, raw, run, read } = fixture(t);
  const id = run('sync').summary.syncTs;
  const before = read('hub/state.json');
  put('.claude/skills/sample/SKILL.md', 'edited outside');
  assert.match(raw('rollback', id).stderr, /Changed since sync/);
  assert.equal(read('hub/state.json'), before);
  assert.equal(read('.claude/skills/sample/SKILL.md'), 'edited outside');
});

test('late write failure restores earlier hub and target edits', (t) => {
  const { put, p, raw, run, read } = fixture(t);
  run('sync');
  const before = read('hub/state.json');
  put('.codex/skills/sample/SKILL.md', '# updated');
  put('.codex/prompts/blocked.md', 'cannot fit');
  put('.claude/commands', 'regular file blocks directory');
  assert.notEqual(raw('sync').status, 0);
  assert.equal(read('hub/state.json'), before);
  assert.equal(read('.claude/skills/sample/SKILL.md'), '# sample');
  assert.equal(read('hub/skills/sample/content/SKILL.md'), '# sample');
  assert.equal(run('history').length, 1);
  assert.ok(!fs.existsSync(p('hub/.writer.lock')));
});

test('parallel writers and stale owner recovery', async (t) => {
  const { put, run, concurrent, p } = fixture(t);
  put('hub/.writer.lock/2147483646-old', '');
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      concurrent('memory', 'add', '--title=record' + i, '--body=distinct example ' + i)
    )
  );
  const records = run('memory', 'list');
  for (let i = 0; i < 6; i++) assert.ok(records.some((r) => r.title === 'record' + i));
  assert.equal(new Set(run('history').map((x) => x.id)).size, 6);
  assert.ok(!fs.existsSync(p('hub/.writer.lock')));
});

test('doctor identifies invalid client JSON without changing it', (t) => {
  const { put, run, raw, read } = fixture(t);
  run('sync');
  put('.gemini/settings.json', '{"theme":}');
  const r = raw('doctor');
  assert.equal(r.status, 1);
  const checks = JSON.parse(r.stdout);
  assert.ok(checks.some((x) => x.id === 'gemini' && !x.ok));
  assert.equal(checks.find((x) => x.id === 'node').level, 'ok');
  assert.equal(read('.gemini/settings.json'), '{"theme":}');
});

test('dry-run and real file plans match and preview creates no hub', (t) => {
  const { put, p, run } = fixture(t);
  put('.codex/prompts/foo.md', 'Hello command');
  const project = (r) => r.report.changes.map(({ path, action, after }) => [path, action, after]);
  const preview = project(run('sync', '--dry-run', '--with-report'));
  assert.equal(fs.existsSync(p('hub')), false);
  assert.deepEqual(project(run('sync', '--with-report')), preview);
});

test('disabled persistent backups retain error recovery but disable manual rollback', (t) => {
  const { put, read, run, raw } = fixture(t);
  run('sync');
  const cfg = JSON.parse(read('hub/hub.json'));
  cfg.policy.backup = false;
  put('hub/hub.json', JSON.stringify(cfg));
  put('.codex/skills/sample/SKILL.md', '# revision 2');
  const id = run('sync').summary.syncTs;
  assert.equal(run('diff', id).recoverable, false);
  assert.match(raw('rollback', id).stderr, /Backups disabled/);
  put('.codex/skills/sample/SKILL.md', '# revision 3');
  put('.codex/prompts/fail.md', 'cannot fit');
  put('.claude/commands', 'file');
  assert.notEqual(raw('sync').status, 0);
  assert.equal(read('.claude/skills/sample/SKILL.md'), '# revision 2');
});

test('corrupt history backup blocks the whole rollback', (t) => {
  const { put, read, run, raw } = fixture(t);
  run('sync');
  put('.codex/skills/sample/SKILL.md', '# revision 2');
  const id = run('sync').summary.syncTs;
  const old = run('diff', id).files.find((c) => c.file.endsWith('SKILL.md')).before;
  put('hub/history/objects/' + old, 'broken backup');
  assert.match(raw('rollback', id).stderr, /Invalid backup/);
  assert.equal(read('.claude/skills/sample/SKILL.md'), '# revision 2');
});

test('rollback refuses an adapter made pull-only after synchronization', (t) => {
  const { put, read, run, raw } = fixture(t);
  run('sync');
  put('.codex/skills/sample/SKILL.md', '# revision 2');
  const id = run('sync').summary.syncTs;
  const cfg = JSON.parse(read('hub/hub.json'));
  cfg.agents.claude = { direction: 'pull' };
  put('hub/hub.json', JSON.stringify(cfg));
  assert.match(raw('rollback', id).stderr, /outside current writable roots/);
  assert.equal(read('.claude/skills/sample/SKILL.md'), '# revision 2');
});

test('init preview never creates a hub and init JSON is a single document', (t) => {
  const { run, p } = fixture(t);
  assert.equal(run('init', '--dry-run').summary.dryRun, true);
  assert.equal(fs.existsSync(p('hub')), false);
  const preview = run('init', '--dry-run', '--force', '--no-sync');
  assert.equal(preview.wouldCreate, true);
  assert.equal(fs.existsSync(p('hub')), false);
  assert.equal(run('init', '--no-sync').created, true);
  assert.equal(run('init').summary.dryRun, false);
});

test('init preview leaves existing files and directory entries untouched', (t) => {
  const { run, p } = fixture(t);
  run('init', '--no-sync');
  const snapshot = () => fs.readdirSync(p('hub'), { recursive: true }).sort().map((f) => {
    const file = p('hub/' + f);
    return [f, fs.statSync(file).isFile() ? fs.readFileSync(file, 'hex') : null];
  });
  const before = snapshot();
  assert.equal(run('init', '--force', '--dry-run').summary.dryRun, true);
  assert.deepEqual(snapshot(), before);
});

test('transient stale-ticket sharing violations retry without losing the writer', async (t) => {
  const { p, put } = fixture(t);
  const oldHome = process.env.AGENTMESH_HOME;
  const stale = p('hub/.writer.lock/2147483646-old');
  const unlink = fs.unlinkSync;
  const { withLock } = await import('../src/transaction.mjs');
  let attempts = 0;
  let writes = 0;
  try {
    process.env.AGENTMESH_HOME = p('hub');
    put('hub/.writer.lock/2147483646-old', '');
    fs.unlinkSync = file => {
      if (file === stale && ++attempts === 1) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      return unlink(file);
    };
    withLock(() => { writes++; });
    assert.equal(attempts, 2);
    assert.equal(writes, 1);
    assert.ok(!fs.existsSync(p('hub/.writer.lock')));
  } finally {
    fs.unlinkSync = unlink;
    if (oldHome === undefined) delete process.env.AGENTMESH_HOME;
    else process.env.AGENTMESH_HOME = oldHome;
  }
});
