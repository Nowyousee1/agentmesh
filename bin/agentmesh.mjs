#!/usr/bin/env node
import { history, diff, rollback, withLock, transaction } from '../src/transaction.mjs';
import { activeAdapters } from '../src/registry.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as X from '../src/fsx.mjs';
import { hubPaths, loadHub, saveHub, initHub, isInitialized, expand, defaultHubConfig } from '../src/config.mjs';
import { collectStatus, runSync, listConflicts, resolveConflict } from '../src/sync.mjs';
import { listHubSkills } from '../src/skills.mjs';
import { loadServersDoc, saveServersDoc, hashServer } from '../src/mcpsync.mjs';
import { sanitizeServer, maskServer } from '../src/secrets.mjs';
import { loadRecords, searchRecords, addUserMemory, buildIndex } from '../src/memory.mjs';
import { listBundles, buildPluginPackage } from '../src/plugins.mjs';
import { buildWorkbuddyPlugin, registerWorkbuddyPluginDir, REPO_ROOT } from '../src/wbplugin.mjs';
import { startMcpServer } from '../src/mcp-server.mjs';
import { nowIso } from '../src/util.mjs';
import { createAdapters } from '../src/registry.mjs';
import {
  discoverCustomAgents,
  descriptorFromFlags,
  saveCustomDescriptor,
  removeCustomDescriptor,
  agentsDDir
} from '../src/customagents.mjs';

const VERSION = '0.2.3';

