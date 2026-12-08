---
title: 壳与内核分离：统一控制面与双传输 JSON-RPC
description: 给 NoteDesk 接入独立 Runtime Kernel，跑通 ControlPlane 本地/远端路由与 fd-rpc 分帧解码，落地回环鉴权 WebSocket 服务端完整实现。
module: runtime
order: 1
badge: 架构核心
tags: [Runtime Kernel, ControlPlane, JSON-RPC, fd-rpc, WebSocket, timingSafeEqual]
---

当 NoteDesk 加上 AI 摘要、向量检索与本地 SQLite 索引后，这些长时任务一旦跑在 Electron 主进程里，一次引擎崩溃就会带走所有窗口，一次大文件扫描就会卡住界面。

把重状态逻辑拆进独立的 **Runtime Kernel 子进程**，壳与内核之间只讲一套 JSON-RPC 协议，故障与生命周期就能各自隔离。

## 一、内核四层单向洁净架构

内核内部同样分层，调用方向只能向下：

![Runtime Kernel 内部四层单向洁净架构](/figures/runtime/kernel-four-layers.svg)

- **`[1] Control Adapter`** 做鉴权、路由、Zod 校验与错误码映射，不写业务、不碰数据库。
- **`[2] Core Domain`** 管会话元数据、Turn 调度与 SQLite，只依赖抽象的 `EnginePort` 接口。
- **`[3] Engine Adapter`** 充当防腐层，把上游引擎的数据结构变动锁在适配层内，对上投影为稳定的 `snapshot` / `delta`。
- **`[4] Execution Engine`** 执行具体的模型调用与工具循环。

内核打包为单个 `cli.mjs`，直接复用 Electron 自带的 Node 运行时：开发态用 `ELECTRON_RUN_AS_NODE=1` 拉起，正式包用不受 `runAsNode` Fuse 影响的 `utilityProcess.fork`。持久化用 Node 22.5+ 内置的 `node:sqlite`，省去几十 MB 独立 Node 二进制与第三方原生模块重编译。

---

## 二、统一控制面 `ControlPlane`：30 行联调演示

桌面壳内所有调用统一走 `ControlPlane.dispatch(origin, req)`：`app.*` 在主进程执行，`runtime.*` 转发内核；`origin === 'remote'` 必须先过白名单。

![统一 ControlPlane 路由与双传输 JSON-RPC 通道](/figures/runtime/control-plane-routing.svg)

下面的精简版可直接保存为 `cp-demo.mjs` 运行：

```js
const ALLOWLIST = new Set(['app.getVersion', 'runtime.notes.list']);
const local = {
  'app.getVersion': () => ({ version: '0.1.0' }),
  'app.selectDirectory': () => ({ path: '/Users/you/notes' }),
};

async function dispatch(origin, req, signal) {
  try {
    if (origin === 'remote' && !ALLOWLIST.has(req.method)) {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32003, message: `Method "${req.method}" is not allowed for remote clients` } };
    }
    if (req.method.startsWith('app.')) {
      const fn = local[req.method];
      if (!fn) return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } };
      return { jsonrpc: '2.0', id: req.id, result: fn(req.params, { signal }) };
    }
    return { jsonrpc: '2.0', id: req.id, result: { kernel: req.method.slice(8), items: [] } };
  } catch (err) {
    return { jsonrpc: '2.0', id: req.id, error: { code: -32603, message: err.message } };
  }
}

const ac = new AbortController();
console.log(JSON.stringify(await dispatch('ipc', { jsonrpc: '2.0', id: '1', method: 'app.getVersion' }, ac.signal)));
console.log(JSON.stringify(await dispatch('remote', { jsonrpc: '2.0', id: '2', method: 'app.selectDirectory' }, ac.signal)));
```

输出：

```text
{"jsonrpc":"2.0","id":"1","result":{"version":"0.1.0"}}
{"jsonrpc":"2.0","id":"2","error":{"code":-32003,"message":"Method \"app.selectDirectory\" is not allowed for remote clients"}}
```

生产实现拆成三个文件，可直接放进 NoteDesk：

```ts
// src/main/control-plane/remote-policy.ts
export const REMOTE_METHOD_ALLOWLIST: ReadonlySet<string> = new Set([
  'app.getVersion',
  'runtime.capabilities.get',
  'runtime.notes.list',
  'runtime.notes.summarize',
  'runtime.notes.cancel',
]);
```

