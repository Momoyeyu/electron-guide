---
title: 桌面应用全景架构与最小三进程模板
description: 从操作系统进程隔离视角理解 Electron 的运行模型，并用一份最小模板跑通 Main、Preload、Renderer 三端协作。
module: start
order: 3
tags: [三进程, 架构全景, 最小模板, 进程隔离]
---

Electron 将 **Chromium 渲染引擎**与 **Node.js 运行时**嵌入同一个桌面应用中，通过操作系统级进程隔离划分系统控制面与用户界面。

## 一、全景运行模型

一个标准 Electron 应用由以下三层构成：

```text
┌─────────────────────────────────────────────────────────┐
│                    Main Process (Node.js)               │
│  单实例运行 · 拥有完整 OS 权限：文件系统 / 网络 / 子进程   │
│  职责：窗口创建、生命周期、业务服务、权限校验、数据持久化   │
└───────────────┬─────────────────────────┬───────────────┘
                │ ① 加载时注入 Preload     │ ② 加载 HTML/JS
                ▼                         ▼
┌───────────────────────────┐   ┌─────────────────────────┐
│  Preload (隔离上下文)      │   │  Renderer (Chromium)    │
│  可访问有限 Node/Electron  │   │  独立地址空间 · 沙箱环境  │
│  职责：contextBridge 桥接  │◄──┤  职责：UI 渲染与用户交互 │
│  定义安全白名单 window.api │IPC│  仅调用 window.api.*     │
└───────────────────────────┘   └─────────────────────────┘
```

- **Main（主进程）**：每个应用仅有一个，运行完整 Node.js 环境。负责创建窗口、注册全局快捷键、访问文件系统与网络。
- **Renderer（渲染进程）**：每个窗口或视图对应独立的操作系统进程，拥有独立的虚拟地址空间。开启 `sandbox` 后无法直接调用系统调用或 Node API。
- **Preload（预加载脚本）**：在渲染进程加载网页之前执行，运行在隔离上下文（`contextIsolation`）中。它把主进程能力封装成受限的 `window.api` 暴露给页面。

---

## 二、数据与控制流向

一次完整的用户操作遵循单向闭环：

1. **Renderer**：用户点击按钮，调用 `window.api.file.read({ path })`。
2. **Preload**：通过 `ipcRenderer.invoke('file:read', payload)` 发起序列化消息。
3. **Main**：`ipcMain.handle('file:read')` 接收消息 → 校验 `senderFrame` 来源 → 校验参数 Schema → 读取文件 → 返回结果。
4. **Renderer**：`Promise` 解析得到返回值，更新组件状态并渲染。

---

## 三、最小可运行三进程模板

以下四个文件构成可直接运行的最小工程骨架。

### 1. 主进程：`src/main/index.ts`

```ts
import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1000,
    height: 700,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

ipcMain.handle('system:ping', () => ({
  message: 'pong',
  pid: process.pid,
  platform: process.platform,
}));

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

const api = {
  ping: () => ipcRenderer.invoke('system:ping') as Promise<{
    message: string;
    pid: number;
    platform: string;
  }>,
};

contextBridge.exposeInMainWorld('api', api);

export type Api = typeof api;
```

### 3. 全局类型：`src/preload/index.d.ts`

```ts
import type { Api } from './index';

declare global {
  interface Window {
    api: Api;
  }
}

export {};
```

### 4. 渲染层：`src/renderer/src/main.ts`

```ts
const button = document.querySelector<HTMLButtonElement>('#ping-btn');
const output = document.querySelector<HTMLPreElement>('#output');

button?.addEventListener('click', async () => {
  const result = await window.api.ping();
  if (output) output.textContent = JSON.stringify(result, null, 2);
});
```

配合 `src/renderer/index.html` 中的 `#ping-btn` 与 `#output` 元素，即可验证跨进程调用闭环。

---

## 四、关键路径与环境判断

| 环境变量 / API | 开发模式 | 生产模式 |
|---|---|---|
| `process.env.ELECTRON_RENDERER_URL` | `http://localhost:5173`（Vite Dev Server） | `undefined` |
| 页面加载方式 | `win.loadURL(...)` | `win.loadFile(...)` |
| `app.isPackaged` | `false` | `true` |
| `__dirname`（主进程） | `<root>/out/main` | `<app>/Contents/Resources/app.asar/out/main` |
| `process.resourcesPath` | `<root>/node_modules/electron/dist/...` | 安装目录下的 `resources/` |

在业务代码中区分开发与生产环境时，统一读取 `app.isPackaged`；加载静态资源时使用 `path.join(__dirname, ...)` 解析 `out/` 内文件，使用 `process.resourcesPath` 解析 `resources/` 中的外部二进制。