function parseArgs(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else flags[key] = true;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

function out(s = '') {
  process.stdout.write(s + '\n');
}

function printJson(obj) {
  out(JSON.stringify(obj, null, 2));
}

function printSummary(summary, report, flags) {
  if (flags.json) {
    printJson({ summary, report: flags['with-report'] ? report : undefined });
    return;
  }
  const tag = summary.dryRun ? '（预览，未写入任何文件）' : '';
  out(`agentmesh 同步${tag}`);
  out(`  涉及 agent: ${summary.agents.join(', ') || '（无）'}`);
  out(`  导入: 技能 ${summary.imported.skills} / MCP ${summary.imported.mcp} / 记忆 ${summary.imported.memory} / 命令 ${summary.imported.commands} / 子代理 ${summary.imported.agents}`);
  out(`  导出: 技能 ${summary.exported.skills} / MCP ${summary.exported.mcp} / 记忆块 ${summary.exported.memory} / 命令 ${summary.exported.commands} / 子代理 ${summary.exported.agents}`);
  out(`  插件: 清单 ${summary.plugins} 个，可移植包 ${summary.bundledPlugins} 个，本机快照 ${summary.localSnapshots ?? 0} 个；Hooks 快照 ${summary.hooks} 个`);
  out(`  跳过 ${summary.skipped} 项，文件改动 ${summary.changes} 处，错误 ${summary.errors} 个`);
  if (summary.conflicts > 0) {
    out('');
    out(`⚠ 待处理冲突 ${summary.conflicts} 项（需你决定：跳过不装 / 自动改写兼容）：`);
    for (const c of report.conflicts) out(`  - [${c.id}] ${c.detail}`);
    out('  处理方式: agentmesh resolve <id> --skip   或   agentmesh resolve <id> --adapt');
  }
  if (report.missingSecrets.length) {
    out('');
    out(`ℹ 以下 agent 缺少 MCP 密钥（未跨端复制，请自行补齐）：`);
    for (const m of report.missingSecrets) out(`  - ${m.agent} / ${m.server}: ${m.keys.join(', ')}`);
  }
  if (report.manual.length) {
    out('');
    out('ℹ 需手动导入:');
    for (const m of report.manual) out(`  - ${m.agent}: ${m.file}（${m.count} 条）`);
  }
  if (report.errors.length) {
    out('');
    out('✗ 错误:');
    for (const e of report.errors) out(`  - [${e.agent}/${e.phase}] ${e.error}`);
  }
}

function cmdInit(flags) {
  const dryRun = Boolean(flags['dry-run']);
  const res = dryRun
    ? { root: hubPaths().root, dryRun, wouldCreate: !isInitialized() }
    : initHub({ force: Boolean(flags.force) });
  if (!flags.json) {
    const status = dryRun ? (res.wouldCreate ? '预览，将初始化' : '预览，已存在') : (res.created ? '已初始化' : '已存在');
    out('agentmesh hub: ' + res.root + '（' + status + '）');
  }
  if (flags['no-sync']) return flags.json ? printJson(res) : undefined;
  const { summary, report } = runSync({ dryRun });
  printSummary(summary, report, flags);
}

function cmdStatus(flags) {
  const st = collectStatus();
  if (flags.json) {
    printJson(st);
    return;
  }
  out('agentmesh 状态');
  out(`  总库        ${st.hub}${st.initialized ? '' : '（未初始化，运行 agentmesh init）'}`);
  out(`  上次同步    ${st.lastSyncAt ?? '从未'}`);
  out(`  最近成功    ${st.lastSuccessAt ?? '暂无记录'}，失败端: ${st.failedAgents.join(', ') || '无'}`);
  out('  同步触发    显式调用或 MCP 启动时（可关闭），不持续监听');
  out(`  总库内容    技能 ${st.hubCounts.skills} / MCP ${st.hubCounts.mcpServers} / 记忆 ${st.hubCounts.memoryRecords} / 插件 ${st.hubCounts.plugins}（可移植包 ${st.hubCounts.pluginBundles}）`);
  out(`  冲突        待处理 ${st.conflicts.pending} / 已跳过 ${st.conflicts.skipped} / 已合并 ${st.conflicts.adapted}`);
  out('  Agent:');
  for (const a of st.agents) {
    const state = a.detected ? (a.enabled ? `已发现 (${a.direction})` : '已发现但被禁用') : '未安装';
    out(`    ${a.detected && a.enabled ? '●' : '○'} ${a.id.padEnd(10)} ${a.label.padEnd(22)} ${state.padEnd(18)} 技能 ${a.skills}  ${a.home}`);
  }
}

function discoverCandidatesForStatus(st) {
  try {
    return discoverCustomAgents({
      knownIds: st.agents.map((a) => a.id),
      knownHomes: st.agents.map((a) => a.home)
    });
  } catch {
    return [];
  }
}

function cmdAgents(flags) {
  const st = collectStatus();
  const candidates = flags['no-discover'] ? [] : discoverCandidatesForStatus(st);
  if (flags.json) {
    printJson(st.agents);
    return;
  }
  out('适配器（自动探测）');
  for (const a of st.agents) {
    const caps = Object.entries(a.capabilities).filter(([, v]) => v).map(([k]) => k).join(',');
    const tag = a.kind === 'custom' ? ' [自定义]' : '';
    out(`  ${a.id.padEnd(13)} ${(a.label + tag).padEnd(28)} ${a.detected ? '已发现' : '未安装'}  能力: ${caps || '—'}  MCP: ${a.mcpMode}`);
    out(`                home: ${a.home}`);
  }
  if (candidates.length) {
    out('');
    out(`提示: 发现 ${candidates.length} 个未接入的自定义 agent 候选（${candidates.map((c) => c.id).join(', ')}）`);
    out('      运行 agentmesh agent discover 查看接入命令（不会自动写入任何目录）。');
  }
}

function cmdAgent(positional, flags) {
  const sub = positional[0] ?? 'list';
  if (sub === 'list') return cmdAgents(flags);
  if (sub === 'discover') {
    const cfg = isInitialized() ? loadHub() : defaultHubConfig();
    const adapters = createAdapters(cfg);
    const cands = discoverCustomAgents({
      knownIds: adapters.map((a) => a.id),
      knownHomes: adapters.map((a) => a.home)
    });
    if (flags.json) {
      printJson(cands);
      return;
    }
    if (!cands.length) {
      out('没有发现新的自定义 agent 候选。');
      out('如果你的自制 harness 不符合常见约定，可直接声明: agentmesh agent add <id> --home=<目录> [--skills=skills] [--mcp=mcp.json] [--memory=AGENTS.md]');
      return;
    }
    out('发现可能可接入的自定义 agent / harness（只读扫描，尚未写入任何配置）：');
    for (const c of cands) {
      const hints = [
        c.hints.skillsDir && 'skills',
        c.hints.mcp && `mcp:${c.hints.mcp.file}(${c.hints.mcp.format})`,
        c.hints.memoryFile && `memory:${c.hints.memoryFile}`,
        c.hints.commandsDir && 'commands',
        c.hints.pluginsDir && 'plugins'
      ]
        .filter(Boolean)
        .join(', ');
      out(`  - ${c.id.padEnd(16)} ${c.label}  ${c.home}`);
      out(`      识别到: ${hints}`);
      out(`      接入:   agentmesh agent add ${c.id} --home="${c.home}" --auto`);
    }
    return;
  }
  if (sub === 'add') {
    if (!isInitialized()) initHub();
    const id = String(positional[1] ?? flags.id ?? '').toLowerCase();
    if (!id) {
      throw new Error(
        '用法: agentmesh agent add <id> --home=<dir> [--auto] [--label=..] [--env=VAR] [--skills=skills] [--mcp=mcp.json] [--mcp-format=mcpServers] [--memory=AGENTS.md] [--memory-dir=rules] [--commands=commands] [--plugins=plugins/cache]'
      );
    }
    const desc = descriptorFromFlags(id, flags);
    const saved = saveCustomDescriptor(desc);
    if (flags.json) {
      printJson({ ...saved, next: '运行 agentmesh sync 生效' });
      return;
    }
    out(`已保存自定义 agent「${desc.label}」(${desc.id}) → ${saved.file}`);
    out(`  home: ${expand(desc.home)}`);
    const caps = [
      desc.skillsDir && `skills=${desc.skillsDir}`,
      desc.mcp && `mcp=${desc.mcp.file}(${desc.mcp.format})`,
      (desc.memoryFile || desc.memoryImportDirs) && `memory=${desc.memoryFile ?? desc.memoryImportDirs?.join(',')}`,
      desc.commandsDir && `commands=${desc.commandsDir}`,
      desc.pluginsDir && `plugins=${desc.pluginsDir}`
    ].filter(Boolean);
    out(`  能力: ${caps.join(' / ') || '（未识别到任何目录，请用 --skills/--mcp/--memory 手动指定）'}`);
    out('下一步: 运行 agentmesh sync，让总库收编并对接这个 agent。');
    return;
  }
  if (sub === 'remove') {
    const id = String(positional[1] ?? '').toLowerCase();
    if (!id) throw new Error('用法: agentmesh agent remove <id>');
    const removed = removeCustomDescriptor(id);
    if (flags.json) return printJson({ id, removed });
    out(removed ? `已移除自定义 agent: ${id}` : `没有找到自定义 agent: ${id}`);
    return;
  }
  if (sub === 'template') {
    const tpl = {
      id: 'myharness',
      label: 'My Harness',
      home: '~/.myharness',
      envVar: 'MYHARNESS_HOME',
      skillsDir: 'skills',
      mcp: { file: 'mcp.json', format: 'mcpServers' },
      memoryFile: 'AGENTS.md',
      memoryImportDirs: ['rules'],
      commandsDir: 'commands',
      pluginsDir: 'plugins/cache',
      pluginManifests: ['plugin.json']
    };
    out(`# 保存到 ${agentsDDir()}/myharness.json，或运行 agentmesh agent add myharness --home=~/.myharness --auto`);
    printJson(tpl);
    return;
  }
  throw new Error('用法: agentmesh agent <list|discover|add|remove|template>');
}

function cmdSync(flags) {

  const { summary, report } = runSync({ dryRun: Boolean(flags['dry-run']) });
  printSummary(summary, report, flags);
}

function cmdConflicts(flags) {
  const list = listConflicts({ pendingOnly: Boolean(flags.pending) });
  if (flags.json) {
    printJson(list);
    return;
  }
  if (!list.length) {
    out('没有冲突记录。');
    return;
  }
  for (const c of list) {
    out(`[${c.status}] ${c.id} — ${c.detail}`);
    out(`    涉及: ${Object.keys(c.agents ?? {}).join(', ') || '—'}  创建: ${c.createdAt}`);
  }
}

function cmdResolve(positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('用法: agentmesh resolve <冲突id> --skip | --adapt');
  const strategy = flags.adapt ? 'adapt' : flags.skip ? 'skip' : flags.strategy;
  if (!strategy) throw new Error('请指定 --skip（跳过不装）或 --adapt（自动改写兼容）');
  const res = resolveConflict(id, strategy);
  out(JSON.stringify(res, null, 2));
}

function cmdSkill(positional, flags) {
  const sub = positional[0];
  const paths = hubPaths();
  if (sub === 'list') {
    const skills = listHubSkills(paths).map((s) => ({ name: s.name, source: s.meta.source, sources: s.meta.sources, description: s.meta.description }));
    if (flags.json) return printJson(skills);
    out(`共享技能 ${skills.length} 个：`);
    for (const s of skills) out(`  ${s.name.padEnd(32)} ${(s.sources ?? []).join('+').padEnd(18)} ${String(s.description ?? '').slice(0, 70)}`);
    return;
  }
  if (sub === 'show') {
    const name = positional[1];
    if (!name) throw new Error('用法: agentmesh skill show <name>');
    const file = path.join(paths.skills, name, 'content', 'SKILL.md');
    if (!X.isFile(file)) throw new Error(`没有这个技能: ${name}`);
    out(X.readText(file));
    return;
  }
  throw new Error('用法: agentmesh skill <list|show>');
}

function cmdMcp(positional, flags) {
  const sub = positional[0];
  const paths = hubPaths();
  initHub();
  const doc = loadServersDoc(paths);
  if (sub === 'list') {
    const list = Object.values(doc.servers).map(maskServer);
    if (flags.json) return printJson(list);
    for (const s of list) {
      const target = s.transport === 'stdio' ? `${s.command} ${(s.args ?? []).join(' ')}`.trim() : s.url;
      out(`${s.name.padEnd(16)} ${s.transport.padEnd(6)} sources=${(s.sources ?? []).join('+').padEnd(18)} ${String(target).slice(0, 70)}`);
    }
    return;
  }
  if (sub === 'add') {
    const name = flags.name ?? positional[1];
    if (!name) throw new Error('用法: agentmesh mcp add <name> --json=\'{"command":"...","args":[...]}\'');
    let raw;
    try {
      raw = JSON.parse(flags.json ?? '{}');
    } catch {
      throw new Error('--json 不是合法 JSON');
    }
    const canonical = sanitizeServer(name, {
      transport: raw.url ? 'http' : 'stdio',
      command: raw.command,
      args: raw.args,
      env: raw.env,
      cwd: raw.cwd,
      url: raw.url,
      enabled: raw.enabled,
      headers: raw.headers ?? raw.http_headers
    });
    doc.servers[name] = { ...canonical, sources: ['user'], updatedAt: nowIso() };
    saveServersDoc(paths, doc);
    out(`已写入总库 MCP 定义: ${name}（密钥已替换为引用占位）`);
    return;
  }
  if (sub === 'remove') {
    const name = flags.name ?? positional[1];
    if (!name || !doc.servers[name]) throw new Error('用法: agentmesh mcp remove <name>（名称不存在）');
    delete doc.servers[name];
    saveServersDoc(paths, doc);
    out(`已从总库移除 MCP 定义: ${name}（各端已有配置不会被自动删除）`);
    return;
  }
  throw new Error('用法: agentmesh mcp <list|add|remove>');
}

function cmdMemory(positional, flags) {
  const sub = positional[0];
  const paths = hubPaths();
  initHub();
  if (sub === 'list') {
    const recs = loadRecords(paths);
    if (flags.json) return printJson(recs.map((r) => ({ id: r.id, title: r.title, kind: r.kind, sources: r.sources, updated: r.updated })));
    out(`共享记忆 ${recs.length} 条：`);
    for (const r of recs) out(`  [${r.kind.padEnd(10)}] ${r.id.padEnd(30)} ${r.title}  (${(r.sources ?? []).join('+')})`);
    return;
  }
  if (sub === 'search') {
    const q = positional.slice(1).join(' ');
    if (!q) throw new Error('用法: agentmesh memory search <关键词>');
    const hits = searchRecords(loadRecords(paths), q, Number(flags.limit ?? 8));
    if (flags.json) return printJson(hits);
    for (const h of hits) {
      out(`[${h.kind}] ${h.title}  (score ${h.score}; ${h.sources.join('+')})`);
      out(`    ${h.gist}`);
    }
    return;
  }
  if (sub === 'add') {
    const title = flags.title;
    const body = flags.body;
    if (!title || !body) throw new Error('用法: agentmesh memory add --title="..." --body="..." [--kind=preference] [--scope=global] [--tags=a,b]');
    const cfg = loadHub();
    const ctx = { paths, cfg, dryRun: false, records: loadRecords(paths) };
    const res = addUserMemory(ctx, {
      title,
      body,
      kind: flags.kind,
      scope: flags.scope,
      tags: flags.tags ? String(flags.tags).split(/[,，]/).map((s) => s.trim()).filter(Boolean) : undefined
    });
    buildIndex(paths);
    if (!flags['no-sync']) runSync({ dryRun: false });
    out(JSON.stringify(res));
    return;
  }
  if (sub === 'show') {
    const id = positional[1];
    const rec = loadRecords(paths).find((r) => r.id === id);
    if (!rec) throw new Error(`没有这条记忆: ${id}`);
    out(JSON.stringify(rec, null, 2));
    return;
  }
  throw new Error('用法: agentmesh memory <list|search|add|show>');
}

function cmdPlugin(positional, flags) {
  const sub = positional[0];
  const paths = hubPaths();
  initHub();
  if (sub === 'list') {
    const bundles = listBundles(paths);
    const index = X.readJson(paths.pluginIndex, { plugins: {} });
    if (flags.json) return printJson({ index: index.plugins, bundles: bundles.map(({ contentDir, ...b }) => b) });
    out(`插件清单 ${Object.keys(index.plugins ?? {}).length} 个；可移植包 ${bundles.length} 个`);
    for (const p of Object.values(index.plugins ?? {})) {
      const agents = Object.entries(p.agents ?? {}).map(([a, v]) => `${a}@${v.version}`).join(', ');
      out(`  ${p.name.padEnd(24)} ${p.portable ? '可移植' : Object.values(p.agents).some(a => a.localOnly) ? '本机快照' : '仅清单'}  skills[${p.skills.join(',')}] mcp[${p.mcpServers.join(',')}]  来源: ${agents}`);
    }
    return;
  }
  if (sub === 'export') {
    const name = positional[1];
    if (!name) throw new Error('用法: agentmesh plugin export <name> --to=workbuddy,codex,claude');
    const bundle = listBundles(paths).find((b) => b.name === name);
    if (!bundle) throw new Error(`总库里没有可移植插件包: ${name}（先运行 agentmesh sync）`);
    const targets = String(flags.to ?? 'workbuddy,codex,claude').split(',').map((s) => s.trim()).filter(Boolean);
    const results = [];
    for (const target of targets) {
      const res = buildPluginPackage({ paths }, bundle, target);
      if (target === 'workbuddy') {
        const reg = registerWorkbuddyPluginDir(res.dir);
        results.push({ target, dir: res.dir, registered: reg.pluginDir });
      } else {
        results.push({ target, ...res });
      }
    }
    printJson(results);
    return;
  }
  throw new Error('用法: agentmesh plugin <list|export>');
}

function cmdInstallWorkbuddyPlugin(flags) {
  const built = buildWorkbuddyPlugin();
  const reg = registerWorkbuddyPluginDir(built.pluginDir);
  if (flags.json) return printJson(reg);
  out(`已把 WorkBuddy 插件「${reg.name} v${reg.version}」注册到本地市场 ${reg.marketplace}`);
  out(`  插件目录: ${reg.pluginDir}`);
  out(`  市场清单: ${path.join(reg.marketRoot, '.codebuddy-plugin', 'marketplace.json')}${reg.backup ? `（原文件已备份: ${reg.backup}）` : ''}`);
  out('下一步：打开 WorkBuddy → 插件/市场 → 本地（workbuddy-plugins-local）→ 安装「AgentMesh 共享层」。');
  out('首次加载时插件会启动 agentmesh MCP 服务器并自动执行一次同步。');
}

function cmdDoctor(flags) {
  const checks = [];
  let st;
  try { st = collectStatus(); }
  catch (e) {
    checks.push({ level: 'bad', id: 'hub', ok: false, msg: e.message });
    process.exitCode = 1;
    return flags.json ? printJson(checks) : out(e.message);
  }
  const add = (level, id, ok, msg) => checks.push({ level, id, ok, msg });
  const [major,minor] = process.versions.node.split('.').map(Number);
  for (const a of activeAdapters(st.initialized ? loadHub() : defaultHubConfig())) {
    if (!a.capabilities.mcp) continue;
    try {
      const {servers} = a.readMcp();
      for (const [name, raw] of Object.entries(servers ?? {})) sanitizeServer(name,raw);
      add('ok', a.id, true, 'MCP configuration readable');
    }
    catch { add('bad', a.id, false, 'Invalid or sensitive MCP configuration; check original file'); }
  }
  if (st.initialized) {
    for (const key of ['state','conflicts','mcpServers','pluginIndex','memoryIndex']) {
      try { X.readConfigJson(hubPaths()[key]); }
      catch { add('bad',key,false,'Invalid hub JSON: '+key); }
    }
  }
  const nodeOk = major > 22 || (major === 22 && minor >= 5);
  add(nodeOk ? 'ok' : 'bad', 'node', nodeOk, `Node ${process.version}（需要 >= 22.5）`);
  add(isInitialized() ? 'ok' : 'bad', 'hub', isInitialized(), isInitialized() ? `总库已初始化: ${st.hub}` : '总库未初始化，运行 agentmesh init');
  const detected = st.agents.filter((a) => a.detected);
  add(detected.length ? 'ok' : 'warn', 'agents', detected.length > 0, `探测到 ${detected.length} 个 agent: ${detected.map((a) => a.id).join(', ') || '无'}`);
  add(st.conflicts.pending ? 'warn' : 'ok', 'conflicts', st.conflicts.pending === 0, st.conflicts.pending ? `有 ${st.conflicts.pending} 个待处理冲突` : '没有待处理冲突');
  if (checks.some(c => !c.ok && c.level === 'bad')) process.exitCode = 1;
  if (flags.json) return printJson(checks);
  out('agentmesh doctor');
  for (const c of checks) out(`  ${c.ok ? '✓' : c.level === 'warn' ? '!' : '✗'} [${c.id}] ${c.msg}`);
}

function help() {
  out(`agentmesh ${VERSION} — 本机所有 AI agent 的共享层（技能 / MCP / 记忆 / 插件）

用法:
  agentmesh init [--force] [--no-sync] [--dry-run] [--json]   初始化总库 ~/.agentmesh 并首次同步
  agentmesh history [--json]             同步及回滚历史
  agentmesh diff [id] [--json]           文件路径、动作和哈希，不展示正文
  agentmesh rollback <id> [--json]       核对现状后撤销指定事务
  agentmesh scan                         只读：查看探测到的 agent 与总库状态
  agentmesh status [--json]              总览
  agentmesh agents [--json]              列出适配器与探测结果
  agentmesh agent list                   同 agents（含自定义 agent）
  agentmesh agent discover [--json]      只读扫描：发现符合常见约定但未内置的自定义 harness
  agentmesh agent add <id> --home=<dir> [--auto] [--skills=..] [--mcp=..] [--memory=..]
                                         声明一个自定义 agent / harness（保存到 ~/.agentmesh/agents.d/）
  agentmesh agent remove <id>            移除自定义 agent
  agentmesh agent template               打印自定义 agent 配置模板
  agentmesh sync [--dry-run] [--json]    全量同步（导入 + 导出，写前备份）
  agentmesh conflicts [--pending]        列出冲突
  agentmesh resolve <id> --skip|--adapt  处理冲突：跳过不装 / 自动改写兼容
  agentmesh skill list|show <name>       共享技能
  agentmesh mcp list|add|remove          共享 MCP 定义（密钥只存引用占位）
  agentmesh memory list|search <q>|add --title=T --body=B|show <id>
  agentmesh plugin list|export <name> --to=workbuddy,codex,claude
  agentmesh install-workbuddy-plugin     构建并注册 WorkBuddy 插件到本地市场
  agentmesh doctor                       自检
  agentmesh mcp-serve                    启动 MCP stdio 服务器（给插件用）

数据目录: ${hubPaths().root}`);
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? 'help';
  const { positional, flags } = parseArgs(argv.slice(1));
  switch (cmd) {
    case 'history':
    case 'diff':
    case 'rollback': {
      const result = cmd === 'history'
        ? history()
        : cmd === 'rollback' ? rollback(positional[0]) : diff(positional[0]);
      return printJson(result);
    }
    case 'init':
      return flags['dry-run'] ? cmdInit(flags) : withLock(() => cmdInit(flags));
    case 'scan':
    case 'status':
      return cmdStatus(flags);
    case 'agents':
      return cmdAgents(flags);
    case 'agent':
      return ['add','remove'].includes(positional[0]) ? withLock(() => cmdAgent(positional, flags)) : cmdAgent(positional, flags);
    case 'sync':
      return cmdSync(flags);
    case 'conflicts':
      return cmdConflicts(flags);
    case 'resolve':
      return cmdResolve(positional, flags);
    case 'skill':
      return cmdSkill(positional, flags);
    case 'mcp':
      return ['add','remove'].includes(positional[0])
        ? transaction('mcp ' + positional[0], () => cmdMcp(positional, flags))
        : withLock(() => cmdMcp(positional, flags));
    case 'memory':
      return positional[0] === 'add' ? transaction('memory add', () => cmdMemory(positional, flags)) : withLock(() => cmdMemory(positional, flags));
    case 'plugin':
      return positional[0] === 'export'
        ? transaction('plugin export', () => cmdPlugin(positional, flags))
        : withLock(() => cmdPlugin(positional, flags));
    case 'install-workbuddy-plugin':
      return withLock(() => cmdInstallWorkbuddyPlugin(flags));
    case 'doctor':
      return cmdDoctor(flags);
    case 'mcp-serve':
      return startMcpServer({ autoSync: process.env.AGENTMESH_MCP_AUTOSYNC !== '0' });
    case 'help':
    case '--help':
    case '-h':
      return help();
    case '--version':
      return out(VERSION);
    default:
      throw new Error(`未知命令: ${cmd}（运行 agentmesh help）`);
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`错误: ${err.message ?? err}\n`);
  process.exit(1);
}
