---
title: 壳与内核分离：统一控制面与双传输 JSON-RPC
description: 讲透 Desktop Shell 与 Runtime Kernel 的四层解耦架构，提供统一 ControlPlane 路由、继承文件描述符 fd-rpc 与回环鉴权 WebSocket 服务端完整源码。
module: runtime
order: 1
badge: 架构核心
tags: [Runtime Kernel, ControlPlane, JSON-RPC, fd-rpc, WebSocket, timingSafeEqual]
---

当桌面应用承载长时运行的 Agent 工具循环、本地向量索引、大体积历史持久化与多客户端控制时，将全部逻辑堆在 Electron 主进程会带来三类结构性风险：主线程被重计算拖慢导致窗口卡顿、底层引擎崩溃拖垮整个窗口体系、业务状态与账号生命周期相互污染。将重状态逻辑拆入独立的 **Runtime Kernel 子进程**，通过标准 JSON-RPC 协议与桌面壳通信，是工业级桌面应用的稳定解法。

## 一、内核四层单向洁净架构

Runtime Kernel 是一个常驻的本地 Node.js 进程。对上（Electron 壳、CLI、移动端中继）仅暴露一套 **Control JSON-RPC 协议**；对下管理会话、权限、调度与 SQLite 持久化，并驱动底层执行引擎。

```text
Client (Electron ControlPlane / CLI)
   │  JSON-RPC over fd-rpc / 127.0.0.1 WebSocket
   ▼
[1] Control Adapter       packages/runtime-kernel/src/server/control/
   │  职责：鉴权、方法路由、Zod 参数校验、标准错误码映射、事件推送、capabilities.get
   │  红线：不写领域业务，不直接读写数据库
   ▼
[2] Core Domain           packages/runtime-kernel/src/core/
   │  职责：会话元数据、Turn 调度与取消、配置解析、SQLite 迁移与游标分页
   │  红线：仅依赖抽象的 EnginePort 接口，不感知具体执行引擎类型
   ▼
[3] Engine Adapter        packages/runtime-kernel/src/engine-adapter/
   │  职责：防腐层（ACL）。将 Core 调用翻译为底层引擎 API，将底层事件投影为稳定的协议帧
   │  红线：隔离上游引擎迭代影响，Control 与 Core 不直接 import 引擎 SDK
   ▼
[4] Execution Engine      底层模型请求 → 工具调用 → 结果回填执行循环
```

### 复用 Electron 内置 Node 运行时

内核使用 TypeScript 编写并打包为单一 `cli.mjs`，无需额外随包分发数十 MB 的独立 Node 二进制：

- **开发态**：以 `ELECTRON_RUN_AS_NODE=1` 启动 `process.execPath`（即 Electron 自带的 Node 运行时）。
- **生产态**：正式包主程序已通过 Fuse 关闭 `runAsNode`，因此采用 Electron 内置的 `utilityProcess.fork`（运行于独立 Node 子进程，天然不受 `runAsNode` Fuse 影响），或在 `resources/runtime/` 放置调用 Electron Helper 的轻量包装脚本。
- **零原生 ABI 绑定**：持久化统一采用 Node 22.5+ / 24 内置的 `node:sqlite`，彻底消除 `better-sqlite3` 等第三方原生模块在 Electron 升级时的 ABI 重编译负担。

---

## 二、完整实现 1：统一控制面 `ControlPlane`

桌面壳内的所有能力调用（本地 Vue 视图、受限网页、外部移动端/CLI）统一收敛到 `ControlPlane.dispatch(origin, req)`：

- `app.*`：由主进程本地方法表 `localMethods` 执行。
- `runtime.*`：剥离前缀后经 `RuntimeSessionCoordinator` 转发至内核（如 `runtime.conversations.list` → `conversations.list`）。
- `origin === 'remote'`：强制执行 `REMOTE_METHOD_ALLOWLIST` 白名单拦截，与本地视图权限严格隔离。

