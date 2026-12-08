---
title: JS 运行机制
description: 值与引用浅拷贝、严格相等、空值合并、闭包捕获与 ESM 模块语义。
module: typescript
order: 1
tags: [值模型, 闭包, ESM, tsconfig]
---

JS 高频运行时 bug 多来自三处：浅拷贝污染原对象、假值被误替换、闭包捕获了错误引用。下面每段代码都可保存为 `.mjs` 直接运行。

## 宿主边界与编译选项

Electron 主进程跑在 Node.js，渲染进程跑在 Chromium，两者全局对象完全不同：

| 维度 | Node.js（主进程 / 内核） | Chromium（渲染进程） |
|---|---|---|
| 系统调用 | `node:fs`、`node:net`、`process` | 受沙箱与同源策略限制 |
| 界面对象 | 无 DOM | `window`、`document` |
| `fetch` 跨域 | 无浏览器 CORS 限制 | 受 CORS 与 CSP 约束 |

公共 `tsconfig.json` 开启严格检查：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true
  }
}
```

Node 侧配 `"lib": ["ES2023"]` 加 `@types/node`，渲染侧配 `"lib": ["ES2023", "DOM"]`。

## 值引用与浅拷贝

原始值按值拷贝，对象和数组按引用传递，展开运算符 `{ ...obj }` 只拷贝第一层：

```js
const state = { status: 'idle', tags: ['local'], retry: 0 };
const draft = { ...state };

draft.status = 'saving';
draft.tags.push('remote');

console.log(state.status);
console.log(state.tags);
```

输出：

```text
idle
[ 'local', 'remote' ]
```

严格相等始终用 `===`，避免 `==` 的隐式类型转换：

```js
console.log('' === 0);          // false
console.log('' == 0);           // true
console.log(Number.isNaN(NaN)); // true
console.log([1] === [1]);       // false
```

嵌套对象需要独立副本时，使用 `structuredClone(state)`。

## 解构与空值合并

`||` 会把 `0`、`''`、`false` 全部当作空值替换掉，`??` 只在 `null` 或 `undefined` 时取默认值：

```js
const config = { port: 0, label: '' };
const port = config.port ?? 8080;
const wrongPort = config.port || 8080;
const { label: name = 'default' } = config;

console.log({ port, wrongPort, name });
```

输出：

```text
{ port: 0, wrongPort: 8080, name: '' }
```

可选链 `a?.b` 在 `a` 为空时短路返回 `undefined`，常与 `??` 搭配：`const dir = settings.workspace?.path ?? 'inbox'`。

## 闭包与词法绑定

函数捕获定义处外层作用域的变量绑定，外层返回后变量依然存活：

```js
function createIdGen(prefix) {
  let seq = 0;
  return () => `${prefix}-${++seq}`;
}
const nextId = createIdGen('req');
console.log(nextId(), nextId());

const fns = [];
for (let i = 0; i < 3; i++) fns.push(() => i);
console.log(fns.map((f) => f()));
```

输出：

```text
req-1 req-2
[ 0, 1, 2 ]
```

箭头函数没有自己的 `this`，直接沿用外层词法作用域。类方法传给定时器时写成箭头函数属性最稳妥：

```ts
class Poller {
  private ticks = 0;
  tick = (): void => { this.ticks += 1; };
}
```

## ESM 模块系统

模块只在首次导入时执行一次，命名导入绑定的是原模块的实时值：

```ts
// counter.ts
export let count = 0;
export function inc(): void { count += 1; }
```

```ts
// main.ts
import { count, inc } from './counter.js';
inc();
console.log(count); // 1
```

- `import type { Foo } from './types.js'` 编译后完全擦除，不产生运行时依赖。
- `await import('./heavy.js')` 返回 `Promise`，用于按需加载。
- 纯 Node ESM 加载 CJS 原生模块时，使用 `createRequire(import.meta.url)`。