```ts
// src/main/control-plane/local-methods.ts
import { app, dialog, type BaseWindow } from 'electron';

export interface LocalCtx { signal: AbortSignal; getWindow: () => BaseWindow | null }
export type LocalMethod = (params: unknown, ctx: LocalCtx) => Promise<unknown> | unknown;

export function createLocalMethods(getWindow: () => BaseWindow | null): Record<string, LocalMethod> {
  return {
    'app.getVersion': () => ({ version: app.getVersion(), platform: process.platform }),
    'app.selectDirectory': async (params) => {
      const win = getWindow();
      if (!win || win.isDestroyed()) throw new Error('Window unavailable');
      const title = typeof params === 'object' && params !== null && 'title' in params ? String(params.title) : '选择目录';
      const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'] });
      return { canceled: r.canceled, path: r.filePaths[0] ?? null };
    },
  };
}
```

```ts
// src/main/control-plane/control-plane.ts
import { z } from 'zod';
import type { BaseWindow } from 'electron';
import { RpcError, RpcErrorCode, type JsonRpcFailure, type JsonRpcSuccess } from '@runtime-shared/protocol';
import { REMOTE_METHOD_ALLOWLIST } from './remote-policy';
import { createLocalMethods, type LocalMethod } from './local-methods';
import type { RuntimeSessionCoordinator } from '../runtime/session-coordinator';

export type ControlOrigin = 'ipc' | 'remote';
const ReqSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string().min(1),
  method: z.string().min(1).max(160),
  params: z.unknown().optional(),
});

export class ControlPlane {
  private readonly local: Record<string, LocalMethod>;

  constructor(private readonly deps: { coordinator: RuntimeSessionCoordinator; getWindow: () => BaseWindow | null }) {
    this.local = createLocalMethods(deps.getWindow);
  }

  async dispatch(origin: ControlOrigin, raw: unknown, signal: AbortSignal): Promise<JsonRpcSuccess | JsonRpcFailure> {
    const parsed = ReqSchema.safeParse(raw);
    if (!parsed.success) {
      return { jsonrpc: '2.0', id: null, error: { code: RpcErrorCode.INVALID_REQUEST, message: 'Malformed request' } };
    }
    const req = parsed.data;
    try {
      signal.throwIfAborted();
      if (origin === 'remote' && !REMOTE_METHOD_ALLOWLIST.has(req.method)) {
        throw new RpcError(RpcErrorCode.FORBIDDEN, `Method "${req.method}" is not allowed for remote clients`);
      }
      const result = req.method.startsWith('app.')
        ? await this.callLocal(req.method, req.params, signal)
        : req.method.startsWith('runtime.')
          ? await this.deps.coordinator.call(req.method.slice(8), req.params, signal)
          : (() => { throw new RpcError(RpcErrorCode.METHOD_NOT_FOUND, `Unknown namespace: ${req.method}`); })();
      return { jsonrpc: '2.0', id: req.id, result: result ?? null };
    } catch (err) {
      const e = RpcError.fromUnknown(err);
      return { jsonrpc: '2.0', id: req.id, error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } };
    }
  }

  private callLocal(method: string, params: unknown, signal: AbortSignal): Promise<unknown> | unknown {
    const fn = this.local[method];
    if (!fn) throw new RpcError(RpcErrorCode.METHOD_NOT_FOUND, `Unknown local method: ${method}`);
    return fn(params, { signal, getWindow: this.deps.getWindow });
  }
}
```

---

## 三、协议信封与双传输：`fd-rpc` 与回环 WebSocket

两套传输共用同一份 JSON-RPC 2.0 信封与错误码：`fd-rpc` 通过父子进程继承的文件描述符通信，零 TCP 端口暴露；回环 WebSocket 支持多客户端并发，用临时 Bearer Token 鉴权。

### 1. 共享协议与路由表 `packages/runtime-shared/src/protocol.ts`

