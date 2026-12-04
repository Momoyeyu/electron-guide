---
title: 三进程隔离模型与窗口多视图体系
description: 深入 Main、Preload、Renderer 的隔离边界与生命周期，掌握 BrowserWindow 与 BaseWindow + WebContentsView 多视图组合。
module: electron
order: 1
tags: [进程隔离, 生命周期, BrowserWindow, WebContentsView]
---

Electron 基于 Chromium 的多进程架构：主进程持有系统级控制权，渲染进程在独立地址空间中绘制界面，预加载脚本在两者之间建立受控桥接。

## 一、三进程的隔离边界

| 进程 | 数量 | 运行时环境 | 崩溃影响 |
|---|---|---|---|
| **Main** | 全局唯一 | Node.js + Electron 主进程 API | 整个应用退出 |
| **Preload** | 每个 `WebContents` 一个 | 隔离上下文（有限 Node/Electron API） | 对应视图桥接失效 |
| **Renderer** | 每个 `WebContents` 一个 | Chromium 渲染环境（可开启 OS 沙箱） | 仅当前视图白屏或崩溃，主进程可捕获并恢复 |

### Preload 的上下文隔离（Context Isolation）

开启 `contextIsolation: true` 后，Preload 与网页的 JavaScript 全局对象相互隔离：

- Preload 中的 `window.mySecret = ...` 在网页中不可见。
- 网页中的恶意脚本无法覆盖 Preload 使用的 `ipcRenderer` 引用。
- 通信只能通过 `contextBridge.exposeInMainWorld('api', apiObject)` 显式建立的冻结代理对象进行。

---

## 二、应用与窗口生命周期

### 1. 主进程生命周期事件

```ts
import { app, BrowserWindow } from 'electron';

// 禁止多开：第二个实例启动时聚焦已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.whenReady().then(() => {
  createWindow();

  // macOS：点击 Dock 图标且无窗口时重建窗口
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// 除 macOS 外，所有窗口关闭时退出应用
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 退出前释放资源（数据库连接、子进程、Worker）
app.on('before-quit', () => {
  disposeServices();
});
```

### 2. 渲染进程生命周期

- `webContents.on('did-finish-load')`：页面 DOM 加载完成。
- `webContents.on('render-process-gone', (_e, details) => { ... })`：渲染进程崩溃或被强杀，可根据 `details.reason` 重新加载视图。
- `webContents.on('unresponsive')` / `responsive`：视图事件循环长时间阻塞。

### 3. 开源实例：momo 的单实例、数据目录与退出序列