### 1. 外部来源白名单：`src/main/control-plane/remote-policy.ts`

```ts
export const REMOTE_METHOD_ALLOWLIST: ReadonlySet<string> = new Set([
  'app.getVersion',
  'app.getRuntimeStatus',
  'runtime.capabilities.get',
  'runtime.conversations.list',
  'runtime.conversations.get',
  'runtime.conversations.send',
  'runtime.conversations.cancel',
]);

export function isRemoteMethodAllowed(method: string): boolean {
  return REMOTE_METHOD_ALLOWLIST.has(method);
}
```

### 2. 本地方法表：`src/main/control-plane/local-methods.ts`

```ts
import { app, dialog, type BaseWindow } from 'electron';

export interface LocalMethodContext {
  signal: AbortSignal;
  getMainWindow: () => BaseWindow | null;
}

export type LocalMethod = (params: unknown, ctx: LocalMethodContext) => Promise<unknown> | unknown;

export function createLocalMethods(getMainWindow: () => BaseWindow | null): Record<string, LocalMethod> {
  return {
    'app.getVersion': () => ({ version: app.getVersion(), platform: process.platform }),
    'app.selectDirectory': async (params) => {
      const win = getMainWindow();
      if (!win || win.isDestroyed()) throw new Error('Main window unavailable');
      const title = typeof params === 'object' && params !== null && 'title' in params
        ? String(params.title)
        : '选择目录';
      const result = await dialog.showOpenDialog(win, {
        title,
        properties: ['openDirectory', 'createDirectory'],
      });
      return { canceled: result.canceled, path: result.filePaths[0] ?? null };
    },
  };
}
```

### 3. 控制面路由器：`src/main/control-plane/control-plane.ts`

```ts
import { z } from 'zod';
import { RpcError, RpcErrorCode, type JsonRpcFailure, type JsonRpcSuccess } from '@runtime-shared/protocol';
import { isRemoteMethodAllowed } from './remote-policy';
import { createLocalMethods, type LocalMethod } from './local-methods';
import type { RuntimeSessionCoordinator } from '../runtime/session-coordinator';
import type { BaseWindow } from 'electron';

export type ControlOrigin = 'ipc' | 'remote';

export const ControlRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string().min(1),
  method: z.string().min(1).max(160),
  params: z.unknown().optional(),
});
export type ControlRequest = z.infer<typeof ControlRequestSchema>;

export interface ControlPlaneDeps {
  coordinator: RuntimeSessionCoordinator;
  getMainWindow: () => BaseWindow | null;
}

export class ControlPlane {
  private readonly localMethods: Record<string, LocalMethod>;

  constructor(private readonly deps: ControlPlaneDeps) {
    this.localMethods = createLocalMethods(deps.getMainWindow);
  }

  async dispatch(
    origin: ControlOrigin,
    rawReq: unknown,
    signal: AbortSignal,
  ): Promise<JsonRpcSuccess | JsonRpcFailure> {
    const parsed = ControlRequestSchema.safeParse(rawReq);
    if (!parsed.success) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: RpcErrorCode.INVALID_REQUEST, message: 'Malformed JSON-RPC request' },
      };
    }

    const req = parsed.data;
    try {
      signal.throwIfAborted();

      if (origin === 'remote' && !isRemoteMethodAllowed(req.method)) {
        throw new RpcError(RpcErrorCode.FORBIDDEN, `Method "${req.method}" is not allowed for remote clients`);
      }

      const result = await this.route(req.method, req.params, signal);
      return { jsonrpc: '2.0', id: req.id, result: result ?? null };
    } catch (err) {
      const rpcErr = RpcError.fromUnknown(err);
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: rpcErr.code, message: rpcErr.message, ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}) },
      };
    }
  }

  private async route(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (method.startsWith('app.')) {
      const local = this.localMethods[method];
      if (!local) throw new RpcError(RpcErrorCode.METHOD_NOT_FOUND, `Unknown local method: ${method}`);
      return local(params, { signal, getMainWindow: this.deps.getMainWindow });
    }

    if (method.startsWith('runtime.')) {
      const kernelMethod = method.slice('runtime.'.length);
      return this.deps.coordinator.call(kernelMethod, params, signal);
    }

    throw new RpcError(RpcErrorCode.METHOD_NOT_FOUND, `Unknown method namespace: ${method}`);
  }
}
```

