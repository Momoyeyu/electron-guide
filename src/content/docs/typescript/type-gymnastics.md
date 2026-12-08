---
title: 泛型与契约推导
description: 用泛型约束、映射类型与 infer 从单份契约推导双端 IPC 签名。
module: typescript
order: 3
badge: 契约
tags: [泛型, keyof, 映射类型, infer]
---

跨进程功能如果在 Main、Preload、Renderer 各手写一遍类型，改字段时很容易漏改一端。用泛型在 `src/shared/` 定义一次契约，三端签名全部由编译器推导。

![一份契约在编译期同时锁死 Main、Preload、Renderer 三端签名](/figures/typescript/ipc-type-flow.svg)

## 泛型约束与键索引

`T extends U` 要求 `T` 至少具备 `U` 的结构，同时保留自身全部字段：

```ts
export function touch<T extends { updatedAt: number }>(item: T, now: number): T {
  return { ...item, updatedAt: now };
}
const next = touch({ id: 'f1', name: 'a.txt', updatedAt: 0 }, 100);
// next 保留 name 字段，类型为 { id: string; name: string; updatedAt: number }
```

`keyof T` 取全部键名，`T[K]` 取对应值类型，两者配合把通道名与载荷绑死：

```ts
interface FileChannels {
  'file:read': { path: string };
  'file:progress': { loaded: number; total: number };
}
declare function send<K extends keyof FileChannels>(channel: K, payload: FileChannels[K]): void;

send('file:progress', { loaded: 64, total: 128 });
send('file:progress', { path: '/tmp/a' }); // 编译报错
```

## 映射与条件类型

映射类型 `[K in keyof T]` 遍历键并可用 `as` 改写键名：

```ts
type Subscriptions<E> = {
  [K in keyof E as `on${Capitalize<string & K>}`]: (cb: (data: E[K]) => void) => () => void;
};
```

条件类型 `T extends U ? X : Y` 配合 `infer` 提取局部类型。元组包裹可关闭联合分配律，让无参命令直接写成 `api.ping()`：

```ts
export type IpcArgs<Payload> = [Payload] extends [void | undefined] ? [] : [payload: Payload];

type PingArgs = IpcArgs<void>;                  // []
type ReadArgs = IpcArgs<{ path: string }>;      // [payload: { path: string }]
```

## 契约类型引擎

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

export type PreloadApi<C extends ContractShape> = {
  readonly [K in keyof C['commands']]: (...args: IpcArgs<ReqOf<C['commands'][K]>>) => Promise<ResOf<C['commands'][K]>>;
} & {
  readonly [K in keyof C['events'] as `on${Capitalize<string & K>}`]: (
    listener: (payload: PayloadOf<C['events'][K]>) => void,
  ) => () => void;
};

export type MainHandlers<C extends ContractShape, Ctx = unknown> = {
  [K in keyof C['commands']]: (
    req: ReqOf<C['commands'][K]>,
    ctx: Ctx,
  ) => ResOf<C['commands'][K]> | Promise<ResOf<C['commands'][K]>>;
};
```

用 `as const satisfies` 声明契约，保留精确字面量类型：

```ts
export const fileContract = {
  commands: {
    ping: command<void, { pong: true }>('system:ping'),
    readFile: command<{ path: string }, { content: string; bytes: number }>('file:read'),
  },
  events: {
    progress: event<{ loaded: number; total: number }>('file:progress'),
  },
} as const satisfies ContractShape;

export type FileApi = PreloadApi<typeof fileContract>;
```

调用方传错字段时，`tsc` 精确报错：

```ts
declare const api: FileApi;
await api.readFile({ filename: 'a.txt' });
```

输出：

```text
error TS2345: Argument of type '{ filename: string; }' is not assignable to parameter of type '{ path: string; }'.
  Object literal may only specify known properties, and 'filename' does not exist in type '{ path: string; }'.
```
