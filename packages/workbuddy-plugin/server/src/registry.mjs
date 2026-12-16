import { agentEnabled, agentDirection } from './config.mjs';
import { createCodexAdapter } from './adapters/codex.mjs';
import { createWorkbuddyAdapter } from './adapters/workbuddy.mjs';
import { createDshAdapter } from './adapters/dsh.mjs';
import { createClaudeAdapter } from './adapters/claude.mjs';
import { createGenericAdapter, GENERIC_AGENT_DESCRIPTORS } from './adapters/generic.mjs';
import { loadCustomAgentDescriptors } from './customagents.mjs';

const NATIVE_IDS = ['codex', 'workbuddy', 'dsh', 'claude'];

export function builtinAgentIds() {
  return [...NATIVE_IDS, ...GENERIC_AGENT_DESCRIPTORS.map((d) => d.id)];
}

export function createAdapters(cfg) {
  const builtin = new Set(builtinAgentIds());
  const custom = loadCustomAgentDescriptors(cfg).filter((d) => !builtin.has(d.id));
  const list = [
    createCodexAdapter(cfg),
    createWorkbuddyAdapter(cfg),
    createDshAdapter(cfg),
    createClaudeAdapter(cfg),
    ...GENERIC_AGENT_DESCRIPTORS.map((d) => createGenericAdapter(d, cfg)),
    ...custom.map((d) => createGenericAdapter(d, cfg))
  ];
  for (const a of list) {
    a.enabled = agentEnabled(cfg, a.id);
    a.direction = agentDirection(cfg, a.id);
  }
  return list;
}

/** Agents that exist on this machine and are enabled. */
export function activeAdapters(cfg) {
  return createAdapters(cfg).filter((a) => a.detected && a.enabled && a.direction !== 'off');
}

export function getAdapter(cfg, id) {
  return createAdapters(cfg).find((a) => a.id === id) ?? null;
}

export function priorityIndex(cfg, id) {
  const order = cfg?.policy?.priority ?? [];
  const i = order.indexOf(id);
  return i === -1 ? 999 : i;
}

export function sortByPriority(cfg, adapters) {
  return [...adapters].sort((a, b) => priorityIndex(cfg, a.id) - priorityIndex(cfg, b.id));
}
