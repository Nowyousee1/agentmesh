import { transaction } from './transaction.mjs';
import readline from 'node:readline';
import path from 'node:path';
import { hubPaths, loadHub, initHub } from './config.mjs';
import { collectStatus, runSync, listConflicts, resolveConflict } from './sync.mjs';
import { listHubSkills } from './skills.mjs';
import { loadRecords, searchRecords, addUserMemory, buildIndex } from './memory.mjs';
import { truncate } from './util.mjs';
import { readTextIfExists } from './adapters/common.mjs';

const VERSION = '0.2.3';

function textResult(text) {
  return { content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text, null, 2) }] };
}

function toolList() {
  const ro = (title) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  const rw = (title, destructive = false) => ({ title, readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: false });
  return [
    {
      name: 'mesh_status',
      description: '查看 agentmesh 总览：已探测到的 agent、总库条目数（技能/MCP/记忆/插件）、待处理冲突、最近一次同步结果。用户问“同步了什么/现在什么状态/有哪些 agent”时使用。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: ro('agentmesh 状态')
    },
    {
      name: 'mesh_sync',
      description: '立即执行一次全量同步：把各 agent 新增/修改的技能、MCP 定义、记忆、命令、子代理收进总库，再把总库内容渲染给所有 agent（写入前自动备份，密钥不跨端复制）。返回摘要与待处理冲突列表。',
      inputSchema: { type: 'object', properties: { dry_run: { type: 'boolean', description: '只预览不写入' } }, additionalProperties: false },
      annotations: rw('执行同步')
    },
    {
      name: 'mesh_conflicts',
      description: '列出待处理的冲突（同一个技能/MCP/记忆在不同 agent 与总库内容不一致）。发现冲突时，按技能说明先问用户：跳过不装，还是自动改写兼容，然后调用 mesh_resolve。',
      inputSchema: { type: 'object', properties: { pending_only: { type: 'boolean' } }, additionalProperties: false },
      annotations: ro('列出冲突')
    },
    {
      name: 'mesh_resolve',
      description: '处理一个冲突。strategy=skip：不装/不覆盖，保留双方原样；strategy=adapt：自动合并改写成兼容版本并同步到各端（写入前备份）。必须先把两个选项告诉用户并得到选择。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: '冲突 id，如 skill:foo 或 mcp:bar' }, strategy: { type: 'string', enum: ['skip', 'adapt'] } },
        required: ['id', 'strategy'],
        additionalProperties: false
      },
      annotations: rw('处理冲突')
    },
    {
      name: 'mesh_skill_list',
      description: '列出总库里所有共享技能（名称、来源 agent、描述）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: ro('技能列表')
    },
    {
      name: 'mesh_skill_show',
      description: '读取总库里某个共享技能的完整 SKILL.md 内容。',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      annotations: ro('查看技能')
    },
    {
      name: 'mesh_memory_search',
      description: '在 agentmesh 共享记忆里按关键词检索（来源：Codex AGENTS.md、DSH、Claude、agentloom shared.md、用户写入等）。需要回忆用户偏好、既往结论、踩过的坑时优先用它。',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30 } },
        required: ['query'],
        additionalProperties: false
      },
      annotations: ro('检索记忆')
    },
    {
      name: 'mesh_memory_list',
      description: '列出共享记忆的条目（id、标题、类型、来源、更新时间），可按 kind 过滤。',
      inputSchema: { type: 'object', properties: { kind: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false },
      annotations: ro('记忆列表')
    },
    {
      name: 'mesh_memory_add',
      description: '向共享记忆写入一条新结论（写入 ~/.agentmesh/memory/，并刷新各端注入摘要）。同标题会原地更新。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          body: { type: 'string' },
          kind: { type: 'string', description: 'preference / lesson / rule / decision / milestone / note' },
          scope: { type: 'string', enum: ['global', 'project'] },
          tags: { type: 'array', items: { type: 'string' } }
        },
        required: ['title', 'body'],
        additionalProperties: false
      },
      annotations: rw('写入记忆')
    }
  ];
}

