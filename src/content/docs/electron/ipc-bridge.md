---
title: IPC 通信与桥接
description: 序列化边界、跨进程异常还原、发送方校验与四段式能力模块。
module: electron
order: 3
badge: 桥接
tags: [IPC, contextBridge, 错误还原, 四段式模块]
---

渲染进程与主进程内存不共享，只能通过 IPC 收发序列化消息。把泛型 `invoke(channel, ...args)` 暴露给网页属于危险宽桥接，一旦出现 XSS 即可调用任意内部通道。

![危险宽桥接与四段式类型安全 IPC 契约对比](/figures/electron/ipc-four-layers.svg)

## 通信方向与序列化

| 方向 | 配对 API | 用途 |
|---|---|---|
| 请求响应 | `ipcRenderer.invoke` ↔ `ipcMain.handle` | 读写配置、执行操作，返回 `Promise` |
| 单向通知 | `ipcRenderer.send` ↔ `ipcMain.on` | 取消任务、同步窗口矩形 |
| 服务端推送 | `webContents.send` ↔ `ipcRenderer.on` | 进度推送、流式增量 |

载荷走 **Structured Clone** 深拷贝：支持纯对象、数组、`Map`、`Set`、`ArrayBuffer`；不支持函数、`AbortSignal`、DOM 节点与类原型。同步 `sendSync` 会同时冻结两端，业务禁用。

## 跨进程异常还原

主进程抛出的自定义错误经 IPC 序列化后会丢失 `.code` 字段：

```ts
// ❌ 主进程 throw Object.assign(new Error('EACCES'), { code: 'FILE_LOCKED' })
const raw = new Error("Error invoking remote method 'file:read': Error: EACCES");
console.log({ code: (raw as any).code, message: raw.message });
```

输出：

```text
{ code: undefined, message: "Error invoking remote method 'file:read': Error: EACCES" }
```

用定界前缀加 JSON 载荷在边界序列化与还原：

```ts
// src/shared/ipc-error.ts
export const IPC_ERROR_PREFIX = '__DESKTOP_IPC_ERROR__:';

export class DesktopIpcError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'DesktopIpcError';
  }
}

export function serializeIpcError(err: unknown): Error {
  const payload = err instanceof DesktopIpcError
    ? { code: err.code, message: err.message, details: err.details }
    : { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) };
  return new Error(`${IPC_ERROR_PREFIX}${JSON.stringify(payload)}`);
}

export function deserializeIpcError(raw: unknown): unknown {
  if (!(raw instanceof Error) || !raw.message.includes(IPC_ERROR_PREFIX)) return raw;
  const json = raw.message.slice(raw.message.indexOf(IPC_ERROR_PREFIX) + IPC_ERROR_PREFIX.length);
  try {
    const p = JSON.parse(json);
    return new DesktopIpcError(p.code, p.message, p.details);
  } catch {
    return raw;
  }
}

const restored = deserializeIpcError(serializeIpcError(new DesktopIpcError('FILE_LOCKED', '文件被占用')));
console.log(restored instanceof DesktopIpcError, (restored as DesktopIpcError).code);
// 输出：true FILE_LOCKED
```

## 发送方身份校验

每个 Handler 第一行同时核对 `sender.id`、`mainFrame` 与 Origin：

```ts
// src/main/ipc/assert-sender.ts
import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { DesktopIpcError } from '../../shared/ipc-error';
import { APP_ORIGIN } from '../protocol';

export function assertSender(event: IpcMainInvokeEvent, expected: WebContents): void {
  const dev = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
  const ok =
    event.sender.id === expected.id &&
    event.senderFrame === expected.mainFrame &&
    (event.senderFrame.url.startsWith(`${APP_ORIGIN}/`) || Boolean(dev && event.senderFrame.url.startsWith(dev)));

  if (!ok) throw new DesktopIpcError('FORBIDDEN', 'Untrusted IPC caller');
}
```

