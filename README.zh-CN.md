# agentmesh

[English](./README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg)](https://nodejs.org)
[![内置适配器: 18+](https://img.shields.io/badge/adapters-18%2B-60a5fa.svg)](#支持的-agent-与自动发现)

让一台电脑上所有 AI agent（Codex、WorkBuddy、Claude Code、DeepSeek Harness / DSH，以及 Cursor、Gemini CLI、OpenCode、Windsurf、Qwen Code 等）**共享同一份 skills、MCP 定义、memory、plugins、commands 与 subagents**。

核心场景：你原来一直用 Codex，里面装了一堆技能、MCP、记忆；新装了 WorkBuddy（空的）。只要在 WorkBuddy 里安装 agentmesh 插件，它就会自动扫描本机所有 agent，把 Codex 里的东西汇入总库 `~/.agentmesh`，再分发到 WorkBuddy —— 之后任意一端新增或修改，其他端自动跟进。

> 与作者之前的 [agentloom](https://github.com/Nowyousee1) 的区别：agentloom 是 Codex ⇄ DSH 的定向桥；agentmesh 是**多 agent、单一真源 + 双向回流**的共享层，并且原生提供 WorkBuddy 插件包与 MCP 工具。

## 它同步什么

| 类别 | 说明 | 写入方式 |
| --- | --- | --- |
| Skills | `SKILL.md` 及其资源文件，整目录镜像 | 各 agent 的 `skills/` |
| MCP 定义 | stdio / http / sse 定义；**密钥只留占位引用，不跨端复制明文** | Codex `config.toml`、WorkBuddy `mcp.json`、Claude `.claude.json` 等；DSH 只读，导出 `exports/dsh/connections.json` 手动导入 |
| Memory | 每条记忆一个 `memory/records/<id>.md`；从各 agent 的 `AGENTS.md` / `CLAUDE.md` / `MEMORY.md` / `GEMINI.md` 等按章节导入 | 渲染成标记块 `<!-- agentmesh:memory:start/end -->`（WorkBuddy 用 pointer 模式，避免撑爆用户记忆） |
| Plugins | 清单 `plugins/index.json` + 可移植插件包（含 skills/MCP、无二进制、≤5MB） | `plugin export <name> --to=workbuddy\|codex\|claude` 生成对应格式插件包 |
| Commands / Subagents | 各端 prompt/command/agent 定义 | 同步到支持该能力的 agent |
| Hooks | **仅快照备份**到 `assets/hooks/`，不跨端自动应用（语义差异太大） | — |

## 支持的 Agent 与自动发现

| Agent | 探测目录（可用环境变量覆盖） | skills | MCP | memory | plugins | 方向 |
| --- | --- | :-: | :-: | :-: | :-: | --- |
| Codex | `~/.codex`（`CODEX_HOME`） | ✅ | ✅ 读写 | ✅ `AGENTS.md` | ✅ | 双向 |
| WorkBuddy | `~/.workbuddy-ai`（`WORKBUDDY_CONFIG_DIR`） | ✅ | ✅ 读写 | ✅ `user-*-personal/MEMORY.md`（pointer） | ✅ | 双向 |
| Claude Code | `~/.claude` + `~/.claude.json`（`CLAUDE_CONFIG_DIR`） | ✅ | ✅ 读写 | ✅ `CLAUDE.md` | ✅ | 双向 |
| DeepSeek Harness (DSH) | `~/.dsh`（`DSH_HOME`） | ✅ | 只读（手动导入） | ✅ `AGENTS.md` | ✅ | 双向（MCP 手动） |
| TRAE（国内版 / 国际版） | `%APPDATA%/Trae CN/User` 或 `%APPDATA%/Trae/User`（`TRAE_HOME`） | — | ✅ 读写（`mcp.json`） | — | — | 双向 |
| Qoder | `~/.qoder`（`QODER_HOME`） | ✅ `skills/` | ✅ 读写（`mcp.json`） | — | — | 双向 |
| Qoder CN CLI | `~/.qoder-cn`（`QODER_CN_HOME`） | — | — | ✅ `AGENTS.md` + `rules/` | — | 双向 |
| ZCode（智谱 Z.ai） | `~/.zcode`（`ZCODE_HOME`） | — | ✅ 读写（`cli/config.json` → `mcp.servers`） | — | — | 双向 |
| AnythingLLM | `%APPDATA%/anythingllm-desktop/storage`（`ANYTHINGLLM_HOME`） | — | ✅ 读写（`plugins/anythingllm_mcp_servers.json`） | — | — | 双向 |
| Cline | `~/.cline/data` 或 VS Code globalStorage（`CLINE_HOME`） | — | ✅ 读写（`settings/cline_mcp_settings.json`） | — | — | 双向 |
| Roo Code | VS Code globalStorage `rooveterinaryinc.roo-cline`（`ROO_HOME`） | — | ✅ 读写（`settings/cline_mcp_settings.json`） | — | — | 双向 |
| Kilo Code | `~/.kilocode`（`KILO_HOME`） | — | ✅ 读写（`mcp.json`） | — | — | 双向 |
| Kiro | `~/.kiro`（`KIRO_HOME`） | ✅ `skills/` | ✅ 读写（`settings/mcp.json`） | ✅ `steering/*.md` | — | 双向 |
| Cursor | `~/.cursor` | ✅ `skills/` | ✅ 读写（`mcp.json`） | — | — | 双向 |
| Gemini CLI | `~/.gemini` | ✅ `skills/` | ✅ 读写（`settings.json`，`httpUrl`） | ✅ `GEMINI.md` | — | 双向 |
| OpenCode | `~/.config/opencode` 或 `~/.opencode` | ✅ `skills/` | ✅ 读写（`opencode.json`） | ✅ `AGENTS.md` | — | 双向 |
| Windsurf | `~/.codeium/windsurf` | — | ✅ 读写（`mcp_config.json`） | ✅ `memories/global_rules.md` | — | 双向 |
| Qwen Code | `~/.qwen` | ✅ `skills/` | ✅ 读写（`settings.json`，`httpUrl`） | ✅ `QWEN.md` | — | 双向 |

只探测实际存在的目录；未安装的 agent 自动忽略。总库位置可用 `AGENTMESH_HOME` 覆盖（默认 `~/.agentmesh`）。写回 MCP 时会保留各端自己的附加字段（例如 Cline 的 `timeout` / `disabled`、AnythingLLM 的 `anythingllm.autoStart`、ZCode 配置文件里的其他键）。

## 自制 Agent / Harness 怎么接入

内置列表不可能覆盖所有工具，而且不少开发者会自己写 agent 或 harness。agentmesh 提供三种方式，**都不用改 agentmesh 源码**：

### 1. 约定自动发现（只读）

很多自制 harness 已经遵循社区约定。`agentmesh agent discover` 会只读扫描主目录下的隐藏目录和 `%APPDATA%` 顶层目录，识别：

- 含 `mcpServers` 的 `mcp.json` / `.mcp.json` / `mcp_settings.json` / `cline_mcp_settings.json` / `settings/mcp.json` / `config/mcp.json`
- 含 `mcp.servers` 的 `cli/config.json`（ZCode 风格）
- `skills/<name>/SKILL.md`
- `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `MEMORY.md` / `QWEN.md`
- 带 `.md` 的 `steering/`、`rules/`、`memories/` 目录
- `commands/`、`plugins/cache/`

它只打印候选和可直接执行的接入命令，**不会自动注册或写入任何目录**。

### 2. 一条命令声明

```bash
agentmesh agent discover                                   # 查看候选
agentmesh agent add myharness --home=~/.myharness --auto   # 按识别到的约定自动填充
# 或者手动指定：
agentmesh agent add myharness --home=~/.myharness \
  --skills=skills --mcp=mcp.json --mcp-format=mcpServers \
  --memory=AGENTS.md --memory-dir=rules --commands=commands --plugins=plugins/cache \
  --env=MYHARNESS_HOME --label="My Harness"
agentmesh agent list                                       # 列表中显示 [自定义]
agentmesh agent remove myharness
agentmesh agent template                                   # 打印 JSON 模板
```

声明会保存到 `~/.agentmesh/agents.d/<id>.json`，下次 `agentmesh sync` 就会像内置 agent 一样从它导入、向它渲染。**声明之前不会往该 harness 目录写任何东西**。

### 3. 描述符字段（JSON）

```json
{
  "id": "myharness",
  "label": "My Harness",
  "home": "~/.myharness",
  "envVar": "MYHARNESS_HOME",
  "skillsDir": "skills",
  "mcp": { "file": "mcp.json", "format": "mcpServers" },
  "memoryFile": "AGENTS.md",
  "memoryImportDirs": ["rules"],
  "commandsDir": "commands",
  "pluginsDir": "plugins/cache",
  "pluginManifests": ["plugin.json"]
}
```

- 所有路径相对 `home`；`home` 支持 `~`、`%VAR%`、`${VAR}`。也可以把描述符直接写进 `~/.agentmesh/hub.json` 的 `customAgents: [...]`。
- `mcp.format` 可选：`mcpServers`（标准 `{ "mcpServers": {...} }`）、`gemini`（远程用 `httpUrl`）、`opencode`（`mcp` 映射，`type: local|remote`）、`zcode`（嵌套 `mcp.servers`）。
- 省略哪项能力，就对该 harness 关闭哪项能力。`memoryFile` 是共享记忆摘要块的渲染目标；`memoryImportDirs` 是额外导入的 Markdown 目录（按 `##` 章节拆成记忆）。
- 自定义 agent 同样支持按 agent 覆盖（`home`、`enabled`、`direction: both|pull|push|off`），写在 `~/.agentmesh/hub.json` 的 `agents.<id>` 里或用上面的环境变量。

## 工作方式

```
                 ┌──────────── 单一真源 ~/.agentmesh ────────────┐
                 │ skills/  mcp/servers.json  memory/records/   │
                 │ plugins/ assets/ conflicts.json  state.json  │
                 └──────▲──────────────────────────────┬────────┘
                导入(phase 1)                          导出(phase 2)
        ┌───────────────┼───────────────┐      ┌────────┼──────────────┐
     Codex          WorkBuddy        Claude   DSH    Cursor  Gemini  ...
```

每次 `sync`：

1. **导入**：读取每个 agent 的技能、MCP、记忆等，与总库比对。
   - 总库没有 → 收编（adopt）。
   - 与总库一致 → 记录 `sources`。
   - 某端改了自己的副本、总库没动 → 把改动回流进总库。
   - 两端都改了 / 首次见面就不一致 → 记为**冲突**，不擅自动任何一端。
2. **导出**：把总库内容渲染到各 agent。
   - 目标缺失 → 创建。
   - 目标副本自上次同步后没被改过（`observed` / `managed` 哈希匹配）→ 安全覆盖。
   - 目标被用户改过且与总库不同 → 记冲突，不动它。
3. **插件清单 / 可移植包 / hooks 快照 / 记忆索引**。

### 冲突处理（由你决定，二选一）

冲突按 `kind:name@agent` 独立记录，例如 `skill:pcb@workbuddy`、`mcp:node_repl@dsh`。

- `--skip`：**不装 / 不覆盖**。保留该 agent 的原副本，总库也不动它；之后同步一直跳过，除非该副本内容变了（指纹绑定）。
- `--adapt`：**自动改写兼容**。技能冲突 = 合并双方正文（追加 `## 兼容补充` 节）+ 资源取并集 + 规范化 frontmatter，合并结果写回总库并传播到所有 agent；MCP 冲突 = 合并定义（总库优先，补齐缺失字段），立即写回并传播。

```bash
agentmesh conflicts                  # 列出全部冲突及状态
agentmesh resolve skill:pcb@workbuddy --skip
agentmesh resolve skill:pcb@workbuddy --adapt
```

### 密钥策略

- 总库 `mcp/servers.json` **永不保存明文密钥**：检测到密钥字段/值时写成 `${env:NAME}` 占位引用。
- 导出到某端时：该端自己已有密钥值就保留自己的；没有就写占位符，并在同步报告 `missingSecrets` 里提示。
- 任何 agent 的密钥都不会被复制到另一个 agent。

### 备份与安全写入

- 所有写入先备份原文件到 `~/.agentmesh/backups/<syncTs>/<agentId>/<相对路径>`，再原子写入（临时文件 + rename）。
- 只改写 agentmesh 托管的内容（skills 目录、mcp 配置里托管的 server、memory 标记块等），不会重写用户的整份配置。
- 记忆标记块损坏或重复时拒绝改写并报错，不会静默覆盖。
- `sync --dry-run` 严格只读：只报告将要发生的改动，不创建总库、不碰任何 agent 目录。

## 安装与使用

要求 Node.js ≥ 22.5。

```bash
git clone https://github.com/Nowyousee1/agentmesh.git
cd agentmesh
node bin/agentmesh.mjs init            # 初始化 ~/.agentmesh/hub.json（并执行首次同步）
node bin/agentmesh.mjs scan            # 只读：看探测到哪些 agent、多少技能
node bin/agentmesh.mjs sync --dry-run  # 演练：不改任何文件，输出将要发生的事
node bin/agentmesh.mjs sync            # 正式同步
node bin/agentmesh.mjs status          # 总库计数、待处理冲突、上次同步摘要
node bin/agentmesh.mjs doctor          # 自检
```

常用命令：

```bash
agentmesh skill list                 # 总库技能列表
agentmesh skill show <name>
agentmesh mcp list | add <name> ... | remove <name>
agentmesh memory list | search <词> | add --title=.. --body=.. --kind=rule | show <id>
agentmesh plugin list
agentmesh plugin export <name> --to=workbuddy   # 也可 --to=codex / --to=claude
agentmesh agent discover | add | remove | list | template
```

### 在 WorkBuddy 中安装（加载即自动同步）

```bash
node scripts/build-workbuddy-plugin.mjs        # 把运行时代码打进 packages/workbuddy-plugin/server
node bin/agentmesh.mjs install-workbuddy-plugin # 注册到 WorkBuddy 本地插件市场
```

插件包 `packages/workbuddy-plugin/` 遵循 Agent Plugins 1.0.0 规范（`.codebuddy-plugin/plugin.json` + `mcp.json` + `skills/agentmesh/SKILL.md` + 图标），注册后位于 `~/.workbuddy-ai/plugins/marketplaces/workbuddy-plugins-local/agentmesh/`。插件加载时启动 stdio MCP 服务器并**在后台自动执行一次同步**（设 `AGENTMESH_MCP_AUTOSYNC=0` 可关闭自动同步）。

插件暴露的 MCP 工具：

| 工具 | 作用 |
| --- | --- |
| `mesh_status` | 总库状态、agent 列表、计数、待处理冲突 |
| `mesh_sync` | 立即执行一次同步 |
| `mesh_conflicts` | 列出冲突（可按 pending 过滤） |
| `mesh_resolve` | 处理冲突：`id` + `strategy: skip \| adapt`（插件提示词要求必须先问用户） |
| `mesh_skill_list` / `mesh_skill_show` | 浏览总库技能 |
| `mesh_memory_search` / `mesh_memory_list` / `mesh_memory_add` | 跨 agent 共享记忆的检索与写入 |

## 数据目录

```
~/.agentmesh/
  hub.json              配置（agents、policy、优先级、可选 customAgents）
  agents.d/*.json       自定义 agent / harness 描述符
  state.json            托管/观察哈希、哈希缓存
  conflicts.json        冲突及处理状态（按 kind:name@agent）
  skills/<name>/        content/ + mesh.json（来源、描述、哈希）
  mcp/servers.json      MCP 规范库（只含占位引用）
  memory/records/*.md   每条记忆一个文件（frontmatter + 正文）
  memory/index.json     记忆索引
  plugins/index.json    各端插件清单
  plugins/bundles/      可移植插件包
  assets/               commands / agents / hooks 快照
  exports/<agent>/      导出产物（DSH connections.json、插件包等）
  backups/<syncTs>/     被覆盖文件的备份
  last-sync.json        上次同步完整报告
  operations.jsonl      操作日志
```

## 开发与测试

```bash
npm test                 # node --test tests/agentmesh.test.mjs，全部在临时 HOME 沙箱里跑
```

测试覆盖：首次同步收编与密钥不泄漏、技能编辑回流传播、冲突 pending → skip（不重开）/ adapt（合并+备份+传播）、多 agent 同名冲突互不覆盖、MCP 冲突 adapt（含 DSH 只读手动导出）、记忆写入与检索、插件导出与 WorkBuddy 插件注册、MCP 服务器协议与自动同步、dry-run 不写任何文件、MCP 超时字段不引起同步振荡。

性能：约 1400 个技能目录 / 2.9 万文件的真实数据下，增量同步约 10–15 秒；技能哈希使用树签名缓存 + 单次遍历，插件包与扫描结果未变化时复用。

## 已知边界

- DSH 的 MCP 连接存放在内部存储里，agentmesh 不直接改写，只导出 `exports/dsh/connections.json` 供手动添加。
- 部分 agent 只开放了部分能力：TRAE、AnythingLLM 仅 MCP；Qoder CN CLI 仅记忆（其 `settings.json` 的 MCP 结构随版本变化，暂不写入）；ZCode 目前仅 MCP。
- YAML 配置型 agent（Continue、Goose）和自定义 JSON 结构的编辑器（Zed `context_servers`、Amp）暂未内置；JSON 类自制 harness 现在就可以用自定义描述符接入。
- Hooks 仅备份不跨端应用。
- 插件"同步"是清单索引 + 可移植包（无二进制、≤5MB、含 skills 或 MCP）；带原生二进制的大型插件只记清单，不搬运。
- 两个 agent 同时改了同一技能会产生冲突，需要人工选择 `skip` 或 `adapt`，不会自动猜。

## License

[MIT](./LICENSE)
