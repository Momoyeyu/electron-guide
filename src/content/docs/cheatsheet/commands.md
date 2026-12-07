---
title: 高频命令、最小安全配置与报错速查
description: 汇总开发构建、分环境类型检查、架构门禁与抓包命令，最小安全配置模板与生产高频报错定位对照表。
module: cheatsheet
order: 1
tags: [命令速查, 安全配置, 报错排查]
---

## 一、日常开发与构建命令

```bash
# 依赖安装与管理
pnpm install
pnpm add -D electron electron-vite electron-builder @vitejs/plugin-vue vue-tsc typescript
pnpm add vue zod electron-updater

# 开发、编译与预览
pnpm dev                       # 启动 electron-vite 开发模式（Renderer HMR / Main 重启）
pnpm build                     # 生产模式编译三端产物到 out/
pnpm start                     # 加载 out/ 以未打包生产形态运行
pnpm dist                      # 生成 .dmg / .exe 安装包

# 分环境类型检查与静态门禁
pnpm exec tsc --noEmit -p tsconfig.node.json   # main + preload + shared + packages
pnpm exec vue-tsc --noEmit -p tsconfig.web.json # renderer Vue SFC
pnpm exec tsc --noEmit -p tsconfig.e2e.json     # E2E 测试代码
node scripts/check-architecture.mjs            # 跨进程边界、裸 IPC 与同步阻塞拦截
node scripts/check-secrets.mjs                 # 暂存区凭据泄露扫描
node scripts/check-feature-catalog.mjs         # 实验特性到期门禁

# 打包产物安全与裁剪校验
node scripts/verify-fuses.mjs /path/to/ExampleApp.app/Contents/MacOS/ExampleApp
BUILD_CHANNEL=stable node scripts/scan-stable-artifact.mjs out resources/runtime
node scripts/smoke-packaged.mjs /path/to/ExampleApp.app/Contents/MacOS/ExampleApp

# 测试
pnpm exec vitest run tests/unit/migrations.test.ts
pnpm exec playwright test tests/e2e/workbench.spec.ts

# 主进程 HTTPS 抓包（默认 http://127.0.0.1:8888）
node scripts/dev-with-proxy.mjs ~/proxy-ca-certificate.pem http://127.0.0.1:8888

# 发布上传（默认 dry-run，显式 PUBLISH_RELEASE=1 才真实上传）
node scripts/upload-release.mjs
PUBLISH_RELEASE=1 RELEASE_CHANNEL=stable node scripts/upload-release.mjs
```

---

## 二、最小安全配置模板

### 1. 安全窗口与视图加载守卫

```ts
const win = new BrowserWindow({
  width: 1100,
  height: 720,
  show: false,
  webPreferences: {
    preload: path.join(__dirname, '../preload/index.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  },
});
win.once('ready-to-show', () => win.show());

// ELECTRON_RENDERER_URL 必须置于 !app.isPackaged 守卫之内
if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
  void win.loadURL(process.env.ELECTRON_RENDERER_URL);
} else {
  void win.loadFile(path.join(__dirname, '../renderer/index.html'));
}
```

### 2. 最小安全 Preload：具名窄接口 + `Object.freeze` + 取消订阅函数

严禁暴露 `invoke(channel: string, ...args)` 或 `on(channel: string, ...)` 等由渲染层任意指定通道名的泛型宽接口。Preload 按业务动作封装固定通道的具名方法：

```ts
// src/preload/index.ts
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

export interface AppInfo {
  version: string;
  platform: string;
}

const desktopApi = Object.freeze({
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:get-info'),

  selectWorkspace: (title?: string): Promise<{ canceled: boolean; path: string | null }> =>
    ipcRenderer.invoke('workspace:select-directory', { title }),

  cancelTurn: (conversationKey: string): Promise<{ cancelled: boolean }> =>
    ipcRenderer.invoke('runtime:conversation-cancel', { conversationKey }),

  onStatusChanged: (listener: (status: { ready: boolean; generation: number }) => void): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      status: { ready: boolean; generation: number },
    ): void => listener(status);
    ipcRenderer.on('runtime:status-changed', wrapped);
    return () => {
      ipcRenderer.removeListener('runtime:status-changed', wrapped);
    };
  },
});

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('desktopApi', desktopApi);
}

export type DesktopApi = typeof desktopApi;
```

### 3. 主进程发送方校验与异步注册