## 四段式能力模块

以「选择并校验工作区目录」为例，一次写全四段代码。

### 共享契约

```ts
// src/shared/workspace.ts
import { z } from 'zod';

export const WORKSPACE_IPC = {
  SELECT_DIR: 'workspace:select-directory',
  CHANGED: 'workspace:directory-changed',
} as const;

export const SelectDirReqSchema = z.object({ title: z.string().max(120).optional() }).strict();
export type SelectDirReq = z.infer<typeof SelectDirReqSchema>;

export const WorkspaceChangedSchema = z.object({ path: z.string().min(1), changedAt: z.number().int() });
export type WorkspaceChanged = z.infer<typeof WorkspaceChangedSchema>;
```

### 主进程实现

```ts
// src/main/ipc/workspace-ipc.ts
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron';
import { SelectDirReqSchema, WORKSPACE_IPC, WorkspaceChangedSchema } from '../../shared/workspace';
import { serializeIpcError } from '../../shared/ipc-error';
import { assertSender } from './assert-sender';

export function registerWorkspaceIpc(workbench: WebContents): () => void {
  ipcMain.removeHandler(WORKSPACE_IPC.SELECT_DIR);
  ipcMain.handle(WORKSPACE_IPC.SELECT_DIR, async (event, raw: unknown) => {
    try {
      assertSender(event, workbench);
      const req = SelectDirReqSchema.parse(raw ?? {});
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner) return { canceled: true, path: null };

      const picked = await dialog.showOpenDialog(owner, {
        title: req.title ?? '选择工作区目录',
        properties: ['openDirectory', 'createDirectory'],
      });
      const dir = picked.filePaths[0];
      if (picked.canceled || !dir) return { canceled: true, path: null };

      if (!(await stat(dir)).isDirectory()) throw new Error('Not a directory');
      await access(dir, constants.R_OK | constants.W_OK);

      const payload = WorkspaceChangedSchema.parse({ path: dir, changedAt: Date.now() });
      if (!workbench.isDestroyed()) workbench.send(WORKSPACE_IPC.CHANGED, payload);
      return { canceled: false, path: dir };
    } catch (err) {
      throw serializeIpcError(err);
    }
  });
  return () => ipcMain.removeHandler(WORKSPACE_IPC.SELECT_DIR);
}
```

### 预加载窄接口

```ts
// src/preload/workspace-api.ts
import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { WORKSPACE_IPC, WorkspaceChangedSchema, type SelectDirReq, type WorkspaceChanged } from '../shared/workspace';
import { deserializeIpcError } from '../shared/ipc-error';

export const workspaceApi = Object.freeze({
  async selectDirectory(req: SelectDirReq = {}): Promise<{ canceled: boolean; path: string | null }> {
    try {
      return await ipcRenderer.invoke(WORKSPACE_IPC.SELECT_DIR, req);
    } catch (err) {
      throw deserializeIpcError(err);
    }
  },

  onDirectoryChanged(listener: (data: WorkspaceChanged) => void): () => void {
    const wrapped = (_e: IpcRendererEvent, raw: unknown): void => listener(WorkspaceChangedSchema.parse(raw));
    ipcRenderer.on(WORKSPACE_IPC.CHANGED, wrapped);
    return () => ipcRenderer.removeListener(WORKSPACE_IPC.CHANGED, wrapped);
  },
});
```

### 渲染层业务封装

组件只从 `bridges/` 调用，单元测试也只 Mock 这一个模块：

```ts
// src/renderer/src/bridges/workspaceBridge.ts
export async function pickWorkspaceDirectory(title?: string): Promise<string | null> {
  const res = await window.desktopApi.workspace.selectDirectory({ title });
  return res.canceled ? null : res.path;
}

export function onWorkspaceChanged(cb: (path: string) => void): () => void {
  return window.desktopApi.workspace.onDirectoryChanged((e) => cb(e.path));
}
```
