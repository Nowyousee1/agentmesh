# agentmesh

**English** | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg)](https://nodejs.org)
[![Built-in adapters: 18](https://img.shields.io/badge/adapters-18%2B-60a5fa.svg)](#supported-agents-and-auto-discovery)

Give every AI coding agent on your machine — Codex, WorkBuddy, Claude Code, DeepSeek Harness (DSH), plus Cursor, Gemini CLI, OpenCode, Windsurf and Qwen Code — **one shared set of skills, MCP definitions, memory, plugins, commands and subagents**.

The typical story: you have been using Codex for months and it is full of skills, MCP servers and memories. Then you install WorkBuddy, which starts completely empty. Install the agentmesh plugin in WorkBuddy and it scans every local agent, pulls everything from Codex into the hub at `~/.agentmesh`, and renders it into WorkBuddy. Later edits propagate at the next sync. The MCP server syncs once on startup by default. Run `agentmesh sync` for immediate updates. There is no continuous file watcher.

> Compared with the author's earlier [agentloom](https://github.com/Nowyousee1): agentloom is a point-to-point bridge between Codex and DSH; agentmesh is a **multi-agent, single-source-of-truth hub with two-way flow**, and ships a native WorkBuddy plugin package plus MCP tools.

## Install with npm

Requires Node.js 22.5.0 or later. Install [@nowyousee1/agentmesh](https://www.npmjs.com/package/@nowyousee1/agentmesh) to get the `agentmesh` command.

```bash
npm install -g @nowyousee1/agentmesh
agentmesh --version
agentmesh init --dry-run
```

The preview leaves files untouched. Review the changes, then run `agentmesh init` to create the hub and sync for the first time. Run `agentmesh sync` for subsequent updates.

## What it syncs

| Category | Details | Where it is written |
| --- | --- | --- |
| Skills | `SKILL.md` plus resource files, mirrored as whole directories | Each agent's `skills/` |
| MCP definitions | stdio / http / sse servers; recognized credentials use placeholder references | Codex `config.toml`, WorkBuddy `mcp.json`, Claude `.claude.json`, etc.; DSH is read-only — exports `exports/dsh/connections.json` for manual import |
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
| TRAE (CN / international) | `%APPDATA%/Trae CN/User` or `%APPDATA%/Trae/User` (`TRAE_HOME`) | — | ✅ read/write (`mcp.json`) | — | — | two-way |
| Qoder | `~/.qoder` (`QODER_HOME`) | ✅ `skills/` | ✅ read/write (`mcp.json`) | — | — | two-way |
| Qoder CN CLI | `~/.qoder-cn` (`QODER_CN_HOME`) | — | — | ✅ `AGENTS.md` + `rules/` | — | two-way |
| ZCode (Z.ai) | `~/.zcode` (`ZCODE_HOME`) | — | ✅ read/write (`cli/config.json` → `mcp.servers`) | — | — | two-way |
| AnythingLLM | `%APPDATA%/anythingllm-desktop/storage` (`ANYTHINGLLM_HOME`) | — | ✅ read/write (`plugins/anythingllm_mcp_servers.json`) | — | — | two-way |
| Cline | `~/.cline/data` or VS Code globalStorage (`CLINE_HOME`) | — | ✅ read/write (`settings/cline_mcp_settings.json`) | — | — | two-way |
| Roo Code | VS Code globalStorage `rooveterinaryinc.roo-cline` (`ROO_HOME`) | — | ✅ read/write (`settings/cline_mcp_settings.json`) | — | — | two-way |
| Kilo Code | `~/.kilocode` (`KILO_HOME`) | — | ✅ read/write (`mcp.json`) | — | — | two-way |
| Kiro | `~/.kiro` (`KIRO_HOME`) | ✅ `skills/` | ✅ read/write (`settings/mcp.json`) | ✅ `steering/*.md` | — | two-way |
| Cursor | `~/.cursor` | ✅ `skills/` | ✅ read/write (`mcp.json`) | — | — | two-way |
| Gemini CLI | `~/.gemini` | ✅ `skills/` | ✅ read/write (`settings.json`, `httpUrl`) | ✅ `GEMINI.md` | — | two-way |
| OpenCode | `~/.config/opencode` or `~/.opencode` | ✅ `skills/` | ✅ read/write (`opencode.json`) | ✅ `AGENTS.md` | — | two-way |
| Windsurf | `~/.codeium/windsurf` | — | ✅ read/write (`mcp_config.json`) | ✅ `memories/global_rules.md` | — | two-way |
| Qwen Code | `~/.qwen` | ✅ `skills/` | ✅ read/write (`settings.json`, `httpUrl`) | ✅ `QWEN.md` | — | two-way |

Only directories that actually exist are probed; agents that are not installed are ignored. The hub location can be overridden with `AGENTMESH_HOME` (defaults to `~/.agentmesh`). MCP entries keep each app's own extra fields (for example Cline's `timeout` / `disabled`, AnythingLLM's `anythingllm.autoStart`, ZCode's unrelated config keys) untouched.

## Custom agents and harnesses

Not every agent is on the list — and some people build their own agent or harness. agentmesh has three ways to cover them, without touching agentmesh's source code:

### 1. Convention discovery (read-only)

Many home-grown harnesses already follow de-facto conventions. `agentmesh agent discover` scans dot-directories in your home and top-level `%APPDATA%` folders (read-only) and looks for:

- `mcp.json`, `.mcp.json`, `mcp_settings.json`, `cline_mcp_settings.json`, `settings/mcp.json`, `config/mcp.json` containing `mcpServers`
- `cli/config.json` containing `mcp.servers` (ZCode style)
- `skills/<name>/SKILL.md`
- `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `MEMORY.md` / `QWEN.md`
- `steering/`, `rules/` or `memories/` with `.md` files
- `commands/` and `plugins/cache/`

It only prints candidates and a ready-to-run command — nothing is registered or written automatically.

### 2. Declare it in one command

```bash
agentmesh agent discover                                   # see candidates
agentmesh agent add myharness --home=~/.myharness --auto   # auto-fill from detected conventions
# or be explicit:
agentmesh agent add myharness --home=~/.myharness \
  --skills=skills --mcp=mcp.json --mcp-format=mcpServers \
  --memory=AGENTS.md --memory-dir=rules --commands=commands --plugins=plugins/cache \
  --env=MYHARNESS_HOME --label="My Harness"
agentmesh agent list                                       # shows [自定义] custom agents
agentmesh agent remove myharness
agentmesh agent template                                   # print a JSON template
```

This writes a small descriptor to `~/.agentmesh/agents.d/<id>.json`; the next `agentmesh sync` imports from and renders into that harness like any built-in agent. Nothing is written into the harness directory before you declare it.

### 3. Descriptor reference (JSON)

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

- Every path is relative to `home`; `home` itself supports `~`, `%VAR%` and `${VAR}`. The descriptor can also live inline in `~/.agentmesh/hub.json` under `customAgents: [...]`.
- `mcp.format`: `mcpServers` (standard `{ "mcpServers": {...} }`), `gemini` (`httpUrl` for remote), `opencode` (`mcp` map with `type: local|remote`), `zcode` (nested `mcp.servers`).
- Any capability you omit is simply disabled for that harness. `memoryFile` is where the shared memory digest block is rendered; `memoryImportDirs` are extra folders of Markdown whose `##` sections are imported into the hub.
- Per-agent overrides (`home`, `enabled`, `direction: both|pull|push|off`) work for custom agents too, either via `~/.agentmesh/hub.json` `agents.<id>` or the env variable above.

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

### Verify and recover a sync

Run the installed CLI or substitute `node bin/agentmesh.mjs` from a checkout.

~~~sh
agentmesh doctor --json
agentmesh sync --dry-run --json --with-report
agentmesh sync --json
agentmesh history
agentmesh diff <id>
agentmesh rollback <id>
~~~

- Doctor checks Node, readable configuration and recognized sensitive arguments without launching third-party servers. Preview leaves the hub untouched. Status shows the last run, last clean run and failed agents. Check summary.errors for skipped unreadable configurations.
- Each MCP endpoint tracks its actual readback and the corresponding hub version. Local switches and tuning are preserved. Disabled services are skipped for new targets that cannot retain that state. Invalid JSON stays intact. JSON formatting may change. Codex TOML updates patch managed fields.
- Memory merges reread complete sources. Divergent same-path skill assets stay pending until reconciled. Pull-only sources remain untouched. Damaged memory markers block rewriting.
- Writes to one hub are serialized with a 30-second wait and dead-owner recovery. On caught write or verification failure, the process attempts to restore changed files while preserving outside edits. Forced termination and power loss are outside this guarantee.
- History covers transactions recorded by this version. Diff defaults to the latest transaction and shows paths, actions and hashes without contents. Rollback verifies current files, target permissions and backup hashes before applying changes. Undo overlapping runs newest first. Rollbacks are recorded. Empty directories, backup files and append-only audit logs remain.
- Keep `~/.agentmesh/backups/` and `~/.agentmesh/history/` private. Original files in the backup and deduplicated recovery store can contain credentials. Monitor disk usage. With `policy.backup=false` recovery data is kept in memory for caught errors only and manual rollback is disabled for that run.

### Secrets and portable plugins

Recognized sensitive MCP environment and header values use `${env:NAME}` references. Existing local credentials take precedence. Check missingSecrets for absent values. Detected sensitive arguments and URLs block distribution of the affected entry. Review old exports and backups separately. Detection cannot cover all credential formats or arbitrary hardcoded values in source files.

Portable builds retain source attribution, license and notices. Packaging checks relative JavaScript entries and statically discoverable dependencies and assets. Missing entries, unverifiable dynamic imports and runtimes requiring external installation can block export. Use the native installer in those cases. Check the destination client and licensing terms before distributing packages.

Host-specific MCP launchers (absolute executable paths, local working directories or client-only path variables) stay in their original client. Sync records local snapshots separately from portable bundles. These contain selected code and assets plus hashes of connector files. A bindings-only snapshot contains hashes only. Neither kind is a standalone installer. Keep the native installation and configuration. Older bundles from a source now marked local are retained on disk but excluded from export.


## Run from source

If you installed the CLI with npm, you can skip cloning and use `agentmesh` in place of `node bin/agentmesh.mjs`.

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

### Common commands

```bash
agentmesh skill list                 # list hub skills
agentmesh skill show <name>
agentmesh mcp list | add <name> ... | remove <name>
agentmesh memory list | search <query> | add --title=.. --body=.. --kind=rule | show <id>
agentmesh plugin list
agentmesh plugin export <name> --to=workbuddy   # also --to=codex / --to=claude
agentmesh agent discover | add | remove | list | template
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
  hub.json              config (agents, policy, priority, optional customAgents)
  agents.d/*.json       custom agent / harness descriptors
  state.json            managed/observed hashes, hash cache
  conflicts.json        conflicts and resolution status (per kind:name@agent)
  skills/<name>/        content/ + mesh.json (source, description, hash)
  mcp/servers.json      canonical MCP library (placeholder references only)
  memory/records/*.md   one file per memory (frontmatter + body)
  memory/index.json     memory index
  plugins/index.json    plugin inventory across agents
  plugins/bundles/      portable plugin bundles
  plugins/local-only/   local snapshots, excluded from export
  assets/               commands / agents / hooks snapshots
  exports/<agent>/      generated exports (DSH connections.json, plugin packages, ...)
  backups/<syncTs>/     backups of overwritten files
  last-sync.json        full report of the last sync
  operations.jsonl      operation log
```

## Development and testing

```bash
npm test                 # node --test, all in temporary HOME sandboxes
```

Coverage: first-sync adoption and no secret leakage, skill edit propagation, conflict pending → skip (never reopens) / adapt (merge + backup + propagate), same-name conflicts in multiple agents tracked independently, MCP conflict adapt (including read-only DSH manual export), memory add + search, plugin export and WorkBuddy marketplace registration, MCP server protocol with auto-sync, dry-run writes nothing, and format-specific MCP timeout fields not causing sync oscillation.


## Known limits

- DSH keeps MCP connections in its internal storage; agentmesh never rewrites it and only exports `exports/dsh/connections.json` for manual import.
- Some agents only expose part of the surface: TRAE and AnythingLLM are MCP-only; Qoder CN CLI is memory-only (its `settings.json` MCP layout is version-specific and not written); ZCode is MCP-only for now.
- YAML-config agents (Continue, Goose) and editors with custom JSON shapes (Zed `context_servers`, Amp) are not built in yet; a JSON-based harness can be connected today through a custom agent descriptor.
- Hooks are snapshotted for backup only, never applied across agents.
- Plugin "sync" is an inventory plus portable bundles (no binaries, ≤ 5 MB, containing skills or MCP); large plugins with native binaries are inventoried only.
- When two agents edit the same skill, a conflict is raised and a human picks `skip` or `adapt`; agentmesh does not guess.

## License

[MIT](./LICENSE)
