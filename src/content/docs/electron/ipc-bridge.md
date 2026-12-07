---
title: 类型安全 IPC 通信、四段式模块与声明式契约
description: 讲透三种通信方向、Structured Clone 边界与错误还原，提供四段式能力模块与声明式 IPC 契约引擎两套完整可复用源码。
module: electron
order: 2
badge: 模板核心
tags: [IPC, contextBridge, Structured Clone, 四段式模块, 声明式契约]
---

主进程与渲染进程拥有彼此独立的虚拟地址空间，无法共享 JS 对象或函数。双方通过 **IPC（Inter-Process Communication）** 在约定的字符串通道（Channel）上收发序列化消息。类型安全 IPC 在编译期锁定通道名、入参与返回值，在运行期校验发送方身份与载荷结构。

## 一、三种通信方向与选型

| 通信方向 | 配对 API | 返回语义 | 典型场景 |
|---|---|---|---|
| **Renderer → Main（请求/响应）** | `ipcRenderer.invoke` ↔ `ipcMain.handle` | `Promise<Res>` | 选择目录、读写配置、调用运行时内核（默认首选） |
| **Renderer → Main（单向通知）** | `ipcRenderer.send` ↔ `ipcMain.on` | `void` | 取消任务、同步窗口矩形、轻量埋点 |
| **Main → Renderer（服务端推送）** | `webContents.send` ↔ `ipcRenderer.on` | `void` | 流式 Token/增量帧、连接状态变更、下载进度 |

同步通信 `ipcRenderer.sendSync` 会同时阻塞渲染线程与主进程事件循环，业务代码中禁止使用。

---

## 二、Structured Clone 序列化边界与错误还原

IPC 底层使用 **Structured Clone** 算法对载荷做深拷贝序列化，收发两端拿到的是各自独立的内存副本。

| 分类 | 类型 | 跨进程行为 |
|---|---|---|
| **可直接传输** | `string`、`number`、`boolean`、`null`、`undefined`、`bigint`、纯对象、`Array`、`Map`、`Set`、`Date`、`RegExp`、`ArrayBuffer`、TypedArray | 完整深拷贝 |
| **专用句柄** | `MessagePortMain` / `MessagePort` | 移交所有权，建立专用高速二进制通道 |
| **不可传输** | 函数、闭包、Promise、`AbortSignal`、`Symbol`、DOM 节点、类实例原型方法、原生文件描述符 | 抛出 `An object could not be cloned` 或静默丢失原型 |

### 错误对象跨进程还原

`ipcMain.handle` 抛出的 `Error` 经 Electron 序列化后，自定义 `code` / `data` 字段会被剥离，且 `message` 会被包裹为 `Error invoking remote method 'xxx': Error: ...`。生产级契约通过**定界前缀 + JSON 错误载荷**在 Preload 层还原结构化异常：

```ts
// src/shared/ipc-error.ts
export const IPC_ERROR_PREFIX = '__DESKTOP_IPC_ERROR__:';

export interface SerializedIpcError {
  code: string;
  message: string;
  details?: unknown;
}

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
  const payload: SerializedIpcError =
    err instanceof DesktopIpcError
      ? { code: err.code, message: err.message, details: err.details }
      : { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) };
  return new Error(`${IPC_ERROR_PREFIX}${JSON.stringify(payload)}`);
}

export function deserializeIpcError(raw: unknown): unknown {
  if (!(raw instanceof Error) || !raw.message.includes(IPC_ERROR_PREFIX)) return raw;
  const json = raw.message.slice(raw.message.indexOf(IPC_ERROR_PREFIX) + IPC_ERROR_PREFIX.length);
  try {
    const parsed = JSON.parse(json) as SerializedIpcError;
    return new DesktopIpcError(parsed.code, parsed.message, parsed.details);
  } catch {
    return raw;
  }
}
```

---

## 三、发送方身份校验（`event.sender` 与 `event.senderFrame`）

主进程处理函数的第一个参数 `event` 由 Electron 注入，携带两条关键身份信息：

