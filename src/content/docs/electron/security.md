---
title: 安全基线与 Fuses
description: 渲染进程隔离、导航白名单、二进制熔断回读、敏感文件拦截与遥测防洪。
module: electron
order: 7
badge: 安全
tags: [webPreferences, Fuses, CSP, 敏感文件, 限流]
---

桌面应用握有本机文件与进程权限，网页端一个 XSS 越过桥接即演变为远程代码执行。安全必须叠四层防线：**二进制出厂加固 → 渲染与 Preload 隔离 → 主进程入口边界 → 数据与遥测隐私红线**。

![Electron 桌面应用四层纵深安全防御](/figures/electron/security-defense-layers.svg)

## 渲染进程安全基线

所有窗口与视图统一从工厂取 `webPreferences`，按信任级别隔离分区：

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

Preload 默认在每个 iframe 中执行，首行必须阻断子框架桥接暴露：

```ts
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('desktopApi', Object.freeze({ workspace: workspaceApi }));
}
```

开发态 Vite 页面通过响应头钩子注入兼容 HMR 的 CSP：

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

## 导航与外链白名单

拦截窗口内跳转与 `window.open`，仅把 `https:` 与 `mailto:` 交给系统浏览器：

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

## 二进制熔断与回读

运行期 JS 配置可能被篡改，Fuses 直接把安全开关烧进 Electron 二进制：

```yaml
# electron-builder.yml（节选）
electronFuses:
  runAsNode: false
  enableCookieEncryption: true
  enableNodeOptionsEnvironmentVariable: false
  enableNodeCliInspectArguments: false
  enableEmbeddedAsarIntegrityValidation: true
  onlyLoadAppFromAsar: true
```

签名完成后回读最终二进制逐项断言，任一偏离立即中止发版：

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

输出：

```text
[verify-fuses] OK: all 6 fuses verified on release/mac-arm64/ExampleApp.app/Contents/MacOS/ExampleApp
# 若 RunAsNode 被误开启：
# [verify-fuses] FAIL-CLOSED: .../ExampleApp
# Fuse[0] expected "0" but got "1"
```

## 敏感文件单源拦截

所有文件读取、上传与导出链路统一调用同一份判定清单：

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

```ts
const result = partitionSensitiveFiles([
  '/workspace/design.md',
  '/workspace/.env.local',
  '/Users/you/.ssh/id_ed25519',
  '/certs/server.pem',
  '/workspace/public.pub',
]);
console.log(result);
```

输出：

```text
{
  allowed: [ '/workspace/design.md', '/workspace/public.pub' ],
  blocked: [ '/workspace/.env.local', '/Users/you/.ssh/id_ed25519', '/certs/server.pem' ]
}
```

## 遥测隐私与防洪

关闭 DOM 与 Console 面包屑防止本地路径外泄；普通诊断写本地日志，异常上报经令牌桶限流：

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

模拟 1 秒内连续触发 6 次上报：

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

本地 Access Token 使用 `safeStorage.encryptString` 加密后再落盘。
