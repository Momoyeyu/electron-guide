---
title: 本地持久化、有界内存流式读取与特性物理裁剪
description: 提供 node:sqlite WAL 幂等增量迁移器、按行流式 JSONL 读取器、Keyset 复合游标分页，以及编译期 Feature Catalog 物理裁剪与产物扫描门禁完整源码。
module: runtime
order: 3
badge: 工程红线
tags: [node:sqlite, WAL, 幂等迁移, JSONL 流式读取, Keyset Pagination, Feature Catalog]
---

本地运行时内核承载用户全部历史对话、工作区索引与配置。一旦数据库迁移破坏原始数据、GB 级历史文件撑爆堆内存，或实验代码残留进入正式安装包，都会直接损害用户信任。持久化、内存与特性边界必须落实为可执行的代码与自动化门禁。

## 一、SQLite（`node:sqlite` WAL）与幂等增量迁移器

Node 22.5+ / 24 内置的 `node:sqlite` 提供同步 `DatabaseSync` API。在内核子进程或专用 Worker 中执行数据库操作，既避免原生 ABI 兼容问题，又不会阻塞桌面壳主线程。

### 迁移设计四条不变量

1. **WAL 与外键约束**：开启 `PRAGMA journal_mode = WAL` 提升读写并发，`PRAGMA foreign_keys = ON` 保证引用完整性。
2. **只增不改（Additive-only）**：仅允许 `CREATE TABLE IF NOT EXISTS`、新增带默认值/可空列、新建索引；禁止原地重命名或删除列破坏旧版本兼容。
3. **幂等与单事务**：基于 `PRAGMA user_version` 记录已应用版本；每次版本跃迁包裹在 `BEGIN IMMEDIATE ... COMMIT` 单事务内。
4. **失败完整回滚**：任一语句失败立即 `ROLLBACK`，`user_version` 与原始数据保持不变，绝不留下半迁移状态。

### 完整实现：`packages/runtime-kernel/src/core/migrations.ts`

```ts
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

export function openKernelDatabase(filePath: string): DatabaseSync {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version;').get() as { user_version: number };
  return row.user_version;
}

export function runMigrations(db: DatabaseSync, migrations: readonly Migration[]): number[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (const [index, m] of sorted.entries()) {
    if (!Number.isInteger(m.version) || m.version <= 0 || (index > 0 && m.version === sorted[index - 1]!.version)) {
      throw new Error(`Invalid or duplicate migration version: ${m.version}`);
    }
  }

  const current = readUserVersion(db);
  const applied: number[] = [];

  for (const migration of sorted) {
    if (migration.version <= current) continue;

    db.exec('BEGIN IMMEDIATE;');
    try {
      migration.up(db);
      // SQLite PRAGMA 赋值不支持绑定参数，此处 version 已通过正整数校验
      db.exec(`PRAGMA user_version = ${migration.version};`);
      db.exec('COMMIT;');
      applied.push(migration.version);
    } catch (err) {
      db.exec('ROLLBACK;');
      throw new Error(
        `Migration v${migration.version} (${migration.name}) failed and rolled back: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return applied;
}

export const KERNEL_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'create-conversations-table',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY,
          workspace_key TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          engine_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_conversations_updated
          ON conversations (updated_at DESC, id DESC);
      `);
    },
  },
  {
    version: 2,
    name: 'add-pinned-flag',
    up(db) {
      // 幂等检查列是否存在，允许重复执行或兼容手动预建结构
      const columns = db.prepare('PRAGMA table_info(conversations);').all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === 'pinned')) {
        db.exec('ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
      }
    },
  },
];
```

### `mkdtemp` 隔离单测示例：`tests/unit/migrations.test.ts`

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KERNEL_MIGRATIONS, openKernelDatabase, readUserVersion, runMigrations } from '../../packages/runtime-kernel/src/core/migrations';

describe('SQLite migrations', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kernel-db-test-'));
    dbPath = path.join(dir, 'state.sqlite');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is idempotent across repeated runs', () => {
    const db = openKernelDatabase(dbPath);
    try {
      expect(runMigrations(db, KERNEL_MIGRATIONS)).toEqual([1, 2]);
      expect(runMigrations(db, KERNEL_MIGRATIONS)).toEqual([]);
      expect(readUserVersion(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('rolls back failed migration and preserves existing user rows', () => {
    const db = openKernelDatabase(dbPath);
    try {
      runMigrations(db, KERNEL_MIGRATIONS);
      db.prepare('INSERT INTO conversations (id, workspace_key, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
        'ws-1:conversation:abc',
        'ws-1',
        100,
        200,
      );

      const broken = {
        version: 3,
        name: 'broken',
        up: (d: typeof db) => {
          d.exec('ALTER TABLE conversations ADD COLUMN extra TEXT;');
          d.exec('INVALID SQL STATEMENT;');
        },
      };

      expect(() => runMigrations(db, [...KERNEL_MIGRATIONS, broken])).toThrow(/rolled back/);
      expect(readUserVersion(db)).toBe(2);
      const row = db.prepare('SELECT id FROM conversations WHERE id = ?').get('ws-1:conversation:abc');
      expect(row).toEqual({ id: 'ws-1:conversation:abc' });
      const cols = db.prepare('PRAGMA table_info(conversations);').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'extra')).toBe(false);
    } finally {
      db.close();
    }
  });
});
```

---

## 二、有界内存与大文件流式处理

用户历史 `wire.jsonl` 可能达到数 GB，会话表可能积累数十万行。由于内核与执行引擎共享同一 V8 堆内存，**严禁**对未知体积的文件调用 `fs.readFile` 全量解析，也**严禁**将全表读入内存数组后 `.slice()` 分页。

### 1. 按行流式 JSONL 读取器：`packages/runtime-kernel/src/core/jsonl.ts`

使用 `fs.createReadStream` + `node:readline` 逐行读取，配合 `AbortSignal` 与条数/单行字节上限，凑够目标条数立即停止并关闭文件描述符：

```ts
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export interface JsonlReadOptions {
  limit: number;
  signal?: AbortSignal;
  maxLineBytes?: number;
  skipMalformed?: boolean;
}

