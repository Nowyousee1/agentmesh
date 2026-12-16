#!/usr/bin/env node
import { buildWorkbuddyPlugin } from '../src/wbplugin.mjs';

const res = buildWorkbuddyPlugin();
console.log(`已构建 WorkBuddy 插件运行时副本: ${res.serverDir}`);
