---
title: 本地持久化、有界内存流式读取与特性物理裁剪
description: 用 node:sqlite 跑通 WAL 幂等迁移与 Keyset 游标分页，落地流式 JSONL 读取器与实验特性物理裁剪门禁，守住内核内存与数据安全。
module: runtime
order: 3
badge: 工程红线
tags: [node:sqlite, WAL, 幂等迁移, JSONL, Keyset Pagination, Feature Catalog]
---

NoteDesk 用上半年后，本地会有几万条笔记和数百 MB 的同步日志。如果升级时迁移脚本半途失败，或搜索时把 GB 级日志一次性读进内存，用户面对的就是数据丢失或进程崩溃。

持久化与读取必须守住三条底线：**迁移单事务幂等可回滚、内存有界流式读取、实验代码物理裁剪**。

## 一、25 行跑通：`node:sqlite` 迁移 + Keyset 游标分页

Node 22.5+ 内置 `node:sqlite`。把下面保存为 `db-demo.mjs`，在 Node 24 下直接 `node db-demo.mjs`（Node 22 加 `--experimental-sqlite`）：

```js
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec('BEGIN;');
db.exec(`CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL
); CREATE INDEX IF NOT EXISTS idx_notes_keyset ON notes (updated_at DESC, id DESC);`);
db.exec('PRAGMA user_version = 1; COMMIT;');

const insert = db.prepare('INSERT INTO notes (id, title, updated_at) VALUES (?, ?, ?)');
for (let i = 1; i <= 5; i++) insert.run(`n${i}`, `Note ${i}`, i * 100);

function page(after, limit = 2) {
  const rows = after
    ? db.prepare(`SELECT id, updated_at FROM notes WHERE updated_at < ? OR (updated_at = ? AND id < ?)
                  ORDER BY updated_at DESC, id DESC LIMIT ?`).all(after.updated_at, after.updated_at, after.id, limit + 1)
    : db.prepare(`SELECT id, updated_at FROM notes ORDER BY updated_at DESC, id DESC LIMIT ?`).all(limit + 1);
  const hasMore = rows.length > limit;
  return { items: rows.slice(0, limit), hasMore };
}

const p1 = page(null);
const p2 = page(p1.items.at(-1));
const p3 = page(p2.items.at(-1));
for (const [i, p] of [p1, p2, p3].entries()) {
  console.log(`page ${i + 1}:`, p.items.map((r) => r.id), `hasMore=${p.hasMore}`);
}
```

输出：

```text
page 1: [ 'n5', 'n4' ] hasMore=true
page 2: [ 'n3', 'n2' ] hasMore=true
page 3: [ 'n1' ] hasMore=false
```

查询始终取 `limit + 1` 条来判断 `hasMore`，靠 `(updated_at, id)` 复合索引直接定位，扫描成本是 O(log N)，不会随历史变深而变慢。

---

## 二、生产级迁移器与 `mkdtemp` 单测

迁移遵循四条不变量：开启 WAL 与外键；只增不改（additive-only）；按 `PRAGMA user_version` 单事务推进；失败立即 `ROLLBACK` 保留原始数据。