- `event.sender`：发起调用的 `WebContents` 实例。必须核对其 `id` 等于目标受信视图的 `webContents.id`。
- `event.senderFrame`：发起调用的具体框架。必须与 `event.sender.mainFrame` 严格相等，阻断页面内嵌 iframe 越权调用。
- `event.senderFrame.url`：配合 `app://bundle` Origin 做纵深校验。

```ts
// src/main/ipc/assert-sender.ts
import { app, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { DesktopIpcError } from '../../shared/ipc-error';
import { APP_ORIGIN } from '../protocol';

export function assertSender(
  event: IpcMainInvokeEvent | IpcMainEvent,
  expected: WebContents,
): void {
  const isOwner = event.sender.id === expected.id && !expected.isDestroyed();
  const isMainFrame = event.senderFrame === expected.mainFrame;
  const devOrigin = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
  const isTrustedOrigin =
    event.senderFrame.url.startsWith(`${APP_ORIGIN}/`) ||
    Boolean(devOrigin && event.senderFrame.url.startsWith(devOrigin));

  if (!isOwner || !isMainFrame || !isTrustedOrigin) {
    throw new DesktopIpcError('FORBIDDEN', 'Untrusted IPC caller');
  }
}
```

---

## 四、方案 A：标准四段式能力模块（选择并校验工作区目录）

四段式模块将一次跨进程能力拆分为**共享契约 → 主进程实现 → 窄 Preload 片段 → 渲染层业务 Bridge**，适合按业务域独立维护的桌面能力。

### 第 1 段：共享常量与纯 DTO（`src/shared/`）

```ts
// src/shared/ipc-channels.ts
export const WORKSPACE_IPC = {
  SELECT_DIRECTORY: 'workspace:select-directory',
  DIRECTORY_CHANGED: 'workspace:directory-changed',
} as const;
```

```ts
// src/shared/workspace.ts
import { z } from 'zod';

export const SelectWorkspaceDirRequestSchema = z
  .object({
    title: z.string().max(120).optional(),
    defaultPath: z.string().max(1024).optional(),
  })
  .strict();
export type SelectWorkspaceDirRequest = z.infer<typeof SelectWorkspaceDirRequestSchema>;

export interface WorkspaceSelection {
  canceled: boolean;
  path: string | null;
}

export const WorkspaceChangedPayloadSchema = z.object({
  path: z.string().min(1),
  writable: z.boolean(),
  changedAt: z.number().int(),
});
export type WorkspaceChangedPayload = z.infer<typeof WorkspaceChangedPayloadSchema>;
```

### 第 2 段：主进程 Handler（`src/main/ipc/workspace-ipc.ts`）

```ts
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron';
import { WORKSPACE_IPC, } from '../../shared/ipc-channels';
import {
  SelectWorkspaceDirRequestSchema,
  WorkspaceChangedPayloadSchema,
  type WorkspaceChangedPayload,
  type WorkspaceSelection,
} from '../../shared/workspace';
import { DesktopIpcError, serializeIpcError } from '../../shared/ipc-error';
import { assertSender } from './assert-sender';

export function registerWorkspaceIpc(workbenchContents: WebContents): () => void {
  ipcMain.removeHandler(WORKSPACE_IPC.SELECT_DIRECTORY);

  ipcMain.handle(WORKSPACE_IPC.SELECT_DIRECTORY, async (event, raw: unknown): Promise<WorkspaceSelection> => {
    try {
      assertSender(event, workbenchContents);
      const req = SelectWorkspaceDirRequestSchema.parse(raw);

      // 通过 BrowserWindow.fromWebContents 或 BaseWindow 注册表获取宿主窗口挂载模态对话框
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner || owner.isDestroyed()) {
        throw new DesktopIpcError('WINDOW_UNAVAILABLE', 'Host window is not available');
      }

      const result = await dialog.showOpenDialog(owner, {
        title: req.title ?? '选择工作区目录',
        defaultPath: req.defaultPath,
        properties: ['openDirectory', 'createDirectory'],
      });

      const dir = result.filePaths[0];
      if (result.canceled || !dir) return { canceled: true, path: null };

      const info = await stat(dir);
      if (!info.isDirectory()) {
        throw new DesktopIpcError('INVALID_DIRECTORY', 'Selected path is not a directory');
      }
      await access(dir, constants.R_OK | constants.W_OK);

      const payload: WorkspaceChangedPayload = WorkspaceChangedPayloadSchema.parse({
        path: dir,
        writable: true,
        changedAt: Date.now(),
      });
      if (!workbenchContents.isDestroyed()) {
        workbenchContents.send(WORKSPACE_IPC.DIRECTORY_CHANGED, payload);
      }
      return { canceled: false, path: dir };
    } catch (err) {
      throw serializeIpcError(err);
    }
  });

  return () => ipcMain.removeHandler(WORKSPACE_IPC.SELECT_DIRECTORY);
}
```

