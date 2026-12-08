---
title: 类型与收窄
description: 结构化类型、字面量推导、可辨识联合与运行时类型守卫。
module: typescript
order: 2
tags: [结构化类型, 可辨识联合, assertNever, unknown]
---

用一堆可选字段 `{ loading?: boolean; error?: string }` 表达异步状态，很容易出现 `loading: true` 同时带 `error` 的非法组合。可辨识联合能在编译期彻底消灭这类状态。

## 结构化类型

TypeScript 只看对象结构，不看类名：

```ts
export interface TaskMeta {
  readonly id: string;
  title: string;
  updatedAt: number;
}

const task: TaskMeta = { id: 't-1', title: 'Index', updatedAt: 100 };
const summary: { title: string } = task;
```

跨进程边界的四个特殊类型：`unknown` 用于待校验的外部输入，`void` 表示无返回值，`never` 用于穷尽检查，`any` 在业务代码中禁用。

## 字面量常量推导

用 `as const` 从同一份常量同时生成运行期集合与编译期联合类型：

```ts
export const SORT_ORDERS = ['updated-desc', 'created-desc', 'name-asc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

export function isSortOrder(v: unknown): v is SortOrder {
  return typeof v === 'string' && (SORT_ORDERS as readonly string[]).includes(v);
}

console.log(isSortOrder('name-asc')); // true
console.log(isSortOrder('random'));   // false
```

## 可辨识联合穷尽检查

给每个分支放一个公共字面量字段 `status`，`switch` 即可自动收窄：

```ts
export type SyncState =
  | { status: 'idle' }
  | { status: 'running'; percent: number }
  | { status: 'done'; durationMs: number }
  | { status: 'failed'; code: string; message: string };

export function assertNever(x: never): never {
  throw new Error(`Unhandled state: ${JSON.stringify(x)}`);
}

export function formatState(state: SyncState): string {
  switch (state.status) {
    case 'idle': return 'Idle';
    case 'running': return `Running ${state.percent}%`;
    case 'done': return `Done in ${state.durationMs}ms`;
    case 'failed': return `[${state.code}] ${state.message}`;
    default: return assertNever(state);
  }
}

console.log(formatState({ status: 'running', percent: 40 }));
// 输出：Running 40%
```

后续新增 `{ status: 'cancelled'; reason: string }` 分支时，`default` 行立即触发编译报错：

```text
error TS2345: Argument of type '{ status: "cancelled"; reason: string; }' is not assignable to parameter of type 'never'.
```

## 运行时类型守卫

外部输入先标为 `unknown`，经守卫收窄后再读取属性：

```ts
export interface UserDto { id: string; name: string }

export function isUserDto(v: unknown): v is UserDto {
  return (
    typeof v === 'object' && v !== null &&
    'id' in v && typeof v.id === 'string' &&
    'name' in v && typeof v.name === 'string'
  );
}

for (const raw of [{ id: 'u1', name: 'Ada' }, { id: 'u2' }, null]) {
  console.log(isUserDto(raw) ? `valid: ${raw.name}` : 'invalid');
}
```

输出：

```text
valid: Ada
invalid
invalid
```

`typeof null === 'object'`，对象守卫必须先排除 `null`。复杂嵌套结构直接用 Zod Schema 完成校验与类型推导。

常用工具类型：`Partial<T>` 全可选、`Readonly<T>` 全只读、`Pick<T, K>` 挑选子集、`Omit<T, K>` 排除字段、`Record<K, V>` 字典。
