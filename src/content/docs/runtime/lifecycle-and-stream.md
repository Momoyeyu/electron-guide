---
title: 生命周期串行总闸、能力协商与流式执行链路
description: 跑通 RuntimeSessionCoordinator 切号打断旧代际请求的实测，落地 pid + 启动时间锁校验、动态能力协商与并发对话精确取消。
module: runtime
order: 2
badge: 硬核实战
tags: [RuntimeSessionCoordinator, 代际隔离, runner.lock, capabilities.get, TurnDispatcher]
---

假设 NoteDesk 正在为账号 A 生成一份耗时 10 秒的总结，用户中途切换到了账号 B。如果内核切换期间旧请求继续写入，就会把 A 的笔记内容写进 B 的会话。

所有内核生命周期操作必须收敛到唯一串行总闸 `RuntimeSessionCoordinator`，并按风险分两类转换：**`SUPERSEDING`（取代型）** 入队即刻递增代际使旧请求失效；**`WRITER`（写者型）** 关闭新准入、等在途请求排空后再重启。

![RuntimeSessionCoordinator 的 WRITER 排空与 SUPERSEDING 代际失效](/figures/runtime/generation-gate.svg)

## 一、完整实现：代际串行总闸 `RuntimeSessionCoordinator`

```ts
// src/main/runtime/errors.ts
import { RpcError, RpcErrorCode } from '@runtime-shared/protocol';

export class RuntimeUnavailableError extends RpcError {
  constructor(message: string, public readonly generation: number, public readonly phase: string) {
    super(RpcErrorCode.RUNTIME_UNAVAILABLE, message, { generation, phase });
    this.name = 'RuntimeUnavailableError';
  }
}
```

```ts
// src/main/runtime/session-coordinator.ts
import { createCancellationScope } from '../../../shared/cancellation';
import { RuntimeUnavailableError } from './errors';

export type TransitionKind = 'SUPERSEDING' | 'WRITER';
export type Phase = 'idle' | 'ready' | 'transitioning' | 'closed';

export interface RuntimeRpcClient {
  call<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}

interface Permit { generation: number; released: boolean; release(): void }
interface Transition { kind: TransitionKind; reason: string; run: () => Promise<RuntimeRpcClient | null> }

export class RuntimeSessionCoordinator {
  private generation = 0;
  private phase: Phase = 'idle';
  private accepting = false;
  private client: RuntimeRpcClient | null = null;
  private readonly queue: Transition[] = [];
  private pumping = false;
  private readonly permits = new Set<Permit>();
  private drainWaiters = new Set<() => void>();
  private lifecycleAbort = new AbortController();

  constructor(private readonly opts: { drainTimeoutMs?: number; log?: (e: string, f?: object) => void } = {}) {}

  get currentGeneration(): number { return this.generation; }
  get currentPhase(): Phase { return this.phase; }

  transition(kind: TransitionKind, reason: string, run: () => Promise<RuntimeRpcClient | null>): Promise<void> {
    if (this.phase === 'closed') return Promise.reject(new RuntimeUnavailableError('Closed', this.generation, this.phase));

    if (kind === 'SUPERSEDING') {
      this.generation += 1; // 入队同步递增，旧代际立即作废
      this.lifecycleAbort.abort(new RuntimeUnavailableError(`Superseded by ${reason}`, this.generation, 'transitioning'));
      this.lifecycleAbort = new AbortController();
    }
    this.accepting = false;
    this.phase = 'transitioning';
    this.opts.log?.('transition_queued', { kind, reason, gen: this.generation });

    return new Promise((resolve, reject) => {
      this.queue.push({
        kind, reason,
        run: async () => {
          try { const c = await run(); resolve(); return c; }
          catch (e) { reject(e); throw e; }
        },
      });
      void this.pump();
    });
  }

  async call<T = unknown>(method: string, params?: unknown, callerSignal?: AbortSignal): Promise<T> {
    const permit = this.acquire();
    const scope = createCancellationScope([callerSignal, this.lifecycleAbort.signal]);
    try {
      if (permit.generation !== this.generation || !this.client) {
        throw new RuntimeUnavailableError('Generation changed', this.generation, this.phase);
      }
      return await this.client.call<T>(method, params, scope.signal);
    } finally {
      scope.dispose();
      permit.release();
    }
  }

  start(run: () => Promise<RuntimeRpcClient>): Promise<void> { return this.transition('SUPERSEDING', 'start', run); }

  switchAccount(run: () => Promise<RuntimeRpcClient>): Promise<void> {
    return this.transition('SUPERSEDING', 'account-switch', async () => { await this.stopClient(); return run(); });
  }

  async shutdown(): Promise<void> {
    if (this.phase === 'closed') return;
    await this.transition('SUPERSEDING', 'shutdown', async () => { await this.stopClient(); return null; });
    this.phase = 'closed';
  }

  private acquire(): Permit {
    if (this.phase !== 'ready' || !this.accepting || !this.client) {
      throw new RuntimeUnavailableError('Runtime is not ready', this.generation, this.phase);
    }
    const gen = this.generation;
    const p: Permit = {
      generation: gen,
      released: false,
      release: () => {
        if (p.released) return;
        p.released = true;
        this.permits.delete(p);
        if (this.permits.size === 0) { this.drainWaiters.forEach((w) => w()); this.drainWaiters.clear(); }
      },
    };
    this.permits.add(p);
    return p;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        try {
          if (next.kind === 'WRITER') await this.waitDrain();
          this.client = await next.run();
          this.phase = this.client ? 'ready' : 'idle';
          this.accepting = this.client !== null;
          this.opts.log?.('transition_done', { phase: this.phase, gen: this.generation });
        } catch {
          this.client = null; this.phase = 'idle'; this.accepting = false; // fail-closed
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async stopClient(): Promise<void> {
    const c = this.client; this.client = null;
    if (c) await c.close();
  }

  private waitDrain(): Promise<void> {
    if (this.permits.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, this.opts.drainTimeoutMs ?? 8000);
      this.drainWaiters.add(() => { clearTimeout(timer); resolve(); });
    });
  }
}
```

