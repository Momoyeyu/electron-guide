---
title: 桌面全景架构：壳、多视图与本地运行时内核
description: 建立 Electron 桌面壳与本地运行时内核解耦的分层拓扑，理清三条核心数据链路、三条全局架构铁律，并跑通最小可运行三进程骨架。
module: start
order: 2
badge: 架构全景
tags: [系统架构, Desktop Shell, Runtime Kernel, ControlPlane, 进程隔离]
---

现代复杂桌面应用采用 **Electron 桌面壳（Desktop Shell）** 与 **本地运行时内核（Runtime Kernel 子进程）** 解耦协作的拓扑：

- **Desktop Shell** 承载原生窗口、不同信任级别的网页视图、操作系统集成（托盘、全局快捷键、权限弹窗、文件对话框）以及统一控制面 `ControlPlane`。
- **Runtime Kernel** 作为独立常驻子进程，承载重状态任务、AI Agent 工具执行循环、本地全文索引与 SQLite 持久化。内核崩溃或重启时，桌面窗口与登录态保持稳定；主进程事件循环也不会被 CPU 密集计算或同步原生调用阻塞。

## 一、全局单向依赖链

整个系统遵循一条不可反转的调用与依赖方向：

```text
┌─────────────────────────── Desktop Shell (Electron) ────────────────────────────┐
│                                                                                 │
│  [Renderer] 本地工作台 Vue 视图 (高信任)   │   [Renderer] 受限远端网页 (低信任)  │
│       │ 调用 bridges/ 业务封装             │       │ 仅限受控宿主能力            │
│       ▼                                    │       ▼                             │
│  [Typed Bridge] window.desktopApi          │   [Narrow Bridge] window.hostBridge │
│       │ contextBridge 白名单               │       │ contextBridge 极简白名单    │
│       ▼                                    │       ▼                             │
│  [Preload] preload/index.ts                │   [Preload] preload/web.ts          │
│       │ ipcRenderer.invoke / on            │       │ ipcRenderer.invoke (窄通道) │
│       └────────────────┬───────────────────┴───────┬─────────────────────────────┘
│                        ▼                           ▼                             │
│  [Main] IPC 来源校验 ──────► [ControlPlane.dispatch(origin, req)] ◄──── [远端客户端]│
│                                 │      ▲                  (移动端 / CLI 经 relay)  │
│                     app.* 本地方法     │ remotePolicy 白名单                      │
│                                 │      │                                          │
│                                 ▼ runtime.*                                       │
│                    [RuntimeSessionCoordinator] (代际串行总闸 + permit)             │
└─────────────────────────────────┼─────────────────────────────────────────────────┘
                                  │ JSON-RPC over fd-rpc / 127.0.0.1 WebSocket
                                  ▼
┌─────────────────────────── Runtime Kernel (Node.js 子进程) ───────────────────────┐
│  Control Adapter (鉴权/路由/错误映射) → Core Domain (会话/调度/SQLite)             │
│        → Engine Adapter (防腐投影) → Execution Engine (模型与工具循环)             │
└───────────────────────────────────────────────────────────────────────────────────┘
```

跨进程共享的 Schema、错误码与纯类型集中放在 `src/shared/`（桌面壳三端共享）与 `packages/runtime-shared/`（壳与内核共享），仅描述契约，不持有状态，也不依赖任何宿主 API。

## 二、三条典型数据链路

### 链路 A：本地工作台视图调用桌面能力与内核流式任务

1. 用户在本地工作台（`app://bundle/index.html`，挂载完整业务 Preload）点击发送。
2. Vue 组件调用 `src/renderer/src/bridges/` 中的业务封装，进入 `window.desktopApi`。
3. Preload 通过 `ipcRenderer.invoke` 发送至主进程；主进程校验 `event.sender` 与 `senderFrame` 后交由 `ControlPlane` 分流：
   - **桌面本地能力**（`app.selectDirectory`、`app.showNotification`）：直接在主进程调用 Electron API 或原生扩展完成。
   - **内核任务**（`runtime.conversations.send`、`runtime.conversations.cancel`）：经 `RuntimeSessionCoordinator` 申请当前代际 reader permit，通过 JSON-RPC 发往 Runtime Kernel。
4. 执行期间，内核持续推送 `conversations.message.snapshot` / `delta` 通知；主进程广播至对应 `webContents`，渲染层原地更新流式 UI；终态事件（`complete` / `error` / `cancelled`）到达后解锁输入态。

### 链路 B：受限远端网页视图通过窄桥接调用受控宿主能力

远端网页运行在独立的 `WebContentsView` 中，属于外部内容：

- 仅挂载 `src/preload/web.ts`，暴露极窄的 `window.hostBridge`（例如 `getAppVersion`、`openExternal`、特定业务跳转）。
- 主进程对该视图单独绑定通道白名单与 Origin 校验，远端网页无法访问 `window.desktopApi`，也无法读取任意本地路径或直接驱动运行时内核。

### 链路 C：外部第二客户端经 `ControlPlane` 访问控制面

移动端或 CLI 等第二客户端经加密中继连入桌面主进程的 `ControlPlane`：

