---
title: 泛型与契约类型推导
description: 拆解泛型约束、keyof 索引访问、映射类型与 infer 条件推导，掌握 IpcArgs 参数元组推导与声明式 IPC 契约的类型生成原理。
module: typescript
order: 3
tags: [泛型, keyof, 映射类型, infer, IpcArgs, satisfies]
---

泛型将类型本身参数化，使同一份契约定义能够同时推导出主进程 Handler 签名与渲染层客户端签名。掌握 `extends` 约束、映射类型与 `infer` 模式匹配后，即可直接阅读并编写类型安全的跨进程契约引擎。

## 一、泛型函数与 `extends` 约束

```ts
export function first<T>(items: readonly T[]): T | undefined {
  return items[0];
}

const n = first([1, 2, 3]);    // T 推导为 number，返回 number | undefined
const s = first(['a', 'b']);   // T 推导为 string，返回 string | undefined

// extends 约束 T 必须至少包含指定结构，同时保留 T 自身的完整类型
export function touchUpdatedAt<T extends { updatedAt: number }>(entity: T, now: number): T {
  return { ...entity, updatedAt: now };
}

const updated = touchUpdatedAt({ id: 'c-1', title: 'Plan', updatedAt: 0 }, 100);
// 返回类型精确保留为 { id: string; title: string; updatedAt: number }
```

`T extends { updatedAt: number }` 规定了类型参数的下界。若直接写成 `(entity: { updatedAt: number })`，返回值会丢失 `id` 与 `title` 等额外字段。

---

## 二、`keyof` 与索引访问类型

`keyof T` 取对象类型的所有键组成联合类型；`T[K]` 按索引取对应属性的值类型：

```ts
export interface ChannelRequestMap {
  'workspace:selectDirectory': { title?: string };
  'system:getInfo': undefined;
  'conversation:cancel': { conversationKey: string };
}

export type ChannelName = keyof ChannelRequestMap;
// 'workspace:selectDirectory' | 'system:getInfo' | 'conversation:cancel'

export type CancelPayload = ChannelRequestMap['conversation:cancel'];
// { conversationKey: string }
```

结合泛型约束，可让编译器在调用点强制校验通道名与载荷的对应关系：

```ts
export declare function invoke<K extends ChannelName>(
  channel: K,
  payload: ChannelRequestMap[K],
): Promise<unknown>;

invoke('conversation:cancel', { conversationKey: 'ws-1:conversation:abc' }); // 通过
// invoke('conversation:cancel', { title: 'x' }); // 编译报错：缺少 conversationKey
```

---

## 三、映射类型（Mapped Types）

映射类型通过 `[K in keyof T]` 遍历键集合并生成新对象类型，是 `Partial`、`Readonly`、`Pick` 等工具类型的底层实现：

```ts
export type Mutable<T> = {
  -readonly [K in keyof T]-?: T[K];
};

// 使用 as 子句重映射键名：将 'system:ping' 转换为 onSystemPing
export type EventListeners<E extends Record<string, unknown>> = {
  [K in keyof E as `on${Capitalize<string & K>}`]: (
    listener: (payload: E[K]) => void,
  ) => () => void;
};
```

- `+?` / `-?`：添加或移除可选修饰符。
- `+readonly` / `-readonly`：添加或移除只读修饰符。
- `as NewKey`：在遍历过程中改写键名，配合模板字面量类型 `` `on${Capitalize<...>}` `` 自动生成订阅方法名。

---

## 四、条件类型与 `infer` 推导

条件类型的形式为 `T extends U ? X : Y`；`infer` 在匹配位置声明待推导的类型变量：

```ts
// 提取异步函数的解包返回类型
export type AsyncResult<T> = T extends (...args: never[]) => Promise<infer R> ? R : never;

type Info = AsyncResult<() => Promise<{ platform: string }>>; // { platform: string }
```

### 实战：无参方法的参数元组推导 `IpcArgs<Payload>`

IPC 方法中，部分命令不需要参数（`void`），其余命令需要传入一个请求对象。通过**元组包裹防分配**的条件类型，可以让无参方法直接写为 `api.ping()`，有参方法写为 `api.selectDirectory(req)`：

```ts
export type IpcArgs<Payload> = [Payload] extends [void | undefined]
  ? []
  : [payload: Payload];

type PingArgs = IpcArgs<void>;                     // []
type SelectArgs = IpcArgs<{ title?: string }>;     // [payload: { title?: string }]
```

