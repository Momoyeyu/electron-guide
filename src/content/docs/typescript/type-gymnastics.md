---
title: 泛型与契约类型推导
description: 把泛型、映射类型与 infer 直接用在 NoteDesk 的 note:save / note:progress 契约上，一份定义同时推导 Main、Preload、Renderer 三端类型。
module: typescript
order: 3
badge: 契约核心
tags: [泛型, keyof, 映射类型, infer, IpcArgs, satisfies]
---

Quick Start 里我们给 `note:save` 手写了三遍类型：主进程参数、Preload 接口、`window.notedesk` 声明。通道一多，改了一个字段忘了同步另一端，编译器不会报错，运行时才炸。

泛型的价值是：**只在 `src/shared/` 写一次契约，三端签名全部由编译器推导出来**。

![一份契约在编译期同时锁死 Main、Preload、Renderer 三端签名](/figures/typescript/ipc-type-flow.svg)

下面拆解支撑这套推导的四个语法积木，最后拼出 NoteDesk 的完整契约类型。

## 一、`extends` 约束与 `keyof` 索引

`T extends U` 表示 `T` 至少具备 `U` 的结构，同时保留 `T` 自身的全部字段：

```ts
export function touch<T extends { updatedAt: number }>(note: T, now: number): T {
  return { ...note, updatedAt: now };
}

const next = touch({ id: 'n1', title: 'Plan', updatedAt: 0 }, 100);
console.log(next.title); // 类型精确保留 title，返回 { id: string; title: string; updatedAt: number }
```

`keyof T` 取出全部键名，`T[K]` 取出对应值类型。两者配合就能把通道名和载荷绑死：

```ts
interface NoteChannels {
  'note:save': { content: string };
  'note:progress': { bytes: number; percent: number };
}

declare function send<K extends keyof NoteChannels>(channel: K, payload: NoteChannels[K]): void;

send('note:progress', { bytes: 128, percent: 50 }); // 通过
send('note:progress', { content: 'hi' });           // 编译报错
```

---

## 二、映射类型与条件类型 `infer`

**映射类型** `[K in keyof T]` 遍历每个键生成新对象，还能用 `as` 改写键名。比如把 `progress` 自动变成订阅方法 `onProgress`：

```ts
type Subscriptions<E> = {
  [K in keyof E as `on${Capitalize<string & K>}`]: (cb: (data: E[K]) => void) => () => void;
};
```

**条件类型** `T extends U ? X : Y` 配合 `infer` 从已有类型里提取局部。IPC 中有些方法不需要参数，用元组包裹判断即可让无参方法直接写成 `api.loadNote()`：

```ts
export type IpcArgs<Payload> = [Payload] extends [void | undefined] ? [] : [payload: Payload];

type LoadArgs = IpcArgs<void>;               // []
type SaveArgs = IpcArgs<{ content: string }>; // [payload: { content: string }]
```

用 `[Payload]` 包一层是为了关闭联合类型的分配律，确保 `void` 整体命中空元组 `[]`。

---

## 三、完整实战：NoteDesk 契约类型引擎

定义 `CommandDef` / `EventDef` 承载类型信息，再从它们反推 Preload 与 Main 的函数签名：

```ts
// src/shared/ipc-types.ts
import type { IpcArgs } from './args';

export interface CommandDef<Req = unknown, Res = unknown> {
  readonly kind: 'command';
  readonly channel: string;
  readonly _req?: (req: Req) => void;
  readonly _res?: () => Res;
}

export interface EventDef<Payload = unknown> {
  readonly kind: 'event';
  readonly channel: string;
  readonly _payload?: (payload: Payload) => void;
}

export interface ContractShape {
  commands: Record<string, CommandDef>;
  events: Record<string, EventDef>;
}

export type ReqOf<D> = D extends CommandDef<infer Req, unknown> ? Req : never;
export type ResOf<D> = D extends CommandDef<unknown, infer Res> ? Awaited<Res> : never;
export type PayloadOf<D> = D extends EventDef<infer P> ? P : never;

// 渲染层：命令返回 Promise，事件生成 onXxx 并返回退订函数
export type PreloadApi<C extends ContractShape> = {
  readonly [K in keyof C['commands']]: (...args: IpcArgs<ReqOf<C['commands'][K]>>) => Promise<ResOf<C['commands'][K]>>;
} & {
  readonly [K in keyof C['events'] as `on${Capitalize<string & K>}`]: (
    listener: (payload: PayloadOf<C['events'][K]>) => void,
  ) => () => void;
};

// 主进程：接收校验后的请求与调用方上下文
export type MainHandlers<C extends ContractShape, Ctx = unknown> = {
  [K in keyof C['commands']]: (
    req: ReqOf<C['commands'][K]>,
    ctx: Ctx,
  ) => ResOf<C['commands'][K]> | Promise<ResOf<C['commands'][K]>>;
};
```

用 `as const satisfies` 声明 NoteDesk 契约，既校验结构又保留字面量类型：

```ts
// src/shared/note-contract.ts
import { command, event } from './ipc-contract';
import type { ContractShape, PreloadApi } from './ipc-types';

export const noteContract = {
  commands: {
    loadNote: command<void, { content: string; filePath: string }>('note:load'),
    saveNote: command<{ content: string }, { filePath: string; bytes: number }>('note:save'),
  },
  events: {
    progress: event<{ bytes: number; percent: number }>('note:progress'),
  },
} as const satisfies ContractShape;

export type NoteApi = PreloadApi<typeof noteContract>;
```

现在渲染层传错字段，`tsc` 会给出精确报错：

```ts
declare const api: NoteApi;

await api.saveNote({ text: 123 });
```

`tsc` 输出：

```text
error TS2345: Argument of type '{ text: number; }' is not assignable to parameter of type '{ content: string; }'.
  Object literal may only specify known properties, and 'text' does not exist in type '{ content: string; }'.
```

把 `{ text: 123 }` 改成 `{ content: '# Hello' }`，返回值自动推导为 `{ filePath: string; bytes: number }`，事件订阅 `api.onProgress((p) => p.percent)` 也直接获得补全。
