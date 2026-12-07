---
title: 生命周期串行总闸、能力协商与流式执行链路
description: 提供 RuntimeSessionCoordinator 代际串行总闸、pid + processStartTime 锁归属校验、动态能力协商与三级会话身份 TurnDispatcher 完整实现。
module: runtime
order: 2
badge: 硬核实战
tags: [RuntimeSessionCoordinator, 代际隔离, runner.lock, capabilities.get, TurnDispatcher]
---

本地运行时内核的启动、停止、重连、切号、登出、预热与自愈修复必须收敛到**唯一串行总闸**。任何绕过总闸直接操作子进程或缓存 RPC 客户端的代码，都会在账号切换与异常恢复时引入跨身份串数据与僵尸进程。

## 一、完整实现 1：`RuntimeSessionCoordinator`（生命周期串行总闸）

协调器将生命周期变更划分为两类转换（Transition）：

| 转换类型 | 触发场景 | 入队即刻行为 | 执行与恢复语义 |
|---|---|---|---|
| **`SUPERSEDING`（取代型）** | 切换账号、登出、应用关闭、身份待确认 | **立即递增 `generation`**，关闭 reader permit；所有旧代际请求立即 fail-closed | 中止在途 RPC → 终止旧内核并确认退出 → 建立新身份内核 → 恢复 `ready` |
| **`WRITER`（写者型）** | 同身份重启、版本热修复、自愈拉起 | 关闭新 reader permit，保留当前 `generation` | 等待在途 reader 排空（带超时兜底）→ 执行重启/修复 → 重新开放 reader permit |

### 1. 运行时不可用错误：`src/main/runtime/errors.ts`

```ts
import { RpcError, RpcErrorCode } from '@runtime-shared/protocol';

export class RuntimeUnavailableError extends RpcError {
  constructor(
    message: string,
    public readonly generation: number,
    public readonly phase: string,
  ) {
    super(RpcErrorCode.RUNTIME_UNAVAILABLE, message, { generation, phase });
    this.name = 'RuntimeUnavailableError';
  }
}
```

### 2. 协调器完整实现：`src/main/runtime/session-coordinator.ts`

