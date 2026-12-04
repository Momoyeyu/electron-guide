---
title: 静态类型核心：结构化类型、联合与收窄
description: 掌握 TypeScript 结构化类型系统、可辨识联合与 never 穷尽检查，以及 unknown 的安全收窄模式。
module: typescript
order: 2
tags: [结构化类型, 可辨识联合, never, unknown, 类型收窄]
---

TypeScript 采用**结构化类型（Structural Typing）**：类型的兼容性由对象具有的属性结构决定。两个名称不同但结构一致的对象类型可以互相赋值。

## 一、基础类型标注

```ts
let count: number = 0;
let title: string = 'Desktop';
let enabled: boolean = true;
let ids: string[] = ['a', 'b'];
let tuple: [number, string] = [200, 'OK'];

// 字面量联合类型：取值被限定在枚举集合内
type Theme = 'light' | 'dark' | 'system';
let currentTheme: Theme = 'system';
```

- **`any`**：关闭对该值的全部类型检查，禁止在业务代码中使用。
- **`unknown`**：表示类型未知的值，使用前必须经过类型收窄，适合标注 IPC 入参、JSON 解析结果与 `catch` 捕获的错误。
- **`void`**：函数无返回值。
- **`never`**：表示不可能存在的值，用于穷尽检查与不可能到达的分支。

---

## 二、`interface` 与 `type`

```ts
export interface WindowState {
  id: string;
  width: number;
  height: number;
  maximized?: boolean;         // 可选属性：boolean | undefined
  readonly createdAt: number;  // 只读属性
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };
```

- **`interface`**：描述对象形状，支持声明合并与 `extends` 继承，适合公开 API 的对象模型。
- **`type`**：类型别名，可表达联合（`A | B`）、交叉（`A & B`）、元组、条件类型与映射类型。

---

## 三、`as const` 与字面量收窄

```ts
const routes = ['home', 'settings', 'about'] as const;
// 类型为 readonly ["home", "settings", "about"]

export type RouteName = (typeof routes)[number];
// 等价于 'home' | 'settings' | 'about'
```

`as const` 将对象或数组推断为深度只读的字面量类型，配合 `typeof` 与索引访问可以从常量自动生成联合类型，保证数据与类型单点维护。

---

## 四、可辨识联合与 `never` 穷尽检查

处理多状态数据（如异步任务状态、IPC 事件类型）时，使用带有公共字面量判别字段的**可辨识联合（Discriminated Union）**：

```ts
export type TaskState =
  | { status: 'idle' }
  | { status: 'running'; progress: number }
  | { status: 'done'; result: string }
  | { status: 'failed'; error: string };

export function assertNever(x: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(x)}`);
}

export function describeTask(task: TaskState): string {
  switch (task.status) {
    case 'idle':
      return 'Waiting to start';
    case 'running':
      return `Progress: ${task.progress}%`;
    case 'done':
      return `Finished: ${task.result}`;
    case 'failed':
      return `Error: ${task.error}`;
    default:
      return assertNever(task);
  }
}
```

当后续新增 `{ status: 'cancelled'; reason: string }` 而忘记更新 `switch` 时，`task` 在 `default` 分支的类型为 `{ status: 'cancelled'; ... }`，无法赋值给 `never`，编译器立即报错。

---

## 五、`unknown` 收窄与自定义类型守卫

从 IPC 或网络拿到的数据先标注为 `unknown`，再通过守卫函数收窄：

```ts
export interface UserProfile {
  id: string;
  name: string;
}

export function isUserProfile(value: unknown): value is UserProfile {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string'
  );
}

export function formatProfile(raw: unknown): string {
  if (!isUserProfile(raw)) {
    throw new TypeError('Invalid user profile payload');
  }
  return `${raw.name} (${raw.id})`; // raw 已收窄为 UserProfile
}
```

常见收窄方式：

| 收窄写法 | 适用场景 |
|---|---|
| `typeof x === 'string'` | 原始类型 |
| `Array.isArray(x)` | 数组（同时把元素收窄为 `unknown[]`） |
| `x instanceof Error` | 类实例 |
| `'key' in obj` | 对象属性存在性 |
| `obj !== null && typeof obj === 'object'` | 非空对象（`typeof null` 为 `'object'`，需先排除 `null`） |
| `x is T` 谓词函数 | 可复用的复合结构校验 |

---

## 六、`import type` 与常用工具类型

### 1. `import type`

```ts
import type { IpcMainInvokeEvent } from 'electron';
```

标记仅用于类型的导入，编译后会被完全擦除，避免在渲染层意外引入主进程运行时模块。

### 2. 内置工具类型速查

```ts
interface Settings {
  theme: 'light' | 'dark';
  fontSize: number;
  autosave: boolean;
}

type PartialSettings = Partial<Settings>;            // 所有属性变为可选
type RequiredSettings = Required<Settings>;          // 移除所有可选修饰符
type ReadonlySettings = Readonly<Settings>;          // 所有属性变为只读
type ThemeOnly = Pick<Settings, 'theme'>;            // 挑选指定属性
type WithoutAutosave = Omit<Settings, 'autosave'>;   // 排除指定属性
type SettingsKey = keyof Settings;                   // 'theme' | 'fontSize' | 'autosave'
type SettingsValue = Settings[keyof Settings];       // 'light' | 'dark' | number | boolean
type TableData = Record<string, number[]>;           // 键为 string、值为 number[] 的字典
```