function handleTool(name, args = {}) {
  const paths = hubPaths();
  switch (name) {
    case 'mesh_status': {
      const st = collectStatus();
      const pending = listConflicts({ pendingOnly: true }).map((c) => ({ id: c.id, kind: c.kind, name: c.name, detail: c.detail }));
      return textResult({ ...st, pendingConflicts: pending });
    }
    case 'mesh_sync': {
      const { summary, report } = runSync({ dryRun: Boolean(args.dry_run) });
      return textResult({
        summary,
        conflicts: report.conflicts,
        missingSecrets: report.missingSecrets,
        manual: report.manual,
        errors: report.errors
      });
    }
    case 'mesh_conflicts': {
      const list = listConflicts({ pendingOnly: args.pending_only !== false }).map((c) => ({
        id: c.id,
        kind: c.kind,
        name: c.name,
        detail: c.detail,
        status: c.status,
        agents: Object.keys(c.agents ?? {})
      }));
      return textResult({ conflicts: list });
    }
    case 'mesh_resolve': {
      const res = resolveConflict(args.id, args.strategy);
      return textResult(res);
    }
    case 'mesh_skill_list': {
      const skills = listHubSkills(paths).map((s) => ({ name: s.name, source: s.meta.source, sources: s.meta.sources, description: truncate(s.meta.description ?? '', 160) }));
      return textResult({ count: skills.length, skills });
    }
    case 'mesh_skill_show': {
      const name = String(args.name ?? '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('非法技能名');
      const file = path.join(paths.skills, name, 'content', 'SKILL.md');
      const text = readTextIfExists(file);
      if (!text) throw new Error(`总库里没有技能: ${name}`);
      return textResult(text);
    }
    case 'mesh_memory_search': {
      const hits = searchRecords(loadRecords(paths), args.query, args.limit ?? 8);
      return textResult({ query: args.query, hits });
    }
    case 'mesh_memory_list': {
      let recs = loadRecords(paths);
      if (args.kind) recs = recs.filter((r) => r.kind === args.kind);
      const limit = args.limit ?? 60;
      return textResult({
        total: recs.length,
        entries: recs.slice(0, limit).map((r) => ({ id: r.id, title: r.title, kind: r.kind, sources: r.sources, updated: r.updated }))
      });
    }
    case 'mesh_memory_add': return transaction('memory add', () => {
      initHub();
      const cfg = loadHub();
      const ctx = { paths, cfg, dryRun: false, records: loadRecords(paths) };
      const res = addUserMemory(ctx, { title: args.title, body: args.body, kind: args.kind, scope: args.scope, tags: args.tags });
      buildIndex(paths);
      runSync({ dryRun: false });
      return textResult(res);
    });
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

export function startMcpServer({ autoSync = true, version = VERSION } = {}) {
  let startupSync = null;
  if (autoSync) {
    startupSync = new Promise((resolve) => {
      setImmediate(() => {
        try {
          const { summary } = runSync({ dryRun: false });
          resolve({ ok: true, summary });
        } catch (err) {
          resolve({ ok: false, error: String(err.message ?? err) });
        }
      });
    });
  } else {
    startupSync = Promise.resolve({ ok: true, skipped: true });
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const { id, method, params } = req;
    const isNotification = id === undefined || id === null;
    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2024-11-05',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'agentmesh', version }
          }
        });
        return;
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
      if (method === 'ping') {
        if (!isNotification) send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: toolList() } });
        return;
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments ?? {};
        const startup = await startupSync;
        const result = handleTool(toolName, args);
        if (toolName === 'mesh_status' && !startup.ok) {
          const status = JSON.parse(result.content[0].text);
          result.content[0].text = JSON.stringify({ ...status, startupError: startup.error });
        }
        send({ jsonrpc: '2.0', id, result });
        return;
      }
      if (!isNotification) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      if (!isNotification) {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `错误: ${String(err.message ?? err)}` }], isError: true }
        });
      }
    }
  });

  // EOF stops readline. Let pending startup work and buffered JSON-RPC writes drain naturally.
  return { startupSync };
}
