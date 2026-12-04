---
title: 类型安全 IPC 与拿来即用契约模板
description: 掌握四种 IPC 通信模式、Structured Clone 序列化边界，并复用一套含来源校验、Zod 校验与订阅清理的四段式契约模板。
module: electron
order: 2
badge: 模板
tags: [IPC, contextBridge, Structured Clone, 类型安全, 订阅清理]
---

进程间通信（IPC）通过操作系统管道传递序列化后的消息。类型安全 IPC 的目标是让通道名、参数、返回值与事件载荷在编译期保持一致，并在运行期校验来源与数据。

## 一、四种通信模式与选型

| 模式 | API | 方向 | 返回值 | 适用场景 |
|---|---|---|---|---|
| **请求-响应** | `ipcRenderer.invoke` ↔ `ipcMain.handle` | Renderer → Main | `Promise<T>` | 读写文件、查询状态、执行操作（默认首选） |
| **单向通知** | `ipcRenderer.send` ↔ `ipcMain.on` | Renderer → Main | `void` | 取消任务、窗口矩形同步、埋点 |
| **主进程推送** | `webContents.send` ↔ `ipcRenderer.on` | Main → Renderer | `void` | 下载进度、流式 Token、系统主题变化 |
| **同步阻塞** | `ipcRenderer.sendSync` ↔ `event.returnValue` | Renderer → Main | 同步值 | **禁止在业务中使用**：会同时冻结渲染层与主进程 |

---

## 二、Structured Clone 序列化边界

IPC 消息通过 Structured Clone 算法拷贝，并非传递内存引用。

### 可传输的类型

- 原始类型：`string`、`number`、`boolean`、`null`、`undefined`、`bigint`
- 容器：`Array`、普通对象、`Map`、`Set`、`Date`、`RegExp`、`ArrayBuffer`、TypedArray
- Electron 专属：`MessagePortMain` / `MessagePort`（用于建立专用高速通道）

### 不可传输的类型（传输会抛错或丢失信息）

- **函数**：方法、回调、闭包会丢失。
- **类实例原型**：自定义 class、`Error` 对象会被序列化为普通对象（`Error` 的 `message` 可保留，自定义属性需显式提取）。
- **特殊对象**：`AbortSignal`、`Symbol`、DOM 节点、`Promise`。

**工程准则**：IPC 边界统一传输纯 JSON 风格的 DTO（Data Transfer Object），错误统一封装为 `{ code: string; message: string }` 结构返回。

---

## 三、四段式 IPC 架构

将一次跨进程调用拆分为四个职责单一的环节：

```text
① shared/ipc-contract.ts   定义通道契约 + Zod Schema + 推导类型
            │
② preload/index.ts         contextBridge 白名单桥接 + 返回取消/清理句柄
            │
③ main/ipc-handlers.ts     ipcMain.handle 注册 → 校验 event.senderFrame → Zod 解析 → 调用服务
            │
④ renderer/...             调用 window.api.*，在组件卸载时清理订阅
```

### 1. 契约层：`src/shared/ipc-contract.ts`

```ts
import { z } from 'zod';

export const ipcSchemas = {
  'file:readText': {
    kind: 'invoke',
    input: z.object({ path: z.string().min(1), maxBytes: z.number().int().positive().max(10_000_000).default(1_000_000) }),
    output: z.object({ content: z.string(), size: z.number() }),
  },
  'task:cancel': {
    kind: 'send',
    input: z.object({ requestId: z.string().uuid() }),
  },
} as const;

export type InvokeChannel = {
  [K in keyof typeof ipcSchemas]: (typeof ipcSchemas)[K] extends { kind: 'invoke' } ? K : never;
}[keyof typeof ipcSchemas];

export type SendChannel = {
  [K in keyof typeof ipcSchemas]: (typeof ipcSchemas)[K] extends { kind: 'send' } ? K : never;
}[keyof typeof ipcSchemas];

export type IpcInput<K extends keyof typeof ipcSchemas> = z.infer<(typeof ipcSchemas)[K]['input']>;

export type IpcOutput<K extends InvokeChannel> =
  (typeof ipcSchemas)[K] extends { output: infer S extends z.ZodTypeAny } ? z.infer<S> : never;

// 主进程 → 渲染层事件通道
export interface IpcEvents {
  'task:progress': { requestId: string; percent: number };
  'theme:changed': { theme: 'light' | 'dark' };
}
```

### 2. 桥接层：`src/preload/index.ts`

```ts
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcEvents, IpcInput, IpcOutput, InvokeChannel, SendChannel } from '@shared/ipc-contract';

const api = {
  invoke: <K extends InvokeChannel>(channel: K, input: IpcInput<K>): Promise<IpcOutput<K>> =>
    ipcRenderer.invoke(channel, input),

  send: <K extends SendChannel>(channel: K, input: IpcInput<K>): void => {
    ipcRenderer.send(channel, input);
  },

  /** 返回取消订阅函数，渲染层在 onUnmounted 中调用 */
  on: <K extends keyof IpcEvents>(
    channel: K,
    listener: (payload: IpcEvents[K]) => void,
  ): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: IpcEvents[K]) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('api', api);

export type Api = typeof api;
```

