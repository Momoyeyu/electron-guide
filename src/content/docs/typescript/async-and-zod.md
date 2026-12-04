---
title: 单线程异步模型、取消与运行时边界校验
description: 讲透事件循环与微任务队列、Promise 并发模式、AbortController 取消协议、流式有界读取与 Zod 运行时校验。
module: typescript
order: 4
badge: 高频坑
tags: [事件循环, Promise, AbortController, 流式读取, Zod]
---

JavaScript 主线程采用单线程事件循环模型。理解宏任务与微任务的调度顺序，以及取消与背压机制，是编写无阻塞、无竞态桌面应用的基础。

## 一、事件循环与任务队列

JS 主线程维护一个调用栈（Call Stack）。宿主环境（libuv 或 Chromium）负责管理异步 I/O，完成后将回调放入队列：

- **微任务队列（Microtasks）**：`Promise.then` / `catch` / `finally`、`queueMicrotask`。每次调用栈清空后，**立即清空整个微任务队列**，再进入下一轮事件循环。
- **宏任务队列（Macrotasks）**：`setTimeout`、`setInterval`、I/O 回调。每轮事件循环最多执行一个宏任务，随后再次清空微任务队列。

```ts
console.log('1: sync');

setTimeout(() => console.log('4: macrotask'), 0);

Promise.resolve().then(() => {
  console.log('3: microtask');
});

console.log('2: sync end');
// 输出顺序：1: sync → 2: sync end → 3: microtask → 4: macrotask
```

**工程准则**：主进程中禁止调用 `execSync`、大文件 `readFileSync` 或长时间同步循环，它们会冻结调用栈，导致所有窗口的 IPC 与系统事件无响应。CPU 密集型任务放入 `worker_threads` 或子进程执行。

---

## 二、`Promise` 与 `async / await`

```ts
async function loadConfig(path: string): Promise<string> {
  try {
    const text = await readFile(path, 'utf-8');
    return text;
  } catch (err: unknown) {
    if (err instanceof Error) throw new Error(`Load failed: ${err.message}`);
    throw err;
  }
}
```

- `async` 函数始终返回 `Promise`。
- `await` 会暂停当前 `async` 函数的执行并释放主线程，待 Promise 解决后通过微任务恢复执行。

### 并发控制对比

| 写法 | 语义 | 适用场景 |
|---|---|---|
| `await Promise.all([p1, p2])` | 并行执行，任一失败立即拒绝 | 相互独立且必须全部成功的请求 |
| `await Promise.allSettled([p1, p2])` | 并行执行，等待全部结束并返回各自状态 | 批量任务，需要汇总成功与失败明细 |
| `await Promise.race([p1, p2])` | 返回最先解决的结果 | 超时控制、多源竞速 |
| `for (const x of xs) { await f(x) }` | 串行执行 | 有顺序依赖或需要限制并发速率 |

```ts
// 超时包装模板（同时触发取消）
export async function withTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  ms: number,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Timeout')), ms);
  try {
    return await task(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
```

---

## 三、`AbortController` 取消协议

`AbortController` 是 JS 标准的协作式取消机制。调用方持有 `controller`，被调用方接收 `signal`：

```ts
const controller = new AbortController();

async function fetchData(signal: AbortSignal): Promise<string> {
  // fetch 原生支持 signal
  const res = await fetch('https://example.com/data', { signal });
  return res.text();
}

const promise = fetchData(controller.signal);
controller.abort(); // fetchData 抛出 AbortError
```

### 在 IPC 中传递取消信号

`AbortSignal` 无法通过 Structured Clone 跨进程传输。跨进程取消通过 `requestId` 映射实现：

```ts
// 主进程：维护进行中的任务控制器
const activeTasks = new Map<string, AbortController>();

ipcMain.handle('task:start', (_event, { requestId }: { requestId: string }) => {
  const controller = new AbortController();
  activeTasks.set(requestId, controller);
  return runLongTask(controller.signal).finally(() => {
    activeTasks.delete(requestId);
  });
});

ipcMain.on('task:cancel', (_event, { requestId }: { requestId: string }) => {
  activeTasks.get(requestId)?.abort();
});
```

---

## 四、流式有界读取模板（防内存暴涨与无限挂起）

直接 `await res.text()` 会把整个响应体读入内存。处理大模型流式输出或大文件下载时，使用 `ReadableStream` 并设置字节上限与超时：

```ts
export interface StreamReadOptions {
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (text: string) => void;
}

export async function readBoundedStream(
  response: Response,
  options: StreamReadOptions = {},
): Promise<string> {
  const { maxBytes = 10 * 1024 * 1024, timeoutMs = 30_000, signal, onChunk } = options;
  if (!response.body) throw new Error('Response body is empty');

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => controller.abort(new Error('Stream timeout')), timeoutMs);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let result = '';

  try {
    while (true) {
      // 同时监听取消信号，确保挂起的 reader.read() 被中断
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          if (controller.signal.aborted) reject(controller.signal.reason);
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
        }),
      ]);

      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > maxBytes) {
        throw new Error(`Stream exceeded maxBytes (${maxBytes})`);
      }
      const text = decoder.decode(chunk.value, { stream: true });
      result += text;
      onChunk?.(text);
    }
    result += decoder.decode();
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
}
```

---

## 五、Zod 运行时边界校验

TypeScript 类型在运行时会被擦除。所有跨越信任边界的数据（IPC 参数、HTTP JSON、配置文件）都必须通过运行时 Schema 校验。

```ts
import { z } from 'zod';

// 1. 定义 Schema
export const ReadFileInputSchema = z.object({
  path: z.string().min(1),
  encoding: z.enum(['utf-8', 'base64']).default('utf-8'),
  maxSize: z.number().int().positive().max(50 * 1024 * 1024).optional(),
});

// 2. 从 Schema 自动推导 TS 类型（单一事实来源）
export type ReadFileInput = z.infer<typeof ReadFileInputSchema>;

// 3. 在系统边界处解析
export function handleReadFile(raw: unknown): ReadFileInput {
  return ReadFileInputSchema.parse(raw); // 校验失败抛出 ZodError
}
```

### 常用 Zod 组合子

| 写法 | 作用 |
|---|---|
| `z.object({...}).strict()` | 拒绝未声明的多余字段，防止参数注入 |
| `z.discriminatedUnion('type', [...])` | 校验可辨识联合 |
| `schema.safeParse(raw)` | 返回 `{ success: true, data } \| { success: false, error }`，配合控制流使用 |
| `z.string().transform(Number)` | 校验后转换数据类型 |
| `z.custom<T>((v) => guard(v))` | 复用自定义类型守卫 |
