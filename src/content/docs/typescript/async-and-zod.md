---
title: 单线程异步模型、取消与运行时边界校验
description: 结合 Event Loop 图解跑通宏/微任务顺序、Promise.allSettled 容错、AbortController 超时取消与 Zod 边界校验，并给出级联取消与有界流读取生产模块。
module: typescript
order: 4
badge: 高频坑
tags: [事件循环, Promise.allSettled, AbortController, 级联取消, Zod]
---

NoteDesk 同时跑着自动保存、全文搜索和 AI 摘要。为什么网络请求已经返回，界面却晚了一拍才刷新？为什么切换笔记后，上一个慢搜索的结果突然覆盖了新笔记？答案都藏在事件循环与取消协议里。

## 一、Event Loop：同步、微任务与宏任务

JS 主线程只有一个调用栈。宿主完成异步 I/O 后，把回调放进两类队列：**微任务队列**每次调用栈清空后一次性排空；**宏任务队列**每轮只取一个，取完立刻再排空微任务。

![单线程 Event Loop 同步代码、微任务队列与宏任务队列的执行顺序](/figures/typescript/event-loop-queues.svg)

把下面 10 行保存为 `loop.mjs` 运行：

```js
console.log('1: sync');
setTimeout(() => console.log('4: macrotask'), 0);
Promise.resolve().then(() => console.log('3: microtask'));
console.log('2: sync end');
```

输出：

```text
1: sync
2: sync end
3: microtask
4: macrotask
```

同步代码先跑完，接着排空 `Promise.then` 微任务，最后才轮到 `setTimeout` 宏任务。因此主进程一旦调用 `execFileSync` 或大文件 `readFileSync` 卡住调用栈，所有微任务、IPC 与窗口事件都会一起冻结。

---

## 二、三个必跑小实验：并发容错、超时取消与 Zod 拦截

### 1. `Promise.allSettled`：单个源失败不拖垮批量刷新

`Promise.all` 遇到任一拒绝就整体失败。NoteDesk 同时刷新本地笔记与云端摘要时，需要逐项汇总结果：

```js
const results = await Promise.allSettled([
  Promise.resolve('本地笔记已刷新'),
  Promise.reject(new Error('云端超时')),
]);

for (const r of results) {
  console.log(r.status === 'fulfilled' ? `OK: ${r.value}` : `FAIL: ${r.reason.message}`);
}
```

输出：

```text
OK: 本地笔记已刷新
FAIL: 云端超时
```

### 2. `AbortController`：超时与主动取消

`AbortSignal.timeout(ms)` 会在到期时中止信号，`fetch` 与流读取原生识别它：

```js
const slowTask = (signal) =>
  new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

try {
  await slowTask(AbortSignal.timeout(20));
} catch (err) {
  console.log(`${err.name}: ${err.message}`);
}
```

输出：

```text
TimeoutError: The operation was aborted due to timeout
```

### 3. Zod：在信任边界拦下脏数据

TypeScript 类型在运行期已被擦除，渲染层完全可能传来 `{ content: 42 }`。用 Zod 在入口处解析：

```ts
import { z } from 'zod';

const SaveNoteSchema = z.object({ content: z.string().max(100_000) }).strict();
const parsed = SaveNoteSchema.safeParse({ content: 42 });

if (!parsed.success) {
  console.log(parsed.error.issues[0]);
}
```

输出：

```text
{
  code: 'invalid_type',
  expected: 'string',
  received: 'number',
  path: [ 'content' ],
  message: 'Expected string, received number'
}
```

---

## 三、生产模块 1：级联取消作用域 `src/shared/cancellation.ts`

一次用户取消往往需要同时中断：渲染层请求 → 主进程 RPC → 可选检索 → 模型流。用下面的辅助器把多个父级信号级联到下游，并在结束时释放监听器：

```ts
export interface CancellationScope {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  dispose(): void;
}

export function createCancellationScope(
  parents: ReadonlyArray<AbortSignal | undefined> = [],
): CancellationScope {
  const controller = new AbortController();
  const active = parents.filter((s): s is AbortSignal => s !== undefined);

  const onAbort = (e: Event): void => controller.abort((e.currentTarget as AbortSignal).reason);
  for (const p of active) {
    if (p.aborted) {
      controller.abort(p.reason);
      break;
    }
    p.addEventListener('abort', onAbort, { once: true });
  }

  return {
    controller,
    signal: controller.signal,
    dispose() {
      for (const p of active) p.removeEventListener('abort', onAbort);
    },
  };
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  }
}
```

**跨进程取消**：`AbortSignal` 无法跨进程序列化。主进程用 `Map<string, AbortController>` 按 `requestId` 或 `conversationKey` 保存控制器，收到取消消息时精确调用 `.abort()`。

---

## 四、生产模块 2：有界网络流读取

直接 `await res.text()` 会把整个响应体载入堆内存。拉取远程大模型流或大文件时，逐块读取并卡死字节上限与超时：

```ts
import { createCancellationScope, throwIfAborted } from './cancellation';

export interface BoundedStreamOptions {
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (text: string) => void;
}

export async function readBoundedStream(res: Response, opts: BoundedStreamOptions = {}): Promise<string> {
  const { maxBytes = 8 * 1024 * 1024, timeoutMs = 30_000, signal, onChunk } = opts;
  if (!res.body) throw new Error('Empty response body');

  const scope = createCancellationScope([signal, AbortSignal.timeout(timeoutMs)]);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;

  try {
    while (true) {
      throwIfAborted(scope.signal);
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error(`Stream exceeded ${maxBytes} bytes`);
      const text = decoder.decode(value, { stream: true });
      parts.push(text);
      onChunk?.(text);
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    scope.dispose();
    await reader.cancel().catch(() => undefined);
  }
}
```

两个细节：

- 用 `parts: string[]` 收集片段、末尾一次 `.join('')`，避免高频小块反复拼接字符串。
- `finally` 中同时 `dispose()` 监听器并 `reader.cancel()`，确保异常与取消时底层连接立即关闭。