> **为何用 `[Payload] extends [void | undefined]` 包裹**：条件类型作用于裸联合类型时会触发**分配律**（逐项分发）。元组包裹将 `Payload` 视为整体判断，确保 `void` 精确映射为空元组 `[]`。

---

## 五、完整实战：从声明式契约自动推导双端 API

以下模式是 `electron/ipc-bridge` 章节声明式契约引擎的类型核心：定义一次 `commands` 与 `events`，自动推导出主进程实现签名与 Preload 暴露给渲染层的冻结 API。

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

// 从定义中提取请求、响应与事件载荷类型
export type ReqOf<D> = D extends CommandDef<infer Req, unknown> ? Req : never;
export type ResOf<D> = D extends CommandDef<unknown, infer Res> ? Awaited<Res> : never;
export type PayloadOf<D> = D extends EventDef<infer P> ? P : never;

// 1. 渲染层 / Preload 侧 API：命令返回 Promise，事件订阅返回取消函数
export type PreloadApi<C extends ContractShape> = {
  readonly [K in keyof C['commands']]: (...args: IpcArgs<ReqOf<C['commands'][K]>>) => Promise<ResOf<C['commands'][K]>>;
} & {
  readonly [K in keyof C['events'] as `on${Capitalize<string & K>}`]: (
    listener: (payload: PayloadOf<C['events'][K]>) => void,
  ) => () => void;
};

// 2. 主进程 Handler 表：接收校验后的请求与调用上下文
export type MainHandlers<C extends ContractShape, Ctx = unknown> = {
  [K in keyof C['commands']]: (
    req: ReqOf<C['commands'][K]>,
    ctx: Ctx,
  ) => ResOf<C['commands'][K]> | Promise<ResOf<C['commands'][K]>>;
};
```

定义具体契约：

```ts
// src/shared/workspace-ipc-contract.ts
import { z } from 'zod';
import {
  type CommandDef,
  type ContractShape,
  type EventDef,
  type MainHandlers,
  type PreloadApi,
} from './ipc-types';

export interface SelectDirectoryRequest {
  title?: string;
}

export interface DirectorySelection {
  canceled: boolean;
  path: string | null;
}

export interface WorkspaceChangedEvent {
  path: string;
  openedAt: number;
}

export function command<Req, Res>(channel: string): CommandDef<Req, Res> {
  return { kind: 'command', channel };
}

export function event<Payload>(channel: string): EventDef<Payload> {
  return { kind: 'event', channel };
}

export const workspaceContract = {
  commands: {
    ping: command<void, { pong: true }>('system:ping'),
    selectDirectory: command<SelectDirectoryRequest, DirectorySelection>('workspace:selectDirectory'),
  },
  events: {
    workspaceChanged: event<WorkspaceChangedEvent>('workspace:changed'),
  },
} as const satisfies ContractShape;

export type WorkspacePreloadApi = PreloadApi<typeof workspaceContract>;
export type WorkspaceMainHandlers = MainHandlers<typeof workspaceContract, { windowId: number }>;
```

消费方获得完整的参数与返回值检查：

```ts
declare const api: WorkspacePreloadApi;

export async function demo(): Promise<void> {
  const pong = await api.ping(); // 无参调用，返回 { pong: true }
  const picked = await api.selectDirectory({ title: '选择工作区' });
  const unsubscribe = api.onWorkspaceChanged((event) => {
    console.log(event.path, pong.pong, picked.path);
  });
  unsubscribe();
}
```

> **`satisfies` 的价值**：`as const satisfies ContractShape` 在编译期校验对象符合契约结构，同时保留每个键的精确字面量类型与 `Req` / `Res` 泛型实参；若改用 `: ContractShape` 注解，具体键名与载荷类型会被擦宽为 `unknown`。

---

## 六、复杂类型阅读法

遇到长泛型表达式时，按以下顺序拆解：

1. **定位外层容器**：先区分是 `Promise<...>`、`Record<K, V>` 还是映射对象 `{ [K in ...]: ... }`。
2. **检查泛型约束**：确认 `extends` 左侧参数允许代入的范围。
3. **代入具体字面量**：将 `typeof workspaceContract` 代入，逐层展开 `keyof`、`ReqOf<...>` 与 `IpcArgs<...>`。
4. **利用类型测试验证**：在编辑器中声明 `type Probe = ...` 或将值赋给预期类型，借助编译器报错信息确认展开结果。
