---
title: 单线程异步模型、取消与运行时边界校验
description: 讲透事件循环宏/微任务队列、Promise.allSettled 并发收敛、AbortController 级联取消、有界流式读取与 Zod 运行时边界校验。
module: typescript
order: 4
badge: 高频坑
tags: [事件循环, Promise.allSettled, AbortController, 级联取消, Zod]
---

JavaScript 主线程通过单线程事件循环调度代码执行。理解调用栈、宏任务与微任务的交互顺序，以及取消信号的级联传播，是编写零阻塞、无竞态桌面应用的基础。

## 一、事件循环：调用栈、宏任务与微任务

JS 引擎在同一时刻只执行一个调用栈（Call Stack）。宿主（libuv 或 Chromium）在后台处理网络、文件 I/O 与计时器，完成后将回调投递到任务队列：

- **微任务队列（Microtask Queue）**：`Promise.then` / `catch` / `finally`、`queueMicrotask`。每当当前调用栈清空，事件循环会**一次性排空整个微任务队列**（包括执行微任务期间新产生的微任务）。
- **宏任务队列（Macrotask Queue / Task Queue）**：`setTimeout`、`setInterval`、I/O 完成回调、UI 事件。每轮事件循环取出一个宏任务执行，随后立即排空微任务队列。

```ts
console.log('1: sync start');

setTimeout(() => {
  console.log('5: macrotask');
  Promise.resolve().then(() => console.log('6: microtask inside macrotask'));
}, 0);

Promise.resolve().then(() => {
  console.log('3: microtask 1');
  queueMicrotask(() => console.log('4: microtask 2'));
});

console.log('2: sync end');
// 输出顺序：1 → 2 → 3 → 4 → 5 → 6
```

**工程红线**：Electron 主进程负责分发所有窗口的 IPC 与系统事件。在主进程中调用 `execSync` / `execFileSync` / `spawnSync`、大文件 `readFileSync` 或长循环计算会直接冻结调用栈；无限递归 `queueMicrotask` 会饿死宏任务队列，造成窗口无响应。CPU 密集计算必须移交 `worker_threads` 或 Runtime Kernel 子进程。

---

## 二、`Promise`、`async / await` 与并发控制

`async` 函数始终返回 `Promise`。`await` 暂停当前 `async` 函数并让出主线程，待目标 `Promise` 解决后通过微任务恢复执行。

| 组合方式 | 语义 | 典型场景 |
|---|---|---|
| `await Promise.all([a, b])` | 并行执行；任一拒绝立即整体拒绝（其余任务继续在后台运行） | 多个缺一不可的独立子请求 |
| `await Promise.allSettled([a, b])` | 并行执行；等待全部落定，返回每项 `{ status, value \| reason }` | 批量刷新、多源汇总、关闭前资源排空 |
| `await Promise.race([a, b])` | 返回最先落定（解决或拒绝）的结果 | 超时控制、多路竞速 |
| `for ... of` + `await` | 严格串行 | 顺序迁移、限速请求 |

### `Promise.allSettled` 汇总模板

```ts
export interface RefreshOutcome {
  source: string;
  ok: boolean;
  error?: string;
}

export async function refreshAllSources(
  sources: ReadonlyArray<{ name: string; refresh: () => Promise<void> }>,
): Promise<RefreshOutcome[]> {
  const settled = await Promise.allSettled(sources.map((s) => s.refresh()));
  return settled.map((result, index): RefreshOutcome => {
    const name = sources[index]?.name ?? `source-${index}`;
    if (result.status === 'fulfilled') return { source: name, ok: true };
    return {
      source: name,
      ok: false,
      error: result.reason instanceof Error ? result.reason.message : String(result.reason),
    };
  });
}
```

---

## 三、`AbortController` 与级联取消

`AbortController` 是 JS 标准的协作式取消协议：调用方持有 `controller` 并调用 `abort(reason)`，执行方接收只读的 `signal` 并在合适的中断点检查或监听 `abort` 事件。

### 1. 基础取消与超时

```ts
export function createTimeoutSignal(ms: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}
```

### 2. 级联取消辅助器（`src/shared/cancellation.ts`）

复杂桌面链路中，一次用户取消或连接断开需要同时中断：父级 RPC → 可选上下文检索 → 模型流式请求 → 文件写入。使用 `AbortSignal.any`（Node 20+ / Chromium 116+）可将多个上游信号与超时信号组合为单一信号：

