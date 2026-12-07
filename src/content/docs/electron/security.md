---
title: 桌面安全基线、Fuses 加固与隐私保护
description: 按信任级别配置 webPreferences 与子框架零桥接、外链协议白名单、动态 CSP、Fuses 签名后回读校验、单源敏感文件判定与异常上报隐私防洪守卫。
module: electron
order: 4
badge: 安全红线
tags: [webPreferences, Fuses, CSP, 敏感文件, 隐私脱敏, 令牌桶限流]
---

桌面应用同时拥有用户本机的文件、进程与网络权限。一旦远端内容越过渲染层边界，即构成远程代码执行（RCE）或本地凭据泄露。安全体系遵循**默认拒绝、信任分级、编译/运行/二进制三层纵深防御**。

## 一、按信任级别分离 `webPreferencesBaseline`

所有 `BrowserWindow` 与 `WebContentsView` 统一经由安全工厂创建配置，禁止在业务代码中散写 `webPreferences`：

```ts
// src/main/security.ts
import { app, session, shell, type WebContents, type WebPreferences } from 'electron';
import { APP_ORIGIN } from './protocol';

export type ViewTrustLevel = 'local-privileged' | 'local-overlay' | 'remote-untrusted';

export function webPreferencesBaseline(
  trust: ViewTrustLevel,
  preloadPath?: string,
): WebPreferences {
  return {
    ...(preloadPath ? { preload: preloadPath } : {}),
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    // 远端不可信视图强制开启完整 OS 沙箱；本地特权视图同样默认开启
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    safeDialogs: true,
    spellcheck: false,
    // 按信任级别隔离持久化会话分区，防止 Cookie / Storage 串用
    partition: trust === 'remote-untrusted' ? 'persist:remote-web' : 'persist:shell',
  };
}
```

| 配置项 | 取值 | 安全作用 |
|---|---|---|
| `contextIsolation` | `true` | Preload 与网页运行于独立 JS 全局上下文，阻断原型链污染与 `ipcRenderer` 窃取 |
| `nodeIntegration` | `false` | 禁止网页直接调用 `require('node:fs')` 或访问 `process` |
| `nodeIntegrationInSubFrames` | `false` | 禁止子框架获得 Node 能力 |
| `sandbox` | `true` | 启用 Chromium 操作系统级沙箱，限制渲染进程直接发起系统调用 |
| `webSecurity` | `true` | 保持同源策略；跨域请求统一移至主进程发起 |

---

## 二、跨域 iframe 零桥接隔离

同一个页面内可能嵌入第三方文档编辑器或预览 iframe。Preload 默认会在每个框架中执行，必须在入口首行检查 `process.isMainFrame`：子框架仅允许做无害的 User-Agent 修正，**严禁暴露任何桥接对象**。

```ts
// src/preload/index.ts
import { contextBridge } from 'electron';
import { workspaceApi } from './workspace-api';

if (!process.isMainFrame) {
  // 子框架直接结束执行：window.desktopApi 保持 undefined
} else {
  contextBridge.exposeInMainWorld(
    'desktopApi',
    Object.freeze({
      workspace: workspaceApi,
    }),
  );
}
```

---

## 三、导航守卫与外链协议白名单

桌面窗口必须拦截不受信任的页面跳转与 `window.open` 弹窗，仅将 `https:` 与 `mailto:` 协议交给系统默认程序处理：