```ts
import type { ZodType } from 'zod';

export interface JsonRpcRequest<P = unknown> { jsonrpc: '2.0'; id: string; method: string; params?: P }
export interface JsonRpcNotification<P = unknown> { jsonrpc: '2.0'; method: string; params?: P }
export interface JsonRpcSuccess<R = unknown> { jsonrpc: '2.0'; id: string; result: R }
export interface JsonRpcFailure { jsonrpc: '2.0'; id: string | null; error: { code: number; message: string; data?: unknown } }

export const RpcErrorCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32003,
  RUNTIME_UNAVAILABLE: -32010,
  SERVER_BUSY: -32011,
  REQUEST_ABORTED: -32012,
} as const;

export class RpcError extends Error {
  constructor(public readonly code: number, message: string, public readonly data?: unknown) {
    super(message);
    this.name = 'RpcError';
  }
  static fromUnknown(err: unknown): RpcError {
    if (err instanceof RpcError) return err;
    if (err instanceof Error && err.name === 'AbortError') return new RpcError(RpcErrorCode.REQUEST_ABORTED, 'Request aborted');
    return new RpcError(RpcErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  }
}

export const isRpcErrorWithCode = (err: unknown, code: number): boolean => err instanceof RpcError && err.code === code;

export interface RequestContext { signal: AbortSignal; clientFeatures: ReadonlySet<string> }
type Handler = (params: any, ctx: RequestContext) => Promise<unknown> | unknown;

export class ControlRouter {
  private readonly routes = new Map<string, { schema?: ZodType; handler: Handler }>();

  register<P>(method: string, handler: (p: P, ctx: RequestContext) => Promise<unknown> | unknown, schema?: ZodType<P>): void {
    if (this.routes.has(method)) throw new Error(`Duplicate method: ${method}`);
    this.routes.set(method, { ...(schema ? { schema } : {}), handler: handler as Handler });
  }

  has(method: string): boolean { return this.routes.has(method); }
  listMethods(): string[] { return [...this.routes.keys()].sort(); }

  async dispatch(req: JsonRpcRequest, ctx: RequestContext): Promise<JsonRpcSuccess | JsonRpcFailure> {
    const entry = this.routes.get(req.method);
    if (!entry) return { jsonrpc: '2.0', id: req.id, error: { code: RpcErrorCode.METHOD_NOT_FOUND, message: `Method not found: ${req.method}` } };
    try {
      let params: unknown = req.params;
      if (entry.schema) {
        const r = entry.schema.safeParse(req.params ?? {});
        if (!r.success) throw new RpcError(RpcErrorCode.INVALID_PARAMS, r.error.issues[0]?.message ?? 'Invalid params');
        params = r.data;
      }
      return { jsonrpc: '2.0', id: req.id, result: (await entry.handler(params, ctx)) ?? null };
    } catch (err) {
      const e = RpcError.fromUnknown(err);
      return { jsonrpc: '2.0', id: req.id, error: { code: e.code, message: e.message } };
    }
  }
}
```

### 2. `fd-rpc` 分帧编解码 `packages/runtime-shared/src/fd-rpc.ts`

管道是字节流，一条消息可能被拆成两半，两条消息也可能粘在一起。用 `Content-Length` 头 + 累积缓冲精确切帧：

```ts
import { createReadStream, createWriteStream } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { RpcError, RpcErrorCode, type JsonRpcRequest } from './protocol';

const SEP = Buffer.from('\r\n\r\n');

export function encodeFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]);
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly maxBytes = 4 * 1024 * 1024) {}

  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: unknown[] = [];
    while (true) {
      const headEnd = this.buf.indexOf(SEP);
      if (headEnd === -1) break;
      const m = /^Content-Length:\s*(\d+)$/i.exec(this.buf.subarray(0, headEnd).toString('ascii').trim());
      if (!m) throw new RpcError(RpcErrorCode.PARSE_ERROR, 'Missing Content-Length');
      const len = Number(m[1]);
      if (!Number.isSafeInteger(len) || len > this.maxBytes) throw new RpcError(RpcErrorCode.INVALID_REQUEST, 'Frame too large');
      const end = headEnd + SEP.length + len;
      if (this.buf.byteLength < end) break;
      out.push(JSON.parse(this.buf.subarray(headEnd + SEP.length, end).toString('utf8')));
      this.buf = this.buf.subarray(end);
    }
    return out;
  }
}

export function createStreamRpcConnection(
  input: Readable,
  output: Writable,
  onRequest: (req: JsonRpcRequest, signal: AbortSignal) => Promise<unknown>,
) {
  const decoder = new FrameDecoder();
  const abort = new AbortController();
  input.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      const req = frame as JsonRpcRequest;
      if (typeof req?.id === 'string') {
        void onRequest(req, abort.signal).then((res) => { if (!output.destroyed) output.write(encodeFrame(res)); });
      }
    }
  });
  input.on('close', () => abort.abort());
  return {
    send: (msg: unknown) => { if (!output.destroyed) output.write(encodeFrame(msg)); },
    close: () => { abort.abort(); input.destroy(); output.end(); },
  };
}

/** 内核子进程：读父进程传入的 fd 3，向 fd 4 写回响应 */
export function createInheritedFdConnection(onRequest: (req: JsonRpcRequest, signal: AbortSignal) => Promise<unknown>) {
  return createStreamRpcConnection(
    createReadStream('', { fd: 3 }),
    createWriteStream('', { fd: 4 }),
    onRequest,
  );
}
```

