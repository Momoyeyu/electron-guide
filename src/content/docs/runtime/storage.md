---
title: 持久化与流式分页
description: SQLite WAL 幂等迁移、隔离单测、流式读取与游标分页。
module: runtime
order: 5
badge: 持久化
tags: [node:sqlite, WAL, 幂等迁移, JSONL, Keyset Pagination]
---

本地历史记录可能积累到数十万行、同步日志达到 GB 级。全量读入内存或深 OFFSET 分页会直接拖垮内核进程。

## 迁移与分页最小演练

Node 22.5+ 内置 `node:sqlite`。保存为 `db-demo.mjs`，在 Node 24 下直接运行（Node 22 加 `--experimental-sqlite`）：

```js
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec('BEGIN;');
db.exec(`CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL
); CREATE INDEX IF NOT EXISTS idx_items_keyset ON items (updated_at DESC, id DESC);`);
db.exec('PRAGMA user_version = 1; COMMIT;');

const insert = db.prepare('INSERT INTO items (id, title, updated_at) VALUES (?, ?, ?)');
for (let i = 1; i <= 5; i++) insert.run(`n${i}`, `Item ${i}`, i * 100);

function page(after, limit = 2) {
  const rows = after
    ? db.prepare(`SELECT id, updated_at FROM items WHERE updated_at < ? OR (updated_at = ? AND id < ?)
                  ORDER BY updated_at DESC, id DESC LIMIT ?`).all(after.updated_at, after.updated_at, after.id, limit + 1)
    : db.prepare(`SELECT id, updated_at FROM items ORDER BY updated_at DESC, id DESC LIMIT ?`).all(limit + 1);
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

取 `limit + 1` 条判断 `hasMore`，靠复合索引直接定位，分页成本保持 O(log N)。

## 幂等增量迁移器

迁移遵循四条不变量：开启 WAL 与外键；只增不改；按 `PRAGMA user_version` 单事务推进；失败立即 `ROLLBACK` 保留原始数据。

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
      db.exec(`PRAGMA user_version = ${m.version};`);
      db.exec('COMMIT;');
      applied.push(m.version);
    } catch (err) {
      db.exec('ROLLBACK;');
      throw new Error(`Migration v${m.version} (${m.name}) rolled back: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return applied;
}

export const CONVERSATION_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'create-conversations',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL);
               CREATE INDEX IF NOT EXISTS idx_conversations_keyset ON conversations (updated_at DESC, id DESC);`);
    },
  },
  {
    version: 2,
    name: 'add-pinned',
    up(db) {
      const cols = db.prepare('PRAGMA table_info(conversations);').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'pinned')) db.exec('ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
    },
  },
];
```

## 隔离单测模板

测试一律用 `mkdtemp` 创建临时目录，绝不读写真实用户数据：

```ts
// tests/unit/migrations.test.ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CONVERSATION_MIGRATIONS, openKernelDatabase, readUserVersion, runMigrations } from '../../packages/runtime-kernel/src/core/migrations';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'kernel-db-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('rolls back broken migration and keeps user rows', async () => {
  const db = openKernelDatabase(path.join(dir, 'state.sqlite'));
  try {
    expect(runMigrations(db, CONVERSATION_MIGRATIONS)).toEqual([1, 2]);
    expect(runMigrations(db, CONVERSATION_MIGRATIONS)).toEqual([]);
    db.prepare('INSERT INTO conversations (id, title, updated_at) VALUES (?, ?, ?)').run('c1', 'keep me', 100);

    const bad = { version: 3, name: 'bad', up: (d: typeof db) => { d.exec('ALTER TABLE conversations ADD COLUMN x TEXT;'); d.exec('BROKEN SQL'); } };
    expect(() => runMigrations(db, [...CONVERSATION_MIGRATIONS, bad])).toThrow(/rolled back/);
    expect(readUserVersion(db)).toBe(2);
    expect(db.prepare('SELECT title FROM conversations WHERE id = ?').get('c1')).toEqual({ title: 'keep me' });
  } finally {
    db.close();
  }
});
```

## 流式按行读取

禁止对未知体积的文件 `fs.readFile` 全量解析，也禁止把全表查出后在内存里 `.slice()`：

![有界内存读取：全量加载 vs 流式按行与 Keyset 游标分页](/figures/runtime/bounded-streaming.svg)

按行读取凑够条数立即关闭文件流：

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
      if (++count >= opts.limit) break;
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    rl.close();
    stream.destroy();
  }
}
```

## 复合游标分页

把上一页末尾的 `(updated_at, id)` 编码为不透明游标返回给调用方：

```ts
// packages/runtime-kernel/src/core/conversations.ts
import type { DatabaseSync } from 'node:sqlite';

export interface ConversationRow { id: string; title: string; updated_at: number }

export function listConversationsPage(db: DatabaseSync, input: { limit?: number; cursor?: string }) {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const after = input.cursor
    ? (JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as [number, string])
    : null;

  const rows = (after
    ? db.prepare(`SELECT id, title, updated_at FROM conversations WHERE updated_at < ? OR (updated_at = ? AND id < ?)
                  ORDER BY updated_at DESC, id DESC LIMIT ?`).all(after[0], after[0], after[1], limit + 1)
    : db.prepare(`SELECT id, title, updated_at FROM conversations ORDER BY updated_at DESC, id DESC LIMIT ?`).all(limit + 1)
  ) as ConversationRow[];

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
