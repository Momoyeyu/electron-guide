---
title: 多进程调试与疑难问题排查
description: 打通主进程、渲染层与 Preload 三端断点调试，建立日志分级与异常限流，掌握抓包、白屏、内存泄漏与退出码诊断方法。
module: electron
order: 5
tags: [调试, DevTools, 日志, 抓包, 内存泄漏]
---

多进程架构下，一次故障可能跨越主进程、IPC 通道与渲染进程。建立分进程的观测手段，是快速定位问题的关键。

## 一、三端断点调试

### 1. 主进程调试（VS Code）

主进程是 Node.js 进程，启动时附加 `--inspect` 参数即可连接调试器：

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Debug Electron Main",
      "type": "node",
      "request": "launch",
      "runtimeExecutable": "pnpm",
      "runtimeArgs": ["dev", "--", "--inspect=5858"],
      "console": "integratedTerminal",
      "outFiles": ["${workspaceFolder}/out/**/*.js"]
    }
  ]
}
```

也可在命令行直接运行：`electron --inspect=5858 .`，然后在 Chrome 打开 `chrome://inspect` 连接主进程。

### 2. 渲染层与 Preload 调试

渲染层与 Preload 共享同一个 Chromium DevTools 窗口：

```ts
// 开发模式下自动打开 DevTools
if (!app.isPackaged) {
  win.webContents.openDevTools({ mode: 'detach' });
}
```

- **渲染层断点**：在 DevTools 的 **Sources** 面板中找到 Vue 组件源码（Vite 提供 SourceMap）直接打断点。
- **Preload 断点**：在 Sources 面板中找到 `preload/index.js`；由于 Preload 在页面加载前执行，可在代码中临时插入 `debugger;` 并在 DevTools 已打开时刷新页面。

---

## 二、日志体系与异常上报限流

### 1. 日志分级与输出位置

| 级别 | 用途 |
|---|---|
| `DEBUG` | 开发期变量检查、IPC 载荷预览（生产关闭） |
| `INFO` | 关键生命周期：应用启动、窗口创建、更新下载完成 |
| `WARN` | 可恢复异常：网络重试、配置回退默认值 |
| `ERROR` | 未捕获异常、原生调用失败、数据损坏 |

开发环境输出到终端与 DevTools Console；生产环境使用 `electron-log` 写入 `app.getPath('logs')`，并开启按大小滚动（如单文件 10MB，保留 3 份）。

### 2. 未捕获异常捕获

```ts
import { app } from 'electron';

process.on('uncaughtException', (error) => {
  logger.error('[Main] Uncaught exception:', redactForLog(error));
});

process.on('unhandledRejection', (reason) => {
  logger.error('[Main] Unhandled rejection:', redactForLog(reason));
});

app.on('render-process-gone', (_event, webContents, details) => {
  logger.error('[Renderer] Process gone:', { id: webContents.id, reason: details.reason, exitCode: details.exitCode });
});
```

### 3. 异常上报限流模板（防日志风暴）

当网络断开或渲染进程反复重载时，同一错误可能每秒触发数百次。使用滑动窗口限流：

```ts
export class ErrorRateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly maxPerWindow = 5,
    private readonly windowMs = 60_000,
  ) {}

  shouldReport(fingerprint: string): boolean {
    const now = Date.now();
    const timestamps = (this.hits.get(fingerprint) ?? []).filter((t) => now - t < this.windowMs);
    if (timestamps.length >= this.maxPerWindow) {
      this.hits.set(fingerprint, timestamps);
      return false;
    }
    timestamps.push(now);
    this.hits.set(fingerprint, timestamps);
    return true;
  }
}
```

---

## 三、主进程 HTTPS 抓包

渲染层请求可在 DevTools Network 面板查看；主进程发起的 `net.request` / `fetch` 需要开启系统代理或 Chromium 日志：

### 方法 1：命令行代理（配合 mitmproxy / Charles）

```bash
# 1. 启动 mitmproxy 监听 8888 端口
mitmweb --listen-port 8888

# 2. 指定代理与证书信任启动应用（仅用于本地调试）
ELECTRON_EXTRA_ARGS="--proxy-server=http://127.0.0.1:8888 --ignore-certificate-errors" pnpm dev
```

### 方法 2：Chromium NetLog（全量网络层诊断）

```bash
pnpm dev -- --log-net-log=/tmp/electron-netlog.json --net-log-capture-mode=Everything
```

将生成的 JSON 导入 `https://netlog-viewer.appspot.com/`，可查看 DNS、TCP/TLS 握手、代理协商与 Socket 复用细节。

---

## 四、典型疑难故障诊断路径

### 1. 白屏（Window is blank）

按顺序排查：
1. 打开 DevTools **Console** 查看是否有模块加载失败（生产环境常见路径大小写错误）或 CSP 拦截。
2. 检查 `loadURL` / `loadFile` 的路径：生产模式下 `__dirname` 位于 `app.asar/out/main`，确认 HTML 实际位于 `app.asar/out/renderer/index.html`。
3. 查看是否有未捕获的 Promise 异常导致根组件挂载失败。

### 2. 内存持续增长（Memory Leak）

| 症状 | 排查工具 | 常见原因 |
|---|---|---|
| 渲染进程内存增长 | DevTools → Memory → Heap Snapshot | IPC 订阅未在 `onUnmounted` 移除、大数组无限追加、闭包持有已卸载组件 |
| 主进程内存增长 | `chrome://inspect` → Memory | `Map` 缓存无淘汰策略、未清理的事件监听器、未及时释放的 `WebContentsView` |
| 系统句柄耗尽 | `lsof -p <pid>` / Process Explorer | 文件描述符或子进程未关闭 |

### 3. 常见退出码与崩溃原因

| 退出码 / 信号 | 含义 | 排查方向 |
|---|---|---|
| `SIGSEGV` (11) | 段错误（访问非法内存） | 原生 `.node` 扩展 ABI 与 Electron 版本不匹配、Rust/C++ 空指针 |
| `SIGABRT` (6) | 进程主动中止 | 原生模块断言失败、V8 堆内存耗尽 |
| `OOM` / `exitCode: 134` | 内存溢出 | 大文件一次性读入内存、无界数组累积 |
| `134` (Windows) | 运行时库中止 | VC++ Redistributable 缺失或原生 DLL 加载失败 |

> 原生扩展崩溃时，查看 `render-process-gone` 的 `details.reason`（通常为 `crashed`），并在 macOS `Console.app` 的 Crash Reports 中查看原生堆栈。
