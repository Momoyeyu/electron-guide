---
title: 生命周期串行总闸
description: 代际串行协调器阻断切号跨账号串数据，按进程启动时间校验锁归属。
module: runtime
order: 3
badge: 硬核实战
tags: [RuntimeSessionCoordinator, 代际隔离, runner.lock]
---

账号 A 的长请求还在执行，用户切换到了账号 B。若缺少统一生命周期总闸，旧请求会把 A 的数据写进 B 的会话。所有内核启停、切号、登出、修复必须经 `RuntimeSessionCoordinator` 串行处理。

![RuntimeSessionCoordinator 的 WRITER 排空与 SUPERSEDING 代际失效](/figures/runtime/generation-gate.svg)

## 两类生命周期转换

- **`SUPERSEDING`（取代型）**：切号、登出、关闭。入队同步递增 `generation`，旧代际在途请求立即收到 `RuntimeUnavailableError`。
- **`WRITER`（写者型）**：同身份重启、自愈修复。关闭新 reader 准入，等待在途请求排空后执行重启。

## 串行协调器实现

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
      this.generation += 1;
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
          this.client = null; this.phase = 'idle'; this.accepting = false;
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

## 切号代际隔离实测

`gen=1` 发出耗时请求，中途触发 `SUPERSEDING` 切号：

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

const oldReq = gate.call('conversations.send').catch((e) => `${e.name} (gen=${e.generation})`);
await new Promise((r) => setTimeout(r, 10));
const switched = gate.switchAccount(async () => makeClient('bob'));

console.log('old request ->', await oldReq);
await switched;
console.log('new request ->', await gate.call('conversations.list'));
```

输出：

```text
[gate] transition_queued {"kind":"SUPERSEDING","reason":"start","gen":1}
[gate] transition_done {"phase":"ready","gen":1}
[kernel:alice] start conversations.send
[gate] transition_queued {"kind":"SUPERSEDING","reason":"account-switch","gen":2}
old request -> RuntimeUnavailableError (gen=2)
[kernel:alice] closed
[gate] transition_done {"phase":"ready","gen":2}
[kernel:bob] start conversations.list
new request -> bob:done
```

## 锁文件归属校验

只记 `pid` 的锁文件在操作系统复用 PID 后会误判存活甚至误杀无关进程，必须同时核对 `processStartTime`：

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
        // PID 被无关进程复用：严禁 kill，仅移开陈旧锁
        await rename(lockPath, `${lockPath}.stale-${Date.now()}`).catch(() => undefined);
        continue;
      }
      throw new RunnerLockConflictError(existing);
    }
  }
  throw new Error('Failed to acquire runner.lock');
}
```
