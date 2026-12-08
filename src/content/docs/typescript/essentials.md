---
title: 静态类型核心：结构化类型、联合与收窄
description: 用可辨识联合与 assertNever 给 NoteDesk 同步状态建穷尽检查，用 as const 与类型守卫安全收窄跨进程 unknown 数据。
module: typescript
order: 2
tags: [结构化类型, 可辨识联合, assertNever, unknown, 类型守卫]
---

NoteDesk 的笔记状态有多种形态：空闲、保存中、已保存、保存失败。如果用一堆可选字段 `{ saving?: boolean; error?: string }`，很容易出现 `saving: true` 同时带 `error` 的非法组合。TypeScript 的**可辨识联合（Discriminated Union）**能在编译期彻底消灭这类状态。

## 一、结构化类型与特殊类型

TypeScript 看的是对象结构，不看类名。只要属性形状匹配，就可以赋值：

```ts
export interface NoteMeta {
  readonly id: string;
  title: string;
  updatedAt: number;
}

const meta: NoteMeta = { id: 'n-1', title: 'Inbox', updatedAt: 100 };
const printable: { title: string } = meta; // 结构兼容，直接通过
```

跨进程边界优先使用四个特殊类型：

| 类型 | 语义 | 典型位置 |
|---|---|---|
| `unknown` | 任意值可赋入，读取前必须收窄 | IPC 入参、`JSON.parse` 结果、`catch (err: unknown)` |
| `void` | 无返回值 | 单向通知回调 |
| `never` | 不可能存在的值 | `assertNever` 穷尽检查 |
| `any` | 关闭全部静态检查 | 业务代码禁止使用 |

---

## 二、`as const`：一份常量同时驱动类型与运行期校验

不要手写两遍枚举字符串。用 `as const` 把数组锁成字面量元组，再反推联合类型：

```ts
export const NOTE_SORTS = ['updated-desc', 'created-desc', 'title-asc'] as const;
export type NoteSort = (typeof NOTE_SORTS)[number];
// 等价于 'updated-desc' | 'created-desc' | 'title-asc'

export function isNoteSort(v: unknown): v is NoteSort {
  return typeof v === 'string' && (NOTE_SORTS as readonly string[]).includes(v);
}

console.log(isNoteSort('title-asc')); // 输出：true
console.log(isNoteSort('random'));    // 输出：false
```

---

## 三、可辨识联合与 `assertNever` 穷尽检查

给每个分支放一个公共的字面量字段 `status`，编译器就能在 `switch` 中自动收窄：

```ts
export type SaveState =
  | { status: 'idle' }
  | { status: 'saving'; bytes: number }
  | { status: 'saved'; filePath: string; savedAt: string }
  | { status: 'failed'; code: string; message: string };

export function assertNever(x: never): never {
  throw new Error(`Unhandled state: ${JSON.stringify(x)}`);
}

export function describeSaveState(state: SaveState): string {
  switch (state.status) {
    case 'idle':
      return '等待编辑';
    case 'saving':
      return `正在写入 ${state.bytes} 字节`;
    case 'saved':
      return `已保存到 ${state.filePath}（${state.savedAt}）`;
    case 'failed':
      return `[${state.code}] ${state.message}`;
    default:
      return assertNever(state);
  }
}

console.log(describeSaveState({ status: 'saving', bytes: 76 }));
// 输出：正在写入 76 字节
```

**为什么这段 `default` 极其关键？** 假设下个迭代新增了取消分支：

```ts
type SaveStateV2 = SaveState | { status: 'cancelled'; reason: string };
```

把 `describeSaveState` 的参数换成 `SaveStateV2`，`tsc` 立刻在 `default` 行报错：

```text
error TS2345: Argument of type '{ status: "cancelled"; reason: string; }' is not assignable to parameter of type 'never'.
```

协议加分支时，所有漏改的状态机都会在编译期集中暴露。

---

## 四、`unknown` 收窄与自定义类型守卫

主进程从 IPC 或磁盘读到的数据先标为 `unknown`，经过守卫函数再使用：

```ts
export interface NoteDto {
  id: string;
  content: string;
}

export function isNoteDto(v: unknown): v is NoteDto {
  return (
    typeof v === 'object' &&
    v !== null &&
    'id' in v && typeof v.id === 'string' &&
    'content' in v && typeof v.content === 'string'
  );
}

for (const raw of [{ id: 'n1', content: 'hello' }, { id: 'n2' }, null]) {
  console.log(isNoteDto(raw) ? `valid: ${raw.id}` : 'invalid');
}
```

输出：

```text
valid: n1
invalid
invalid
```

注意 `typeof null === 'object'`，所以对象守卫必须先写 `v !== null`。字段较多时，改用 Zod Schema 一次完成校验与类型推导。

常用内置工具类型速查：

```ts
interface Settings { theme: 'light' | 'dark'; fontSize: number; autosave: boolean }
type Patch = Partial<Settings>;                  // 全部可选，适合增量更新
type Frozen = Readonly<Settings>;                // 全部只读
type ThemeOnly = Pick<Settings, 'theme'>;        // 挑选子集
type Key = keyof Settings;                       // 'theme' | 'fontSize' | 'autosave'
type Dict = Record<string, NoteDto>;             // 以 id 为键的索引表
```
