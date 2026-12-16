# agentmesh

**English** | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg)](https://nodejs.org)
[![Agents: 9](https://img.shields.io/badge/agents-9-60a5fa.svg)](#supported-agents-and-auto-discovery)

Give every AI coding agent on your machine — Codex, WorkBuddy, Claude Code, DeepSeek Harness (DSH), plus Cursor, Gemini CLI, OpenCode, Windsurf and Qwen Code — **one shared set of skills, MCP definitions, memory, plugins, commands and subagents**.

The typical story: you have been using Codex for months and it is full of skills, MCP servers and memories. Then you install WorkBuddy, which starts completely empty. Install the agentmesh plugin in WorkBuddy and it scans every local agent, pulls everything from Codex into the hub at `~/.agentmesh`, and renders it into WorkBuddy. From then on, add or edit something in any agent and the others follow automatically.

> Compared with the author's earlier [agentloom](https://github.com/Nowyousee1): agentloom is a point-to-point bridge between Codex and DSH; agentmesh is a **multi-agent, single-source-of-truth hub with two-way flow**, and ships a native WorkBuddy plugin package plus MCP tools.

## What it syncs

| Category | Details | Where it is written |
| --- | --- | --- |
| Skills | `SKILL.md` plus resource files, mirrored as whole directories | Each agent's `skills/` |
| MCP definitions | stdio / http / sse servers; **secrets are kept as placeholder references and never copied across agents** | Codex `config.toml`, WorkBuddy `mcp.json`, Claude `.claude.json`, etc.; DSH is read-only — exports `exports/dsh/connections.json` for manual import |
| Memory | One file per memory at `memory/records/<id>.md`; imported per section from each agent's `AGENTS.md` / `CLAUDE.md` / `MEMORY.md` / `GEMINI.md` etc. | Rendered as a marker block `<!-- agentmesh:memory:start/end -->` (WorkBuddy uses pointer mode so its user memory stays compact) |
| Plugins | Inventory at `plugins/index.json` + portable plugin bundles (skills/MCP only, no binaries, ≤ 5 MB) | `plugin export <name> --to=workbuddy\|codex\|claude` builds a package in that agent's layout |
| Commands / Subagents | Prompt / command / subagent definitions from each agent | Synced to agents that support the capability |
| Hooks | **Snapshot backup only** into `assets/hooks/`; never auto-applied across agents (semantics differ too much) | — |

## Supported agents and auto-discovery

| Agent | Directory probed (override with env var) | skills | MCP | memory | plugins | Direction |
| --- | --- | :-: | :-: | :-: | :-: | --- |
| Codex | `~/.codex` (`CODEX_HOME`) | ✅ | ✅ read/write | ✅ `AGENTS.md` | ✅ | two-way |
| WorkBuddy | `~/.workbuddy-ai` (`WORKBUDDY_CONFIG_DIR`) | ✅ | ✅ read/write | ✅ `user-*-personal/MEMORY.md` (pointer) | ✅ | two-way |
| Claude Code | `~/.claude` + `~/.claude.json` (`CLAUDE_CONFIG_DIR`) | ✅ | ✅ read/write | ✅ `CLAUDE.md` | ✅ | two-way |
| DeepSeek Harness (DSH) | `~/.dsh` (`DSH_HOME`) | ✅ | read-only (manual import) | ✅ `AGENTS.md` | ✅ | two-way (MCP manual) |
| Cursor / Gemini CLI / OpenCode / Windsurf / Qwen Code | their own config directories | — | ✅ (each one's `mcpServers` shape) | — | — | two-way |

Only directories that actually exist are probed; agents that are not installed are ignored. The hub location can be overridden with `AGENTMESH_HOME` (defaults to `~/.agentmesh`).

## How it works

```
                 ┌──────────── single source of truth ~/.agentmesh ────────────┐
                 │ skills/  mcp/servers.json  memory/records/                  │
                 │ plugins/ assets/ conflicts.json  state.json                 │
                 └──────▲──────────────────────────────────────────┬──────────┘
                 import (phase 1)                          export (phase 2)
        ┌───────────────┼───────────────┐          ┌───────────┼───────────────┐
     Codex          WorkBuddy        Claude       DSH      Cursor  Gemini  ...
```

Every `sync`:

1. **Import** — read each agent's skills, MCP servers, memory, etc. and compare with the hub.
   - Missing in the hub → adopt.
   - Identical to the hub → record `sources`.
   - An agent edited its own copy while the hub did not move → pull the edit back into the hub.
   - Both sides changed, or they differ on first sight → record a **conflict**; neither side is touched.
2. **Export** — render hub content into every agent.
   - Missing in the target → create.
   - Target copy untouched since the last sync (`observed` / `managed` hashes match) → safe to overwrite.
   - Target copy was modified by the user and differs from the hub → record a conflict, leave it alone.
3. **Plugin inventory / portable bundles / hooks snapshots / memory index**.

### Conflict handling (your call, one of two)

Conflicts are tracked per `kind:name@agent`, e.g. `skill:pcb@workbuddy` or `mcp:node_repl@dsh`.

- `--skip`: **do not install / do not overwrite**. Keep the agent's copy and leave the hub alone; later syncs keep skipping it until that copy's content changes (the decision is bound to a content fingerprint).
- `--adapt`: **rewrite into a compatible version**. Skill conflicts merge both bodies (appending a `## 兼容补充` section), union resources and normalize frontmatter, then write the result to the hub and propagate it everywhere. MCP conflicts merge the definitions (hub wins, missing fields are filled in) and propagate immediately.

```bash
agentmesh conflicts                  # list all conflicts and their status
agentmesh resolve skill:pcb@workbuddy --skip
agentmesh resolve skill:pcb@workbuddy --adapt
```

### Secret policy

- The hub at `mcp/servers.json` **never stores plaintext secrets**: detected secret keys/values are rewritten as `${env:NAME}` placeholders.
- When rendering to an agent: if that agent already has its own secret value, it is kept; otherwise the placeholder is written and reported under `missingSecrets`.
- Secrets never travel from one agent to another.

### Backups and safe writes

- Every write backs up the original file to `~/.agentmesh/backups/<syncTs>/<agentId>/<relative-path>` first, then writes atomically (temp file + rename).
- Only agentmesh-managed content is modified (skill directories, managed MCP servers in config files, memory marker blocks, etc.); your full config files are never rewritten.
- If a memory marker block is corrupted or duplicated, agentmesh refuses to rewrite it and reports an error instead of silently clobbering it.
- `sync --dry-run` is strictly read-only: it reports every change it would make without creating the hub or touching any agent directory.

## Install and usage

Requires Node.js ≥ 22.5.

```bash
git clone https://github.com/Nowyousee1/agentmesh.git
cd agentmesh
node bin/agentmesh.mjs init            # initialize ~/.agentmesh/hub.json (runs the first sync)
node bin/agentmesh.mjs scan            # read-only: which agents were detected, how many skills
node bin/agentmesh.mjs sync --dry-run  # preview: change nothing, report what would happen
node bin/agentmesh.mjs sync            # run a sync
node bin/agentmesh.mjs status          # hub counts, pending conflicts, last sync summary
node bin/agentmesh.mjs doctor          # self-check
```

Handy commands:

```bash
agentmesh skill list                 # list hub skills
agentmesh skill show <name>
agentmesh mcp list | add <name> ... | remove <name>
agentmesh memory list | search <query> | add --title=.. --body=.. --kind=rule | show <id>
agentmesh plugin list
agentmesh plugin export <name> --to=workbuddy   # also --to=codex / --to=claude
```

### Install in WorkBuddy (auto-sync on load)

```bash
node scripts/build-workbuddy-plugin.mjs         # bundle the runtime into packages/workbuddy-plugin/server
node bin/agentmesh.mjs install-workbuddy-plugin # register into WorkBuddy's local plugin marketplace
```

The plugin package in `packages/workbuddy-plugin/` follows the Agent Plugins 1.0.0 spec (`.codebuddy-plugin/plugin.json` + `mcp.json` + `skills/agentmesh/SKILL.md` + icon). After registration it lives at `~/.workbuddy-ai/plugins/marketplaces/workbuddy-plugins-local/agentmesh/`. When loaded, the plugin starts a stdio MCP server and **runs a sync in the background** (set `AGENTMESH_MCP_AUTOSYNC=0` to disable auto-sync).

MCP tools exposed by the plugin:

| Tool | Purpose |
| --- | --- |
| `mesh_status` | Hub status, agent list, counts, pending conflicts |
| `mesh_sync` | Run a sync now |
| `mesh_conflicts` | List conflicts (optionally pending only) |
| `mesh_resolve` | Resolve a conflict: `id` + `strategy: skip \| adapt` (the plugin prompt requires asking the user first) |
| `mesh_skill_list` / `mesh_skill_show` | Browse hub skills |
| `mesh_memory_search` / `mesh_memory_list` / `mesh_memory_add` | Search and add cross-agent shared memory |

## Data directory

```
~/.agentmesh/
  hub.json              config (agents, policy, priority)
  state.json            managed/observed hashes, hash cache
  conflicts.json        conflicts and resolution status (per kind:name@agent)
  skills/<name>/        content/ + mesh.json (source, description, hash)
  mcp/servers.json      canonical MCP library (placeholder references only)
  memory/records/*.md   one file per memory (frontmatter + body)
  memory/index.json     memory index
  plugins/index.json    plugin inventory across agents
  plugins/bundles/      portable plugin bundles
  assets/               commands / agents / hooks snapshots
  exports/<agent>/      generated exports (DSH connections.json, plugin packages, ...)
  backups/<syncTs>/     backups of overwritten files
  last-sync.json        full report of the last sync
  operations.jsonl      operation log
```

## Development and testing

```bash
npm test                 # node --test tests/agentmesh.test.mjs, all in temporary HOME sandboxes
```

Coverage: first-sync adoption and no secret leakage, skill edit propagation, conflict pending → skip (never reopens) / adapt (merge + backup + propagate), same-name conflicts in multiple agents tracked independently, MCP conflict adapt (including read-only DSH manual export), memory add + search, plugin export and WorkBuddy marketplace registration, MCP server protocol with auto-sync, dry-run writes nothing, and format-specific MCP timeout fields not causing sync oscillation.

Performance: on real data with ~1,400 skill directories and ~29k files, an incremental sync takes about 10–15 seconds. Skill hashing uses tree-signature caching with a single directory walk; unchanged plugin bundles and scans are reused.

## Known limits

- DSH keeps MCP connections in its internal storage; agentmesh never rewrites it and only exports `exports/dsh/connections.json` for manual import.
- Hooks are snapshotted for backup only, never applied across agents.
- Plugin "sync" is an inventory plus portable bundles (no binaries, ≤ 5 MB, containing skills or MCP); large plugins with native binaries are inventoried only.
- When two agents edit the same skill, a conflict is raised and a human picks `skip` or `adapt`; agentmesh does not guess.

## License

[MIT](./LICENSE)
