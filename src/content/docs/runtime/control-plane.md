---
title: 内核分层与控制面
description: 运行时内核四层单向洁净架构与统一控制面来源白名单路由。
module: runtime
order: 1
badge: 架构核心
tags: [Runtime Kernel, ControlPlane, 白名单]
---

长时工具循环、本地索引与 SQLite 持久化跑在主进程里，一次引擎崩溃就会带走所有窗口。把重状态逻辑拆进独立的 **Runtime Kernel 子进程**，壳与内核之间只讲一套 JSON-RPC 协议。

## 内核四层洁净架构

![Runtime Kernel 内部四层单向洁净架构](/figures/runtime/kernel-four-layers.svg)

- **`[1] Control Adapter`** 负责鉴权、路由、Zod 校验与错误码映射，不写业务、不碰数据库。
- **`[2] Core Domain`** 管会话元数据、Turn 调度与持久化，只依赖抽象的 `EnginePort` 接口。
- **`[3] Engine Adapter`** 充当防腐层，隔离上游引擎结构变动，对上投影为稳定协议帧。
- **`[4] Execution Engine`** 执行模型调用与工具循环。

## 复用内置运行时

内核打包为单个 `cli.mjs`，直接复用 Electron 自带的 Node 运行时：

- 开发态用 `ELECTRON_RUN_AS_NODE=1` 拉起 `process.execPath`。
- 正式包主程序已关闭 `runAsNode` Fuse，改用不受该开关影响的 `utilityProcess.fork`。
- 持久化用 Node 22.5+ 内置的 `node:sqlite`，省去独立 Node 二进制与第三方原生 ABI 重编译。

## 控制面路由演示

壳内所有调用统一走 `ControlPlane.dispatch(origin, req)`：`app.*` 在主进程执行，`runtime.*` 转发内核，`remote` 来源必须先过白名单。

![统一 ControlPlane 路由与双传输 JSON-RPC 通道](/figures/runtime/control-plane-routing.svg)

保存为 `cp-demo.mjs` 运行：

```js
const ALLOWLIST = new Set(['app.getVersion', 'runtime.conversations.list']);
const local = {
  'app.getVersion': () => ({ version: '0.1.0' }),
  'app.selectDirectory': () => ({ path: '/Users/you/workspace' }),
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

## 控制面生产实现

```ts
// src/main/control-plane/remote-policy.ts
export const REMOTE_METHOD_ALLOWLIST: ReadonlySet<string> = new Set([
  'app.getVersion',
  'runtime.capabilities.get',
  'runtime.conversations.list',
  'runtime.conversations.send',
  'runtime.conversations.cancel',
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