### 第 3 段：Preload 窄接口片段与订阅辅助器（`src/preload/`）

```ts
// src/preload/ipc-subscribe.ts
import { ipcRenderer, type IpcRendererEvent } from 'electron';

export function subscribeIpc<T>(
  channel: string,
  validate: (raw: unknown) => T,
  listener: (payload: T) => void,
): () => void {
  const wrapped = (_event: IpcRendererEvent, raw: unknown): void => {
    listener(validate(raw));
  };
  ipcRenderer.on(channel, wrapped);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    ipcRenderer.removeListener(channel, wrapped);
  };
}
```

```ts
// src/preload/workspace-api.ts
import { ipcRenderer } from 'electron';
import { WORKSPACE_IPC } from '../shared/ipc-channels';
import {
  WorkspaceChangedPayloadSchema,
  type SelectWorkspaceDirRequest,
  type WorkspaceChangedPayload,
  type WorkspaceSelection,
} from '../shared/workspace';
import { deserializeIpcError } from '../shared/ipc-error';
import { subscribeIpc } from './ipc-subscribe';

export const workspaceApi = Object.freeze({
  async selectDirectory(req: SelectWorkspaceDirRequest = {}): Promise<WorkspaceSelection> {
    try {
      return (await ipcRenderer.invoke(WORKSPACE_IPC.SELECT_DIRECTORY, req)) as WorkspaceSelection;
    } catch (err) {
      throw deserializeIpcError(err);
    }
  },

  onDirectoryChanged(listener: (payload: WorkspaceChangedPayload) => void): () => void {
    return subscribeIpc(
      WORKSPACE_IPC.DIRECTORY_CHANGED,
      (raw) => WorkspaceChangedPayloadSchema.parse(raw),
      listener,
    );
  },
});

export type WorkspaceApi = typeof workspaceApi;
```

在 `src/preload/index.ts` 中合并暴露，并在子框架下保持零暴露：

```ts
// src/preload/index.ts
import { contextBridge } from 'electron';
import { workspaceApi } from './workspace-api';

export const desktopApi = Object.freeze({
  workspace: workspaceApi,
});

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('desktopApi', desktopApi);
}

export type DesktopApi = typeof desktopApi;
```

### 第 4 段：渲染层唯一调用出口（`src/renderer/src/bridges/workspaceBridge.ts`）

业务组件禁止直接访问 `window.desktopApi`。Bridge 层负责转换异常为领域错误、收敛返回结构，并充当单元测试的唯一 Mock 锚点：

```ts
import { DesktopIpcError } from '@shared/ipc-error';
import type { SelectWorkspaceDirRequest, WorkspaceChangedPayload } from '@shared/workspace';

export async function pickWorkspaceDirectory(
  req: SelectWorkspaceDirRequest = {},
): Promise<string | null> {
  try {
    const result = await window.desktopApi.workspace.selectDirectory(req);
    return result.canceled ? null : result.path;
  } catch (err) {
    if (err instanceof DesktopIpcError) throw err;
    throw new DesktopIpcError('IPC_FAILED', err instanceof Error ? err.message : String(err));
  }
}

export function onWorkspaceDirectoryChanged(
  listener: (payload: WorkspaceChangedPayload) => void,
): () => void {
  return window.desktopApi.workspace.onDirectoryChanged(listener);
}
```