```ts
import { createCancellationScope } from '../../../shared/cancellation';
import { RuntimeUnavailableError } from './errors';

export type TransitionKind = 'SUPERSEDING' | 'WRITER';
export type CoordinatorPhase = 'idle' | 'ready' | 'transitioning' | 'closed';

export interface RuntimeRpcClient {
  call<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}

export interface RuntimeHostAdapter {
  start(): Promise<RuntimeRpcClient>;
  stop(client: RuntimeRpcClient): Promise<void>;
}

export interface CoordinatorLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

interface ReaderPermit {
  generation: number;
  released: boolean;
  release(): void;
}

interface Transition {
  kind: TransitionKind;
  reason: string;
  run: () => Promise<RuntimeRpcClient | null>;
}

export interface SessionCoordinatorOptions {
  logger?: CoordinatorLogger;
  drainTimeoutMs?: number;
}

export class RuntimeSessionCoordinator {
  private generation = 0;
  private phase: CoordinatorPhase = 'idle';
  private acceptingReaders = false;
  private client: RuntimeRpcClient | null = null;

  private readonly queue: Transition[] = [];
  private drainingQueue = false;
  private readonly activePermits = new Set<ReaderPermit>();
  private drainWaiters = new Set<() => void>();
  private lifecycleAbort = new AbortController();

  private readonly logger?: CoordinatorLogger;
  private readonly drainTimeoutMs: number;

  constructor(options: SessionCoordinatorOptions = {}) {
    this.logger = options.logger;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 8_000;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get currentPhase(): CoordinatorPhase {
    return this.phase;
  }

  /**
   * 提交生命周期转换：
   * - SUPERSEDING：入队同步递增 generation，旧代际 permit 即刻失效；
   * - WRITER：入队同步关闭新 reader 准入，等待在途请求排空后执行。
   */
  transition(kind: TransitionKind, reason: string, run: () => Promise<RuntimeRpcClient | null>): Promise<void> {
    if (this.phase === 'closed') {
      return Promise.reject(new RuntimeUnavailableError('Coordinator is closed', this.generation, this.phase));
    }

    if (kind === 'SUPERSEDING') {
      this.generation += 1;
      this.lifecycleAbort.abort(new RuntimeUnavailableError(`Superseded by ${reason}`, this.generation, 'transitioning'));
      this.lifecycleAbort = new AbortController();
    }

    this.acceptingReaders = false;
    this.phase = 'transitioning';
    this.logger?.info('runtime_transition_queued', { kind, reason, generation: this.generation });

    return new Promise((resolve, reject) => {
      this.queue.push({
        kind,
        reason,
        run: async () => {
          try {
            const next = await run();
            resolve();
            return next;
          } catch (err) {
            reject(err);
            throw err;
          }
        },
      });
      void this.pumpQueue();
    });
  }

  /** 经门控门面发起 RPC：每次调用申请 reader permit 并校验代际一致性 */
  async call<T = unknown>(method: string, params?: unknown, callerSignal?: AbortSignal): Promise<T> {
    const permit = this.acquirePermit();
    const scope = createCancellationScope([callerSignal, this.lifecycleAbort.signal]);
    try {
      if (permit.generation !== this.generation || !this.client) {
        throw new RuntimeUnavailableError('Runtime generation changed', this.generation, this.phase);
      }
      return await this.client.call<T>(method, params, scope.signal);
    } finally {
      scope.dispose();
      permit.release();
    }
  }

  async start(adapter: RuntimeHostAdapter): Promise<void> {
    await this.transition('SUPERSEDING', 'start', () => adapter.start());
  }

  async restart(adapter: RuntimeHostAdapter): Promise<void> {
    await this.transition('WRITER', 'restart', async () => {
      await this.stopCurrentClient();
      return adapter.start();
    });
  }

  async switchAccount(adapter: RuntimeHostAdapter): Promise<void> {
    await this.transition('SUPERSEDING', 'account-switch', async () => {
      await this.stopCurrentClient();
      return adapter.start();
    });
  }

  async shutdown(): Promise<void> {
    if (this.phase === 'closed') return;
    await this.transition('SUPERSEDING', 'shutdown', async () => {
      await this.stopCurrentClient();
      return null;
    });
    this.phase = 'closed';
  }

  private acquirePermit(): ReaderPermit {
    if (this.phase !== 'ready' || !this.acceptingReaders || !this.client) {
      throw new RuntimeUnavailableError('Runtime is not ready', this.generation, this.phase);
    }
    const generation = this.generation;
    const permit: ReaderPermit = {
      generation,
      released: false,
      release: () => {
        if (permit.released) return;
        permit.released = true;
        this.activePermits.delete(permit);
        if (this.activePermits.size === 0) {
          for (const wake of this.drainWaiters) wake();
          this.drainWaiters.clear();
        }
      },
    };
    this.activePermits.add(permit);
    return permit;
  }

  private async pumpQueue(): Promise<void> {
    if (this.drainingQueue) return;
    this.drainingQueue = true;

    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        try {
          if (next.kind === 'WRITER') {
            await this.waitForReadersDrain();
          } else {
            // SUPERSEDING：立即中止旧代际在途调用，并确认旧进程完全退出
            this.lifecycleAbort.abort(new RuntimeUnavailableError('Generation superseded', this.generation, 'transitioning'));
            this.lifecycleAbort = new AbortController();
          }

          const nextClient = await next.run();
          this.client = nextClient;
          this.phase = nextClient ? 'ready' : 'idle';
          this.acceptingReaders = nextClient !== null;
          this.logger?.info('runtime_transition_done', {
            kind: next.kind,
            phase: this.phase,
            generation: this.generation,
          });
        } catch (err) {
          // 转换失败严格 fail-closed：不开放 reader，不残留半初始化状态
          this.client = null;
          this.phase = 'idle';
          this.acceptingReaders = false;
          this.logger?.error('runtime_transition_failed', {
            reason: next.reason,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      this.drainingQueue = false;
    }
  }

  private async stopCurrentClient(): Promise<void> {
    const current = this.client;
    this.client = null;
    if (current) await current.close();
  }

  private waitForReadersDrain(): Promise<void> {
    if (this.activePermits.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.drainWaiters.delete(onDone);
        this.logger?.warn('runtime_drain_timeout', { remaining: this.activePermits.size });
        resolve();
      }, this.drainTimeoutMs);
      const onDone = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.drainWaiters.add(onDone);
    });
  }
}
```