```ts
// src/main/security.ts（续）
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'mailto:']);
const REMOTE_HOST_ALLOWLIST = new Set(['app.example.com', 'docs.example.com']);

export function installNavigationGuards(contents: WebContents, trust: ViewTrustLevel): void {
  contents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url);
    return { action: 'deny' };
  });

  contents.on('will-navigate', (event, targetUrl) => {
    if (isAllowedNavigation(targetUrl, trust)) return;
    event.preventDefault();
    void openExternalSafely(targetUrl);
  });

  contents.on('will-attach-webview', (event) => {
    // 禁用 <webview> 标签，统一使用受控 WebContentsView
    event.preventDefault();
  });
}

function isAllowedNavigation(targetUrl: string, trust: ViewTrustLevel): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === 'about:' && parsed.pathname === 'blank') return true;

    if (trust === 'remote-untrusted') {
      return parsed.protocol === 'https:' && REMOTE_HOST_ALLOWLIST.has(parsed.hostname);
    }

    if (parsed.origin === APP_ORIGIN) return true;
    const devOrigin = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
    return Boolean(devOrigin && targetUrl.startsWith(devOrigin));
  } catch {
    return false;
  }
}

export async function openExternalSafely(rawUrl: string): Promise<void> {
  try {
    const parsed = new URL(rawUrl);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) return;
    if (parsed.username || parsed.password) return;
    await shell.openExternal(parsed.toString());
  } catch {
    // 非法 URL 直接丢弃
  }
}
```

---

## 四、动态内容安全策略（CSP）注入

生产环境通过 `protocol.handle('app', ...)` 为 `app://bundle/` 响应注入严格 CSP（见 `electron/process-model` 章节的 `buildCsp`）。开发模式下页面来自 Vite Dev Server，需通过 `session.webRequest.onHeadersReceived` 注入兼容 HMR 的动态 CSP：

```ts
// src/main/csp.ts
import { app, session } from 'electron';

export function installDevelopmentCsp(): void {
  if (app.isPackaged) return;
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!devUrl) return;

  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-eval' ${devUrl}`,
    `style-src 'self' 'unsafe-inline' ${devUrl}`,
    "img-src 'self' data: blob:",
    `connect-src 'self' ${devUrl} ${devUrl.replace(/^http/, 'ws')}`,
    "object-src 'none'",
  ].join('; ');

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
        'X-Content-Type-Options': ['nosniff'],
      },
    });
  });
}
```

对于挂载本地回环运行时 WebSocket 的页面，`connect-src` 仅追加当前进程持有的 `ws://127.0.0.1:<port>` 精确源，禁止使用通配符 `ws://*`。

---

## 五、Electron Fuses 二进制加固与签名后回读校验

运行期 JS 配置可能被篡改或绕过。**Electron Fuses** 在打包期直接翻转 Electron 二进制中的开关位，从可执行文件层面永久关闭高风险入口。

### 1. `electron-builder.yml` 中的 `electronFuses` 配置

`electron-builder` 在代码签名之前自动翻转以下开关：

```yaml
# electron-builder.yml（节选）
asar: true
electronFuses:
  runAsNode: false
  enableCookieEncryption: true
  enableNodeOptionsEnvironmentVariable: false
  enableNodeCliInspectArguments: false
  enableEmbeddedAsarIntegrityValidation: true
  onlyLoadAppFromAsar: true
  loadBrowserProcessSpecificV8Snapshot: true
```

| Fuse 开关 | 目标值 | 防护目标 |
|---|---|---|
| `runAsNode` | `false` | 禁止通过 `ELECTRON_RUN_AS_NODE=1` 将主程序当作 Node 解释器执行任意脚本 |
| `enableNodeOptionsEnvironmentVariable` | `false` | 阻断 `NODE_OPTIONS=--require ./evil.js` 注入主进程 |
| `enableNodeCliInspectArguments` | `false` | 禁止外部通过 `--inspect` 附加调试器读取内存与 Token |
| `enableEmbeddedAsarIntegrityValidation` | `true` | 启动时校验 `app.asar` 哈希，篡改代码拒绝运行（macOS / Windows） |
| `onlyLoadAppFromAsar` | `true` | 禁止从散落目录 `resources/app/` 加载代码，防止旁路劫持 |
| `enableCookieEncryption` | `true` | 使用操作系统密钥链加密本地 Cookie |

### 2. 签名后回读二进制校验脚本：`scripts/verify-fuses.mjs`

