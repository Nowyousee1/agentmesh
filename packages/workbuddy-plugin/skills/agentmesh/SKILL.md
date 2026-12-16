---
name: agentmesh
description: "跨 agent 共享层：让本机所有 AI agent（Codex、WorkBuddy、Claude Code、DSH 等）共用同一份技能、MCP 定义、记忆与插件。当用户提到 agentmesh、共享技能、同步 agent 数据、把 Codex 的技能/MCP/记忆弄到 WorkBuddy、查看/处理同步冲突、检索跨 agent 记忆时使用。"
---

# agentmesh：本机所有 agent 的共享层

`agentmesh` 把本机各个 agent 的技能、MCP 定义、记忆、插件、命令与子代理收进一个总库 `~/.agentmesh`，再渲染给每个 agent。**改一处，所有 agent 生效**；安装本插件后 MCP 服务器启动时会自动同步一次。

## 依赖的连接器

本插件自带 `agentmesh` 连接器（本地 stdio MCP 服务，无需授权）。它提供以下工具：

| 工具 | 用途 |
|---|---|
| `mesh_status` | 总览：探测到的 agent、总库条目数、待处理冲突、最近同步摘要 |
| `mesh_sync` | 立即全量同步（先收编各 agent 改动，再渲染到所有 agent；写入前自动备份） |
| `mesh_conflicts` | 列出待处理冲突（同一个技能/MCP/记忆在各端内容不一致） |
| `mesh_resolve` | 处理冲突：`strategy=skip` 不装/不覆盖；`strategy=adapt` 自动合并改写兼容 |
| `mesh_skill_list` / `mesh_skill_show` | 列出/读取总库里的共享技能 |
| `mesh_memory_search` / `mesh_memory_list` | 检索/列出共享记忆（来自 Codex AGENTS.md、DSH、Claude、agentloom 等） |
| `mesh_memory_add` | 向共享记忆写入新结论 |

## 什么时候主动用

- 用户问「有哪些技能 / 某个技能内容 / 别的 agent 有什么」→ `mesh_skill_list`、`mesh_skill_show`。
- 用户提到偏好、以前做过的决定、踩过的坑，而当前上下文没有 → 先 `mesh_memory_search`（可换 2–3 组关键词），不要凭印象回答。
- 用户说「同步一下 / 把 Codex 的 xxx 弄过来 / 看看有没有冲突」→ `mesh_sync`，然后汇报摘要与冲突。
- 用户给出一个值得长期记住的结论、偏好或约定 → `mesh_memory_add`（标题简洁、正文写清结论与原因）。

## 冲突处理（必须遵守）

同步后发现待处理冲突时，**先不要替用户决定**。把冲突列成简表（类型、名称、涉及哪些 agent、差异一句话），然后问用户二选一：

1. **跳过不装**：保留各端原样，不覆盖、不安装 → `mesh_resolve(id, "skip")`
2. **自动改写兼容**：合并/适配成各端都能用的版本并同步到所有 agent（会先备份）→ `mesh_resolve(id, "adapt")`

用户选定后逐个调用 `mesh_resolve`，再汇报处理结果。用户没有明确选择前，不要调用 `mesh_resolve`。

## 安全边界

- 只改写 agentmesh 托管的内容（总库渲染的技能/插件/托管块，以及总库里已跟踪的 MCP 条目），不碰用户手写内容。
- 写入任何 agent 目录前自动备份到 `~/.agentmesh/backups/<时间戳>/`。
- **密钥不跨端复制**：MCP 的 Token/API Key 只保留引用占位符；目标端缺密钥时会报告，提醒用户自行补齐。
- 不要手动编辑 `~/.agentmesh` 里的总库文件来「绕过」冲突；要改先 `mesh_sync` 或走 `mesh_resolve`。

## 数据位置

- 总库：`~/.agentmesh`（技能 `skills/`、MCP `mcp/servers.json`、记忆 `memory/`、插件 `plugins/`、冲突 `conflicts.json`、备份 `backups/`）
- 命令行入口（排查用）：`node "${PLUGIN_ROOT}/server/bin/agentmesh.mjs" status`（或全局 `agentmesh status`）
- 用户问「我的自制 agent / harness 能不能接入」时：先运行 `agentmesh agent discover`（只读）看是否符合常见约定；确认后让用户决定是否执行 `agentmesh agent add <id> --home=<目录> --auto` 写入 `~/.agentmesh/agents.d/`，再 `agentmesh sync`。不要擅自注册。