---

## 二、基于 `pid + processStartTime` 的锁文件归属校验（`runner.lock`）

仅记录 `pid` 的锁文件存在经典缺陷：原进程崩溃后，操作系统可能将该 PID 分配给完全无关的用户进程。若协调器仅检查 `pid` 存活就执行 `kill`，会误杀无辜进程。锁文件必须同时记录 **`pid` 与进程启动时间 `processStartTime`**：

```ts
// src/main/runtime/runner-lock.ts
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RunnerLockRecord {
  ownerId: string;
  pid: number;
  processStartTime: string;
  parentPid: number;
  createdAt: number;
}

export class RunnerLockConflictError extends Error {
  constructor(public readonly holder: RunnerLockRecord) {
    super(`Runtime runner.lock is held by live process ${holder.pid}`);
    this.name = 'RunnerLockConflictError';
  }
}

/** 异步读取指定 PID 的启动时间标识；进程不存在时返回 null */
export async function readProcessStartIdentity(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate`,
        ],
        { timeout: 3000, windowsHide: true },
      );
      const value = stdout.trim();
      return value.length > 0 ? value : null;
    }

    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 3000 });
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    // ps / CIM 查询返回非零表示进程已退出
    return null;
  }
}

export async function acquireRunnerLock(
  lockPath: string,
  logger?: { warn(event: string, fields?: Record<string, unknown>): void },
): Promise<{ record: RunnerLockRecord; release(): Promise<void> }> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const ownerId = randomUUID();
  const selfStart = (await readProcessStartIdentity(process.pid)) ?? `boot:${Date.now()}`;

  const record: RunnerLockRecord = {
    ownerId,
    pid: process.pid,
    processStartTime: selfStart,
    parentPid: process.ppid,
    createdAt: Date.now(),
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify(record, null, 2), 'utf8');
      await handle.close();

      return {
        record,
        async release() {
          try {
            const current = JSON.parse(await readFile(lockPath, 'utf8')) as RunnerLockRecord;
            // 仅删除属于当前 ownerId 的锁，防止误删后继实例的新锁
            if (current.ownerId === ownerId) await unlink(lockPath);
          } catch {
            // 文件已不存在则无需处理
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

      let existing: RunnerLockRecord | null = null;
      try {
        existing = JSON.parse(await readFile(lockPath, 'utf8')) as RunnerLockRecord;
      } catch {
        existing = null;
      }

      if (!existing) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }

      const liveStart = await readProcessStartIdentity(existing.pid);
      if (liveStart === null) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }

      if (liveStart !== existing.processStartTime) {
        // PID 已被操作系统复用给其他无关进程：严禁 kill，仅将陈旧锁移开
        logger?.warn('runner_lock_stale_pid_reused', { pid: existing.pid });
        await rename(lockPath, `${lockPath}.stale-${Date.now()}`).catch(() => undefined);
        continue;
      }

      throw new RunnerLockConflictError(existing);
    }
  }

  throw new Error(`Failed to acquire runner lock: ${lockPath}`);
}
```

---

## 三、动态能力协商（`capabilities.get`）与客户端门控

### 服务端：实验特性关闭时不注册路由

```ts
// packages/runtime-kernel/src/server/control/capabilities.ts
import { ControlRouter } from '@runtime-shared/protocol';

export interface KernelFeatureFlags {
  experimental: boolean;
  globalSemanticSearch: boolean;
}