构建流水线必须在签名/公证完成后**回读最终产物二进制**，逐项断言 Fuse 位处于预期状态，任一项不符立即非零退出（fail-closed）。

```mjs
#!/usr/bin/env node
// scripts/verify-fuses.mjs
// 用法：node scripts/verify-fuses.mjs <path-to-electron-binary>
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';

const target = process.argv[2];
if (!target) {
  console.error('Usage: node scripts/verify-fuses.mjs <path-to-electron-binary>');
  process.exit(1);
}

const binaryPath = resolve(target);
if (!existsSync(binaryPath)) {
  console.error(`[verify-fuses] Binary not found: ${binaryPath}`);
  process.exit(1);
}

const EXPECTED = new Map([
  [FuseV1Options.RunAsNode, FuseState.Disable],
  [FuseV1Options.EnableCookieEncryption, FuseState.Enable],
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.Disable],
  [FuseV1Options.EnableNodeCliInspectArguments, FuseState.Disable],
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseState.Enable],
  [FuseV1Options.OnlyLoadAppFromAsar, FuseState.Enable],
]);

const wire = await getCurrentFuseWire(binaryPath);
const failures = [];

for (const [option, expectedState] of EXPECTED) {
  const actualState = wire[option];
  if (actualState !== expectedState) {
    failures.push(`Fuse[${option}] expected "${expectedState}" but got "${actualState}"`);
  }
}

if (failures.length > 0) {
  console.error(`[verify-fuses] FAIL-CLOSED: ${binaryPath}\n${failures.join('\n')}`);
  process.exit(1);
}

console.log(`[verify-fuses] OK: all ${EXPECTED.size} fuses verified on ${binaryPath}`);
```

---

## 六、单源敏感文件判定模块

Agent 与桌面工作台经常涉及读取用户工作区、上传附件或将上下文发送给远端模型。判断「某文件是否属于凭据/私钥形态」必须收敛到**唯一事实来源**，所有文件读取、上传、导出链路统一调用：

```ts
// src/shared/sensitive-files.ts
const EXACT_NAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  'service-account.json',
  'known_hosts',
  'netrc',
  '.netrc',
  '_netrc',
  'kubeconfig',
  'htpasswd',
  '.htpasswd',
]);

const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.asc'];

const SENSITIVE_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,                       // .env, .env.local, .env.production
  /^id_(rsa|ecdsa|ed25519|dsa)(_.+)?$/i,   // SSH 私钥及备份
  /^(.+\.)?(aws|azure|gcp|aliyun)-credentials(\..+)?$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.pgpass$/i,
  /^\.docker\/config\.json$/i,
  /token[._-]?secret/i,
];

/** 提取跨平台路径的文件名，不依赖 node:path，保证 shared/ 宿主中立 */
export function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const name = basenameOf(normalized);
  if (!name) return false;
  const lower = name.toLowerCase();

  if (EXACT_NAMES.has(name) || EXACT_NAMES.has(lower)) return true;
  if (lower.endsWith('.pub')) return false; // 公钥本身非私钥，其余密钥后缀一律拦截
  if (SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (normalized.includes('/.ssh/') || normalized.includes('/.gnupg/')) return true;
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(name) || pattern.test(normalized));
}

/** 批量过滤，返回允许项与被拦截项，供 UI 提示用户 */
export function partitionSensitiveFiles(paths: readonly string[]): {
  allowed: string[];
  blocked: string[];
} {
  const allowed: string[] = [];
  const blocked: string[] = [];
  for (const p of paths) {
    if (isSensitiveFilePath(p)) blocked.push(p);
    else allowed.push(p);
  }
  return { allowed, blocked };
}
```

---

## 七、异常上报隐私脱敏与配额防洪守卫

### 1. 隐私边界