---

## 五、方案 B：声明式 IPC 契约引擎（`src/shared/ipc-contract.ts`）

对于设置窗、听写浮层、独立子窗口等模块，可用声明式契约将「通道常量 + Zod 校验 + 类型推导 + 加载前事件缓冲」收敛为单个引擎。

```ts
// src/shared/ipc-contract.ts
import { contextBridge, ipcMain, ipcRenderer, type IpcRendererEvent, type WebContents } from 'electron';
import type { ZodType } from 'zod';

export type IpcArgs<Payload> = [Payload] extends [void | undefined] ? [] : [payload: Payload];

export interface CommandDef<Req = unknown, Res = unknown> {
  readonly kind: 'command';
  readonly channel: string;
  readonly schema?: ZodType<Req>;
  readonly _req?: (req: Req) => void;
  readonly _res?: () => Res;
}

export interface EventDef<Payload = unknown> {
  readonly kind: 'event';
  readonly channel: string;
  readonly schema?: ZodType<Payload>;
  readonly _payload?: (payload: Payload) => void;
}

export interface IpcContract {
  commands: Record<string, CommandDef>;
  events: Record<string, EventDef>;
}

export function command<Req = void, Res = void>(channel: string, schema?: ZodType<Req>): CommandDef<Req, Res> {
  return { kind: 'command', channel, ...(schema ? { schema } : {}) };
}

export function event<Payload>(channel: string, schema?: ZodType<Payload>): EventDef<Payload> {
  return { kind: 'event', channel, ...(schema ? { schema } : {}) };
}

type ReqOf<D> = D extends CommandDef<infer Req, unknown> ? Req : never;
type ResOf<D> = D extends CommandDef<unknown, infer Res> ? Awaited<Res> : never;
type PayloadOf<D> = D extends EventDef<infer P> ? P : never;

export type PreloadApi<C extends IpcContract> = {
  readonly [K in keyof C['commands']]: (
    ...args: IpcArgs<ReqOf<C['commands'][K]>>
  ) => Promise<ResOf<C['commands'][K]>>;
} & {
  readonly [K in keyof C['events'] as `on${Capitalize<string & K>}`]: (
    listener: (payload: PayloadOf<C['events'][K]>) => void,
  ) => () => void;
};

export type MainHandlers<C extends IpcContract> = {
  [K in keyof C['commands']]: (
    req: ReqOf<C['commands'][K]>,
    ctx: { sender: WebContents },
  ) => ResOf<C['commands'][K]> | Promise<ResOf<C['commands'][K]>>;
};

export type MainEmit<C extends IpcContract> = <K extends keyof C['events']>(
  key: K,
  payload: PayloadOf<C['events'][K]>,
) => void;

/** Preload 侧：子框架直接返回空冻结对象，不暴露任何桥接函数 */
export function createPreload<C extends IpcContract>(contract: C): PreloadApi<C> {
  if (!process.isMainFrame) {
    return Object.freeze({}) as PreloadApi<C>;
  }

  const api: Record<string, unknown> = {};

  for (const [key, def] of Object.entries(contract.commands)) {
    api[key] = (...args: unknown[]) => ipcRenderer.invoke(def.channel, args[0]);
  }

  for (const [key, def] of Object.entries(contract.events)) {
    const methodName = `on${key.charAt(0).toUpperCase()}${key.slice(1)}`;
    api[methodName] = (listener: (payload: unknown) => void): (() => void) => {
      const wrapped = (_event: IpcRendererEvent, raw: unknown): void => {
        const parsed = def.schema ? def.schema.parse(raw) : raw;
        listener(parsed);
      };
      ipcRenderer.on(def.channel, wrapped);
      return () => ipcRenderer.removeListener(def.channel, wrapped);
    };
  }

  return Object.freeze(api) as PreloadApi<C>;
}

export interface MainIpcHandle<C extends IpcContract> {
  emit: MainEmit<C>;
  dispose(): void;
}

/**
 * Main 侧：
 * 1. 严格绑定 event.sender 与 mainFrame；
 * 2. 自动执行 Zod 入参校验；
 * 3. did-finish-load 前产生的事件先入队缓冲，页面就绪后按序冲刷，防止首屏事件丢失。
 */
export function implementMain<C extends IpcContract>(
  contract: C,
  webContents: WebContents,
  handlers: MainHandlers<C>,
): MainIpcHandle<C> {
  const registeredChannels: string[] = [];
  const pendingEvents: Array<{ channel: string; payload: unknown }> = [];
  let loaded = !webContents.isLoadingMainFrame();

  const flush = (): void => {
    loaded = true;
    while (pendingEvents.length > 0) {
      const item = pendingEvents.shift()!;
      if (!webContents.isDestroyed()) webContents.send(item.channel, item.payload);
    }
  };

  const onDidFinishLoad = (): void => flush();
  webContents.on('did-finish-load', onDidFinishLoad);

  for (const [key, def] of Object.entries(contract.commands)) {
    const handler = handlers[key];
    ipcMain.removeHandler(def.channel);
    ipcMain.handle(def.channel, async (event, raw: unknown) => {
      if (event.sender.id !== webContents.id || event.senderFrame !== webContents.mainFrame) {
        throw new Error('Untrusted IPC sender');
      }
      const req = def.schema ? def.schema.parse(raw) : raw;
      return handler(req as never, { sender: event.sender });
    });
    registeredChannels.push(def.channel);
  }

  const onDestroyed = (): void => dispose();
  webContents.once('destroyed', onDestroyed);

  function dispose(): void {
    webContents.off('did-finish-load', onDidFinishLoad);
    for (const channel of registeredChannels) ipcMain.removeHandler(channel);
    pendingEvents.length = 0;
  }

  return {
    emit(key, payload) {
      const def = contract.events[key];
      if (webContents.isDestroyed()) return;
      const parsed = def.schema ? def.schema.parse(payload) : payload;
      if (!loaded) {
        pendingEvents.push({ channel: def.channel, payload: parsed });
        return;
      }
      webContents.send(def.channel, parsed);
    },
    dispose,
  };
}
```

