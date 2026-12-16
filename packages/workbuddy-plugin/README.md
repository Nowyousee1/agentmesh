# AgentMesh 共享层（WorkBuddy 插件）

在 WorkBuddy 安装本插件后，自带的本地 MCP 服务器 `agentmesh` 会在启动时自动扫描本机其他 agent（Codex、Claude Code、DSH、Cursor 等）并把它们的技能、MCP 定义、记忆、插件收进总库 `~/.agentmesh`，同时把总库内容渲染回各端。

## 前提

- 本机已安装 Node.js >= 22.5（插件通过 `node` 启动 MCP 服务器）。
- 其他 agent 的目录位于默认位置（`~/.codex`、`~/.claude`、`~/.dsh` 等）；非默认位置可在 `~/.agentmesh/hub.json` 的 `agents.<id>.home` 指定。

## 组件

- 1 个技能：`agentmesh`（说明工具用法与冲突处理流程）
- 1 个连接器：`agentmesh`（本地 stdio MCP：`mesh_status` / `mesh_sync` / `mesh_conflicts` / `mesh_resolve` / `mesh_skill_*` / `mesh_memory_*`）

## 手动排查

```bash
node "${PLUGIN_ROOT}/server/bin/agentmesh.mjs" status
node "${PLUGIN_ROOT}/server/bin/agentmesh.mjs" sync --dry-run
```
