---
title: 类型安全 IPC 通信、四段式模块与声明式契约
description: 看清危险宽桥接与四段式契约的区别，实测原生 Error 跨进程丢失 code 的坑，给 NoteDesk 落地工作区目录模块与声明式契约引擎。
module: electron
order: 2
badge: 模板核心
tags: [IPC, contextBridge, 错误还原, 四段式模块, 声明式契约]
---

渲染进程和主进程内存不共享，只能靠 IPC 收发序列化消息。最省事也最危险的写法是把泛型 `invoke(channel, ...args)` 暴露给网页：一旦页面出现 XSS，攻击者就能调用任意内部通道。

![危险宽桥接与四段式类型安全 IPC 契约对比](/figures/electron/ipc-four-layers.svg)

三种通信方向按需求选型：

| 方向 | 配对 API | 用途 |
|---|---|---|
| Renderer → Main 请求/响应 | `ipcRenderer.invoke` ↔ `ipcMain.handle` | 读写笔记、选择目录（默认首选，返回 `Promise`） |
| Renderer → Main 单向通知 | `ipcRenderer.send` ↔ `ipcMain.on` | 取消任务、同步窗口尺寸 |
| Main → Renderer 推送 | `webContents.send` ↔ `ipcRenderer.on` | 保存进度、流式增量、连接状态 |

同步 `sendSync` 会同时冻结渲染与主进程，业务中禁用。载荷走 **Structured Clone** 深拷贝：支持纯对象、数组、`Map`、`Set`、`ArrayBuffer`；不支持函数、`AbortSignal`、DOM 节点与类原型。

---

## 一、实测：原生 `Error` 跨进程为什么丢 `.code`

主进程抛出一个带 `code` 的自定义错误，经 Electron IPC 序列化后，自定义字段会被剥掉，消息还会被包上一层前缀：

```ts
// ❌ 踩坑：主进程 throw Object.assign(new Error('EACCES'), { code: 'NOTE_LOCKED' })
// 渲染层 catch 到的结果：
const rawFromIpc = new Error("Error invoking remote method 'note:save': Error: EACCES");
console.log({ code: (rawFromIpc as any).code, message: rawFromIpc.message });
```

输出：

```text
{ code: undefined, message: "Error invoking remote method 'note:save': Error: EACCES" }
```

用**定界前缀 + JSON 载荷**在边界序列化与还原，渲染层就能拿到完整的 `code`：

```ts
// src/shared/ipc-error.ts
export const IPC_ERROR_PREFIX = '__NOTEDESK_IPC_ERROR__:';

export class DesktopIpcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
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

// ✅ 模拟一轮序列化与还原
const restored = deserializeIpcError(serializeIpcError(new DesktopIpcError('NOTE_LOCKED', '笔记正被占用')));
console.log(restored instanceof DesktopIpcError, (restored as DesktopIpcError).code);
// 输出：true NOTE_LOCKED
```

---

## 二、发送方校验：`sender.id` + `mainFrame` + Origin

每个 Handler 第一行都要确认调用方是谁：

```ts
// src/main/ipc/assert-sender.ts
import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { DesktopIpcError } from '../../shared/ipc-error';
import { APP_ORIGIN } from '../protocol';

export function assertSender(event: IpcMainInvokeEvent, expected: WebContents): void {
  const devOrigin = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
  const ok =
    event.sender.id === expected.id &&
    event.senderFrame === expected.mainFrame &&
    (event.senderFrame.url.startsWith(`${APP_ORIGIN}/`) || Boolean(devOrigin && event.senderFrame.url.startsWith(devOrigin)));

  if (!ok) throw new DesktopIpcError('FORBIDDEN', 'Untrusted IPC caller');
}
```

---

## 三、方案 A：给 NoteDesk 加「选择工作区目录」四段式模块

### 1. 共享层 `src/shared/workspace.ts`

```ts
import { z } from 'zod';

export const WORKSPACE_IPC = {
  SELECT_DIR: 'workspace:select-directory',
  CHANGED: 'workspace:directory-changed',
} as const;

export const SelectDirReqSchema = z.object({ title: z.string().max(120).optional() }).strict();
export type SelectDirReq = z.infer<typeof SelectDirReqSchema>;

export const WorkspaceChangedSchema = z.object({
  path: z.string().min(1),
  changedAt: z.number().int(),
});
export type WorkspaceChanged = z.infer<typeof WorkspaceChangedSchema>;
```

### 2. 主进程 `src/main/ipc/workspace-ipc.ts`

```ts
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
        title: req.title ?? '选择笔记目录',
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

### 3. Preload `src/preload/workspace-api.ts`

```ts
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

### 4. 渲染层唯一出口 `src/renderer/src/bridges/workspaceBridge.ts`

组件只调这一层，单元测试也只 Mock 这一个模块：

```ts
export async function pickWorkspaceDirectory(title?: string): Promise<string | null> {
  const res = await window.desktopApi.workspace.selectDirectory({ title });
  return res.canceled ? null : res.path;
}

export function onWorkspaceChanged(cb: (path: string) => void): () => void {
  return window.desktopApi.workspace.onDirectoryChanged((e) => cb(e.path));
}
```

---

## 四、方案 B：声明式 IPC 契约引擎 `src/shared/ipc-contract.ts`

