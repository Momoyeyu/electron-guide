---
title: 能力协商与执行链路
description: 动态能力门控、三级会话身份、可选增强降级与一轮执行精确取消。
module: runtime
order: 4
badge: 执行链路
tags: [capabilities.get, 会话身份, TurnDispatcher, 故障隔离]
---

TS 类型里声明了某个方法，不代表用户本地运行的内核已经注册它；同一工作区下的多条并发对话，取消其中一条也不能误伤其他对话。

## 动态能力协商

服务端在实验特性关闭时不注册对应路由；客户端握手先拉 `capabilities.get`，遇到 `METHOD_NOT_FOUND` 自动降级：

```ts
// packages/runtime-shared/src/client.ts
import { isRpcErrorWithCode, RpcErrorCode } from './protocol';

export interface KernelCapabilities { protocolVersion: number; methods: string[]; features: string[] }

export class CapabilityAwareClient {
  private caps: KernelCapabilities | null = null;
  private features = new Set<string>();

  constructor(private readonly rpc: { call<T>(m: string, p?: unknown, s?: AbortSignal): Promise<T> }) {}

  async connect(signal?: AbortSignal): Promise<KernelCapabilities> {
    this.caps = await this.rpc.call<KernelCapabilities>('capabilities.get', {}, signal);
    const wanted = ['conversations.message.delta'].filter((f) => this.caps!.features.includes(f));
    await this.rpc.call('handshake.hello', { clientFeatures: wanted }, signal);
    this.features = new Set(wanted);
    return this.caps;
  }

  supportsFeature(f: string): boolean { return this.features.has(f); }

  async callOptional<T>(method: string, params: unknown, fallback: T, signal?: AbortSignal): Promise<T> {
    if (this.caps && !this.caps.methods.includes(method)) return fallback;
    try {
      return await this.rpc.call<T>(method, params, signal);
    } catch (err) {
      if (isRpcErrorWithCode(err, RpcErrorCode.METHOD_NOT_FOUND)) { this.caps = null; return fallback; }
      throw err;
    }
  }
}
```

## 三级会话身份

发消息、取消、加锁必须绑定具体的 `conversationKey`，不能用 `workspaceKey`：

![三级会话身份模型：workspaceKey、conversationKey 与 engineSessionId](/figures/runtime/session-identities.svg)

- **`workspaceKey`**：目录与权限边界，禁止用于取消单次执行。
- **`conversationKey`**：具体对话实例，格式 `${workspaceKey}:conversation:${uuid}`，是 Turn 调度与取消的唯一键。
- **`engineSessionId`**：底层引擎会话指针，首轮执行成功后惰性绑定。

## 可选增强故障隔离

记忆检索、附加上下文属于可选增强，超时或失败自动降级为默认值；权限校验与身份确认属于核心依赖，失败直接抛错：

```ts
// packages/runtime-kernel/src/core/optional-enhancement.ts
export async function withOptionalEnhancement<T>(
  task: (signal: AbortSignal) => Promise<T>,
  opts: { timeoutMs: number; fallback: T; signal: AbortSignal },
): Promise<T> {
  const ac = new AbortController();
  const onAbort = (): void => ac.abort(opts.signal.reason);
  opts.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(new Error('timeout')), opts.timeoutMs);
  try {
    return await task(ac.signal);
  } catch (err) {
    if (opts.signal.aborted) throw opts.signal.reason;
    return opts.fallback;
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', onAbort);
  }
}
```

## 执行调度与精确取消

`Map<conversationKey, AbortController>` 保证取消只作用于目标对话，RPC 受理后立即返回，流式帧沿通知通道回流：

