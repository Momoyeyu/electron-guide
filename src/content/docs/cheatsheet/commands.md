---
title: 高频命令、最小安全配置与报错速查
description: 汇总 NoteDesk 开发构建、分环境类型检查、门禁与抓包命令，最小安全桥接模板与生产高频报错定位对照表。
module: cheatsheet
order: 1
tags: [命令速查, 安全配置, 报错排查]
---

## 一、日常开发与交付命令

```bash
# 初始化 NoteDesk
mkdir notedesk && cd notedesk && pnpm init
pnpm add -D electron electron-vite vite typescript @types/node @vitejs/plugin-vue vue-tsc
pnpm add vue zod electron-updater

# 开发、构建与类型检查
pnpm dev                                      # 开发模式：Renderer HMR / Main 重启
pnpm build                                    # 编译三端到 out/
pnpm exec tsc --noEmit -p tsconfig.node.json  # 主进程 + Preload + 内核
pnpm exec vue-tsc --noEmit -p tsconfig.web.json
pnpm exec tsc --noEmit -p tsconfig.e2e.json

# 静态门禁
node scripts/check-architecture.mjs
node scripts/check-secrets.mjs
node scripts/check-feature-catalog.mjs

# 测试与抓包
pnpm exec vitest run
pnpm exec playwright test tests/e2e/workbench.spec.ts
node scripts/dev-with-proxy.mjs ~/proxy-ca-certificate.pem http://127.0.0.1:8888

# 打包与产物验收
pnpm dist
node scripts/verify-fuses.mjs /path/to/NoteDesk.app/Contents/MacOS/NoteDesk
BUILD_CHANNEL=stable node scripts/scan-stable-artifact.mjs out resources/runtime
node scripts/smoke-packaged.mjs /path/to/NoteDesk.app/Contents/MacOS/NoteDesk

# 发布上传（默认 dry-run）
node scripts/upload-release.mjs
PUBLISH_RELEASE=1 RELEASE_CHANNEL=stable node scripts/upload-release.mjs
```

---

## 二、最小安全配置模板

### 1. 窗口创建与加载守卫

```ts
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
```

### 2. 安全 Preload：具名窄接口 + 冻结 + 退订函数

禁止暴露 `invoke(channel, ...args)` 泛型宽接口。按业务动作固定通道名：

```ts
// src/preload/index.ts
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const bridge = Object.freeze({
  loadNote: (): Promise<{ content: string; filePath: string }> => ipcRenderer.invoke('note:load'),
  saveNote: (content: string): Promise<{ filePath: string; bytes: number }> =>
    ipcRenderer.invoke('note:save', content),

  onSaveProgress: (cb: (p: { percent: number }) => void): (() => void) => {
    const wrapped = (_e: IpcRendererEvent, p: { percent: number }): void => cb(p);
    ipcRenderer.on('note:progress', wrapped);
    return () => ipcRenderer.removeListener('note:progress', wrapped);
  },
});

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('notedesk', bridge);
}
```

### 3. 主进程身份校验

```ts
ipcMain.handle('note:save', async (event, content: unknown) => {
  if (event.sender.id !== win.webContents.id || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('Forbidden IPC sender');
  }
  if (typeof content !== 'string') throw new TypeError('content must be string');
  // 调用异步文件服务并返回纯 DTO
});
```

---

## 三、常见报错速查表

| 报错 / 现象 | 根因 | 修复 |
|---|---|---|
| `window.notedesk is undefined` | Preload 路径错误、未重建，或处于子框架 | 核对 `out/preload/index.js`；`!process.isMainFrame` 零暴露属预期行为 |
| `An object could not be cloned` | IPC 传了函数、`AbortSignal` 或类实例 | 只传纯 DTO；错误经 `serializeIpcError` 还原 |
| `No handler registered for 'xxx'` | 页面加载早于 `ipcMain.handle` 注册 | `app.whenReady` 先注册 Handler 再建窗；冷启动加 `whenReady` 守卫 |
| Windows 启动 / 切视图整窗白屏 | 主进程 `execFileSync` / `spawnSync` 被 EDR 拦截冻结 | 改为异步 `spawn` 或 Rust 原生扩展 |
| Windows 退出码 `1073807364`（`0x40010004`） | 外部安全软件 `TerminateProcess` 强杀 | 引导加白名单，不计入原生崩溃率 |
| Windows 退出码 `-1073741819`（`0xC0000005`） | `STATUS_ACCESS_VIOLATION` 内存访问违例 | 真崩溃：排查 `.node` ABI 与空指针，采集转储 |
| Windows 升级报 `Failed to uninstall old application files: 2` | 解压路径超 `MAX_PATH`（260 字符） | 用 `resolveBundleExtractRoot` 落到 `<盘符>:\NoteDeskData\runtime` |
| `RunnerLockConflictError` | 残留内核持有同一目录 `runner.lock` | 核对 `pid + processStartTime`；换用独立 `APP_DATA_DIR`，禁止盲目强杀 |
| JSON-RPC `-32601`（`METHOD_NOT_FOUND`） | 内核版本旧或实验特性未注册 | 先查 `capabilities.get`，用 `callOptional` 降级 |
| WebSocket 握手 `401` | Token 放在 URL query 或请求头缺失 | 仅通过 `Authorization: Bearer <token>` 请求头传递 |
| `ERR_DLOPEN_FAILED` | `.node` 未解包或 ABI 不匹配 | `asarUnpack` 加 `**/*.node`；优先用 N-API（`napi-rs`） |
| macOS 提示「应用已损坏」 | 公证失败或未钉入票据 | 检查 `entitlements.mac.plist`，执行 `notarytool` + `stapler staple` |
| 关窗后后台进程残留 | 孙进程未随直接子进程退出 | POSIX `kill(-pid)`；Windows Job Object `KILL_ON_JOB_CLOSE` |