---

## 三、完整实现 2：JSON-RPC 协议层与双传输

两套传输方式共用同一份 JSON-RPC 2.0 信封、路由表与错误码：

| 传输方式 | 连接形态 | 适用场景与安全边界 |
|---|---|---|
| **继承文件描述符（`fd-rpc`）** | 父进程 `spawn` 传入 `stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']`，子进程读写 fd 3 / fd 4 | 源码联调与单客户端托管；**零 TCP 端口暴露**，外部进程无法连接，基于 `Content-Length` 字节分帧 |
| **回环 WebSocket** | `ws://127.0.0.1:<系统分配端口>/control` | 支持多视图 / 多客户端并发；强制 `Authorization: Bearer <ephemeral-token>` 请求头鉴权，1 MiB 帧上限与过载保护 |

### 1. 协议信封与标准错误：`packages/runtime-shared/src/protocol.ts`

```ts
import type { ZodType } from 'zod';

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params?: P;
}

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: '2.0';
  method: string;
  params?: P;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: '2.0';
  id: string;
  result: R;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: string | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcServerMessage = JsonRpcSuccess | JsonRpcFailure | JsonRpcNotification;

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
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }

  static fromUnknown(err: unknown): RpcError {
    if (err instanceof RpcError) return err;
    if (err instanceof Error && err.name === 'AbortError') {
      return new RpcError(RpcErrorCode.REQUEST_ABORTED, 'Request aborted');
    }
    return new RpcError(RpcErrorCode.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  }
}

export function isRpcErrorWithCode(err: unknown, code: number): boolean {
  return err instanceof RpcError && err.code === code;
}

export interface RequestContext {
  signal: AbortSignal;
  clientFeatures: ReadonlySet<string>;
}

export type RouteHandler<P = unknown> = (params: P, ctx: RequestContext) => Promise<unknown> | unknown;

/** 内核 Control Adapter 的路由表：实验特性关闭时对应方法不注册 */
export class ControlRouter {
  private readonly routes = new Map<string, { schema?: ZodType; handler: RouteHandler }>();

  register<P>(method: string, handler: RouteHandler<P>, schema?: ZodType<P>): void {
    if (this.routes.has(method)) throw new Error(`Duplicate RPC method: ${method}`);
    this.routes.set(method, {
      ...(schema ? { schema } : {}),
      handler: handler as RouteHandler,
    });
  }

  has(method: string): boolean {
    return this.routes.has(method);
  }

  listMethods(): string[] {
    return [...this.routes.keys()].sort();
  }

  async dispatch(req: JsonRpcRequest, ctx: RequestContext): Promise<JsonRpcSuccess | JsonRpcFailure> {
    const entry = this.routes.get(req.method);
    if (!entry) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: RpcErrorCode.METHOD_NOT_FOUND, message: `Method not found: ${req.method}` },
      };
    }

    try {
      let params: unknown = req.params;
      if (entry.schema) {
        const parsed = entry.schema.safeParse(req.params ?? {});
        if (!parsed.success) {
          throw new RpcError(RpcErrorCode.INVALID_PARAMS, parsed.error.issues[0]?.message ?? 'Invalid params');
        }
        params = parsed.data;
      }
      const result = await entry.handler(params, ctx);
      return { jsonrpc: '2.0', id: req.id, result: result ?? null };
    } catch (err) {
      const rpcErr = RpcError.fromUnknown(err);
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: rpcErr.code, message: rpcErr.message, ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}) },
      };
    }
  }
}
```

### 2. 继承文件描述符传输：`packages/runtime-shared/src/fd-rpc.ts`