```ts
export interface CancellationScope {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  dispose(): void;
}

/**
 * 创建一个派生作用域：任一父级 signal 中止，或派生 controller 主动 abort 时，
 * 下游 signal 立即中止；dispose() 释放所有事件监听，防止长生命周期信号上的监听器泄漏。
 */
export function createCancellationScope(
  parentSignals: ReadonlyArray<AbortSignal | undefined> = [],
): CancellationScope {
  const controller = new AbortController();
  const active = parentSignals.filter((s): s is AbortSignal => s !== undefined);

  const onParentAbort = (event: Event): void => {
    const target = event.currentTarget as AbortSignal;
    controller.abort(target.reason);
  };

  for (const parent of active) {
    if (parent.aborted) {
      controller.abort(parent.reason);
      break;
    }
    parent.addEventListener('abort', onParentAbort, { once: true });
  }

  return {
    controller,
    signal: controller.signal,
    dispose(): void {
      for (const parent of active) {
        parent.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Operation aborted', 'AbortError');
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}
```

在 Node 22+ 环境中，也可直接使用内置的 `AbortSignal.any(signals)` 与 `AbortSignal.timeout(ms)` 完成等价组合。

### 3. 跨进程取消映射

`AbortSignal` 无法通过 Structured Clone 跨进程序列化。渲染层与主进程、主进程与 Runtime Kernel 之间通过 `requestId` / `conversationKey` 映射控制器：

```ts
// 主进程：按请求 ID 维护控制器，渲染层取消时精确触发对应任务
const inFlight = new Map<string, AbortController>();

export function startTrackedTask(requestId: string, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  inFlight.set(requestId, controller);
  return run(controller.signal).finally(() => {
    inFlight.delete(requestId);
  });
}

export function cancelTrackedTask(requestId: string): boolean {
  const controller = inFlight.get(requestId);
  if (!controller) return false;
  controller.abort();
  return true;
}
```

---

## 四、有界流式读取模板

直接 `await response.text()` 会将整个响应体载入内存。处理模型流式输出或远程大文件时，使用 `ReadableStream` 逐块解码，并同时施加字节上限、超时与取消守卫：

```ts
export interface BoundedStreamOptions {
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (text: string) => void;
}

export async function readBoundedStream(
  response: Response,
  options: BoundedStreamOptions = {},
): Promise<string> {
  const { maxBytes = 8 * 1024 * 1024, timeoutMs = 30_000, signal, onChunk } = options;
  if (!response.body) throw new Error('Response body is empty');

  const scope = createCancellationScope([signal, AbortSignal.timeout(timeoutMs)]);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let receivedBytes = 0;

  try {
    while (true) {
      throwIfAborted(scope.signal);
      const { done, value } = await reader.read();
      if (done) break;

      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        throw new Error(`Stream exceeded maxBytes limit (${maxBytes})`);
      }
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

使用 `parts: string[]` 累积片段并在末尾一次性 `.join('')`，可避免高频小块拼接时的字符串反复分配。

---

## 五、Zod 运行时边界校验

TypeScript 类型在运行时已被擦除，无法阻止外部进程或远端服务传入结构错误的数据。所有跨越信任边界的数据（IPC 参数、JSON-RPC 载荷、HTTP 响应、配置文件）都必须经过运行时 Schema 校验。

```ts
import { z } from 'zod';

export const SelectDirectoryRequestSchema = z
  .object({
    title: z.string().max(120).optional(),
    defaultPath: z.string().min(1).max(1024).optional(),
  })
  .strict();

export type SelectDirectoryRequest = z.infer<typeof SelectDirectoryRequestSchema>;

export const StreamFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('snapshot'),
    conversationKey: z.string().min(1),
    turnId: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    type: z.literal('delta'),
    conversationKey: z.string().min(1),
    turnId: z.string().min(1),
    text: z.string(),
    cumulativeLength: z.number().int().nonnegative(),
  }),
]);

export type StreamFrame = z.infer<typeof StreamFrameSchema>;

export function parseStreamFrame(raw: unknown): StreamFrame {
  const result = StreamFrameSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid stream frame: ${result.error.issues[0]?.message ?? 'schema mismatch'}`);
  }
  return result.data;
}
```

### 常用 Zod 组合子

| 写法 | 作用 |
|---|---|
| `z.object({...}).strict()` | 拒绝未声明的多余字段，防止参数注入 |
| `z.discriminatedUnion('type', [...])` | 高效校验可辨识联合 |
| `schema.safeParse(raw)` | 返回 `{ success: true, data }` 或 `{ success: false, error }`，不抛异常 |
| `z.infer<typeof Schema>` | 从 Schema 自动推导 TS 类型，保持单一事实来源 |
| `z.string().transform(...)` | 校验后将值转换为业务结构（如 ISO 字符串转时间戳） |
