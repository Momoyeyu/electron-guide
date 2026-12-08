---
title: 特性物理裁剪
description: 特性目录声明、编译期常量折叠、到期清理门禁与正式包残留扫描。
module: runtime
order: 6
badge: 发布门禁
tags: [Feature Catalog, Tree-shaking, 物理裁剪]
---

实验特性在 Beta 渠道可见，但正式渠道 Stable 的产物中必须物理剔除实验代码，不能只靠运行期 `if` 隐藏入口。

## 特性目录声明

实验子开关必须同时满足父级 `experimental` 与自身开关开启才生效，并登记到期清理版本 `removeBy` 与禁止残留符号：

```json
// feature-catalog.json
{
  "experimental": { "stable": false, "beta": true },
  "features": {
    "semanticSearch": {
      "requiresExperimental": true,
      "stable": false,
      "beta": true,
      "removeBy": "1.6.0",
      "forbiddenSymbols": ["ExperimentalSemanticAdapter", "registerSemanticRoutes"]
    }
  }
}
```

## 编译期常量折叠

构建时通过 `define` 注入 `__FEATURES__` 字面量对象，并在 Stable 构建下把实验适配器表替换为空表，Tree-shaking 会自动剔除所有不可达的实验实现：

```ts
// scripts/feature-folding-plugin.ts
import type { Plugin } from 'rollup';

export function featureFoldingPlugin(channel: 'stable' | 'beta', experimental: boolean): Plugin {
  const prune = channel === 'stable' || !experimental;
  return {
    name: 'feature-folding',
    transform(_code, id) {
      if (prune && id.endsWith('experimental-adapters.ts')) {
        return { code: 'export const EXPERIMENTAL_ADAPTERS = Object.freeze({});', map: null };
      }
      return null;
    },
  };
}
```

业务门控写法与 Vue 模板注意事项：

```ts
// ✅ 编译期常量属性访问，可被 Rollup 物理折叠
if (__FEATURES__.semanticSearch) {
  registerSemanticRoutes(router);
}
```

```vue
<script setup lang="ts">
// define 替换作用于脚本，模板中必须先提取为局部常量
const showSemanticSearch = __FEATURES__.semanticSearch;
</script>
<template>
  <SemanticPanel v-if="showSemanticSearch" />
</template>
```

## 到期清理门禁

应用版本达到或超过 `removeBy` 时 CI 直接失败，强制完成转正清理或显式延期：

```mjs
#!/usr/bin/env node
// scripts/check-feature-catalog.mjs
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const toNums = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(v).slice(1).map(Number);
const cmp = (a, b) => { const x = toNums(a), y = toNums(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

const version = process.env.APP_VERSION ?? JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version;
const catalog = JSON.parse(readFileSync(resolve('feature-catalog.json'), 'utf8'));
const expired = Object.entries(catalog.features).filter(([, f]) => cmp(version, f.removeBy) >= 0).map(([k]) => k);

if (expired.length) {
  console.error(`[check-feature-catalog] Expired flags at ${version}: ${expired.join(', ')}`);
  process.exit(1);
}
console.log(`[check-feature-catalog] OK (${version})`);
```

## 产物残留扫描

最后一道闸直接扫描 Stable 编译产物，命中任何实验符号立即 fail-closed：

```mjs
#!/usr/bin/env node
// 用法：BUILD_CHANNEL=stable node scripts/scan-stable-artifact.mjs out resources/runtime
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

if ((process.env.BUILD_CHANNEL ?? 'beta') !== 'stable') process.exit(0);

const catalog = JSON.parse(readFileSync(path.resolve('feature-catalog.json'), 'utf8'));
const banned = Object.values(catalog.features).flatMap((f) => f.forbiddenSymbols ?? []);
const hits = [];

function walk(p) {
  if (statSync(p).isDirectory()) { for (const n of readdirSync(p)) walk(path.join(p, n)); return; }
  if (!/\.(?:js|mjs|cjs|html|json)$/.test(p)) return;
  const text = readFileSync(p, 'utf8');
  for (const sym of banned) if (text.includes(sym)) hits.push(`${p}: "${sym}"`);
}

process.argv.slice(2).forEach((r) => walk(path.resolve(r)));
if (hits.length) {
  console.error(`[scan-stable-artifact] FAIL-CLOSED:\n${hits.join('\n')}`);
  process.exit(1);
}
console.log('[scan-stable-artifact] OK: 0 experimental symbols');
```

输出：

```text
[check-feature-catalog] OK (1.2.0)
[scan-stable-artifact] OK: 0 experimental symbols
```
