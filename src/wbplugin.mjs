import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as X from './fsx.mjs';
import { workbuddyConfigDir } from './config.mjs';
import { copyPortablePlugin } from './plugins.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

/** Copy the runtime sources into packages/workbuddy-plugin/server so the plugin is self-contained. */
export function buildWorkbuddyPlugin({ pluginDir = path.join(REPO_ROOT, 'packages', 'workbuddy-plugin') } = {}) {
  const serverDir = path.join(pluginDir, 'server');
  X.ensureDir(serverDir);
  X.syncDir(path.join(REPO_ROOT, 'src'), path.join(serverDir, 'src'));
  X.syncDir(path.join(REPO_ROOT, 'mcp'), path.join(serverDir, 'mcp'));
  X.syncDir(path.join(REPO_ROOT, 'bin'), path.join(serverDir, 'bin'));
  X.copyFile(path.join(REPO_ROOT, 'package.json'), path.join(serverDir, 'package.json'));
  X.copyFile(path.join(REPO_ROOT, 'LICENSE'), path.join(pluginDir, 'LICENSE'));
  return { pluginDir, serverDir };
}

/**
 * Register a plugin directory into WorkBuddy's local marketplace
 * ($WORKBUDDY_CONFIG_DIR/plugins/marketplaces/workbuddy-plugins-local/<plugin>/),
 * mirroring the official register_plugin.py behavior. Backs up marketplace.json first.
 */
export function registerWorkbuddyPluginDir(pluginDir, { marketplaceName = 'workbuddy-plugins-local', dryRun = false } = {}) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(marketplaceName) || marketplaceName === '..') throw new Error('Invalid marketplace name');
  const home = workbuddyConfigDir();
  const marketRoot = path.join(home, 'plugins', 'marketplaces', marketplaceName);
  const manifestPath = path.join(pluginDir, '.codebuddy-plugin', 'plugin.json');
  const manifest = X.readJson(manifestPath, null);
  if (!manifest) throw new Error(`不是有效的 WorkBuddy 插件（缺 .codebuddy-plugin/plugin.json）: ${pluginDir}`);
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(manifest.name ?? '') || manifest.name.length > 64) {
    throw new Error(`插件名不合规: ${manifest.name}`);
  }
  const dirName = manifest.name;
  const target = path.join(marketRoot, dirName);
  const marketFile = path.join(marketRoot, '.codebuddy-plugin', 'marketplace.json');
  const market = X.readConfigJson(marketFile, null) ?? {
    name: marketplaceName,
    description: `${marketplaceName} marketplace (auto-generated)`,
    plugins: []
  };
  if (market.plugins !== undefined && !Array.isArray(market.plugins)) throw new Error('Invalid marketplace plugins array');
  const copyOptions = { dryRun, builtInRuntime: path.resolve(pluginDir) === path.join(REPO_ROOT, 'packages', 'workbuddy-plugin') };
  // Validate and sanitize the package before any local marketplace mutation.
  copyPortablePlugin(pluginDir, target, { ...copyOptions, dryRun: true });
  let backup = null;
  if (!dryRun && X.isFile(marketFile)) {
    backup = `${marketFile}.bak-agentmesh-${Date.now()}`;
    X.copyFile(marketFile, backup);
  }
  copyPortablePlugin(pluginDir, target, copyOptions);
  market.plugins = Array.isArray(market.plugins) ? market.plugins : [];
  const entry = {
    name: manifest.name,
    source: `./${dirName}`,
    description: manifest.description ?? '',
    version: manifest.version
  };
  const idx = market.plugins.findIndex((p) => p && (p.name === entry.name || p.source === entry.source));
  if (idx >= 0) market.plugins[idx] = { ...market.plugins[idx], ...entry };
  else market.plugins.push(entry);
  if (!dryRun) X.writeJson(marketFile, market);
  return { home, marketplace: marketplaceName, marketRoot, pluginDir: target, name: manifest.name, version: manifest.version, backup };
}
