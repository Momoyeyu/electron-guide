---
title: 静态类型核心：结构化类型、联合与收窄
description: 掌握 TypeScript 结构化类型、字面量联合、可辨识联合与 assertNever 穷尽检查，以及 unknown 的运行时类型收窄。
module: typescript
order: 2
tags: [结构化类型, 可辨识联合, assertNever, unknown, 类型守卫]
---

TypeScript 采用**结构化类型（Structural Typing）**：类型的兼容性由值的属性结构决定。只要一个对象具备目标类型声明的全部必需属性，即可赋值给该类型，与其类名或声明位置无关。

## 一、基础类型与特殊类型

```ts
let count: number = 0;
let title: string = 'Workbench';
let enabled: boolean = true;
let ids: string[] = ['c-1', 'c-2'];
let tuple: [status: number, body: string] = [200, 'OK'];

// 字面量联合：取值限定在明确的常量集合内
export type AppFlavor = 'stable' | 'beta' | 'dev';
const flavor: AppFlavor = 'beta';
```

| 类型 | 语义 | 工程用法 |
|---|---|---|
| `any` | 关闭该值的全部静态检查与推导 | 禁止在业务代码中使用；遗留边界尽快替换为 `unknown` |
| `unknown` | 任意值均可赋给它，但读取属性或调用前必须收窄 | IPC 入参、`JSON.parse` 返回值、`catch (err: unknown)` 的标准标注 |
| `void` | 函数不产生有意义的返回值 | 事件回调、单向通知 |
| `never` | 永不可能出现的值 | 穷尽检查（`assertNever`）、永不返回的抛错函数 |

---

## 二、`interface` 与 `type`

```ts
export interface ConversationSummary {
  readonly id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
}

export interface PagedResult<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: string | null;
}

export type Unsubscribe = () => void;

export type Result<T, E = Error> =
  | { ok: true; value: T }
  | { ok: false; error: E };
```

- **`interface`**：描述对象结构，支持 `extends` 继承与同名声明合并，适合公开 API 的 DTO 模型。
- **`type`**：类型别名，可表达联合（`A | B`）、交叉（`A & B`）、元组、函数签名与映射/条件类型。

---

## 三、`as const` 与常量驱动类型

`as const` 将对象或数组推断为深度只读的字面量类型。配合 `typeof` 与索引访问，可从同一份常量同时生成运行期校验集合与编译期联合类型：

```ts
export const APP_FLAVORS = ['stable', 'beta', 'dev'] as const;
// 类型：readonly ["stable", "beta", "dev"]

export type AppFlavor = (typeof APP_FLAVORS)[number];
// 等价于 'stable' | 'beta' | 'dev'

export function isAppFlavor(value: unknown): value is AppFlavor {
  return typeof value === 'string' && (APP_FLAVORS as readonly string[]).includes(value);
}
```

---

## 四、可辨识联合与 `assertNever` 穷尽检查

为联合类型的每个分支附加一个公共的字面量判别字段（Discriminant），即可构成**可辨识联合（Discriminated Union）**。编译器能根据该字段自动将类型收窄到具体分支：

```ts
export type StreamFrame =
  | { type: 'snapshot'; conversationKey: string; turnId: string; text: string }
  | { type: 'delta'; conversationKey: string; turnId: string; text: string; cumulativeLength: number }
  | { type: 'complete'; conversationKey: string; turnId: string; finishReason: 'stop' | 'length' }
  | { type: 'error'; conversationKey: string; turnId: string; code: string; message: string };

export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated union variant: ${JSON.stringify(value)}`);
}

export function isTerminalFrame(frame: StreamFrame): boolean {
  switch (frame.type) {
    case 'snapshot':
    case 'delta':
      return false;
    case 'complete':
    case 'error':
      return true;
    default:
      return assertNever(frame);
  }
}
```

当后续协议新增 `{ type: 'cancelled'; ... }` 分支时，`default` 中 `frame` 的类型变为 `{ type: 'cancelled'; ... }`，无法赋给 `never` 参数，编译器立即在所有未处理的 `switch` 处报错。这保证了跨进程协议演进时三端状态机同步更新。

---

## 五、`unknown` 收窄与自定义类型守卫

来自 IPC、网络或磁盘的数据统一先标注为 `unknown`，通过控制流收窄到具体类型：

| 收窄方式 | 示例 | 适用目标 |
|---|---|---|
| `typeof` | `typeof x === 'string'` | 原始类型 |
| 非空对象判定 | `x !== null && typeof x === 'object'` | 排除 `null`（`typeof null === 'object'`） |
| 数组判定 | `Array.isArray(x)` | 数组（收窄为 `any[]`，建议配合元素守卫） |
| 实例判定 | `x instanceof Error` | 内置类与自定义类实例 |
| 属性存在性 | `'code' in x` | 收窄具备特定键的对象分支 |
| 类型谓词 | `function isFoo(v: unknown): v is Foo` | 可复用的复合结构守卫 |

```ts
export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export function isRpcErrorObject(value: unknown): value is RpcErrorObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'number' &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

export function formatUnknownError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  if (isRpcErrorObject(err)) return `[${err.code}] ${err.message}`;
  return String(err);
}
```

对于字段较多或嵌套较深的载荷，使用 Zod Schema 统一完成运行时校验与类型推导，避免手写冗长的 `in` 链。

---

## 六、内置工具类型速查

```ts
export interface AppSettings {
  theme: 'light' | 'dark' | 'system';
  locale: 'zh-CN' | 'en-US';
  autosave: boolean;
  fontSize: number;
}

type SettingsPatch = Partial<AppSettings>;          // 所有属性变为可选
type StrictSettings = Required<AppSettings>;        // 移除所有可选修饰符
type FrozenSettings = Readonly<AppSettings>;        // 所有属性变为只读
type AppearanceSettings = Pick<AppSettings, 'theme' | 'locale'>;
type NonVisualSettings = Omit<AppSettings, 'theme' | 'fontSize'>;
type SettingKey = keyof AppSettings;                // 'theme' | 'locale' | 'autosave' | 'fontSize'
type SettingValue = AppSettings[keyof AppSettings]; // 'light' | 'dark' | 'system' | 'zh-CN' | 'en-US' | boolean | number
type CountByKey = Record<string, number>;           // 字符串键字典
```
