---
title: 构建流水线、ASAR 归档、签名公证与自动更新
description: 把 NoteDesk 打成可信安装包，看清 asarUnpack 边界，用 after-pack 结构断言与 verify-fuses 双门禁守住签名、公证与增量更新链路。
module: engineering
order: 1
tags: [electron-builder, app.asar, afterPack, 签名公证, electron-updater, Flavor]
---

NoteDesk 在 `pnpm dev` 下一切正常，打成安装包后却可能白屏或报模块找不到。绝大多数「打包后才坏」的问题都出在三处：原生模块没解包、前端依赖闭包被误打进安装包、签名权限或 Fuses 配置不完整。

![从源码到可信安装包：三端编译、ASAR 归档、签名公证与双门禁](/figures/engineering/build-sign-pipeline.svg)

## 一、`app.asar` 边界与必须解包的两类资产

`asar` 把海量 JS 小文件合并成单个只读归档 `app.asar`。Node 的 `fs.readFile` 能透明读取它，但操作系统底层加载器不认识这个虚拟路径。以下两类文件必须配置进 `asarUnpack`：

1. **原生动态库**（`.node` / `.dll` / `.dylib` / `.so`）：`dlopen` / `LoadLibraryW` 需要真实磁盘路径。
2. **按文件路径创建的 `worker_threads` 脚本**（如 `*.worker.js`）：Worker 加载器无法直接执行 asar 内的虚拟脚本路径。

同时必须写死 `!node_modules/**`：当 `electron-vite` 已把纯 JS 依赖内联进 `out/` 后，若不排除 `node_modules`，`electron-builder` 会把 `dependencies` 的整棵闭包（含误放的前端框架与构建工具）全塞进包里，体积凭空多出数百 MB。

---

## 二、打包结构断言：`scripts/after-pack.cjs`

在签名之前强制执行结构检查，拦截 `node_modules` 泄漏与缺失的内核产物：

```cjs
// scripts/after-pack.cjs
const { existsSync } = require('node:fs');
const path = require('node:path');
const { listPackage } = require('@electron/asar');

module.exports = async function afterPack(context) {
  const isMac = context.electronPlatformName === 'darwin';
  const resourcesDir = path.join(
    context.appOutDir,
    isMac ? `${context.packager.appInfo.productFilename}.app/Contents/Resources` : 'resources',
  );
  const asarPath = path.join(resourcesDir, 'app.asar');
  const errors = [];

  if (!existsSync(asarPath)) {
    errors.push(`Missing app.asar at ${asarPath}`);
  } else {
    const entries = listPackage(asarPath);
    for (const req of ['/out/main/index.js', '/out/preload/index.js', '/out/renderer/index.html']) {
      if (!entries.includes(req)) errors.push(`app.asar missing entry: ${req}`);
    }
    const leaked = entries.filter((e) => e.startsWith('/node_modules/'));
    if (leaked.length > 0) {
      errors.push(`app.asar must not contain node_modules (found ${leaked.length} entries, e.g. ${leaked[0]})`);
    }
  }
  if (existsSync(path.join(resourcesDir, 'app'))) {
    errors.push('Loose resources/app directory detected (violates OnlyLoadAppFromAsar)');
  }
  if (!existsSync(path.join(resourcesDir, 'runtime/cli.mjs'))) {
    errors.push('Missing staged runtime kernel: resources/runtime/cli.mjs');
  }

  if (errors.length > 0) {
    throw new Error(`[after-pack] Package structure assertion failed:\n${errors.join('\n')}`);
  }
  console.log('[after-pack] Structure assertions passed');
};
```

假设有人把 `zod` 设为外置依赖，导致 `node_modules` 被带入 asar，构建会在签名前直接中止：

```text
⨯ [after-pack] Package structure assertion failed:
app.asar must not contain node_modules (found 42 entries, e.g. /node_modules/zod/package.json)
```

修正依赖内联后再次执行 `pnpm dist`：

```text
[after-pack] Structure assertions passed
[verify-fuses] OK: all 6 fuses verified on release/mac-arm64/NoteDesk.app/Contents/MacOS/NoteDesk
```

---

## 三、`electron-builder.yml` 生产配置

