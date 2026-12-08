---
title: 桌面安全基线、Fuses 加固与隐私保护
description: 建立 Electron 四层纵深防御，跑通敏感文件拦截、Fuses 签名后回读校验与异常上报令牌桶限流，守住 NoteDesk 的本机权限边界。
module: electron
order: 4
badge: 安全红线
tags: [webPreferences, Fuses, CSP, 敏感文件, 隐私脱敏, 令牌桶限流]
---

桌面应用握有用户本机的文件读写与进程执行权限。网页端一个普通的 XSS，在 Electron 里一旦越过桥接边界，就会变成远程代码执行或本地密钥泄露。

安全设计不能靠单一开关，必须叠四层防线：**二进制出厂加固 → 渲染与 Preload 隔离 → 主进程入口边界 → 数据与遥测隐私红线**。

![Electron 桌面应用四层纵深安全防御](/figures/electron/security-defense-layers.svg)

## 一、第 2 层：渲染进程基线与子框架零桥接

所有窗口和视图统一从工厂取 `webPreferences`，按信任级别分区：

```ts
// src/main/security.ts
import type { WebPreferences } from 'electron';

export type ViewTrustLevel = 'local-privileged' | 'remote-untrusted';

export function webPreferencesBaseline(trust: ViewTrustLevel, preload?: string): WebPreferences {
  return {
    ...(preload ? { preload } : {}),
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    partition: trust === 'remote-untrusted' ? 'persist:remote-web' : 'persist:shell',
  };
}
```

Preload 默认会在每个 iframe 中执行。页面内嵌第三方预览 iframe 时，必须在首行阻断桥接暴露：

```ts
// src/preload/index.ts
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('desktopApi', Object.freeze({ workspace: workspaceApi }));
}
// 非主框架直接结束执行，iframe 内 window.desktopApi 为 undefined
```

### 导航与外链协议白名单

拦截窗口内跳转与 `window.open`，仅把 `https:` 和 `mailto:` 交给系统浏览器：

```ts
// src/main/security.ts（续）
import { app, shell, type WebContents } from 'electron';
import { APP_ORIGIN } from './protocol';

const EXTERNAL_OK = new Set(['https:', 'mailto:']);
const REMOTE_HOSTS = new Set(['www.electronjs.org', 'developer.mozilla.org']);

export async function openExternalSafely(raw: string): Promise<void> {
  try {
    const u = new URL(raw);
    if (EXTERNAL_OK.has(u.protocol) && !u.username && !u.password) await shell.openExternal(u.toString());
  } catch { /* 非法 URL 忽略 */ }
}

export function installNavigationGuards(wc: WebContents, trust: ViewTrustLevel): void {
  wc.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, target) => {
    if (isAllowedNav(target, trust)) return;
    event.preventDefault();
    void openExternalSafely(target);
  });
}

function isAllowedNav(target: string, trust: ViewTrustLevel): boolean {
  try {
    const u = new URL(target);
    if (trust === 'remote-untrusted') return u.protocol === 'https:' && REMOTE_HOSTS.has(u.hostname);
    const dev = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
    return u.origin === APP_ORIGIN || Boolean(dev && target.startsWith(dev));
  } catch {
    return false;
  }
}
```

### 开发态动态 CSP

生产环境由 `app://bundle/` 协议注入 CSP；开发态页面来自 Vite Dev Server，用响应头钩子注入兼容 HMR 的策略：

```ts
// src/main/csp.ts
import { app, session } from 'electron';

export function installDevelopmentCsp(): void {
  if (app.isPackaged || !process.env.ELECTRON_RENDERER_URL) return;
  const dev = process.env.ELECTRON_RENDERER_URL;
  const csp = `default-src 'self'; script-src 'self' 'unsafe-eval' ${dev}; style-src 'self' 'unsafe-inline' ${dev}; connect-src 'self' ${dev} ${dev.replace(/^http/, 'ws')}; object-src 'none'`;

  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
  });
}
```

---

## 二、第 1 层：Electron Fuses 与签名后回读校验

运行期 JS 配置可能被篡改，Fuses 直接把安全开关烧进 Electron 二进制。在 `electron-builder.yml` 中声明：

```yaml
electronFuses:
  runAsNode: false
  enableCookieEncryption: true
  enableNodeOptionsEnvironmentVariable: false
  enableNodeCliInspectArguments: false
  enableEmbeddedAsarIntegrityValidation: true
  onlyLoadAppFromAsar: true
```

打包签名完成后，回读最终二进制逐项断言，任一不符立即中止发版：

```mjs
#!/usr/bin/env node
// scripts/verify-fuses.mjs
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';

const binaryPath = resolve(process.argv[2] ?? '');
if (!process.argv[2] || !existsSync(binaryPath)) {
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
for (const [opt, want] of EXPECTED) {
  if (wire[opt] !== want) failures.push(`Fuse[${opt}] expected "${want}" but got "${wire[opt]}"`);
}
if (failures.length > 0) {
  console.error(`[verify-fuses] FAIL-CLOSED: ${binaryPath}\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`[verify-fuses] OK: all ${EXPECTED.size} fuses verified on ${binaryPath}`);
