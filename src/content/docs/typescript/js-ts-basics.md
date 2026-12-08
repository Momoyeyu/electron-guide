---
title: JS/TS 运行机制与高频基础语法
description: 用可运行的小例子看清值与引用、浅拷贝坑、严格相等、空值合并、闭包捕获与 ESM 实时绑定，为 NoteDesk 写好每一行状态与模块代码。
module: typescript
order: 1
tags: [值模型, 浅拷贝, 闭包, ESM, tsconfig]
---

NoteDesk 里最常见的运行时 bug 来自三处：改了草稿副本却污染了原对象、把 `0` 当成空值替换掉、回调里的变量捕获了错误的引用。下面每段代码都可以直接保存为 `.mjs` 用 Node 运行验证。

## 一、宿主边界与 `tsconfig`

同一份 JS 在 Electron 主进程（Node.js + libuv）和渲染进程（Chromium + Blink）里能看到的全局对象完全不同：

| 维度 | Node.js（主进程 / 内核） | Chromium（渲染进程） |
|---|---|---|
| 系统调用 | `node:fs`、`node:net`、`process` | 受沙箱与同源策略限制 |
| 界面对象 | 无 DOM | `window`、`document`、`HTMLElement` |
| `fetch` 跨域 | 无浏览器 CORS 限制 | 受 CORS 与 CSP 约束 |

因此工程按宿主拆分 `tsconfig`。公共编译选项开启两项严格检查：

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

`noUncheckedIndexedAccess` 让 `arr[0]` 的类型自动带上 `| undefined`，强制处理数组越界。Node 侧配 `"lib": ["ES2023"]` + `@types/node`，渲染侧配 `"lib": ["ES2023", "DOM"]`。

---

## 二、值、引用与浅拷贝坑

原始值（`string`、`number`、`boolean` 等）按值拷贝；对象和数组按引用传递。展开运算符 `{ ...obj }` 只拷贝第一层：

```js
// shallow-copy.mjs
const draft = { title: '周报', tags: ['work'], retry: 0 };
const copy = { ...draft };

copy.title = '新标题';
copy.tags.push('urgent');

console.log(draft.title); // 输出：新标题? 否，仍是 '周报'
console.log(draft.tags);  // 输出：[ 'work', 'urgent' ]，原对象被嵌套数组污染
```

输出：

```text
周报
[ 'work', 'urgent' ]
```

**严格相等 `===`**：始终用 `===` 和 `!==`，避免 `==` 的隐式类型转换：

```js
console.log('' === 0);          // 输出：false
console.log('' == 0);           // 输出：true（隐式转换陷阱）
console.log(Number.isNaN(NaN)); // 输出：true（NaN === NaN 为 false）
console.log([1] === [1]);       // 输出：false（两个不同实例的引用比较）
```

Vue 3 的响应式更新同样基于引用比较。给 `ref` 赋一个新对象会触发视图刷新，嵌套对象建议用 `structuredClone(draft)` 做深拷贝。

---

## 三、解构、`??` 与 `||` 的区别

处理用户配置时，`0` 和 `''` 往往是合法输入。`||` 会把所有假值都替换掉，`??` 只在 `null` 或 `undefined` 时取默认值：

```js
const savedConfig = { autosaveIntervalSec: 0, title: '' };

const interval = savedConfig.autosaveIntervalSec ?? 30;
const wrongInterval = savedConfig.autosaveIntervalSec || 30;

const { title: noteTitle = '未命名笔记' } = savedConfig;

console.log({ interval, wrongInterval, noteTitle });
```

输出：

```text
{ interval: 0, wrongInterval: 30, noteTitle: '' }
```

可选链 `a?.b` 在 `a` 为 `null` / `undefined` 时直接短路返回 `undefined`，常与 `??` 搭配：`const dir = settings.workspace?.path ?? 'inbox'`。

---

## 四、闭包捕获变量与词法 `this`

函数会捕获定义处外层作用域的变量绑定。即使外层函数已返回，这些变量依然存活在闭包里：

```js
function createTurnIds(prefix) {
  let seq = 0;
  return () => `${prefix}-${++seq}`;
}
const nextId = createTurnIds('note');
console.log(nextId(), nextId()); // 输出：note-1 note-2

const callbacks = [];
for (let i = 0; i < 3; i++) {
  callbacks.push(() => i); // let 在每次迭代创建独立绑定
}
console.log(callbacks.map((fn) => fn())); // 输出：[ 0, 1, 2 ]
```

箭头函数没有自己的 `this`，直接沿用外层词法作用域。类方法传给定时器或事件回调时，写成箭头函数属性最稳妥：

```ts
class NoteAutosave {
  private count = 0;
  tick = (): void => {
    this.count += 1; // 无论被谁调用，this 始终指向当前 NoteAutosave 实例
  };
}
```

---

## 五、ESM 模块与实时绑定

现代 Electron 工程统一用 ESM。模块只在首次导入时执行一次，命名导入绑定的是原模块的实时值：

```ts
// src/shared/store.ts
export let saveCount = 0;
export function recordSave(): void {
  saveCount += 1;
}
```

```ts
// consumer.ts
import { saveCount, recordSave } from './store.js';
recordSave();
console.log(saveCount); // 输出：1，读取到更新后的实时值
```

- `import type { Foo } from './types.js'` 在编译后被完全擦除，适合跨进程共享类型而不产生运行时依赖。
- `const mod = await import('./heavy.js')` 返回 `Promise`，用于按需加载大模块。
- 纯 Node ESM 中需要加载 CJS 原生模块时，用 `createRequire(import.meta.url)`。