```yaml
appId: com.example.notedesk
productName: NoteDesk
directories:
  buildResources: build
  output: release

files:
  - out/**/*
  - package.json
  - "!**/*.{ts,tsx,vue,map}"
  - "!node_modules/**"

asar: true
asarUnpack:
  - "**/*.node"
  - "**/*.worker.js"
  - "**/*.{dll,dylib,so}"

electronFuses:
  runAsNode: false
  enableCookieEncryption: true
  enableNodeOptionsEnvironmentVariable: false
  enableNodeCliInspectArguments: false
  enableEmbeddedAsarIntegrityValidation: true
  onlyLoadAppFromAsar: true

afterPack: scripts/after-pack.cjs

extraResources:
  - from: resources/runtime
    to: runtime
  - from: resources/native/${os}-${arch}
    to: native

mac:
  target:
    - target: dmg
      arch: [arm64, x64]
    - target: zip
      arch: [arm64, x64]
  hardenedRuntime: true
  gatekeeperAssess: false
  entitlements: build/entitlements.mac.plist
  entitlementsInherit: build/entitlements.mac.inherit.plist
  notarize: true

win:
  target:
    - target: nsis
      arch: [x64, arm64]
  signtoolOptions:
    certificateSubjectName: "Example Inc."
    signingHashAlgorithms: [sha256]
    rfc3161TimeStampServer: "http://timestamp.digicert.com"

nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true
  perMachine: false

publish:
  provider: generic
  url: https://cdn.example.com/notedesk/stable/
```

### 签名与公证要点

- **macOS**：`build/entitlements.mac.plist` 需为 V8 开启 `com.apple.security.cs.allow-jit` 与 `allow-unsigned-executable-memory`，并为自定义 `.node` 开启 `disable-library-validation`。公证后执行 `xcrun stapler staple release/NoteDesk.dmg` 钉入票据。
- **Windows**：用 EV 硬件令牌或云 HSM 配合 RFC 3161 时间戳签名。NSIS 首次安装走向导，自动更新时由 `electron-updater` 以 `/S` 静默覆盖。

---

## 四、自动更新与运行中任务二次确认

NoteDesk 正在生成 AI 摘要时，下载完更新不能直接强杀重启。`src/main/updater.ts` 先检查在途任务并弹窗确认：

```ts
// src/main/updater.ts
import { app, dialog, type BaseWindow } from 'electron';
import { autoUpdater } from 'electron-updater';

export function setupAutoUpdater(deps: {
  getWindow: () => BaseWindow | null;
  hasActiveTasks: () => boolean;
  beforeInstall: () => Promise<void>;
}): void {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = false;

  autoUpdater.on('update-available', () => void autoUpdater.downloadUpdate());
  autoUpdater.on('update-downloaded', async () => {
    const win = deps.getWindow();
    if (!win) return;
    if (deps.hasActiveTasks()) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['稍后（退出时自动更新）', '停止任务并立即重启'],
        defaultId: 0,
        cancelId: 0,
        message: '仍有正在运行的笔记任务，确认立即重启更新吗？',
      });
      if (response === 0) return;
    }
    await deps.beforeInstall();
    autoUpdater.quitAndInstall(false, true);
  });

  void autoUpdater.checkForUpdates();
}
```

### 默认 `dry-run` 的发布上传脚本

上传到通用 S3 对象存储 + CDN 时，先传二进制与 `blockmap`，最后传 `latest*.yml` 元数据指针，防止客户端拉到半发布状态：

```mjs
#!/usr/bin/env node
// scripts/upload-release.mjs
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const channel = process.env.RELEASE_CHANNEL === 'beta' ? 'beta' : 'stable';
const dryRun = process.env.PUBLISH_RELEASE !== '1';
const dir = path.resolve('release');
const files = readdirSync(dir).filter((f) => /\.(?:dmg|zip|exe|blockmap|yml)$/.test(f));
const ordered = [...files.filter((f) => !f.endsWith('.yml')), ...files.filter((f) => f.endsWith('.yml'))];

for (const f of ordered) console.log(`${dryRun ? '[dry-run]' : '[publish]'} notedesk/${channel}/${f}`);
if (dryRun) process.exit(0);

const s3 = new S3Client({ region: process.env.OSS_REGION ?? 'auto', endpoint: process.env.OSS_ENDPOINT });
for (const f of ordered) {
  await s3.send(new PutObjectCommand({
    Bucket: process.env.OSS_BUCKET,
    Key: `notedesk/${channel}/${f}`,
    Body: readFileSync(path.join(dir, f)),
    CacheControl: f.endsWith('.yml') ? 'no-cache' : 'public, max-age=31536000, immutable',
  }));
}
```

---

## 五、Stable / Beta 同机并存：分清两种开关

| 维度 | 载体 | 职责 |
|---|---|---|
| 产品身份 Flavor | `appId` / `productName` + `APP_FLAVOR` | 决定应用名、图标、`userData` 目录与单实例锁命名空间，实现同机并存 |
| 功能开关 | `__FEATURES__.<name>` | 编译期常量折叠，控制某功能在 Beta 可见、Stable 物理剔除 |

禁止写 `if (process.env.APP_FLAVOR === 'beta') enableFeature()`，运行期字符串无法被折叠，实验代码会残留在正式包里。功能分支一律写 `if (__FEATURES__.myFeature)`。