```ts
// packages/runtime-kernel/src/core/turn-dispatcher.ts
import { randomUUID } from 'node:crypto';
import { RpcError, RpcErrorCode } from '@runtime-shared/protocol';
import { withOptionalEnhancement } from './optional-enhancement';

export interface EnginePort {
  runTurn(
    input: { workspaceKey: string; engineSessionId: string | null; prompt: string; hints: string[] },
    signal: AbortSignal,
    onDelta: (partId: string, text: string) => void,
  ): Promise<{ engineSessionId: string }>;
}

export class TurnDispatcher {
  private readonly inFlight = new Map<string, AbortController>();

  constructor(private readonly deps: {
    getMeta: (key: string) => Promise<{ workspaceKey: string; engineSessionId: string | null }>;
    bindEngine: (key: string, id: string) => Promise<void>;
    retrieveHints: (ws: string, s: AbortSignal) => Promise<string[]>;
    engine: EnginePort;
    emit: (frame: object) => void;
  }) {}

  async send(input: { conversationKey: string; text: string }, connSignal: AbortSignal) {
    const key = input.conversationKey;
    if (this.inFlight.has(key)) throw new RpcError(RpcErrorCode.SERVER_BUSY, `${key} is busy`);
    const meta = await this.deps.getMeta(key);

    const ac = new AbortController();
    connSignal.addEventListener('abort', () => ac.abort(connSignal.reason), { once: true });
    this.inFlight.set(key, ac);
    const turnId = `turn-${randomUUID()}`;

    void this.run(turnId, key, meta, input.text, ac.signal).finally(() => this.inFlight.delete(key));
    return { turnId, accepted: true };
  }

  cancel(conversationKey: string): boolean {
    const ac = this.inFlight.get(conversationKey);
    if (!ac) return false;
    ac.abort(new DOMException('Cancelled', 'AbortError'));
    return true;
  }

  private async run(
    turnId: string, key: string,
    meta: { workspaceKey: string; engineSessionId: string | null },
    text: string, signal: AbortSignal,
  ): Promise<void> {
    let full = '';
    try {
      const hints = await withOptionalEnhancement((s) => this.deps.retrieveHints(meta.workspaceKey, s), {
        timeoutMs: 300, fallback: [], signal,
      });
      const res = await this.deps.engine.runTurn(
        { workspaceKey: meta.workspaceKey, engineSessionId: meta.engineSessionId, prompt: text, hints },
        signal,
        (partId, chunk) => {
          full += chunk;
          this.deps.emit({ method: 'conversations.message.delta', params: { conversationKey: key, turnId, partId, text: chunk, cumulativeLength: full.length } });
        },
      );
      if (!meta.engineSessionId) await this.deps.bindEngine(key, res.engineSessionId);
      this.deps.emit({ method: 'conversations.message.complete', params: { conversationKey: key, turnId } });
    } catch (err) {
      this.deps.emit({
        method: signal.aborted ? 'conversations.message.cancelled' : 'conversations.message.error',
        params: { conversationKey: key, turnId },
      });
    }
  }
}
```

实测同一工作区下两个并发对话，取消 `#1` 不影响 `#2`：

```ts
const frames: string[] = [];
const dispatcher = new TurnDispatcher({
  getMeta: async () => ({ workspaceKey: 'ws:main', engineSessionId: null }),
  bindEngine: async () => undefined,
  retrieveHints: async () => ['hint'],
  engine: {
    async runTurn({ prompt }, signal, onDelta) {
      for (const ch of ['A', 'B', 'C']) {
        await new Promise((r, j) => {
          const t = setTimeout(r, 15);
          signal.addEventListener('abort', () => { clearTimeout(t); j(signal.reason); }, { once: true });
        });
        onDelta('p1', `${prompt}:${ch} `);
      }
      return { engineSessionId: 'eng-1' };
    },
  },
  emit: (f: any) => frames.push(`${f.params.conversationKey.slice(-1)}:${f.method.split('.').pop()}`),
});

const conn = new AbortController();
await dispatcher.send({ conversationKey: 'ws:main:conversation:1', text: 'one' }, conn.signal);
await dispatcher.send({ conversationKey: 'ws:main:conversation:2', text: 'two' }, conn.signal);
await new Promise((r) => setTimeout(r, 20));
console.log('cancel #1 ->', dispatcher.cancel('ws:main:conversation:1'));
await new Promise((r) => setTimeout(r, 60));
console.log(frames);
```

输出：

```text
cancel #1 -> true
[ '1:delta', '2:delta', '1:cancelled', '2:delta', '2:delta', '2:complete' ]
```
