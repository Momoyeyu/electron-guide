---
title: 异步与边界校验
description: 事件循环队列、并发容错、级联取消、有界流读取与 Zod 运行时校验。
module: typescript
order: 4
badge: 高频坑
tags: [事件循环, Promise.allSettled, AbortController, Zod]
---

JS 主线程只有一个调用栈。理解微任务与宏任务的调度顺序，以及取消信号如何沿调用链传播，是编写无阻塞桌面应用的基础。

## 事件循环队列

调用栈清空后先一次性排空**微任务队列**，再取下一个**宏任务**执行：

![单线程 Event Loop 同步代码、微任务队列与宏任务队列的执行顺序](/figures/typescript/event-loop-queues.svg)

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

主进程调用 `execFileSync` 或大文件 `readFileSync` 会冻结调用栈，导致所有微任务、IPC 与窗口事件一起停摆。

## 并发与取消实验

### 并发容错

`Promise.all` 任一失败即整体拒绝，`Promise.allSettled` 等待全部落定并逐项汇总：

```js
const results = await Promise.allSettled([
  Promise.resolve('local index ready'),
  Promise.reject(new Error('remote timeout')),
]);
for (const r of results) {
  console.log(r.status === 'fulfilled' ? `OK: ${r.value}` : `FAIL: ${r.reason.message}`);
}
```

输出：

```text
OK: local index ready
FAIL: remote timeout
```

### 超时取消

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

### Zod 边界拦截

TS 类型在运行期已被擦除，外部载荷必须经过 Zod 校验：

```ts
import { z } from 'zod';

const ReadReqSchema = z.object({ path: z.string().min(1) }).strict();
const parsed = ReadReqSchema.safeParse({ path: 42 });

if (!parsed.success) console.log(parsed.error.issues[0]);
```

输出：

```text
{
  code: 'invalid_type',
  expected: 'string',
  received: 'number',
  path: [ 'path' ],
  message: 'Expected string, received number'
}
```

## 级联取消作用域

多个上游信号（连接断开、用户取消、超时）组合成单一信号，结束时统一释放监听器：

```ts
// src/shared/cancellation.ts
export interface CancellationScope {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  dispose(): void;
}

export function createCancellationScope(parents: ReadonlyArray<AbortSignal | undefined> = []): CancellationScope {
  const controller = new AbortController();
  const active = parents.filter((s): s is AbortSignal => s !== undefined);
  const onAbort = (e: Event): void => controller.abort((e.currentTarget as AbortSignal).reason);

  for (const p of active) {
    if (p.aborted) { controller.abort(p.reason); break; }
    p.addEventListener('abort', onAbort, { once: true });
  }
  return {
    controller,
    signal: controller.signal,
    dispose() { for (const p of active) p.removeEventListener('abort', onAbort); },
  };
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  }
}
```

跨进程取消无法直接传 `AbortSignal`，主进程用 `Map<string, AbortController>` 按 `requestId` 保存控制器，收到取消消息时调用 `.abort()`。

## 有界网络流读取

避免 `await res.text()` 一次性载入内存，逐块读取并施加字节上限与超时：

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

用数组收集片段、末尾一次 `.join('')`，避免高频小块拼接带来的字符串重复分配。
