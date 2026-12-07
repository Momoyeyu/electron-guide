---
title: JS/TS 运行机制与高频基础语法
description: 掌握 Node 与 Chromium 宿主差异、值与引用模型、严格相等、解构展开、闭包与词法 this、ESM 模块系统及工程工具链。
module: typescript
order: 1
tags: [值模型, 闭包, ESM, tsconfig, pnpm, 宿主环境]
---

JavaScript 采用单线程执行模型与动态类型系统，由宿主运行时注入系统与界面能力。TypeScript 在编译期为代码附加静态类型约束，构建时类型注解被完整擦除，输出纯 JavaScript 执行。

## 一、宿主运行时与全局环境

同一份 JS 代码在不同宿主中可调用的全局对象不同：

| 维度 | Node.js（Electron 主进程 / Runtime Kernel） | Chromium（Electron 渲染进程） |
|---|---|---|
| 引擎与底层库 | V8 + libuv（异步 I/O 与线程池） | V8 + Blink（DOM、CSSOM 与合成渲染） |
| 系统访问 | `node:fs`、`node:net`、`node:child_process`、`process` | 受同源策略与 Chromium 沙箱限制 |
| 文档与视图 | 无 DOM | `window`、`document`、`HTMLElement` |
| 网络请求 | 全局 `fetch`（无浏览器 CORS 限制） | 全局 `fetch`（受 CORS 与 CSP 约束） |

`tsconfig.json` 的 `lib` 字段声明编译期可见的全局 API 类型，桌面工程按宿主拆分配置：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "skipLibCheck": true
  }
}
```

- **Node 侧（`tsconfig.node.json`）**：`"lib": ["ES2023"]`，配合 `@types/node`。
- **渲染侧（`tsconfig.web.json`）**：`"lib": ["ES2023", "DOM", "DOM.Iterable"]`。
- **`noUncheckedIndexedAccess: true`**：索引访问 `arr[i]` 或 `map[key]` 的类型自动附加 `| undefined`，强制处理越界与缺失键。
- **`exactOptionalPropertyTypes: true`**：区分「未提供属性 `opt?: string`」与「显式传入 `undefined`」。

## 二、包管理与工具链

| 工具 / 文件 | 职责 |
|---|---|
| `package.json` | 声明包名、入口（`main` / `exports`）、`scripts` 与运行时/开发依赖 |
| `pnpm` | 基于内容寻址存储与符号链接的包管理器，阻断未声明的幽灵依赖 |
| `pnpm-lock.yaml` | 锁定完整依赖树的精确版本与哈希，保证可复现构建 |
| Vite / Rollup | 解析 ESM 依赖图、编译 TS/Vue SFC、执行 Tree-shaking 与代码分包 |

```bash
pnpm install                         # 按 lockfile 安装全部依赖
pnpm add zod                         # 添加运行时依赖（dependencies）
pnpm add -D vitest                   # 添加开发依赖（devDependencies）
pnpm add -F @app/runtime-kernel ws   # 向指定 workspace 子包添加依赖
```

---

## 三、值模型、引用与严格相等

### 1. 原始值与对象引用

JS 的取值分为两类：

- **原始值（Primitive）**：`string`、`number`、`boolean`、`bigint`、`symbol`、`null`、`undefined`。赋值与传参按值拷贝，本身不可变。
- **对象（Object）**：普通对象、数组、函数、`Map`、`Set`、`Date`。变量持有的是指向堆内存对象的**引用**，赋值与传参拷贝引用，多个变量可指向同一对象。

```ts
let count = 10;
const aliasCount = count;
count += 1;
console.log(aliasCount); // 10：原始值独立拷贝

const draft = { title: 'a', tags: ['work'] };
const ref = draft;
ref.title = 'b';
console.log(draft.title); // 'b'：共享同一对象引用

const shallow = { ...draft };
shallow.tags.push('urgent');
console.log(draft.tags); // ['work', 'urgent']：展开仅浅拷贝，嵌套数组仍共享引用
```

### 2. 严格相等 `===` 与 `Object.is`

始终使用 `===` 与 `!==` 进行比较。宽松相等 `==` 会触发隐式类型转换（例如 `'' == 0` 与 `false == '0'` 均为 `true`），引入难以追踪的分支错误。

```ts
console.log('' === 0);          // false：类型不同直接为 false
console.log(NaN === NaN);       // false：NaN 与自身也不相等，应使用 Number.isNaN(x)
console.log(Object.is(NaN, NaN)); // true
console.log([1] === [1]);       // false：两个不同的数组实例，引用地址不同
```

Vue 的响应式依赖追踪同样基于引用比较：向 `ref` 赋予新对象会触发更新；若直接修改嵌套属性，需确保对象已被 `ref` 或 `reactive` 代理。

---

## 四、变量声明、闭包与函数

### 1. `const`、`let` 与块级作用域

```ts
const MAX_RETRIES = 3;
let attempt = 0;
attempt += 1;