`fd-rpc` 采用 `Content-Length: <utf8-byte-length>\r\n\r\n<body>` 分帧，彻底解决流式管道中多条消息粘连（粘包）与半包问题：

```ts
import { createReadStream, createWriteStream } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { RpcError, RpcErrorCode, type JsonRpcRequest } from './protocol';

const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
const MAX_HEADER_BYTES = 8 * 1024;

export function encodeFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

/** 增量字节分帧解码器：处理粘包、半包与超大帧拒绝 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = 4 * 1024 * 1024) {}

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];

    while (true) {
      const headerEnd = this.buffer.indexOf(HEADER_SEPARATOR);
      if (headerEnd === -1) {
        if (this.buffer.byteLength > MAX_HEADER_BYTES) {
          throw new RpcError(RpcErrorCode.PARSE_ERROR, 'Frame header too large');
        }
        break;
      }

      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const match = /^Content-Length:\s*(\d+)\s*$/i.exec(header.trim());
      if (!match) throw new RpcError(RpcErrorCode.PARSE_ERROR, 'Missing Content-Length header');

      const contentLength = Number(match[1]);
      if (!Number.isSafeInteger(contentLength) || contentLength > this.maxFrameBytes) {
        throw new RpcError(RpcErrorCode.INVALID_REQUEST, `Frame exceeds ${this.maxFrameBytes} bytes`);
      }

      const frameEnd = headerEnd + HEADER_SEPARATOR.byteLength + contentLength;
      if (this.buffer.byteLength < frameEnd) break; // 等待剩余字节

      const body = this.buffer.subarray(headerEnd + HEADER_SEPARATOR.byteLength, frameEnd);
      messages.push(JSON.parse(body.toString('utf8')));
      this.buffer = this.buffer.subarray(frameEnd);
    }

    return messages;
  }
}

export interface RpcConnection {
  send(message: unknown): void;
  close(): void;
}

/** 将任意 Node 双向流包装为分帧 JSON-RPC 连接 */
export function createStreamRpcConnection(
  input: Readable,
  output: Writable,
  onRequest: (req: JsonRpcRequest, signal: AbortSignal) => Promise<unknown>,
  onNotification?: (method: string, params: unknown) => void,
): RpcConnection {
  const decoder = new FrameDecoder();
  const connectionController = new AbortController();

  input.on('data', (chunk: Buffer) => {
    let frames: unknown[];
    try {
      frames = decoder.push(chunk);
    } catch {
      connectionController.abort();
      input.destroy();
      return;
    }

    for (const frame of frames) {
      const msg = frame as JsonRpcRequest;
      if (typeof msg?.method !== 'string') continue;
      if (typeof msg.id === 'string') {
        void onRequest(msg, connectionController.signal).then((response) => {
          if (!output.destroyed) output.write(encodeFrame(response));
        });
      } else {
        onNotification?.(msg.method, msg.params);
      }
    }
  });

  const close = (): void => {
    connectionController.abort();
    if (!input.destroyed) input.destroy();
    if (!output.destroyed) output.end();
  };
  input.on('close', () => connectionController.abort());
  input.on('error', close);

  return {
    send(message) {
      if (!output.destroyed) output.write(encodeFrame(message));
    },
    close,
  };
}

/** 内核子进程入口：通过父进程显式继承的 fd 3（读）与 fd 4（写）建立连接 */
export function createInheritedFdConnection(
  onRequest: (req: JsonRpcRequest, signal: AbortSignal) => Promise<unknown>,
  onNotification?: (method: string, params: unknown) => void,
): RpcConnection {
  const input = createReadStream('', { fd: 3, autoClose: true });
  const output = createWriteStream('', { fd: 4, autoClose: true });
  return createStreamRpcConnection(input, output, onRequest, onNotification);
}
```

父进程（Electron 主进程）拉起方式：