- 所有外部请求统一标记 `origin: 'remote'`，强制执行 `REMOTE_METHOD_ALLOWLIST` 白名单（如仅允许查看任务状态、发送确认指令）。
- 本地高权限方法（如读取任意文件、修改系统配置、切换账号）对 `'remote'` 来源一律拒绝。

## 三、三条全局架构铁律

1. **渲染层隔离铁律**：Renderer 严禁直接 `import 'electron'`、`import 'node:*'` 或使用裸 `ipcRenderer` / `webContents.executeJavaScript`。所有系统能力必须经过所属 Typed Bridge 与 Preload 白名单契约。
2. **运行时生命周期串行单总闸铁律**：启动、停止、重连、切号、登出、预热、修复全部经过 `RuntimeSessionCoordinator` 串行执行。切号或身份未确认、旧进程退出未确认期间，所有运行时请求一律 **fail-closed**（抛出 `RuntimeUnavailableError`），杜绝跨账号串数据。
3. **动态能力以 `capabilities.get` 协商为准**：TypeScript 类型存在的方法在当前运行的内核中未必已注册（例如实验特性关闭时路由表不注册该方法）。客户端握手后先拉取 `capabilities.get`，调用时优雅处理 `METHOD_NOT_FOUND` 并降级隐藏入口。

---

## 四、最小可运行三进程骨架

以下模板可直接在空目录中配合 `electron-vite` 运行，演示完整的三端安全闭环。

### 1. 主进程：`src/main/index.ts`

加载开发服务器地址 `process.env.ELECTRON_RENDERER_URL` 必须置于 `!app.isPackaged` 守卫之内，防止用户在正式包外部注入环境变量将特权窗口劫持到恶意站点。

```ts
import path from 'node:path';
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';

export interface SystemPingResult {
  message: string;
  pid: number;
  platform: NodeJS.Platform;
  arch: string;
}

function assertTrustedSender(event: IpcMainInvokeEvent, win: BrowserWindow): void {
  if (event.sender.id !== win.webContents.id || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('Untrusted IPC sender');
  }
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 960,
    height: 640,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  ipcMain.removeHandler('system:ping');
  ipcMain.handle('system:ping', (event): SystemPingResult => {
    assertTrustedSender(event, win);
    return {
      message: 'pong',
      pid: process.pid,
      platform: process.platform,
      arch: process.arch,
    };
  });

  win.on('closed', () => ipcMain.removeHandler('system:ping'));
  return win;
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
```

### 2. 预加载：`src/preload/index.ts`

```ts
import { contextBridge, ipcRenderer } from 'electron';

export interface SystemPingResult {
  message: string;
  pid: number;
  platform: string;
  arch: string;
}

export interface DesktopApi {
  ping(): Promise<SystemPingResult>;
}

const desktopApi: DesktopApi = Object.freeze({
  ping: () => ipcRenderer.invoke('system:ping') as Promise<SystemPingResult>,
});

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('desktopApi', desktopApi);
}
```

### 3. 全局类型：`src/preload/index.d.ts`

```ts
import type { DesktopApi } from './index';

declare global {
  interface Window {
    desktopApi: DesktopApi;
  }
}

export {};
```

### 4. 渲染层：`src/renderer/index.html` 与 `src/renderer/src/main.ts`

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:* http://localhost:*"
    />
    <title>Desktop Shell</title>
  </head>
  <body>
    <main style="font-family: system-ui; padding: 32px">
      <h1>Electron Desktop Shell</h1>
      <button id="ping-btn" type="button">Ping Main Process</button>
      <pre id="output">等待调用…</pre>
    </main>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
```

```ts
// src/renderer/src/main.ts
const button = document.querySelector<HTMLButtonElement>('#ping-btn');
const output = document.querySelector<HTMLPreElement>('#output');

button?.addEventListener('click', async () => {
  try {
    const result = await window.desktopApi.ping();
    if (output) output.textContent = JSON.stringify(result, null, 2);
  } catch (err) {
    if (output) output.textContent = err instanceof Error ? err.message : String(err);
  }
});
```

执行 `pnpm add -D electron electron-vite typescript` 并在 `package.json` 中配置 `"main": "./out/main/index.js"` 与 `"dev": "electron-vite dev"`，运行 `pnpm dev` 即可看到渲染进程通过安全桥接拿到主进程 PID 与平台信息。

---

## 五、关键运行期路径与环境判定

| 表达式 | 开发模式 | 生产安装包 |
|---|---|---|
| `app.isPackaged` | `false` | `true` |
| 页面加载来源 | Vite Dev Server（如 `http://localhost:5173`） | `app://bundle/index.html` 或 `loadFile(out/renderer/index.html)` |
| `__dirname`（主进程） | `<root>/out/main` | `<install>/resources/app.asar/out/main` |
| `process.resourcesPath` | `<root>/node_modules/electron/dist/.../resources` | `<install>/resources`（存放内核 bundle、图标、外部二进制） |
| `app.getPath('userData')` | 按 Flavor 隔离的开发目录（如 `.../ExampleApp-dev`） | 按 Flavor 隔离的正式目录（如 `.../ExampleApp` / `.../ExampleApp-beta`） |

业务代码统一使用 `app.isPackaged` 区分开发与生产行为；打包后的额外二进制与内核 bundle 一律从 `process.resourcesPath` 解析。
