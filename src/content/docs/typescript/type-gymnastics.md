---
title: 泛型与契约类型推导
description: 拆解泛型约束、keyof 索引、映射类型与 infer 条件推导，读懂跨进程契约自动推导类型的实现原理。
module: typescript
order: 3
tags: [泛型, infer, 映射类型, 条件类型, 契约推导]
---

泛型让类型本身成为可参数化的表达式。理解泛型约束与条件推导后，可以直接读懂类型安全 IPC、路由表与状态管理库的复杂类型签名。

## 一、泛型函数与约束 `extends`

```ts
// T 是调用时确定的类型参数
function first<T>(items: T[]): T | undefined {
  return items[0];
}

const a = first([1, 2, 3]);        // T 推导为 number
const b = first(['x', 'y']);       // T 推导为 string

// 使用 extends 约束 T 必须具备的结构
function getId<T extends { id: string }>(item: T): string {
  return item.id;
}
```

`T extends { id: string }` 表示 `T` 必须至少包含 `id: string` 属性，同时保留 `T` 自身的完整类型信息。

---

## 二、`keyof` 与索引访问类型

```ts
interface ChannelMap {
  'file:read': { path: string };
  'system:ping': undefined;
  'theme:set': { theme: 'light' | 'dark' };
}

type ChannelName = keyof ChannelMap;
// 'file:read' | 'system:ping' | 'theme:set'

type ReadPayload = ChannelMap['file:read'];
// { path: string }
```

结合泛型约束，可以写出编译期校验通道名与入参匹配的函数：

```ts
declare function send<K extends keyof ChannelMap>(
  channel: K,
  payload: ChannelMap[K],
): void;

send('file:read', { path: '/tmp/a.txt' }); // 通过
// send('file:read', { theme: 'dark' });   // 编译报错：payload 类型与通道不匹配
```

---

## 三、映射类型（Mapped Types）

映射类型遍历一个联合类型的每个成员，生成新的对象类型：

```ts
type Optional<T> = {
  [K in keyof T]?: T[K];
};

// 将每个通道的请求类型包装为带 requestId 的信封
type Enveloped<T extends Record<string, unknown>> = {
  [K in keyof T]: T[K] & { requestId: string };
};
```

- `K in keyof T`：遍历 `T` 的所有键。
- `-?` / `+?`：移除或添加可选修饰符。
- `-readonly` / `+readonly`：移除或添加只读修饰符。
- `as` 子句：重映射键名，如 `[K in keyof T as \`get${Capitalize<string & K>}\`]: () => T[K]`。

---

## 四、条件类型与 `infer` 推导

条件类型的语法为 `T extends U ? X : Y`。`infer` 在模式匹配位置声明一个待推导的类型变量：

```ts
// 提取 Promise 包装的内部类型
type AwaitedValue<T> = T extends Promise<infer R> ? R : T;

type A = AwaitedValue<Promise<string>>; // string
type B = AwaitedValue<number>;          // number

// 提取函数的返回值类型
type ReturnTypeOf<T> = T extends (...args: any[]) => infer R ? R : never;
```

结合 `Awaited` 可以提取异步 handler 的真实返回结构。

---

## 五、实战：从 Handler 表自动推导 Preload API 类型

下面是一个生产级的类型契约模式：主进程定义实现表 `handlers`，共享层自动推导出渲染层可调用的异步 API 类型，无需重复手写签名。

```ts
// src/shared/ipc-types.ts
export type IpcRequestSchema = {
  input: unknown;
  output: unknown;
};

// 根据契约表推导主进程 handler 签名
export type HandlersFromContract<C extends Record<string, IpcRequestSchema>> = {
  [K in keyof C]: (input: C[K]['input']) => Promise<C[K]['output']> | C[K]['output'];
};

// 根据契约表推导渲染层客户端签名（统一封装为 Promise）
export type ClientFromContract<C extends Record<string, IpcRequestSchema>> = {
  [K in keyof C]: (input: C[K]['input']) => Promise<C[K]['output']>;
};
```

```ts
// src/shared/ipc-contract.ts
import type { ClientFromContract } from './ipc-types';

export const ipcContract = {
  'file:readText': {
    input: {} as { path: string },
    output: {} as { content: string; size: number },
  },
  'system:getInfo': {
    input: {} as undefined,
    output: {} as { platform: string; arch: string },
  },
} as const satisfies Record<string, { input: unknown; output: unknown }>;

export type IpcContract = typeof ipcContract;
export type RendererApi = ClientFromContract<IpcContract>;
```

```ts
// 使用处自动获得完整类型提示
declare const api: RendererApi;

const info = await api['system:getInfo'](undefined);
// info 类型为 { platform: string; arch: string }
```

> **`satisfies` 的作用**：检查对象是否符合目标类型的同时，保留对象自身的精确字面量类型（比 `: Type` 类型注解保留更多推导信息）。

---

## 六、复杂签名拆解方法

遇到长类型表达式时，按以下顺序拆解：

1. **找最外层泛型容器**：如 `Promise<...>`、`Record<K, V>`、`Partial<...>`。
2. **看约束条件**：找到 `extends` 左侧的参数与右侧的限制。
3. **代入具体类型**：把 `C = typeof ipcContract` 代入，逐步展开 `keyof C` 与 `C[K]['output']`。
4. **用临时别名验证**：在编辑器中写 `type Test = ...`，鼠标悬停查看编译器展开后的最终结构。