const options = { timeoutMs: 5000 };
options.timeoutMs = 8000; // 合法：const 锁定变量绑定，对象内部属性仍可修改
```

### 2. 闭包（Closure）

函数会捕获其定义处外层词法作用域中的变量绑定。即使外层函数已经返回，内部函数依然持有这些变量的存活引用：

```ts
export function createIdGenerator(prefix: string): () => string {
  let seq = 0; // 驻留在闭包中，对外部不可直接访问
  return () => {
    seq += 1;
    return `${prefix}-${seq}`;
  };
}

const nextTurnId = createIdGenerator('turn');
console.log(nextTurnId()); // 'turn-1'
console.log(nextTurnId()); // 'turn-2'
```

块级 `let` 在每次循环迭代中创建独立绑定，闭包捕获的是各自迭代的值：

```ts
const callbacks: Array<() => number> = [];
for (let i = 0; i < 3; i += 1) {
  callbacks.push(() => i);
}
console.log(callbacks.map((fn) => fn())); // [0, 1, 2]
```

### 3. 箭头函数与词法 `this`

普通函数的 `this` 在调用时动态确定；箭头函数没有自身的 `this`，直接沿用外层词法作用域的 `this`。

```ts
class Heartbeat {
  private beats = 0;

  start(): void {
    setInterval(() => {
      this.beats += 1; // 捕获 Heartbeat 实例
    }, 1000);
  }
}
```

将类方法作为事件回调传递时，优先定义为箭头函数属性，或通过 `.bind(this)` 显式绑定。

---

## 五、解构、展开与空值处理

### 1. 解构赋值与剩余参数

```ts
interface RpcEnvelope {
  id: string;
  method: string;
  meta?: { traceId?: string };
}

const envelope: RpcEnvelope = { id: '1', method: 'app.ping', meta: { traceId: 't-01' } };
const { id: requestId, method, meta: { traceId = 'none' } = {} } = envelope;

const numbers = [10, 20, 30, 40];
const [head, ...tail] = numbers; // head = 10, tail = [20, 30, 40]
```

### 2. 对象展开与不可变更新

```ts
const defaults = { retries: 2, verbose: false };
const merged = { ...defaults, retries: 5 }; // { retries: 5, verbose: false }
```

### 3. 可选链 `?.` 与空值合并 `??`

```ts
const port: number = config.server?.port ?? 3000;
```

- `a?.b`：`a` 为 `null` 或 `undefined` 时短路返回 `undefined`，否则求值 `a.b`。
- `a ?? b`：仅当 `a` 为 `null` 或 `undefined` 时取 `b`，保留 `0`、`''`、`false`。
- `a || b`：当 `a` 为任意假值（`0`、`''`、`false`、`NaN`、`null`、`undefined`）时取 `b`。处理端口号、超时时间、布尔开关时使用 `??`。

---

## 六、ESM 模块系统

现代 Electron 与 Node 工程统一使用 ECMAScript Modules（ESM）。每个文件是一个独立模块，顶层变量拥有模块作用域，模块代码仅在首次导入时执行一次并缓存导出。

```ts
// src/shared/math.ts
export const PI = 3.14159;

export function square(x: number): number {
  return x * x;
}

export default class Calculator {
  add(a: number, b: number): number {
    return a + b;
  }
}
```

```ts
// src/main/consumer.ts
import Calculator, { PI, square as sq } from '../shared/math.js';
import * as MathUtils from '../shared/math.js';

export async function loadHeavyParser(): Promise<unknown> {
  // 动态导入返回 Promise，实现按需加载与代码分割
  const parser = await import('./heavy-parser.js');
  return parser.parse();
}
```

- **实时绑定**：命名导入绑定原模块导出的实时值，原模块更新 `let` 导出后，导入方读取到新值。
- **类型导入**：`import type { Foo } from './types.js'` 在编译后被完全擦除，用于跨进程共享类型而不产生运行时依赖。
- **CommonJS 互操作**：主进程与 Preload 打包为 CJS 时，源码仍写 ESM，由打包器转换为 `require` / `exports` 并注入 `__dirname`。在纯 Node ESM（`"type": "module"`）中需要 `require` 时，使用 `createRequire(import.meta.url)`。
