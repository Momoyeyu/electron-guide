---
title: JS/TS 运行机制与高频基础语法
description: 理解 Node 与 Chromium 宿主差异、ESM 模块工具链，以及现代 JS 高频语法的精确语义。
module: typescript
order: 1
tags: [ESM, pnpm, tsconfig, 基础语法, 宿主环境]
---

JavaScript 是一门单线程、动态类型的语言，代码执行依赖宿主运行时提供的能力。TypeScript 在编译期为 JavaScript 附加静态类型检查，运行前会被擦除为纯 JavaScript。

## 一、宿主运行时与执行环境

同一份 JS 代码在不同宿主中可用的全局对象不同：

| 维度 | Node.js（Electron 主进程） | Chromium（Electron 渲染进程） |
|---|---|---|
| 核心引擎 | V8 + libuv（异步 I/O 与事件循环） | V8 + Blink（DOM 渲染与排版） |
| 系统访问 | `node:fs`、`node:net`、`process`、动态库 | 受沙箱与权限策略限制 |
| UI 与文档 | 无 DOM | `window`、`document`、`HTMLElement` |
| 网络请求 | 全局 `fetch`（Node 18+，无浏览器同源限制） | 全局 `fetch`（受 CORS 与 CSP 约束） |

TypeScript 的 `tsconfig.json` 中的 `lib` 字段声明了编译期可见的全局类型：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "lib": ["ES2023", "DOM"],
    "skipLibCheck": true,
    "paths": { "@shared/*": ["./src/shared/*"] }
  }
}
```

- **`strict: true`**：开启严格空值检查（`null` / `undefined`）与隐式 `any` 拦截。
- **`noUncheckedIndexedAccess: true`**：访问数组或对象索引时返回 `T | undefined`，强制处理越界情况。

---

## 二、包管理与工程工具链

| 工具 / 文件 | 职责 |
|---|---|
| `package.json` | 声明包元数据、入口（`main` / `exports`）、脚本（`scripts`）与依赖版本范围 |
| `pnpm` | 基于内容寻址存储与硬链接的包管理器，严格隔离幽灵依赖 |
| `pnpm-lock.yaml` | 锁定完整依赖树的精确版本与完整性哈希，保证可复现构建 |
| `tsconfig.json` | 控制 TypeScript 类型检查规则、路径别名与目标语法版本 |
| Vite / Rollup | 解析 ESM 依赖图、转换 TS/JSX、打包静态资源 |

`pnpm` 常用命令：

```bash
pnpm install              # 按 lockfile 安装依赖
pnpm add zod              # 添加运行时依赖（dependencies）
pnpm add -D vitest        # 添加开发依赖（devDependencies）
pnpm add -F @app/renderer lodash-es  # 在 monorepo 指定子包中添加依赖
pnpm dev                  # 运行 scripts.dev
```

---

## 三、ESM 模块系统

现代 Electron 工程统一使用 ECMAScript Modules（ESM）组织代码。

```ts
// math.ts
export const PI = 3.14159;
export function square(x: number): number {
  return x * x;
}
export default class Calculator {}

// consumer.ts
import Calculator, { PI, square } from './math.js';
import * as MathUtils from './math.js';
```

- **命名导出与导入**：`import { name }` 绑定原模块导出的实时值。
- **默认导出**：每个模块最多一个 `export default`。
- **动态导入**：`const mod = await import('./heavy-module.js')` 返回 `Promise`，用于按需加载大模块。
- **CommonJS 兼容**：主进程打包为 CJS 时，`require()` 与 `__dirname` 由打包器注入；ESM 源码中统一使用 `import` / `export`。

---

## 四、变量声明与函数语法

### 1. `const` 与 `let`

```ts
const MAX_RETRY = 3;          // 绑定不可重新赋值
let currentAttempt = 0;       // 可重新赋值的块级作用域变量
currentAttempt += 1;

const config = { port: 8080 };
config.port = 9090;           // 允许：修改对象内部属性
```

`const` 锁定的是变量绑定（引用），对象内部属性默认可变；需要深度只读类型时使用 `as const`。

### 2. 箭头函数与词法 `this`

```ts
function add(a: number, b: number): number {
  return a + b;
}

const addArrow = (a: number, b: number): number => a + b;

class Poller {
  count = 0;

  start(): void {
    // 箭头函数捕获定义处的 this（当前 Poller 实例）
    setInterval(() => {
      this.count += 1;
    }, 1000);
  }
}
```

普通函数的 `this` 取决于调用方式；箭头函数没有自己的 `this`，直接捕获外层词法作用域。类方法传递给事件回调时优先写成箭头函数属性。

### 3. 模板字符串

```ts
const channel = 'file:read';
const message = `IPC channel "${channel}" invoked at ${Date.now()}`;
```

---

## 五、解构、展开与空值处理

### 1. 解构赋值

```ts
const response = { status: 200, data: { id: 'u1', name: 'Ada' } };
const { status, data: { name: userName } } = response;

const [first, ...rest] = [10, 20, 30, 40];
```

### 2. 展开运算符（Spread / Rest）

```ts
const defaults = { timeout: 5000, retries: 2 };
const merged = { ...defaults, retries: 5 };  // 浅拷贝并覆盖 retries

const copyArray = [...rest, 50];             // 创建新数组
```

展开运算符执行**浅拷贝**，嵌套对象仍共享引用。

### 3. 可选链 `?.` 与空值合并 `??`

```ts
const port = config.server?.port ?? 3000;
```

- `a?.b`：当 `a` 为 `null` 或 `undefined` 时短路返回 `undefined`，否则读取 `a.b`。
- `a ?? b`：当 `a` 为 `null` 或 `undefined` 时取 `b`；`0`、`''`、`false` 会被保留。
- `a || b`：当 `a` 为任意假值（`0`、`''`、`false`、`null`、`undefined`、`NaN`）时取 `b`。处理数值配置时使用 `??`。

### 4. 严格相等 `===`

始终使用 `===` 与 `!==` 进行比较，避免 `==` 的隐式类型转换（如 `'' == 0` 为 `true`）。