export async function* readJsonlLines<T>(
  filePath: string,
  options: JsonlReadOptions,
): AsyncGenerator<T, void, undefined> {
  const { limit, signal, maxLineBytes = 1024 * 1024, skipMalformed = true } = options;
  if (limit <= 0) return;

  signal?.throwIfAborted();
  const stream = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  const onAbort = (): void => {
    rl.close();
    stream.destroy();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let yielded = 0;
  try {
    for await (const line of rl) {
      signal?.throwIfAborted();
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (Buffer.byteLength(trimmed, 'utf8') > maxLineBytes) {
        throw new Error(`JSONL line exceeds ${maxLineBytes} bytes`);
      }

      let parsed: T;
      try {
        parsed = JSON.parse(trimmed) as T;
      } catch (err) {
        if (skipMalformed) continue;
        throw err;
      }

      yield parsed;
      yielded += 1;
      if (yielded >= limit) break; // 凑够条数即刻退出循环，触发 finally 释放流
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    rl.close();
    stream.destroy();
  }
}

export async function collectRecentJsonl<T>(filePath: string, limit: number, signal?: AbortSignal): Promise<T[]> {
  const out: T[] = [];
  for await (const item of readJsonlLines<T>(filePath, { limit, signal })) {
    out.push(item);
  }
  return out;
}
```

### 2. SQLite 复合游标分页（Keyset Pagination）

`OFFSET 100000 LIMIT 50` 仍需扫描并丢弃前十万行，且并发写入时会发生重复或漏项。Keyset Pagination 基于稳定排序键 `(updated_at DESC, id DESC)` 传递上一页末尾游标，利用复合索引实现 O(log N) 定位，并通过查询 `limit + 1` 条判断 `hasMore`：

```ts
// packages/runtime-kernel/src/core/conversations.ts
import type { DatabaseSync } from 'node:sqlite';

export interface ConversationRow {
  id: string;
  workspace_key: string;
  title: string;
  updated_at: number;
}

export interface PageCursor {
  updatedAt: number;
  id: string;
}

export interface ConversationPage {
  items: ConversationRow[];
  hasMore: boolean;
  nextCursor: PageCursor | null;
}

export function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify([cursor.updatedAt, cursor.id]), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string | undefined): PageCursor | null {
  if (!raw) return null;
  const [updatedAt, id] = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as [number, string];
  if (typeof updatedAt !== 'number' || typeof id !== 'string') throw new Error('Invalid cursor');
  return { updatedAt, id };
}

export function listConversationsPage(
  db: DatabaseSync,
  input: { workspaceKey: string; limit?: number; cursor?: string },
): ConversationPage {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const after = decodeCursor(input.cursor);

  const sql = after
    ? `SELECT id, workspace_key, title, updated_at
       FROM conversations
       WHERE workspace_key = ?
         AND (updated_at < ? OR (updated_at = ? AND id < ?))
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`
    : `SELECT id, workspace_key, title, updated_at
       FROM conversations
       WHERE workspace_key = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`;

  const params = after
    ? [input.workspaceKey, after.updatedAt, after.updatedAt, after.id, limit + 1]
    : [input.workspaceKey, limit + 1];

  const rows = db.prepare(sql).all(...params) as ConversationRow[];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows; // 最多截取 limit + 1 条的有界结果
  const last = items.at(-1);

  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ updatedAt: last.updated_at, id: last.id }) : null,
  };
}
```

---

## 三、编译期特性目录（Feature Catalog）与物理死代码裁剪

实验特性采用「**目录登记 → 编译期常量折叠 → 到期门禁 → 产物扫描**」四步闭环，确保正式渠道（Stable）产物中零实验代码残留。

### 1. 特性目录：`feature-catalog.json`

```json
{
  "experimental": {
    "stable": false,
    "beta": true
  },
  "features": {
    "semanticSearch": {
      "requiresExperimental": true,
      "stable": false,
      "beta": true,
      "owner": "runtime-team",
      "removeBy": "1.6.0",
      "forbiddenSymbols": ["ExperimentalSemanticAdapter", "registerSemanticRoutes"]
    },
    "quickCapturePanel": {
      "requiresExperimental": false,
      "stable": true,
      "beta": true,
      "owner": "shell-team",
      "removeBy": "1.5.0",
      "forbiddenSymbols": []
    }
  }
}
```

### 2. 构建期常量折叠与实验适配器表替换

在 `electron.vite.config.ts`（及内核打包配置）中通过 `define` 注入 `__FEATURES__` 字面量对象，并用轻量 Rollup 插件在 Stable 构建下将实验适配器注册表替换为空表：

```ts
// scripts/feature-folding-plugin.ts
import type { Plugin } from 'rollup';

