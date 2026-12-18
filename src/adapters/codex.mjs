import path from 'node:path';
import * as X from '../fsx.mjs';
import { expand, agentHomeOverride } from '../config.mjs';
import {
  scanSkillDirs,
  pluginSkillNamesFromCache,
  scanPluginCache,
  readMarkdownSections,
  listMarkdownCommands,
  readMarkdownAgent,
  renderMarkdownAgent
} from './common.mjs';
import { parseCodexMcpServers, upsertCodexMcpServer, renderCodexMcpBlock, parseCodexAgentToml, renderCodexAgentToml } from '../toml.mjs';

export function createCodexAdapter(cfg) {
  const home = agentHomeOverride(cfg, 'codex') ?? expand(process.env.CODEX_HOME || '~/.codex');
  const detected = X.isDir(home);
  const skillsDir = path.join(home, 'skills');
  const configPath = path.join(home, 'config.toml');

  return {
    id: 'codex',
    label: 'Codex',
    kind: 'native',
    home,
    detected,
    capabilities: { skills: true, mcp: true, memory: true, plugins: true, commands: true, agents: true, hooks: true },
    mcpMode: 'rw',
    canWriteDisabledMcp: true,
    projectMcp(raw) { return parseCodexMcpServers(renderCodexMcpBlock(raw))[raw.name]; },
    skillsDir,
    configPath,
    readSkills() {
      return scanSkillDirs(skillsDir);
    },
    pluginSkillNames() {
      return pluginSkillNamesFromCache(path.join(home, 'plugins', 'cache'));
    },
    readMcp() {
      if (!X.isFile(configPath)) return { servers: {}, configPath };
      return { servers: parseCodexMcpServers(X.readText(configPath)), configPath };
    },
    writeMcp(writer, upserts) {
      let text = X.isFile(configPath) ? X.readText(configPath) : '';
      for (const raw of upserts) text = upsertCodexMcpServer(text, raw);
      writer.writeText(configPath, text);
    },
    memoryImportSources() {
      const out = [];
      for (const rel of ['AGENTS.md', 'memories/raw_memories.md', 'memories/extensions/ad_hoc/instructions.md']) {
        const file = path.join(home, ...rel.split('/'));
        if (!X.isFile(file)) continue;
        out.push({ id: `codex:${rel}`, file, sections: readMarkdownSections(file) });
      }
      return out;
    },
    memoryTarget() {
      return { path: path.join(home, 'AGENTS.md'), mode: 'digest', placement: 'after-first-heading' };
    },
    listPlugins() {
      return scanPluginCache(path.join(home, 'plugins', 'cache'), {
        manifestFiles: ['.codex-plugin/plugin.json', 'plugin.json'],
        maxBytes: cfg?.policy?.pluginBundleMaxBytes
      });
    },
    readCommands() {
      return listMarkdownCommands(path.join(home, 'prompts'));
    },
    writeCommand(writer, name, content) {
      writer.writeText(path.join(home, 'prompts', ...`${name}.md`.split('/')), content);
    },
    readAgents() {
      const dir = path.join(home, 'agents');
      const out = [];
      if (!X.isDir(dir)) return out;
      for (const f of X.listFiles(dir, (r) => r.endsWith('.toml'))) {
        const file = path.join(dir, ...f.split('/'));
        const parsed = parseCodexAgentToml(X.readText(file));
        const name = parsed.name || path.basename(f, '.toml');
        out.push({ name, agent: { ...parsed, name }, file });
      }
      return out;
    },
    writeAgent(writer, name, agent) {
      writer.writeText(path.join(home, 'agents', `${name}.toml`), renderCodexAgentToml(agent));
    },
    hooksFiles() {
      const p = path.join(home, 'hooks.json');
      return X.isFile(p) ? [p] : [];
    }
  };
}

export { renderMarkdownAgent, readMarkdownAgent };