### 3. 主进程注册：`src/main/ipc-handlers.ts`

```ts
import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { ipcSchemas, type InvokeChannel } from '@shared/ipc-contract';

/** 来源校验：仅允许本地应用页面或开发服务器调用 */
function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const url = event.senderFrame?.url ?? '';
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  const isDev = devUrl && url.startsWith(devUrl);
  const isLocalFile = url.startsWith('file://');

  if (!isDev && !isLocalFile) {
    throw new Error(`Untrusted IPC sender: ${url}`);
  }
}

export function registerInvoke<K extends InvokeChannel>(
  channel: K,
  handler: (input: z.infer<(typeof ipcSchemas)[K]['input']>) => Promise<unknown>,
): void {
  ipcMain.handle(channel, async (event, raw: unknown) => {
    assertTrustedSender(event);
    const schema = ipcSchemas[channel];
    if (!('input' in schema)) throw new Error(`Invalid channel kind: ${channel}`);
    const input = schema.input.parse(raw);
    return handler(input);
  });
}

// 业务注册
registerInvoke('file:readText', async ({ path, maxBytes }) => {
  return readTextService(path, maxBytes);
});
```

### 4. 渲染层订阅清理

```ts
const unsubscribe = window.api.on('task:progress', ({ percent }) => {
  console.log(`Progress: ${percent}%`);
});

// 页面/组件销毁时必须调用，防止重复挂载后收到多份通知
unsubscribe();
```

---

## 四、开源实例：momo 的窄接口桥接与调用方绑定

[momo](https://github.com/Momoyeyu/momo) 在 `app/desktop/contracts.ts`、`app/desktop/preload/index.ts` 与 `app/desktop/main/security.ts` 中实现了按业务意图收敛的窄接口桥接：

```ts
// app/desktop/contracts.ts（节选）
export interface DesktopBridge {
  getWindowState(): Promise<WindowState>;
  setWindowMode(mode: 'chat' | 'pet'): Promise<WindowState>;
  onWindowStateChanged(callback: (state: WindowState) => void): () => void;
  getRuntime(): Promise<RuntimeConnection>;
}

// app/desktop/preload/index.ts（节选）
const bridge: DesktopBridge = Object.freeze({
  getWindowState: () => ipcRenderer.invoke('momo:get-window-state'),
  setWindowMode: (mode) => ipcRenderer.invoke('momo:set-window-mode', mode),
  onWindowStateChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: WindowState) => callback(state);
    ipcRenderer.on('momo:window-state', listener);
    return () => {
      ipcRenderer.removeListener('momo:window-state', listener);
    };
  },
  getRuntime: () => ipcRenderer.invoke('momo:get-runtime'),
});
contextBridge.exposeInMainWorld('momoDesktop', bridge);

// app/desktop/main/security.ts
export function trustedFrame(sender: number, owner: number, address: string, main: boolean): boolean {
  if (sender !== owner || !main) return false;
  try {
    const url = new URL(address);
    return url.protocol === 'momo:' && url.host === 'app' && !url.username && !url.password;
  } catch {
    return false;
  }
}
```

- **具名窄接口**：渲染层调用 `window.momoDesktop.setWindowMode('pet')` 等语义化方法，通道名与载荷结构全部收敛在 `DesktopBridge` 类型契约中；`Object.freeze` 冻结暴露对象，每个 `on*` 订阅均返回清理函数。
- **参数个数与调用方双重校验**：主进程以 `[channel, expectedArgCount, handler]` 静态表注册 IPC，分发前校验 `args.length === expectedArgCount`，并通过 `trustedFrame` 要求 `event.sender.id` 等于主窗口 `webContents.id`、`event.senderFrame` 严格等于 `window.webContents.mainFrame`，阻断子框架或额外窗口越权调用。
- **自定义协议锚定 Origin**：`file://` 页面在 Chromium 中属于不透明源，且任意本地 HTML 都具备 `file://` 前缀。momo 通过 `protocol.registerSchemesAsPrivileged` 将 `momo://` 声明为标准安全协议，配合 `protocol.handle` 加载 `momo://app/index.html`，使来源校验能够精确匹配协议、主机名与空凭证。

---

## 五、高频 IPC 陷阱与防线

1. **重复注册 `handle`**：`ipcMain.handle` 对同一通道只能注册一次，热重载或窗口重建时先调用 `ipcMain.removeHandler(channel)`，或将注册逻辑放在 `app.whenReady` 顶层。
2. **渲染层卸载后的悬挂请求**：窗口关闭后主进程推送事件会报错，发送前检查 `if (!webContents.isDestroyed())`。
3. **Preload 泄露底层对象**：禁止把 `ipcRenderer` 实例、回调函数包裹的 `event` 对象传给渲染层；Preload 内部统一丢弃 `_event` 参数，只透传业务载荷。
4. **大数据量卡顿**：超过数十 MB 的二进制传输优先使用 `MessageChannelMain` 建立专用端口，或写入临时文件后传递路径。