export function featureFoldingPlugin(channel: 'stable' | 'beta', experimentalEnabled: boolean): Plugin {
  const pruneExperimental = channel === 'stable' || !experimentalEnabled;
  return {
    name: 'feature-folding',
    transform(code, id) {
      if (pruneExperimental && id.endsWith('experimental-adapters.ts')) {
        // 物理裁剪：实验适配器表替换为空表，所有实验实现模块随之成为不可达死代码被 Tree-shaking 移除
        return {
          code: 'export const EXPERIMENTAL_ADAPTERS = Object.freeze({});',
          map: null,
        };
      }
      return null;
    },
  };
}
```

业务代码中的门控写法：

```ts
// ✅ 编译期常量属性访问：Rollup/esbuild 将其折叠为字面量并物理剔除未启用分支
if (__FEATURES__.semanticSearch) {
  registerSemanticRoutes(router);
}
```

**Vue `<script setup>` 注意事项**：构建期 `define` 替换作用于编译后的脚本作用域，直接在 `<template>` 中写 `__FEATURES__.xxx` 无法被正确替换。必须在 `<script setup lang="ts">` 中先提取为局部常量再供模板使用：

```vue
<script setup lang="ts">
const showQuickCapture = __FEATURES__.quickCapturePanel;
</script>

<template>
  <QuickCaptureButton v-if="showQuickCapture" />
</template>
```

### 3. 到期清理门禁脚本：`scripts/check-feature-catalog.mjs`

当应用版本达到或超过 `removeBy` 时，CI 直接失败，强制负责人完成转正（移除开关）或显式延期：

```mjs
#!/usr/bin/env node
// scripts/check-feature-catalog.mjs
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) throw new Error(`Invalid semver: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
const catalog = JSON.parse(readFileSync(resolve('feature-catalog.json'), 'utf8'));
const currentVersion = process.env.APP_VERSION ?? pkg.version;
const expired = [];

for (const [name, entry] of Object.entries(catalog.features)) {
  if (compareSemver(currentVersion, entry.removeBy) >= 0) {
    expired.push(`${name} (removeBy=${entry.removeBy}, current=${currentVersion})`);
  }
}

if (expired.length > 0) {
  console.error(`[check-feature-catalog] Expired feature flags must be cleaned up:\n${expired.join('\n')}`);
  process.exit(1);
}
console.log(`[check-feature-catalog] OK (${currentVersion})`);
```

### 4. 正式包产物扫描脚本：`scripts/scan-stable-artifact.mjs`

常量折叠只能消除通过门控引用的代码；若有人将实验模块静态复制、字符串拼接动态 `require` 或遗漏门控，实验符号仍会进入产物。Stable 流水线最后一步扫描编译目录，命中任何 `forbiddenSymbols` 立即 fail-closed：

```mjs
#!/usr/bin/env node
// scripts/scan-stable-artifact.mjs
// 用法：BUILD_CHANNEL=stable node scripts/scan-stable-artifact.mjs out resources/runtime
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const channel = process.env.BUILD_CHANNEL ?? 'beta';
if (channel !== 'stable') {
  console.log('[scan-stable-artifact] Non-stable channel, scan skipped');
  process.exit(0);
}

const catalog = JSON.parse(readFileSync(resolve('feature-catalog.json'), 'utf8'));
const banned = new Set();
for (const entry of Object.values(catalog.features)) {
  for (const symbol of entry.forbiddenSymbols ?? []) banned.add(symbol);
}

const roots = process.argv.slice(2);
const violations = [];

function scanFile(filePath) {
  const content = readFileSync(filePath, 'utf8');
  for (const symbol of banned) {
    if (content.includes(symbol)) {
      violations.push(`${filePath}: residual experimental symbol "${symbol}"`);
    }
  }
}

function walk(target) {
  const info = statSync(target);
  if (info.isDirectory()) {
    for (const name of readdirSync(target)) walk(path.join(target, name));
  } else if (/\.(?:js|mjs|cjs|html|json)$/.test(target)) {
    scanFile(target);
  }
}

for (const root of roots) walk(path.resolve(root));

if (violations.length > 0) {
  console.error(`[scan-stable-artifact] FAIL-CLOSED:\n${violations.join('\n')}`);
  process.exit(1);
}
console.log(`[scan-stable-artifact] OK: 0 experimental symbols across ${roots.join(', ')}`);
```