浮动面板、听写窗等独立模块，用 `command()` + `event()` 声明一次即可自动生成双端代码，并自带**页面加载完成前的事件缓冲**：

```ts
// src/shared/ipc-contract.ts
import { ipcMain, ipcRenderer, type IpcRendererEvent, type WebContents } from 'electron';
import type { ZodType } from 'zod';

export type IpcArgs<P> = [P] extends [void | undefined] ? [] : [payload: P];

export interface CommandDef<Req = unknown, Res = unknown> {
  readonly kind: 'command';
  readonly channel: string;
  readonly schema?: ZodType<Req>;
  readonly _req?: (r: Req) => void;
  readonly _res?: () => Res;
}
export interface EventDef<P = unknown> {
  readonly kind: 'event';
  readonly channel: string;
  readonly schema?: ZodType<P>;
  readonly _p?: (p: P) => void;
}
export interface IpcContract {
  commands: Record<string, CommandDef>;
  events: Record<string, EventDef>;
}

export const command = <Req = void, Res = void>(channel: string, schema?: ZodType<Req>): CommandDef<Req, Res> =>
  ({ kind: 'command', channel, ...(schema ? { schema } : {}) });
export const event = <P>(channel: string, schema?: ZodType<P>): EventDef<P> =>
  ({ kind: 'event', channel, ...(schema ? { schema } : {}) });

type ReqOf<D> = D extends CommandDef<infer R, unknown> ? R : never;
type ResOf<D> = D extends CommandDef<unknown, infer R> ? Awaited<R> : never;
type PayloadOf<D> = D extends EventDef<infer P> ? P : never;

export type PreloadApi<C extends IpcContract> = {
  readonly [K in keyof C['commands']]: (...args: IpcArgs<ReqOf<C['commands'][K]>>) => Promise<ResOf<C['commands'][K]>>;
} & {
  readonly [K in keyof C['events'] as `on${Capitalize<string & K>}`]: (
    listener: (payload: PayloadOf<C['events'][K]>) => void,
  ) => () => void;
};

export type MainHandlers<C extends IpcContract> = {
  [K in keyof C['commands']]: (req: ReqOf<C['commands'][K]>, ctx: { sender: WebContents }) => ResOf<C['commands'][K]> | Promise<ResOf<C['commands'][K]>>;
};

export function createPreload<C extends IpcContract>(contract: C): PreloadApi<C> {
  if (!process.isMainFrame) return Object.freeze({}) as PreloadApi<C>;
  const api: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(contract.commands)) {
    api[key] = (...args: unknown[]) => ipcRenderer.invoke(def.channel, args[0]);
  }
  for (const [key, def] of Object.entries(contract.events)) {
    const name = `on${key[0]!.toUpperCase()}${key.slice(1)}`;
    api[name] = (listener: (p: unknown) => void) => {
      const wrapped = (_e: IpcRendererEvent, raw: unknown): void => listener(def.schema ? def.schema.parse(raw) : raw);
      ipcRenderer.on(def.channel, wrapped);
      return () => ipcRenderer.removeListener(def.channel, wrapped);
    };
  }
  return Object.freeze(api) as PreloadApi<C>;
}

export function implementMain<C extends IpcContract>(
  contract: C,
  wc: WebContents,
  handlers: MainHandlers<C>,
) {
  const channels: string[] = [];
  const queue: Array<{ channel: string; payload: unknown }> = [];
  let loaded = !wc.isLoadingMainFrame();

  const flush = (): void => {
    loaded = true;
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (!wc.isDestroyed()) wc.send(item.channel, item.payload);
    }
  };
  wc.on('did-finish-load', flush);

  for (const [key, def] of Object.entries(contract.commands)) {
    ipcMain.removeHandler(def.channel);
    ipcMain.handle(def.channel, async (e, raw: unknown) => {
      if (e.sender.id !== wc.id || e.senderFrame !== wc.mainFrame) throw new Error('Untrusted IPC sender');
      const req = def.schema ? def.schema.parse(raw) : raw;
      return handlers[key]!(req as never, { sender: e.sender });
    });
    channels.push(def.channel);
  }

  const dispose = (): void => {
    wc.off('did-finish-load', flush);
    channels.forEach((c) => ipcMain.removeHandler(c));
    queue.length = 0;
  };
  wc.once('destroyed', dispose);

  return {
    emit<K extends keyof C['events']>(key: K, payload: PayloadOf<C['events'][K]>): void {
      if (wc.isDestroyed()) return;
      const def = contract.events[key];
      const parsed = def.schema ? def.schema.parse(payload) : payload;
      if (!loaded) queue.push({ channel: def.channel, payload: parsed });
      else wc.send(def.channel, parsed);
    },
    dispose,
  };
}
```

使用示例，两行完成契约声明：

```ts
export const noteContract = {
  commands: {
    saveNote: command<{ content: string }, { bytes: number }>('note:save'),
  },
  events: {
    progress: event<{ percent: number }>('note:progress'),
  },
} as const;
```

`createPreload(noteContract)` 自动生成 `saveNote(req)` 与 `onProgress(cb)`，主进程 `implementMain` 在页面 `did-finish-load` 之前发的 `progress` 会排队等页面就绪后按序送达。