### 实测：`gen=1` 长请求中途切号，旧请求立即失败

用模拟内核客户端验证切号行为，保存为 `gate-demo.ts` 运行：

```ts
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });

const makeClient = (account: string): RuntimeRpcClient => ({
  async call(method, _p, signal) {
    console.log(`[kernel:${account}] start ${method}`);
    await sleep(100, signal!);
    return `${account}:done`;
  },
  async close() { console.log(`[kernel:${account}] closed`); },
});

const gate = new RuntimeSessionCoordinator({ log: (e, f) => console.log('[gate]', e, JSON.stringify(f)) });
await gate.start(async () => makeClient('alice'));

const oldReq = gate.call('notes.summarize').catch((e) => `${e.name} (gen=${e.generation})`);
await new Promise((r) => setTimeout(r, 10));
const switched = gate.switchAccount(async () => makeClient('bob'));

console.log('old request ->', await oldReq);
await switched;
console.log('new request ->', await gate.call('notes.list'));
```

输出：

```text
[gate] transition_queued {"kind":"SUPERSEDING","reason":"start","gen":1}
[gate] transition_done {"phase":"ready","gen":1}
[kernel:alice] start notes.summarize
[gate] transition_queued {"kind":"SUPERSEDING","reason":"account-switch","gen":2}
old request -> RuntimeUnavailableError (gen=2)
[kernel:alice] closed
[gate] transition_done {"phase":"ready","gen":2}
[kernel:bob] start notes.list
new request -> bob:done
```

`alice` 的慢请求在切号入队瞬间就收到了 `RuntimeUnavailableError`，后续请求统一落到 `gen=2` 的 `bob` 实例上，不会跨账号串数据。

---

## 二、`runner.lock`：按 `pid + processStartTime` 校验归属

只记 `pid` 的锁文件在操作系统复用 PID 后会误判进程存活，甚至误杀无关进程。锁文件必须同时核对进程启动时间：

