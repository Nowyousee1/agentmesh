import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

const cli = path.resolve('bin/agentmesh.mjs');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-conflicts-extra-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (rel) => path.join(home, rel);
  const put = (rel, content) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), content);
  };
  const read = (rel) => fs.readFileSync(file(rel), 'utf8');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd: home,
      env: {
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
      },
      encoding: 'utf8',
      timeout: 15000
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const sync = (...args) => run('sync', ...args);
  const conflicts = () => JSON.parse(read('.agentmesh/conflicts.json')).conflicts;
  return { home, file, put, read, run, sync, conflicts };
}

function memoryConflict(f, incoming = 'Incoming distinct memory body.') {
  f.put('.codex/AGENTS.md', '# Global\n\n## Shared title\n\nCanonical memory body.\n');
  f.put('.claude/CLAUDE.md', `# Global\n\n## Shared title\n\n${incoming}\n`);
  f.sync();
  return Object.values(f.conflicts()).find((c) => c.kind === 'memory');
}

test('memory adapt reads the complete source beyond the preview limit', (t) => {
  const f = fixture(t);
  const incoming = `Incoming ${'long body '.repeat(700)}END_OF_FULL_SOURCE`;
  const c = memoryConflict(f, incoming);
  assert.equal(f.run('resolve', c.id, '--adapt').status, 'adapted');
  const result = f.read(`.agentmesh/memory/records/${c.name}.md`);
  assert.ok(result.includes(incoming));
  assert.match(result, /Canonical memory body/);
});

for (const change of ['changed', 'missing']) {
  test(`memory adapt leaves ${change} source pending without hub edits`, (t) => {
    const f = fixture(t);
    const c = memoryConflict(f);
    const record = `.agentmesh/memory/records/${c.name}.md`;
    const before = f.read(record);
    if (change === 'changed')
      f.put('.claude/CLAUDE.md', '# Global\n\n## Shared title\n\nDifferent replacement body.\n');
    else fs.unlinkSync(f.file('.claude/CLAUDE.md'));
    assert.equal(f.run('resolve', c.id, '--adapt').status, 'pending');
    assert.equal(f.conflicts()[c.id].status, 'pending');
    assert.equal(f.read(record), before);
  });
}

test('resource conflict detection happens before copying any missing resource', (t) => {
  const f = fixture(t);
  for (const agent of ['codex', 'claude']) {
    f.put(`.${agent}/skills/demo/SKILL.md`, '# demo');
    f.put(`.${agent}/skills/demo/z-guide.md`, `Guide for ${agent}`);
  }
  f.put('.claude/skills/demo/a-new.md', 'Incoming resource must wait.');
  f.sync();
  const before = f.read('.agentmesh/skills/demo/content/z-guide.md');
  const result = f.run('resolve', 'skill:demo@claude', '--adapt');
  assert.equal(result.status, 'pending');
  assert.equal(f.read('.agentmesh/skills/demo/content/z-guide.md'), before);
  assert.equal(fs.existsSync(f.file('.agentmesh/skills/demo/content/a-new.md')), false);
  assert.deepEqual(f.conflicts()['skill:demo@claude'].resourceConflicts, ['z-guide.md']);
  assert.equal(f.read('.claude/skills/demo/z-guide.md'), 'Guide for claude');
});

test('adapt refuses a skill source modified after conflict discovery', (t) => {
  const f = fixture(t);
  f.put('.codex/skills/demo/SKILL.md', '# Canonical');
  f.put('.claude/skills/demo/SKILL.md', '# Incoming');
  f.sync();
  const before = f.read('.agentmesh/skills/demo/content/SKILL.md');
  f.put('.claude/skills/demo/SKILL.md', '# Incoming changed since discovery');
  assert.equal(f.run('resolve', 'skill:demo@claude', '--adapt').status, 'pending');
  assert.equal(f.read('.agentmesh/skills/demo/content/SKILL.md'), before);
});

