---
title: 双传输 JSON-RPC
description: 统一协议信封、文件描述符分帧与回环 WebSocket 鉴权。
module: runtime
order: 2
badge: 协议传输
tags: [JSON-RPC, fd-rpc, WebSocket, timingSafeEqual]
---

壳与内核共用同一份 JSON-RPC 2.0 信封与错误码，底层按部署形态切换两种传输：继承文件描述符 `fd-rpc` 零 TCP 端口暴露；回环 WebSocket 支持多客户端并发，用临时 Bearer Token 鉴权。

## 协议信封与路由表

实验特性关闭时对应方法不注册进路由表，调用方收到标准 `-32601`：

```ts
// packages/runtime-shared/src/protocol.ts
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

## 文件描述符分帧传输

管道是字节流，一条消息可能被拆成两半，两条消息也可能粘连。用 `Content-Length` 头加累积缓冲精确切帧：

```ts
// packages/runtime-shared/src/fd-rpc.ts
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

export function createInheritedFdConnection(onRequest: (req: JsonRpcRequest, signal: AbortSignal) => Promise<unknown>) {
  return createStreamRpcConnection(createReadStream('', { fd: 3 }), createWriteStream('', { fd: 4 }), onRequest);
}
```

把两条消息粘连、第三条切成两半送入解码器验证：

```ts
const dec = new FrameDecoder();
const wire = Buffer.concat([encodeFrame({ id: '1' }), encodeFrame({ id: '2' })]);
const third = encodeFrame({ id: '3' });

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

父进程拉起时显式传入 5 个 `stdio`：`['ignore', 'pipe', 'pipe', 'pipe', 'pipe']`，其中 `child.stdio[3]` 为父写子读，`child.stdio[4]` 为子写父读。

## 回环鉴权服务端

正式包多客户端并发时监听 `ws://127.0.0.1:0/control`：系统分配端口、请求头恒定时间比对令牌、1 MiB 帧上限、过载返回 `SERVER_BUSY`、断连自动 `abort` 在途请求。

```ts
// packages/runtime-shared/src/ws-server.ts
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
  const supported = opts.features ?? new Set(['conversations.message.delta']);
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

服务端推送流式事件时复用同一连接发送不带 `id` 的 `JsonRpcNotification`，发送前检查该连接的 `clientFeatures` 是否已协商开启 `delta`。