```ts
// src/main/runtime/runner-lock.ts
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RunnerLockRecord {
  ownerId: string; pid: number; processStartTime: string; parentPid: number; createdAt: number;
}

export class RunnerLockConflictError extends Error {
  constructor(public readonly holder: RunnerLockRecord) {
    super(`runner.lock held by live process ${holder.pid}`);
  }
}

export async function readProcessStartIdentity(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate`,
      ], { timeout: 3000, windowsHide: true });
      return stdout.trim() || null;
    }
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 3000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function acquireRunnerLock(lockPath: string) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const record: RunnerLockRecord = {
    ownerId: randomUUID(),
    pid: process.pid,
    processStartTime: (await readProcessStartIdentity(process.pid)) ?? `boot:${Date.now()}`,
    parentPid: process.ppid,
    createdAt: Date.now(),
  };

  for (let i = 0; i < 3; i++) {
    try {
      const h = await open(lockPath, 'wx');
      await h.writeFile(JSON.stringify(record), 'utf8');
      await h.close();
      return {
        record,
        async release() {
          try {
            const cur = JSON.parse(await readFile(lockPath, 'utf8')) as RunnerLockRecord;
            if (cur.ownerId === record.ownerId) await unlink(lockPath);
          } catch { /* 已删除 */ }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const existing = JSON.parse(await readFile(lockPath, 'utf8').catch(() => 'null')) as RunnerLockRecord | null;
      if (!existing) { await unlink(lockPath).catch(() => undefined); continue; }

      const live = await readProcessStartIdentity(existing.pid);
      if (live === null) { await unlink(lockPath).catch(() => undefined); continue; }
      if (live !== existing.processStartTime) {
        // PID 已被无关进程复用：严禁 kill，仅移开陈旧锁
        await rename(lockPath, `${lockPath}.stale-${Date.now()}`).catch(() => undefined);
        continue;
      }
      throw new RunnerLockConflictError(existing);
    }
  }
  throw new Error('Failed to acquire runner.lock');
}
```

---

## 三、动态能力协商与三级会话身份

### 1. `capabilities.get` 门控

实验特性关闭时服务端不注册对应路由。客户端握手先拉能力表，遇到 `-32601 METHOD_NOT_FOUND` 自动降级：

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
    const wanted = ['notes.summary.delta'].filter((f) => this.caps!.features.includes(f));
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

### 2. 三级会话身份与精确取消

同一个工作区下可以同时打开多篇笔记对话。发消息、取消、加锁必须绑定到具体的 `conversationKey`：

![三级会话身份模型：workspaceKey、conversationKey 与 engineSessionId](/figures/runtime/session-identities.svg)

- **`workspaceKey`**：目录与权限边界，禁止用于取消单次执行。
- **`conversationKey`**：具体对话实例，格式 `${workspaceKey}:conversation:${uuid}`，是 Turn 调度与取消的唯一键。
- **`engineSessionId`**：底层引擎会话指针，首轮执行成功后惰性绑定。

### 3. 可选增强降级与 `TurnDispatcher`

记忆检索、语义推荐属于可选增强，超时自动降级，绝不阻塞基础执行或取消：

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
    const meta = await this.deps.getMeta(key); // 核心依赖：权限与元数据失败直接抛错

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
          this.deps.emit({ method: 'notes.summary.delta', params: { conversationKey: key, turnId, partId, text: chunk, cumulativeLength: full.length } });
        },
      );
      if (!meta.engineSessionId) await this.deps.bindEngine(key, res.engineSessionId);
      this.deps.emit({ method: 'notes.summary.complete', params: { conversationKey: key, turnId } });
    } catch (err) {
      this.deps.emit({
        method: signal.aborted ? 'notes.summary.cancelled' : 'notes.summary.error',
        params: { conversationKey: key, turnId },
      });
    }
  }
}
```

实测同一工作区下两个并发对话，取消 `#1` 不影响 `#2`：

```ts
const frames: any[] = [];
const dispatcher = new TurnDispatcher({
  getMeta: async () => ({ workspaceKey: 'ws:notes', engineSessionId: null }),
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
await dispatcher.send({ conversationKey: 'ws:notes:conversation:1', text: 'one' }, conn.signal);
await dispatcher.send({ conversationKey: 'ws:notes:conversation:2', text: 'two' }, conn.signal);
await new Promise((r) => setTimeout(r, 20));
console.log('cancel #1 ->', dispatcher.cancel('ws:notes:conversation:1'));
await new Promise((r) => setTimeout(r, 60));
console.log(frames);
```

输出：

```text
cancel #1 -> true
[ '1:delta', '2:delta', '1:cancelled', '2:delta', '2:delta', '2:complete' ]
```

`conversation:1` 只吐出一帧就收到 `cancelled`，`conversation:2` 完整吐出三帧并以 `complete` 收尾。