test('manual convergence closes history and a later divergence reopens it', (t) => {
  const f = fixture(t);
  f.put('.codex/skills/demo/SKILL.md', '# Canonical');
  f.put('.claude/skills/demo/SKILL.md', '# Incoming');
  assert.equal(f.sync().summary.conflicts, 1);
  f.put('.claude/skills/demo/SKILL.md', '# Canonical');
  assert.equal(f.sync().summary.conflicts, 0);
  assert.equal(f.conflicts()['skill:demo@claude'].status, 'converged');
  // Both sides change after convergence, yielding a fresh independent conflict.
  f.put('.codex/skills/demo/SKILL.md', '# Changed canonical');
  f.put('.claude/skills/demo/SKILL.md', '# Changed incoming');
  assert.equal(f.sync().summary.conflicts, 1);
  assert.equal(f.conflicts()['skill:demo@claude'].status, 'pending');
});

test('pull-only skill adaptation merges into hub while preserving native bytes', (t) => {
  const f = fixture(t);
  f.sync();
  const cfg = JSON.parse(f.read('.agentmesh/hub.json'));
  cfg.agents.claude = { direction: 'pull' };
  f.put('.agentmesh/hub.json', JSON.stringify(cfg));
  f.put('.codex/skills/demo/SKILL.md', '# Canonical body');
  f.put('.claude/skills/demo/SKILL.md', '# Incoming body');
  f.sync();
  assert.equal(f.run('resolve', 'skill:demo@claude', '--adapt').status, 'adapted');
  assert.equal(f.read('.claude/skills/demo/SKILL.md'), '# Incoming body');
  const hub = f.read('.agentmesh/skills/demo/content/SKILL.md');
  assert.match(hub, /Canonical body/);
  assert.match(hub, /Incoming body/);
});

test('command and subagent preview matches actual targets actions and content hashes', (t) => {
  const f = fixture(t);
  f.put('.codex/prompts/sample.md', '# Sample command\nDo this.\n');
  f.put(
    '.claude/agents/helper.md',
    '---\nname: helper\ndescription: Useful helper\nmodel: example\n---\n\nRead and inspect.\n'
  );
  const preview = f.sync('--dry-run', '--with-report');
  assert.equal(fs.existsSync(f.file('.agentmesh')), false);
  const actual = f.sync('--with-report');
  const changes = (report) =>
    report.changes
      .filter((c) => /[/\\](?:agents|commands|prompts)[/\\]/.test(c.path))
      .map(({ agent, path: target, action, after }) => ({ agent, target, action, after }))
      .sort((a, b) => a.target.localeCompare(b.target));
  assert.ok(actual.summary.exported.commands > 0);
  assert.ok(actual.summary.exported.agents > 0);
  assert.deepEqual(preview.summary.exported, actual.summary.exported);
  assert.deepEqual(changes(preview.report), changes(actual.report));
});

test('memory digest is stable when imports share a millisecond and reload in ID order', async () => {
  const { makeRecord, digestRecords } = await import('../src/memory.mjs');
  const records = ['alpha', 'bravo', 'gamma'].map(title => makeRecord({
    title, body: 'sample', kind: 'note', source: 'codex', updated: '2026-01-01T00:00:00.001Z'
  }));
  const reloaded = [...records].sort((a, b) => a.id < b.id ? -1 : 1);
  for (const maxChars of [40, 6000]) {
    assert.deepEqual(digestRecords([...reloaded].reverse(), 'claude', { maxChars }),
      digestRecords(reloaded, 'claude', { maxChars }));
  }
});

test('explicit memory merge accepts the unchanged original but reopens edits', (t) => {
  const f = fixture(t);
  const c = memoryConflict(f);
  assert.equal(f.run('resolve', c.id, '--adapt').status, 'adapted');
  f.sync();
  assert.deepEqual(Object.values(f.conflicts()).filter(x => x.status === 'pending'), []);
  f.put('.codex/AGENTS.md', '# Global\n\n## Shared title\n\nChanged canonical memory body.\n');
  f.sync();
  assert.ok(Object.values(f.conflicts()).some(x => x.status === 'pending' && x.agent === 'codex'));
});