- **禁用 DOM 与 Console 面包屑**：DOM 元素的 `title` / `aria-label` 与 `console.log` 常包含用户工作区绝对路径、文件名或对话标题，必须在监控 SDK 初始化时显式关闭。
- **区分诊断信息与异常**：连接重试、状态切换、普通埋点写入本地结构化磁盘日志 `AppLogger`；监控平台的异常事件与消息事件消耗同等配额，禁止使用消息上报接口发送普通诊断日志。
- **凭据本地加密**：Access Token、API Key 使用 `safeStorage.encryptString` 加密后落盘，禁止明文写入配置文件或日志。

### 2. 令牌桶限流器与 `beforeSend`：`src/main/services/telemetry.ts`

当网络断开或视图反复崩溃重载时，同一异常可能在数秒内触发数千次。令牌桶按异常指纹限流，并在达到上限后进入静默冷却期：

```ts
import * as Sentry from '@sentry/electron/main';

export interface FloodGuardOptions {
  capacity?: number;       // 桶容量（突发上限）
  refillPerMinute?: number;// 每分钟补充令牌数
  cooldownMs?: number;     // 耗尽后的强制冷却时长
}

export function createFloodGuard(options: FloodGuardOptions = {}) {
  const capacity = options.capacity ?? 10;
  const refillPerMs = (options.refillPerMinute ?? 5) / 60_000;
  const cooldownMs = options.cooldownMs ?? 5 * 60_000;

  let tokens = capacity;
  let lastRefillAt = Date.now();
  let mutedUntil = 0;
  let suppressedCount = 0;

  return {
    allow(now = Date.now()): boolean {
      if (now < mutedUntil) {
        suppressedCount += 1;
        return false;
      }
      tokens = Math.min(capacity, tokens + (now - lastRefillAt) * refillPerMs);
      lastRefillAt = now;

      if (tokens < 1) {
        mutedUntil = now + cooldownMs;
        suppressedCount += 1;
        return false;
      }
      tokens -= 1;
      return true;
    },
    takeSuppressedCount(): number {
      const n = suppressedCount;
      suppressedCount = 0;
      return n;
    },
  };
}

const PATH_PATTERN = /(?:[A-Za-z]:\\[^\s"'<>]+|\/(?:Users|home)\/[^\s"'<>]+)/g;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function redactText(input: string): string {
  return input
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(PATH_PATTERN, '[LOCAL_PATH]');
}

export function initPrivacySafeTelemetry(dsn: string, release: string): void {
  const guard = createFloodGuard({ capacity: 10, refillPerMinute: 5 });

  Sentry.init({
    dsn,
    release,
    integrations: (defaults) =>
      defaults.map((integration) =>
        integration.name === 'Breadcrumbs'
          ? Sentry.breadcrumbsIntegration({ dom: false, console: false })
          : integration,
      ),
    beforeSend(event, hint) {
      if (!guard.allow()) return null;
      const error = hint?.originalException;
      if (error instanceof Error) {
        error.message = redactText(error.message);
      }
      if (event.exception?.values) {
        for (const value of event.exception.values) {
          if (value.value) value.value = redactText(value.value);
        }
      }
      // 清除可能携带本地路径或用户输入的请求上下文与 extra
      delete event.request;
      delete event.extra;
      return event;
    },
  });
}
```

## 八、安全自查清单

1. 所有窗口/视图是否统一使用 `webPreferencesBaseline`，无 `contextIsolation: false` 或 `webSecurity: false`？
2. Preload 是否在 `!process.isMainFrame` 下保持零暴露，且无泛型 `invoke(channel, ...)` 宽接口？
3. 新增 IPC Handler 是否同时校验 `event.sender.id` 与 `event.senderFrame === mainFrame`？
4. 读取、上传或发送给远端模型的文件是否全部经过 `isSensitiveFilePath` 过滤？
5. 打包流水线是否执行了 `verify-fuses.mjs` 签名后回读断言？日志与异常上报是否关闭了 DOM/Console 面包屑并接入 `createFloodGuard`？