```ts
ipcMain.removeHandler('app:get-info');
ipcMain.handle('app:get-info', (event) => {
  if (event.sender.id !== expectedContents.id || event.senderFrame !== expectedContents.mainFrame) {
    throw new Error('Untrusted IPC sender');
  }
  return { version: app.getVersion(), platform: process.platform };
});
```

---

## 三、常见报错速查表

| 报错 / 现象 | 根因 | 修复方法 |
|---|---|---|
| `window.desktopApi is undefined` | Preload 路径错误、构建未更新，或当前处于子框架 `!process.isMainFrame` | 核对 `out/preload/index.js` 与 `webPreferences.preload` 路径；子框架不暴露桥接属预期行为 |
| `An object could not be cloned` | IPC 载荷包含函数、`AbortSignal`、DOM 节点或类实例方法 | 仅传输纯 DTO；错误通过 `serializeIpcError` / `deserializeIpcError` 还原 |
| `No handler registered for 'xxx'` | 渲染层在 `ipcMain.handle` 注册前发起调用，或视图重建时旧 Handler 被移除 | 在 `app.whenReady()` 中先注册 Handler 再加载视图；冷启动使用 `whenReady` 守卫 |
| `Attempted to register a second handler` | 热重载或窗口重建重复注册同名通道 | 注册前执行 `ipcMain.removeHandler(channel)`，或使用 `implementMain` 的 `dispose()` |
| Windows 启动或切换视图整窗白屏 | 主进程调用 `execFileSync` / `spawnSync` 被 EDR 拦截，冻结主线程导致视图导航丢失 | 移除主进程一切同步子进程调用；改用异步 `spawn` 或 Rust 原生扩展 |
| Windows 渲染进程退出码 `1073807364`（`0x40010004`） | 外部安全软件 / EDR 调用 `TerminateProcess` 强杀渲染进程 | 归类为 `external-termination`；记录诊断并引导用户加白名单，不计入原生崩溃 |
| Windows 渲染进程退出码 `-1073741819`（`0xC0000005`） | `STATUS_ACCESS_VIOLATION` 内存访问违例（原生 `.node` / Rust / Chromium 缺陷） | 真实崩溃：核对原生模块 ABI 与空指针，采集崩溃转储排查 |
| Windows 升级报 `Failed to uninstall old application files: 2` | 安装目录下运行时解压文件路径超过 `MAX_PATH`（260 字符） | 使用 `resolveBundleExtractRoot` 将跨盘安装解压至 `<盘符>:\ExampleAppData\runtime` |
| 启动报 `RunnerLockConflictError` / `runner_lock_conflict` | 残留内核进程持有同一数据目录的 `runner.lock` | 核对锁中 `pid` 与 `processStartTime`；换用独立 `APP_DATA_DIR` 或正常停止持有者；禁止盲目按 PID 强杀 |
| JSON-RPC 返回 `-32601`（`METHOD_NOT_FOUND`） | 当前内核版本较旧，或对应实验特性未开启未注册路由 | 先查 `capabilities.get`，用 `CapabilityAwareClient.callOptional` 优雅降级 |
| WebSocket 握手返回 `401 Unauthorized` | 令牌放在 URL query 中，或缺少 `Authorization: Bearer <token>` 请求头 | 仅在 HTTP 握手请求头传递临时令牌 |
| `ERR_FILE_NOT_FOUND`（仅打包后出现） | 生产路径解析错误或 import 大小写与 Linux 构建文件系统不一致 | 用 `pnpm start` 复现；核对 `app://bundle/` 或 `out/renderer/index.html` 路径与文件名大小写 |
| `ERR_DLOPEN_FAILED` / `NODE_MODULE_VERSION mismatch` | `.node` 被打入 asar 未解包，或非 N-API 模块按系统 Node ABI 编译 | 在 `asarUnpack` 加入 `**/*.node`；优先使用 N-API（`napi-rs`），否则执行 `electron-rebuild` |
| macOS 提示「应用已损坏，无法打开」 | Hardened Runtime 权限缺失或 Apple 公证未通过/未钉入票据 | 检查 `entitlements.mac.plist`，执行 `notarytool` 公证并 `stapler staple` |
| 关闭窗口后后台仍有进程驻留 | 仅 kill 直接子进程，孙进程成为孤儿进程 | POSIX 使用 `detached: true` + `process.kill(-pid)`；Windows 绑定 `KILL_ON_JOB_CLOSE` Job Object |