export function buildControlRouter(flags: KernelFeatureFlags): ControlRouter {
  const router = new ControlRouter();
  const supportedFeatures = new Set<string>(['conversations.message.delta']);

  if (flags.experimental && flags.globalSemanticSearch) {
    supportedFeatures.add('search.semantic');
    router.register('search.semantic', async () => ({ hits: [] }));
  }

  router.register('capabilities.get', () => ({
    protocolVersion: 1,
    methods: router.listMethods(),
    features: [...supportedFeatures],
  }));

  return router;
}
```

### 客户端：能力缓存与 `METHOD_NOT_FOUND` 优雅降级

TypeScript 类型声明的方法在用户旧版内核或实验关闭的内核中可能不存在。客户端封装统一查询 `capabilities.get`，并将 `METHOD_NOT_FOUND` 映射为确定性降级：

```ts
// packages/runtime-shared/src/client.ts
import { isRpcErrorWithCode, RpcErrorCode } from './protocol';

export interface KernelCapabilities {
  protocolVersion: number;
  methods: string[];
  features: string[];
}

export interface RpcCaller {
  call<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
}

export class CapabilityAwareClient {
  private cached: KernelCapabilities | null = null;
  private negotiatedFeatures = new Set<string>();

  constructor(private readonly caller: RpcCaller) {}

  async connect(signal?: AbortSignal): Promise<KernelCapabilities> {
    const caps = await this.caller.call<KernelCapabilities>('capabilities.get', {}, signal);
    this.cached = caps;
    // 握手 opt-in：仅声明服务端已支持的特性（如开启 delta 增量帧）
    const wanted = ['conversations.message.delta'].filter((f) => caps.features.includes(f));
    await this.caller.call('handshake.hello', { clientFeatures: wanted }, signal);
    this.negotiatedFeatures = new Set(wanted);
    return caps;
  }

  supports(method: string): boolean {
    return this.cached?.methods.includes(method) ?? false;
  }

  supportsFeature(feature: string): boolean {
    return this.negotiatedFeatures.has(feature);
  }

  invalidate(): void {
    this.cached = null;
    this.negotiatedFeatures.clear();
  }

  async callOptional<T>(
    method: string,
    params: unknown,
    fallback: T,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.cached && !this.supports(method)) return fallback;
    try {
      return await this.caller.call<T>(method, params, signal);
    } catch (err) {
      if (isRpcErrorWithCode(err, RpcErrorCode.METHOD_NOT_FOUND)) {
        this.invalidate();
        return fallback;
      }
      throw err;
    }
  }
}
```

---

## 四、三级会话身份模型与完整一轮执行（Turn）

### 1. 三级会话身份严格区分

| 身份标识 | 含义与生命周期 | 归属层 | 使用场景 |
|---|---|---|---|
| **`workspaceKey`** | 稳定的上下文与权限边界（对应一个工作区 / Agent 入口） | Core 会话元数据 | 解析工作目录、权限模式、技能与工具白名单；**禁止**用于锁定单条对话执行或取消 |
| **`conversationKey`** | 具体对话实例（格式 `${workspaceKey}:conversation:${uuid}`） | Core 对话元数据 | 发送消息、取消（`cancel`）、操作锁、事件订阅与流式过滤的**唯一键** |
| **`engineSessionId`** | 底层执行引擎内部的会话指针 | Engine Adapter（存于对话元数据） | 首轮执行时惰性创建绑定；用于恢复上下文、回放历史与引擎重载 |

同一 `workspaceKey` 下可同时存在主对话与多条侧边对话。若按 `workspaceKey` 取消任务，会误伤同工作区的其他并发对话；所有在途控制必须锚定 `conversationKey`。

### 2. 可选增强故障隔离辅助器：`withOptionalEnhancement`

记忆检索、全局搜索、附加上下文与插件推荐属于**可选增强**：超时或初始化失败时立即降级为默认值，绝不阻塞基础对话或取消信号。权限校验、身份确认与持久化一致性属于**核心依赖**，失败时必须直接抛错（fail-closed）。

```ts
// packages/runtime-kernel/src/core/optional-enhancement.ts
export interface EnhancementOptions<T> {
  timeoutMs: number;
  fallback: T;
  signal: AbortSignal;
  onDegraded?: (reason: string) => void;
}

