---
title: 桌面安全基线与二进制加固
description: 落地 webPreferences 安全配置、最小 Preload、外链与导航守卫、Electron Fuses 二进制开关以及敏感日志脱敏。
module: electron
order: 4
badge: 安全
tags: [webPreferences, Electron Fuses, 导航守卫, CSP, 日志脱敏]
---

桌面应用同时处理不受信任的网页内容与本地高权限系统调用。安全设计的核心是**默认拒绝、显式白名单、纵深防御**。

## 一、`webPreferences` 安全配置基线

所有窗口与 `WebContentsView` 统一通过工厂函数创建，集中固定安全配置：

```ts
// src/main/security.ts
import type { WebPreferences } from 'electron';
import path from 'node:path';

export function createSecureWebPreferences(): WebPreferences {
  return {
    preload: path.join(__dirname, '../preload/index.js'),
    contextIsolation: true,      // 隔离 Preload 与网页全局上下文
    nodeIntegration: false,      // 禁止渲染层直接访问 Node API
    nodeIntegrationInWorker: false,
    sandbox: true,               // 启用 Chromium OS 级进程沙箱
    webSecurity: true,           // 启用同源策略
    allowRunningInsecureContent: false,
    spellcheck: false,
  };
}
```

- **禁止**在业务窗口中开启 `nodeIntegration: true` 或关闭 `contextIsolation`。
- **禁止**通过 `webSecurity: false` 绕过跨域限制；跨域网络请求统一放在主进程中发起。

---

## 二、最小 Preload 与 CSP 策略

### 1. 最小权限 Preload

Preload 暴露的方法只接收结构化参数并转发到固定通道：

```ts
// 安全：固定通道、结构化参数
contextBridge.exposeInMainWorld('api', {
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', { url }),
});

// 危险：允许渲染层任意指定 IPC 通道或传入文件路径执行任意命令
// contextBridge.exposeInMainWorld('ipc', ipcRenderer);
```

### 2. 内容安全策略（CSP）

在 `src/renderer/index.html` 的 `<head>` 中声明 CSP，限制脚本与连接来源：

```html
<meta
  http-equiv="Content-Security-Policy"
  content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://api.example.com;"
/>
```

在包含本地 Sidecar 的应用中，后端端口在启动时动态分配，CSP 需要在响应阶段注入。[momo](https://github.com/Momoyeyu/momo) 在 `app/desktop/main/protocol.ts` 与 `security.ts` 中通过 `protocol.handle('momo', ...)` 统一为页面响应附加 CSP 与 `X-Content-Type-Options: nosniff`，将 `connect-src` 精确收敛到 `'self'` 与当前回环后端源（`http://127.0.0.1:<port>` 及对应 `ws://` 地址）；同时在 `session.setPermissionCheckHandler` 中仅允许受信主框架申请麦克风音频与屏幕捕获权限。

---

## 三、外链与导航守卫

拦截渲染层中不受信任的跳转与弹窗请求，防止应用窗口被导航到钓鱼页面：

```ts
import { shell, type WebContents } from 'electron';

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'mailto:']);

export function installNavigationGuards(contents: WebContents): void {
  // 1. 拦截 window.open：交给系统默认浏览器打开受信协议
  contents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url);
    return { action: 'deny' };
  });

  // 2. 拦截当前视图导航：仅允许本地应用页面
  contents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    const isAllowed = url.startsWith('file://') || (devUrl && url.startsWith(devUrl));
    if (!isAllowed) {
      event.preventDefault();
      void openExternalSafely(url);
    }
  });
}

export async function openExternalSafely(rawUrl: string): Promise<void> {
  try {
    const parsed = new URL(rawUrl);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) return;
    await shell.openExternal(parsed.toString());
  } catch {
    // 非法 URL 直接忽略
  }
}
```

---

## 四、Electron Fuses：二进制级安全加固

运行时配置可以被asar包内的代码修改。Electron **Fuses（熔断开关）** 直接修改 Electron 二进制文件中的特定位，在打包后彻底关闭高风险能力。

```ts
// scripts/after-pack.ts
import { FuseV1Options, FuseVersion, flipFuses } from '@electron/fuses';
import type { HookFunction } from 'electron-builder';

export const afterPack: HookFunction = async (context) => {
  const ext = context.electronPlatformName === 'darwin' ? '.app' : '';
  const executableName =
    context.electronPlatformName === 'darwin'
      ? `${context.packager.appInfo.productFilename}.app/Contents/MacOS/${context.packager.appInfo.productFilename}`
      : context.electronPlatformName === 'win32'
        ? `${context.packager.appInfo.productFilename}.exe`
        : context.packager.appInfo.productFilename;

  const binaryPath = `${context.appOutDir}/${executableName}`;

  await flipFuses(binaryPath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,                     // 禁止 ELECTRON_RUN_AS_NODE 提权
    [FuseV1Options.EnableCookieEncryption]: true,         // 启用 Cookie 本地加密存储
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false, // 忽略 NODE_OPTIONS 注入
    [FuseV1Options.EnableNodeCliInspectArguments]: false, // 禁止生产环境远程调试端口注入
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true, // 校验 asar 完整性
    [FuseV1Options.OnlyLoadAppFromAsar]: true,            // 仅从 app.asar 加载应用代码
  });
};
```

在 `electron-builder.yml` 中挂载：

```yaml
afterPack: scripts/after-pack.ts
```

> **平台限制**：`EnableEmbeddedAsarIntegrityValidation` 与 `OnlyLoadAppFromAsar` 在 macOS 与 Windows 上受完整支持，需在签名与公证**之前**执行。

### Electron Forge 集成：momo 的 FusesPlugin 配置

使用 Electron Forge 构建时，可通过 `@electron-forge/plugin-fuses` 在打包流水线内声明同一组开关。[momo](https://github.com/Momoyeyu/momo) 在 `app/forge.config.cjs` 中的配置：

```js
const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

module.exports = {
  packagerConfig: {
    asar: true,
    download: { checksums: require('electron/checksums.json') },
    // ...osxSign、extraResource 等配置
  },
  plugins: [
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
```

`packagerConfig.download.checksums` 直接读取锁定版本 `electron` 包自带的 `checksums.json`，在本地校验预编译 Electron 压缩包哈希，消除对可变远程校验接口的依赖。

---

## 五、敏感数据存储与日志脱敏

### 1. 凭证存储

- 优先使用 Electron `safeStorage` API（底层调用 macOS Keychain、Windows DPAPI、Linux libsecret）加密本地凭证。
- 禁止将 Access Token、API Key 明文写入 `localStorage` 或普通 JSON 配置文件。

```ts
import { safeStorage } from 'electron';

export function encryptSecret(plain: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('System keychain is unavailable');
  }
  return safeStorage.encryptString(plain).toString('base64');
}

export function decryptSecret(cipherBase64: string): string {
  return safeStorage.decryptString(Buffer.from(cipherBase64, 'base64'));
}
```

### 2. 日志递归脱敏

日志输出前统一递归清理敏感键名与 Bearer Token：

```ts
const SENSITIVE_KEYS = new Set(['authorization', 'cookie', 'token', 'apiKey', 'secret', 'password', 'accessToken', 'refreshToken']);

export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MaxDepth]';
  if (typeof value === 'string') {
    return value.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactForLog(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        SENSITIVE_KEYS.has(k) ? '[REDACTED]' : redactForLog(v, depth + 1),
      ]),
    );
  }
  return value;
}
```