```ts
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, [kernelEntryPath, '--transport=fd'], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], // fd 3 = 父写子读，fd 4 = 子写父读
});
const input = child.stdio[4]!;  // 父进程读取内核输出
const output = child.stdio[3]!; // 父进程向内核写入请求
```

### 3. 回环 WebSocket 服务端：`packages/runtime-shared/src/ws-server.ts`

```ts
import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  ControlRouter,
  RpcErrorCode,
  type JsonRpcFailure,
  type JsonRpcNotification,
  type JsonRpcRequest,
} from './protocol';

export interface WsControlServerOptions {
  token: string;                // 每次启动由 crypto.randomBytes(32) 生成的临时令牌
  router: ControlRouter;
  features?: ReadonlySet<string>;
  maxPayloadBytes?: number;     // 默认 1 MiB
  maxConcurrentRequests?: number;
  onNotification?: (method: string, params: unknown) => void;
}

export interface RunningControlServer {
  url: string;
  close(): Promise<void>;
}

/** 恒定时间令牌比对，防止时序侧信道探测 */
export function verifyBearerToken(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(provided, expected);
}

export async function startLoopbackControlServer(options: WsControlServerOptions): Promise<RunningControlServer> {
  const maxPayload = options.maxPayloadBytes ?? 1024 * 1024;
  const maxConcurrent = options.maxConcurrentRequests ?? 32;
  const supportedFeatures = options.features ?? new Set(['conversations.message.delta']);

  // 绑定 127.0.0.1 且端口为 0：仅监听回环网卡，由操作系统分配空闲端口
  const httpServer = createServer((_req, res) => {
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload });
  const sockets = new Set<WebSocket>();
  let inFlight = 0;

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    // 1. 强制路径校验；2. 令牌仅接受 Authorization 头，拒绝 URL query 以防代理/访问日志泄露
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/control' || url.search.length > 0 || !verifyBearerToken(req.headers.authorization, options.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    sockets.add(ws);
    // 每条连接独立的取消控制器：连接断开即刻 abort 该连接所有在途执行
    const connectionAbort = new AbortController();
    let clientFeatures = new Set<string>();

    const sendJson = (payload: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
    };

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary || raw.byteLength > maxPayload) {
        ws.close(1009, 'Message too big');
        return;
      }

      let msg: JsonRpcRequest | JsonRpcNotification;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        const failure: JsonRpcFailure = {
          jsonrpc: '2.0',
          id: null,
          error: { code: RpcErrorCode.PARSE_ERROR, message: 'Invalid JSON' },
        };
        sendJson(failure);
        return;
      }

      if (typeof msg.method !== 'string') return;

      if (msg.method === 'handshake.hello' && typeof msg.params === 'object' && msg.params !== null) {
        const requested = (msg.params as { clientFeatures?: unknown }).clientFeatures;
        if (Array.isArray(requested)) {
          clientFeatures = new Set(requested.filter((f): f is string => typeof f === 'string' && supportedFeatures.has(f)));
        }
      }

      if (!('id' in msg) || typeof msg.id !== 'string') {
        options.onNotification?.(msg.method, msg.params);
        return;
      }

      if (inFlight >= maxConcurrent) {
        sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: RpcErrorCode.SERVER_BUSY, message: 'Too many concurrent requests' },
        });
        return;
      }

      inFlight += 1;
      void options.router
        .dispatch(msg, { signal: connectionAbort.signal, clientFeatures })
        .then((response) => sendJson(response))
        .finally(() => {
          inFlight -= 1;
        });
    });

    const cleanup = (): void => {
      connectionAbort.abort();
      sockets.delete(ws);
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const address = httpServer.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}/control`,
    async close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
```

> **通知推送**：服务端向客户端推送流式事件时，复用同一连接发送不带 `id` 的 `JsonRpcNotification`（如 `{ jsonrpc: '2.0', method: 'conversations.message.delta', params: ... }`）；服务端在发送前检查该连接的 `clientFeatures` 是否已协商开启增量帧。