### 使用示例：听写浮层契约

```ts
// src/shared/dictation-contract.ts
import { z } from 'zod';
import { command, event } from './ipc-contract';

export const dictationContract = {
  commands: {
    start: command<{ locale: string }, { sessionId: string }>('dictation:start', z.object({ locale: z.string() })),
    stop: command<void, void>('dictation:stop'),
  },
  events: {
    partialText: event<{ text: string; final: boolean }>(
      'dictation:partial',
      z.object({ text: z.string(), final: z.boolean() }),
    ),
  },
} as const;
```

```ts
// 主进程：注册实现并在初始化阶段安全推送初始状态
const dictation = implementMain(dictationContract, panelView.webContents, {
  start: async ({ locale }) => ({ sessionId: `dict-${locale}-${Date.now()}` }),
  stop: () => undefined,
});
dictation.emit('partialText', { text: '', final: false }); // 若页面未加载完成则自动缓冲
```

---

## 六、高频 IPC 陷阱与防线

1. **重复注册 Handler**：`ipcMain.handle` 同一通道仅允许注册一次。窗口重建或热重载前调用 `removeHandler`，或由 `implementMain` 返回的 `dispose()` 统一清理。
2. **销毁后的视图推送**：发送前检查 `webContents.isDestroyed()`；多视图被 `SurfaceReapPolicy` 回收后，主进程应停止向该视图推送。
3. **透传原始 `event`**：Preload 订阅回调中统一使用 `_event` 忽略原始事件对象，仅将校验后的纯数据传给渲染层。
4. **大体积二进制传输**：超过数十 MB 的文件或图像优先通过 `MessageChannelMain` 建立专用端口，或落盘临时文件后传递受控句柄。