开源桌面应用 [momo](https://github.com/Momoyeyu/momo)（Electron + React + 本地 Python/FastAPI 后端）在 `app/desktop/main/index.ts` 中将数据目录隔离、单实例恢复与异步退出回收串联为确定的生命周期链：

```ts
const dataRoot = process.env.MOMO_DESKTOP_DATA_DIR
  ? path.resolve(process.env.MOMO_DESKTOP_DATA_DIR)
  : path.join(app.getPath('appData'), app.isPackaged ? 'momo' : 'momo-development');
app.setPath('userData', dataRoot);

let backend: BackendProcess | undefined;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    modes?.recover();
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });

  app.on('before-quit', (event) => {
    if (quitting || !backend) return;
    event.preventDefault();
    quitting = true;
    void backend.stop().finally(() => app.quit());
  });
}
```

- **开发、测试、正式数据目录隔离**：在 `app.whenReady()` 之前调用 `app.setPath('userData', dataRoot)`，正式包写入系统 `appData/momo`，开发壳写入 `appData/momo-development`，自动化测试通过 `MOMO_DESKTOP_DATA_DIR` 指向独立临时目录。Chromium 存储（IndexedDB、Cookie、Cache）与业务数据库 `data/` 统一位于该根目录下，三类环境各自独立演进。
- **二次启动聚焦已有实例**：第二个进程未拿到锁时立即退出，首个实例收到 `second-instance` 后恢复窗口模式、还原最小化状态并聚焦已有窗口。
- **退出前完成子进程回收**：携带常驻 Python Sidecar 的应用在 `before-quit` 中调用 `event.preventDefault()` 挂起默认退出流程，并用 `quitting` 布尔锁防止重入；待 `backend.stop()` 完成后再次调用 `app.quit()`，此时条件短路直接放行，确保后端进程树释放完毕再结束主进程。

---

## 三、`BrowserWindow` 与 `BaseWindow + WebContentsView`

### 1. 单窗口模式：`BrowserWindow`

`BrowserWindow` 集原生窗口容器与网页视图于一体，适用于设置页、独立弹窗等简单场景：

```ts
const settingsWin = new BrowserWindow({
  width: 800,
  height: 600,
  parent: mainWindow,
  modal: false,
  webPreferences: {
    preload: path.join(__dirname, '../preload/index.js'),
    contextIsolation: true,
    sandbox: true,
  },
});
```

### 2. 多视图组合模式：`BaseWindow + WebContentsView`

复杂工作台需要在同一个原生窗口内叠加多个独立加载的网页区域（如顶部导航栏、侧边栏、主内容区、悬浮面板）。此时使用 `BaseWindow` 作为原生窗口外壳，通过 `WebContentsView` 组合多个渲染进程：

```text
BaseWindow (原生窗口外壳，本身无网页)
 ├── View A: Shell Bar (WebContentsView, y=0,   h=48,  进程 A)
 ├── View B: Sidebar   (WebContentsView, y=48,  w=240, 进程 B)
 └── View C: Content   (WebContentsView, y=48,  剩余区, 进程 C)
```

**为什么使用多视图**：导航栏与主内容区运行在各自独立的进程中，主内容区加载大页面或发生渲染阻塞时，顶部导航与窗口控制依然流畅响应。

#### 多视图管理模板

```ts
// src/main/views.ts
import { BaseWindow, WebContentsView } from 'electron';
import path from 'node:path';

export interface LayoutRect {
  sidebarWidth: number;
  topbarHeight: number;
}

export class AppShellWindow {
  private win: BaseWindow;
  private topbar: WebContentsView;
  private content: WebContentsView;
  private layout: LayoutRect = { sidebarWidth: 240, topbarHeight: 48 };

  constructor() {
    this.win = new BaseWindow({ width: 1200, height: 800 });

    this.topbar = this.createView();
    this.content = this.createView();

    this.win.contentView.addChildView(this.topbar);
    this.win.contentView.addChildView(this.content);

    this.updateBounds(this.layout);
    this.win.on('resize', () => this.updateBounds(this.layout));

    this.loadView(this.topbar, 'topbar');
    this.loadView(this.content, 'home');
  }

  private createView(): WebContentsView {
    return new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
  }

  private loadView(view: WebContentsView, route: string): void {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl) {
      void view.webContents.loadURL(`${devUrl}/#/${route}`);
    } else {
      void view.webContents.loadFile(path.join(__dirname, '../renderer/index.html'), {
        hash: `/${route}`,
      });
    }
  }

  /** 渲染层拖拽侧边栏或切换布局时，由主进程同步更新原生矩形区域 */
  public updateBounds(layout: LayoutRect): void {
    this.layout = layout;
    const [width, height] = this.win.getContentSize();
    const { topbarHeight, sidebarWidth } = layout;

    this.topbar.setBounds({ x: 0, y: 0, width, height: topbarHeight });
    this.content.setBounds({
      x: sidebarWidth,
      y: topbarHeight,
      width: Math.max(0, width - sidebarWidth),
      height: Math.max(0, height - topbarHeight),
    });
  }

  public dispose(): void {
    this.win.contentView.removeChildView(this.topbar);
    this.win.contentView.removeChildView(this.content);
    this.topbar.webContents.close();
    this.content.webContents.close();
    this.win.destroy();
  }
}
```

### 3. 多视图工程要点

- **层级顺序**：后调用 `addChildView` 的视图位于上层；可用 `addChildView(view, index)` 调整遮挡关系。
- **背景透明**：需要圆角或镂空展示下层视图时，设置 `view.setBackgroundColor('#00000000')`，并在对应 CSS 根节点设置透明背景。
- **目标识别**：多视图下同一个 Preload 被多个进程加载，主进程通过 `event.sender.id`（`webContents.id`）或 `WebContentsView` 注册表区分消息来自哪个视图。
- **资源回收**：移除视图时同时调用 `webContents.close()`，防止孤儿渲染进程驻留内存。
