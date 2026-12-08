---
title: 三进程与生命周期
description: 三进程隔离边界、身份目录隔离、单实例深链唤醒与退出排空。
module: electron
order: 1
badge: 进程模型
tags: [进程隔离, Flavor, 单实例锁, Deep Link]
---

Electron 主进程持有系统级控制权，每个网页视图运行在独立地址空间的渲染进程中，预加载脚本在隔离上下文建立受控桥接。

## 三进程隔离边界

| 角色 | 数量 | 运行环境 | 崩溃影响 |
|---|---|---|---|
| **Main** | 全局唯一 | Node.js + Electron API | 应用整体退出 |
| **Preload** | 每个主框架一份 | `contextIsolation` 隔离上下文 | 对应视图桥接失效 |
| **Renderer** | 每个 `WebContents` 一个 | Chromium + OS 沙箱 | 仅当前视图白屏，主进程可捕获恢复 |

开启 `contextIsolation: true` 后，Preload 与网页拥有独立 JS 全局对象与原型链，网页无法篡改 Preload 持有的 `ipcRenderer`，双方仅通过 `contextBridge` 暴露的冻结函数通信。

## 应用身份与目录隔离

Stable、Beta 与开发实例需要同机并存，测试需要独立临时目录。`userData` 决定 Cookie、IndexedDB 与本地数据库的落盘根路径，必须在 `app.whenReady()` 之前落定：

```ts
// src/main/flavor.ts
import path from 'node:path';
import { app } from 'electron';

export type AppFlavor = 'stable' | 'beta' | 'dev';

export function resolveAppIdentity() {
  const flavor: AppFlavor = !app.isPackaged
    ? 'dev'
    : process.env.APP_FLAVOR === 'beta' ? 'beta' : 'stable';
  const suffix = flavor === 'stable' ? '' : `-${flavor}`;
  const userDataDir = process.env.APP_DATA_DIR
    ? path.resolve(process.env.APP_DATA_DIR)
    : path.join(app.getPath('appData'), `ExampleApp${suffix}`);
  return { flavor, appId: `com.example.desktop${suffix}`, userDataDir };
}
```

## 单实例锁与深链唤醒

未拿到单实例锁的第二个进程立即退出，首个实例收到 `second-instance` 后恢复窗口并路由 Deep Link：

```ts
// src/main/index.ts
import { app, BrowserWindow } from 'electron';
import { resolveAppIdentity } from './flavor';
import { coordinator } from './runtime/singleton';

const identity = resolveAppIdentity();
app.setPath('userData', identity.userDataDir);
app.setAsDefaultProtocolClient('myapp');

let mainWin: BrowserWindow | null = null;
let quitting = false;

function focusOrCreate(deepLink?: string): void {
  if (!mainWin || mainWin.isDestroyed()) {
    mainWin = createMainWindow();
  } else {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
  }
  if (deepLink?.startsWith('myapp://open/')) {
    const id = decodeURIComponent(deepLink.slice('myapp://open/'.length));
    mainWin.webContents.send('app:deep-link', { id });
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    console.log('[Main] second-instance -> focus existing window');
    focusOrCreate(argv.find((a) => a.startsWith('myapp://')));
  });

  // macOS 已运行实例收到自定义协议链接
  app.on('open-url', (event, url) => {
    event.preventDefault();
    focusOrCreate(url);
  });

  app.whenReady().then(() => focusOrCreate(process.argv.find((a) => a.startsWith('myapp://'))));
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) focusOrCreate(); });
}
```

保持实例 A 运行，再次启动并传入深链：

```bash
myapp://open/item-42
```

输出：

```text
# 实例 A 终端：
[Main] second-instance -> focus existing window
# 实例 B 终端：立即以退出码 0 退出
```

## 重入安全退出排空

携带后台内核或数据库的应用不能在 `before-quit` 里同步强退。先 `preventDefault()` 挂起退出，排空资源后再次调用 `app.quit()`：

```ts
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void (async () => {
    try {
      await coordinator.shutdown();
    } finally {
      app.quit(); // quitting 已为 true，直接放行
    }
  })();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
```

`quitting` 布尔锁防止二次触发 `before-quit` 时重复执行清理逻辑或死循环拦截退出。