把两条消息粘在一起、再把第三条切成两半送入解码器，验证切帧结果：

```ts
const dec = new FrameDecoder();
const wire = Buffer.concat([
  encodeFrame({ id: '1', method: 'notes.list' }),
  encodeFrame({ id: '2', method: 'notes.get' }),
]);
const third = encodeFrame({ id: '3', method: 'notes.save' });

console.log(dec.push(wire).map((x: any) => x.id));
console.log(dec.push(third.subarray(0, 10)));
console.log(dec.push(third.subarray(10)).map((x: any) => x.id));
```

输出：

```text
[ '1', '2' ]
[]
[ '3' ]
```

父进程拉起子进程时显式打开 fd 3/4：

```ts
const child = spawn(process.execPath, [kernelEntry, '--transport=fd'], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
});
// child.stdio[3] 是父写子读，child.stdio[4] 是子写父读
```

### 3. 回环 WebSocket 服务端 `packages/runtime-shared/src/ws-server.ts`

正式包多视图并发时使用 `ws://127.0.0.1:0/control`：只监听回环网卡、系统分配端口、请求头恒定时间比对令牌、1 MiB 帧上限、过载返回 `SERVER_BUSY`、断连自动 `abort` 在途请求。

```ts
import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { ControlRouter, RpcErrorCode, type JsonRpcRequest } from './protocol';

export function verifyBearerToken(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

export async function startLoopbackControlServer(opts: {
  token: string;
  router: ControlRouter;
  features?: ReadonlySet<string>;
  maxConcurrent?: number;
}) {
  const maxConcurrent = opts.maxConcurrent ?? 32;
  const supported = opts.features ?? new Set(['notes.summary.delta']);
  const http = createServer((_req, res) => void res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const sockets = new Set<WebSocket>();
  let inFlight = 0;

  http.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // 拒绝 URL query 传 token，防止访问日志泄露
    if (url.pathname !== '/control' || url.search.length > 0 || !verifyBearerToken(req.headers.authorization, opts.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket) => {
    sockets.add(ws);
    const connAbort = new AbortController();
    let clientFeatures = new Set<string>();
    const send = (v: unknown): void => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(v)); };

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary) { ws.close(1009, 'Binary not supported'); return; }
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: RpcErrorCode.PARSE_ERROR, message: 'Invalid JSON' } });
        return;
      }
      if (msg.method === 'handshake.hello' && typeof msg.params === 'object' && msg.params !== null) {
        const list = (msg.params as { clientFeatures?: unknown }).clientFeatures;
        if (Array.isArray(list)) clientFeatures = new Set(list.filter((f): f is string => typeof f === 'string' && supported.has(f)));
      }
      if (typeof msg.id !== 'string') return;
      if (inFlight >= maxConcurrent) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: RpcErrorCode.SERVER_BUSY, message: 'Too many concurrent requests' } });
        return;
      }
      inFlight += 1;
      void opts.router.dispatch(msg, { signal: connAbort.signal, clientFeatures })
        .then(send)
        .finally(() => { inFlight -= 1; });
    });

    const cleanup = (): void => { connAbort.abort(); sockets.delete(ws); };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/control`,
    async close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
```

服务端推送流式通知时复用同一连接发送不带 `id` 的 `JsonRpcNotification`，并在发送前检查该连接的 `clientFeatures` 是否已协商开启 `delta`。