export async function withOptionalEnhancement<T>(
  task: (signal: AbortSignal) => Promise<T>,
  options: EnhancementOptions<T>,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(options.signal.reason);
  if (options.signal.aborted) controller.abort(options.signal.reason);
  else options.signal.addEventListener('abort', onParentAbort, { once: true });

  const timer = setTimeout(() => controller.abort(new Error('Enhancement timeout')), options.timeoutMs);

  try {
    return await task(controller.signal);
  } catch (err) {
    // 外部主动取消：向上透传 AbortError，由 TurnDispatcher 走取消终态
    if (options.signal.aborted) throw options.signal.reason;
    options.onDegraded?.(err instanceof Error ? err.message : String(err));
    return options.fallback;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onParentAbort);
  }
}
```

### 3. 消息累加器与流式帧产出：`MessageAccumulator`

```ts
// packages/runtime-kernel/src/core/message-accumulator.ts
export interface AccumulatedPart {
  id: string;
  kind: 'text' | 'reasoning' | 'tool';
  text: string;
}

export type OutboundFrame =
  | { method: 'conversations.message.snapshot'; params: { conversationKey: string; turnId: string; parts: AccumulatedPart[] } }
  | {
      method: 'conversations.message.delta';
      params: {
        conversationKey: string;
        turnId: string;
        partId: string;
        kind: 'text' | 'reasoning';
        text: string;
        cumulativeLength: number;
      };
    }
  | { method: 'conversations.message.complete' | 'conversations.message.error' | 'conversations.message.cancelled'; params: { conversationKey: string; turnId: string; message?: string } };

export class MessageAccumulator {
  private readonly parts: AccumulatedPart[] = [];
  private lastSnapshotAt = 0;

  constructor(
    private readonly conversationKey: string,
    private readonly turnId: string,
    private readonly deltaEnabled: boolean,
    private readonly calibrationIntervalMs = 1000,
  ) {}

  startPart(part: AccumulatedPart): OutboundFrame {
    this.parts.push({ ...part });
    return this.snapshot();
  }

  appendText(partId: string, chunk: string, now = Date.now()): OutboundFrame | null {
    const part = this.parts.find((p) => p.id === partId);
    if (!part || chunk.length === 0) return null;
    part.text += chunk;

    if (this.deltaEnabled && (part.kind === 'text' || part.kind === 'reasoning')) {
      // 周期性发送完整 snapshot 校准客户端可能的漏帧
      if (now - this.lastSnapshotAt >= this.calibrationIntervalMs) return this.snapshot();
      return {
        method: 'conversations.message.delta',
        params: {
          conversationKey: this.conversationKey,
          turnId: this.turnId,
          partId,
          kind: part.kind,
          text: chunk,
          cumulativeLength: part.text.length,
        },
      };
    }
    return this.snapshot();
  }

  snapshot(): OutboundFrame {
    this.lastSnapshotAt = Date.now();
    return {
      method: 'conversations.message.snapshot',
      params: {
        conversationKey: this.conversationKey,
        turnId: this.turnId,
        parts: this.parts.map((p) => ({ ...p })),
      },
    };
  }
}
```

### 4. 一轮执行调度器：`TurnDispatcher`

```ts
// packages/runtime-kernel/src/core/turn-dispatcher.ts
import { randomUUID } from 'node:crypto';
import { RpcError, RpcErrorCode } from '@runtime-shared/protocol';
import { MessageAccumulator, type OutboundFrame } from './message-accumulator';
import { withOptionalEnhancement } from './optional-enhancement';

export interface ConversationMeta {
  workspaceKey: string;
  conversationKey: string;
  engineSessionId: string | null;
}

export interface EngineTurnEvent {
  type: 'part-start' | 'text-delta' | 'done';
  partId?: string;
  kind?: 'text' | 'reasoning' | 'tool';
  text?: string;
}

/** Core 依赖的抽象引擎端口，由 Engine Adapter 实现 */
export interface EnginePort {
  runTurn(
    input: { workspaceKey: string; engineSessionId: string | null; prompt: string; contextHints: string[] },
    signal: AbortSignal,
    onEvent: (event: EngineTurnEvent) => void,
  ): Promise<{ engineSessionId: string }>;
}

export interface ConversationStore {
  get(conversationKey: string): Promise<ConversationMeta>;
  bindEngineSession(conversationKey: string, engineSessionId: string): Promise<void>;
}

