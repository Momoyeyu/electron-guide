---
title: 高频命令、最小配置与报错速查
description: 汇总日常开发、构建、调试命令，最小可运行配置片段与常见报错的快速定位对照表。
module: cheatsheet
order: 1
tags: [命令速查, 配置模板, 报错排查]
---

## 一、日常开发与构建命令

```bash
# 安装与依赖管理
pnpm install
pnpm add -D electron electron-vite electron-builder @vitejs/plugin-vue vue
pnpm add zod electron-updater

# 开发、类型检查与构建
pnpm dev                    # 启动 electron-vite 开发模式（HMR）
pnpm exec tsc --noEmit      # 全量类型检查
pnpm build                  # 编译三端产物到 out/
pnpm start                  # 以生产模式加载 out/ 运行
pnpm dist                   # 打包生成 .dmg / .exe

# 原生模块与平台参数
pnpm exec electron-builder --mac --arm64
pnpm exec electron-builder --win --x64
pnpm exec electron-rebuild  # 针对当前 Electron 版本重编译非 N-API 原生模块

# 测试
pnpm exec vitest run
pnpm exec playwright test --ui
pnpm exec playwright show-report
```

---

## 二、最小安全配置片段

### 1. 安全窗口创建

```ts
const win = new BrowserWindow({
  width: 1100,
  height: 720,
  show: false, // 等待 ready-to-show 再显示，避免白屏闪烁
  webPreferences: {
    preload: path.join(__dirname, '../preload/index.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  },
});
win.once('ready-to-show', () => win.show());
```

### 2. 最小 Preload

```ts
contextBridge.exposeInMainWorld('api', {
  invoke: (channel: string, payload: unknown) => ipcRenderer.invoke(channel, payload),
  on: (channel: string, cb: (data: unknown) => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
```

### 3. 主进程异常兜底

```ts
process.on('uncaughtException', (err) => console.error('[Main]', err));
process.on('unhandledRejection', (reason) => console.error('[Main] Unhandled:', reason));
```

---

## 三、常见报错速查表

| 报错 / 现象 | 根因 | 修复方法 |
|---|---|---|
| `window.api is undefined` | Preload 路径错误或加载失败 | 检查 `path.join(__dirname, '../preload/index.js')` 与实际 `out/` 目录结构是否一致 |
| `An object could not be cloned` | IPC 传入了函数、类实例或 DOM 节点 | 改为传输纯 JSON 对象；错误信息提取为 `{ code, message }` |
| `No handler registered for 'xxx'` | 渲染层在 `ipcMain.handle` 注册前发起了 `invoke` | 在 `app.whenReady()` 中先注册 handler 再创建窗口 |
| `Attempted to register a second handler for 'xxx'` | 热重载或多次调用注册函数 | 注册前执行 `ipcMain.removeHandler(channel)` |
| `ERR_FILE_NOT_FOUND`（生产白屏） | 生产路径解析错误或文件名大小写不匹配 | 使用 `pnpm start` 复现；核对 `out/renderer/index.html` 路径与 import 大小写 |
| `ERR_DLOPEN_FAILED` | 原生 `.node` 被打进 asar，或 ABI/架构不匹配 | 在 `asarUnpack` 中加入 `**/*.node`；使用 N-API 模块或执行 `electron-rebuild` |
| `NODE_MODULE_VERSION mismatch` | 原生模块按系统 Node 版本编译 | 运行 `pnpm exec electron-rebuild`，或迁移到 N-API（`napi-rs`） |
| macOS 提示“应用已损坏” | 公证失败或下载后缺少 quarantine 处理 | 检查签名证书、Hardened Runtime 与 Notarization 日志 |
| 关闭窗口后进程仍在后台运行 | 子进程树或 Worker 未回收 | POSIX 使用负 PID `process.kill(-pid)`；Windows 使用 Job Object |