```ts
// packages/runtime-kernel/src/core/migrations.ts
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Migration { version: number; name: string; up: (db: DatabaseSync) => void }

export function openKernelDatabase(filePath: string): DatabaseSync {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  return db;
}

export const readUserVersion = (db: DatabaseSync): number =>
  (db.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version;

export function runMigrations(db: DatabaseSync, migrations: readonly Migration[]): number[] {
  const current = readUserVersion(db);
  const applied: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (!Number.isInteger(m.version) || m.version <= 0) throw new Error(`Invalid version ${m.version}`);
    if (m.version <= current) continue;
    db.exec('BEGIN IMMEDIATE;');
    try {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version};`); // version 已校验为正整数
      db.exec('COMMIT;');
      applied.push(m.version);
    } catch (err) {
      db.exec('ROLLBACK;');
      throw new Error(`Migration v${m.version} (${m.name}) rolled back: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return applied;
}

export const NOTE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'create-notes',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL);
               CREATE INDEX IF NOT EXISTS idx_notes_keyset ON notes (updated_at DESC, id DESC);`);
    },
  },
  {
    version: 2,
    name: 'add-pinned',
    up(db) {
      const cols = db.prepare('PRAGMA table_info(notes);').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'pinned')) db.exec('ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
    },
  },
];
```

测试一律用 `mkdtemp` 隔离临时目录，绝不碰真实用户数据：

```ts
// tests/unit/migrations.test.ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { NOTE_MIGRATIONS, openKernelDatabase, readUserVersion, runMigrations } from '../../packages/runtime-kernel/src/core/migrations';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'notedesk-db-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('rolls back broken migration and keeps user rows', async () => {
  const db = openKernelDatabase(path.join(dir, 'notes.sqlite'));
  try {
    expect(runMigrations(db, NOTE_MIGRATIONS)).toEqual([1, 2]);
    expect(runMigrations(db, NOTE_MIGRATIONS)).toEqual([]); // 幂等
    db.prepare('INSERT INTO notes (id, title, updated_at) VALUES (?, ?, ?)').run('n1', 'keep me', 100);

    const bad = { version: 3, name: 'bad', up: (d: typeof db) => { d.exec('ALTER TABLE notes ADD COLUMN x TEXT;'); d.exec('BROKEN SQL'); } };
    expect(() => runMigrations(db, [...NOTE_MIGRATIONS, bad])).toThrow(/rolled back/);
    expect(readUserVersion(db)).toBe(2);
    expect(db.prepare('SELECT title FROM notes WHERE id = ?').get('n1')).toEqual({ title: 'keep me' });
  } finally {
    db.close();
  }
});
```

---

## 三、有界内存：流式 JSONL 读取与游标分页

对比两种读法就能看清为什么必须流式处理：

![有界内存读取：全量加载 vs 流式按行与 Keyset 游标分页](/figures/runtime/bounded-streaming.svg)

禁止对未知体积的文件 `fs.readFile` 全量 `JSON.parse`，也禁止把全表查出后在内存里 `.slice()`。按行读取凑够条数立即关闭流：

```ts
// packages/runtime-kernel/src/core/jsonl.ts
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export async function* readJsonlLines<T>(
  filePath: string,
  opts: { limit: number; signal?: AbortSignal; maxLineBytes?: number },
): AsyncGenerator<T, void, undefined> {
  if (opts.limit <= 0) return;
  opts.signal?.throwIfAborted();
  const stream = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const onAbort = (): void => { rl.close(); stream.destroy(); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  let count = 0;
  try {
    for await (const line of rl) {
      opts.signal?.throwIfAborted();
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (Buffer.byteLength(trimmed) > (opts.maxLineBytes ?? 1024 * 1024)) throw new Error('Line too large');
      yield JSON.parse(trimmed) as T;
      if (++count >= opts.limit) break; // 凑够即停，finally 立即释放 fd
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    rl.close();
    stream.destroy();
  }
}
```

Keyset 分页生产封装，把游标编码为不透明字符串交给前端：

```ts
// packages/runtime-kernel/src/core/notes.ts
import type { DatabaseSync } from 'node:sqlite';

export interface NoteRow { id: string; title: string; updated_at: number }

export function listNotesPage(db: DatabaseSync, input: { limit?: number; cursor?: string }) {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const after = input.cursor
    ? (JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as [number, string])
    : null;

  const rows = (after
    ? db.prepare(`SELECT id, title, updated_at FROM notes WHERE updated_at < ? OR (updated_at = ? AND id < ?)
                  ORDER BY updated_at DESC, id DESC LIMIT ?`).all(after[0], after[0], after[1], limit + 1)
    : db.prepare(`SELECT id, title, updated_at FROM notes ORDER BY updated_at DESC, id DESC LIMIT ?`).all(limit + 1)
  ) as NoteRow[];

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items.at(-1);
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? Buffer.from(JSON.stringify([last.updated_at, last.id])).toString('base64url') : null,
  };
}
```

---

## 四、Feature Catalog 与实验代码物理裁剪

实验特性在 Beta 可见，但正式包（Stable）必须**物理剔除**实验代码，不能只靠运行期 `if` 隐藏按钮。

### 1. 特性目录 `feature-catalog.json`

```json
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

构建时用 `define` 注入 `__FEATURES__` 字面量，并用插件在 Stable 构建下把实验适配器表替换为空表，Tree-shaking 会自动删掉所有不可达的实验实现：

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

**Vue `<script setup>` 注意**：构建替换只作用于脚本，不能直接在 `<template>` 里写 `__FEATURES__.xxx`，要先提取为常量：

```vue
<script setup lang="ts">
const showSemanticSearch = __FEATURES__.semanticSearch;
</script>
<template>
  <SemanticBar v-if="showSemanticSearch" />
</template>
```

### 2. 到期门禁 `scripts/check-feature-catalog.mjs`

```mjs
#!/usr/bin/env node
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

### 3. 正式包扫描 `scripts/scan-stable-artifact.mjs`

最后一道闸直接扫描编译产物，命中任何实验符号立即 fail-closed：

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