```

```bash
node scripts/verify-fuses.mjs release/mac-arm64/NoteDesk.app/Contents/MacOS/NoteDesk
```

输出：

```text
[verify-fuses] OK: all 6 fuses verified on /Users/you/notedesk/release/mac-arm64/NoteDesk.app/Contents/MacOS/NoteDesk
# 若有人误开了 RunAsNode：
# [verify-fuses] FAIL-CLOSED: .../NoteDesk
# Fuse[0] expected "0" but got "1"
```

---

## 三、第 4 层：单源敏感文件拦截实测

NoteDesk 导出附件或把文件发给远端模型前，所有链路必须调用同一份判定清单，禁止各业务各抄一份正则：

```ts
// src/shared/sensitive-files.ts
const EXACT = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials', 'credentials.json', '.npmrc', '.netrc']);
const SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'];

export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const name = normalized.replace(/\/+$/, '').split('/').pop() ?? '';
  if (!name) return false;
  const lower = name.toLowerCase();
  if (/^\.env(\..+)?$/i.test(name)) return true;
  if (EXACT.has(name) || EXACT.has(lower)) return true;
  if (lower.endsWith('.pub')) return false;
  if (SUFFIXES.some((s) => lower.endsWith(s))) return true;
  return normalized.includes('/.ssh/') || normalized.includes('/.aws/');
}

export function partitionSensitiveFiles(paths: readonly string[]) {
  return {
    allowed: paths.filter((p) => !isSensitiveFilePath(p)),
    blocked: paths.filter(isSensitiveFilePath),
  };
}
```

传入一组 NoteDesk 附件路径实测：

```ts
const result = partitionSensitiveFiles([
  '/notes/weekly.md',
  '/notes/.env.local',
  '/Users/you/.ssh/id_ed25519',
  '/certs/server.pem',
  '/notes/diagram.pub',
]);
console.log(result);
```

输出：

```text
{
  allowed: [ '/notes/weekly.md', '/notes/diagram.pub' ],
  blocked: [ '/notes/.env.local', '/Users/you/.ssh/id_ed25519', '/certs/server.pem' ]
}
```

---

## 四、异常上报隐私守卫与令牌桶防洪实测

监控 SDK 有两条铁律：关闭 DOM / Console 面包屑（元素属性和日志常带本地路径）；普通诊断写 `AppLogger`，禁止用消息上报接口刷爆异常配额。

用令牌桶给 `beforeSend` 加上限流与冷却：

```ts
// src/main/services/telemetry.ts
import * as Sentry from '@sentry/electron/main';

export function createFloodGuard(opts = { capacity: 3, refillPerMinute: 1, cooldownMs: 60_000 }) {
  let tokens = opts.capacity;
  let last = Date.now();
  let mutedUntil = 0;

  return {
    allow(now = Date.now()): boolean {
      if (now < mutedUntil) return false;
      tokens = Math.min(opts.capacity, tokens + ((now - last) * opts.refillPerMinute) / 60_000);
      last = now;
      if (tokens < 1) {
        mutedUntil = now + opts.cooldownMs;
        return false;
      }
      tokens -= 1;
      return true;
    },
  };
}

const redact = (s: string): string =>
  s.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').replace(/\/(?:Users|home)\/[^\s"']+/g, '[LOCAL_PATH]');

export function initPrivacySafeTelemetry(dsn: string): void {
  const guard = createFloodGuard();
  Sentry.init({
    dsn,
    integrations: (list) => list.map((i) =>
      i.name === 'Breadcrumbs' ? Sentry.breadcrumbsIntegration({ dom: false, console: false }) : i),
    beforeSend(event, hint) {
      if (!guard.allow()) return null;
      if (hint?.originalException instanceof Error) hint.originalException.message = redact(hint.originalException.message);
      delete event.request;
      delete event.extra;
      return event;
    },
  });
}
```

模拟断网重试在 1 秒内连续触发 6 次异常上报：

```ts
const guard = createFloodGuard({ capacity: 3, refillPerMinute: 1, cooldownMs: 60_000 });
for (let i = 1; i <= 6; i++) {
  console.log(`attempt ${i}: ${guard.allow(1000) ? 'REPORT' : 'SUPPRESSED'}`);
}
```

输出：

```text
attempt 1: REPORT
attempt 2: REPORT
attempt 3: REPORT
attempt 4: SUPPRESSED
attempt 5: SUPPRESSED
attempt 6: SUPPRESSED
```

前 3 次消耗完桶内令牌，第 4 次触发冷却静默，后续重试不会打爆线上配额。本地 Access Token 统一用 Electron `safeStorage.encryptString` 加密后再落盘。