export interface TurnDispatcherDeps {
  store: ConversationStore;
  engine: EnginePort;
  retrieveContext: (workspaceKey: string, prompt: string, signal: AbortSignal) => Promise<string[]>;
  authorizeWorkspace: (workspaceKey: string) => Promise<void>;
  emit: (frame: OutboundFrame) => void;
}

export class TurnDispatcher {
  private readonly inFlight = new Map<string, AbortController>();

  constructor(private readonly deps: TurnDispatcherDeps) {}

  async send(
    input: { conversationKey: string; text: string },
    ctx: { signal: AbortSignal; clientFeatures: ReadonlySet<string> },
  ): Promise<{ turnId: string; accepted: true }> {
    const { conversationKey, text } = input;
    if (this.inFlight.has(conversationKey)) {
      throw new RpcError(RpcErrorCode.SERVER_BUSY, `Conversation ${conversationKey} already has an active turn`);
    }

    // 核心依赖：元数据加载与工作区权限校验严格 fail-closed
    const meta = await this.deps.store.get(conversationKey);
    await this.deps.authorizeWorkspace(meta.workspaceKey);

    const controller = new AbortController();
    const onClientDisconnect = (): void => controller.abort(ctx.signal.reason);
    if (ctx.signal.aborted) controller.abort(ctx.signal.reason);
    else ctx.signal.addEventListener('abort', onClientDisconnect, { once: true });

    const turnId = `turn-${randomUUID()}`;
    this.inFlight.set(conversationKey, controller);

    // RPC 立即返回已受理，流式执行在后台推进并通过通知帧回流
    void this.runTurn(turnId, meta, text, controller.signal, ctx.clientFeatures).finally(() => {
      this.inFlight.delete(conversationKey);
      ctx.signal.removeEventListener('abort', onClientDisconnect);
    });

    return { turnId, accepted: true };
  }

  cancel(input: { conversationKey: string }): { cancelled: boolean } {
    const controller = this.inFlight.get(input.conversationKey);
    if (!controller) return { cancelled: false };
    controller.abort(new DOMException('Cancelled by user', 'AbortError'));
    return { cancelled: true };
  }

  private async runTurn(
    turnId: string,
    meta: ConversationMeta,
    prompt: string,
    signal: AbortSignal,
    clientFeatures: ReadonlySet<string>,
  ): Promise<void> {
    const accumulator = new MessageAccumulator(
      meta.conversationKey,
      turnId,
      clientFeatures.has('conversations.message.delta'),
    );
    const emitParams = { conversationKey: meta.conversationKey, turnId };

    try {
      // 可选增强：300ms 未返回自动降级为空上下文，且随主取消信号即时中断
      const contextHints = await withOptionalEnhancement(
        (s) => this.deps.retrieveContext(meta.workspaceKey, prompt, s),
        { timeoutMs: 300, fallback: [], signal },
      );

      const result = await this.deps.engine.runTurn(
        {
          workspaceKey: meta.workspaceKey,
          engineSessionId: meta.engineSessionId,
          prompt,
          contextHints,
        },
        signal,
        (event) => {
          let frame: OutboundFrame | null = null;
          if (event.type === 'part-start' && event.partId && event.kind) {
            frame = accumulator.startPart({ id: event.partId, kind: event.kind, text: '' });
          } else if (event.type === 'text-delta' && event.partId && event.text) {
            frame = accumulator.appendText(event.partId, event.text);
          }
          if (frame) this.deps.emit(frame);
        },
      );

      // 首轮执行成功后惰性绑定底层 engineSessionId
      if (!meta.engineSessionId) {
        await this.deps.store.bindEngineSession(meta.conversationKey, result.engineSessionId);
      }

      this.deps.emit(accumulator.snapshot());
      this.deps.emit({ method: 'conversations.message.complete', params: emitParams });
    } catch (err) {
      if (signal.aborted) {
        this.deps.emit({ method: 'conversations.message.cancelled', params: emitParams });
      } else {
        this.deps.emit({
          method: 'conversations.message.error',
          params: { ...emitParams, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }
}
```
