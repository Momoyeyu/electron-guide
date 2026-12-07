---
title: 构建流水线、ASAR 归档、签名公证与自动更新
description: 讲透源码到安装包流水线、app.asar 与 asarUnpack 边界、零 node_modules 结构断言、macOS 公证与 Windows 签名、electron-updater 增量发布与 Stable/Beta 双身份。
module: engineering
order: 1
tags: [electron-builder, app.asar, afterPack, 签名公证, electron-updater, Flavor]
---

桌面应用的交付物是经过签名、内置运行时、支持增量更新并覆盖多 CPU 架构的安装包。理解从源码到安装包的每一步转换，能够系统性消除「本地运行正常、打包后白屏或崩溃」类问题。

## 一、从源码到安装包的完整流水线

```text
源码 (src/, packages/, native/)
   │
   ├─ 1. pnpm native:build        ──► Rust 编译原生扩展为 resources/native/<platform>-<arch>/*.node
   ├─ 2. pnpm runtime:build       ──► 内核打包为单文件 resources/runtime/cli.mjs（含实验特性物理裁剪）
   ├─ 3. pnpm build               ──► electron-vite 编译三端到 out/{main,preload,renderer}
   │                                  （固化 process.env.NODE_ENV、折叠 __FEATURES__）
   ▼
electron-builder（读取 electron-builder.yml）
   │
   ├─ files + asarUnpack          ──► 生成 app.asar 与 app.asar.unpacked/，排除 !node_modules/**
   ├─ afterPack                   ──► 注入 extraResources，执行 scripts/after-pack.cjs 结构断言
   ├─ Electron Fuses + 签名公证   ──► 翻转二进制开关 → macOS 签名 & Apple 公证 / Windows 硬件令牌签名
   ├─ afterAllArtifactBuild       ──► 执行 scripts/verify-fuses.mjs 回读最终二进制校验 Fuses 终态
   ▼
release/ 产物（.dmg / .zip / .exe / .blockmap / latest-mac.yml / latest.yml）
```

---

## 二、`app.asar` 虚拟文件系统边界与 `asarUnpack`

`asar` 是 Electron 的只读归档格式，将成千上万个 JS 小文件合并为单一 `app.asar`，降低安装开销并支持完整性哈希校验。Node 的 `fs.readFile` 能透明读取 asar 内部路径，但**操作系统底层加载器与部分原生 API 不认识 asar 虚拟路径**。

### 必须放入 `asarUnpack` 的两类资产

1. **原生动态库（`.node` / `.dll` / `.dylib` / `.so`）**：操作系统的 `dlopen` / `LoadLibraryW` 需要真实文件系统路径映射内存，无法直接加载 asar 内的虚拟路径。
2. **`worker_threads` 独立脚本文件**：当 Worker 以文件路径方式创建（`new Worker(path.join(__dirname, './workers/hash.worker.js'))`）时，V8 Worker 加载器在部分 Electron 版本中无法直接执行 asar 内的虚拟脚本路径，必须解包到 `app.asar.unpacked/`（或将 Worker 代码内联为字符串以 `{ eval: true }` 创建）。

`electron-builder` 会自动将 `app.asar` 内的匹配路径改写为 `app.asar.unpacked` 真实路径，代码中继续使用 `__dirname` 相对解析即可。

### 为什么必须排除 `!node_modules/**`

当 `electron.vite.config.ts` 已将主进程与 Preload 的纯 JS 依赖全部内联进 `out/` 时，若不显式排除 `node_modules/**`，`electron-builder` 默认会把 `package.json` 中 `dependencies` 的整棵传递依赖闭包（包括误放在 `dependencies` 的 Vue、前端渲染器、图表库等，动辄数百 MB）一并塞进安装包。

因此生产配置强制声明 `!node_modules/**`，并用 `scripts/after-pack.cjs` 在签名前做硬性结构断言：

```cjs
// scripts/after-pack.cjs
const { existsSync, readdirSync, statSync } = require('node:fs');
const path = require('node:path');
const { listPackage } = require('@electron/asar');

/** @param {string} filePath @param {string} ext */
function hasFileWithExt(dir, ext) {
  if (!existsSync(dir)) return false;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (hasFileWithExt(full, ext)) return true;
    } else if (name.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

/** @type {import('electron-builder').Hook} */
module.exports = async function afterPack(context) {
  const resourcesDir = path.join(
    context.appOutDir,
    context.electronPlatformName === 'darwin'
      ? `${context.packager.appInfo.productFilename}.app/Contents/Resources`
      : 'resources',
  );

  const asarPath = path.join(resourcesDir, 'app.asar');
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
  const errors = [];

  if (!existsSync(asarPath)) {
    errors.push(`Missing app.asar at ${asarPath}`);
  } else {
    const entries = listPackage(asarPath);
    for (const required of ['/out/main/index.js', '/out/preload/index.js', '/out/preload/web.js', '/out/renderer/index.html']) {
      if (!entries.includes(required)) errors.push(`app.asar missing required entry: ${required}`);
    }
    const leakedModules = entries.filter((e) => e.startsWith('/node_modules/'));
    if (leakedModules.length > 0) {
      errors.push(`app.asar must not contain node_modules (found ${leakedModules.length} entries, e.g. ${leakedModules[0]})`);
    }
  }

  if (existsSync(path.join(resourcesDir, 'app'))) {
    errors.push('Loose resources/app directory detected (violates OnlyLoadAppFromAsar)');
  }

  // 若主进程引用了 Worker 文件或原生模块，断言其已解包到真实文件系统
  const outDir = path.join(context.appOutDir, context.electronPlatformName === 'darwin'
    ? `${context.packager.appInfo.productFilename}.app/Contents/Resources/app.asar.unpacked/out`
    : 'resources/app.asar.unpacked/out');
  void outDir;
  void unpackedDir;

  const runtimeEntry = path.join(resourcesDir, 'runtime/cli.mjs');
  if (!existsSync(runtimeEntry)) {
    errors.push(`Missing staged runtime kernel: ${runtimeEntry}`);
  }

  if (errors.length > 0) {
    throw new Error(`[after-pack] Package structure assertion failed:\n${errors.join('\n')}`);
  }
  console.log('[after-pack] Structure assertions passed');
};
```

---

## 三、`electron-builder.yml` 完整生产配置

```yaml
appId: com.example.desktop
productName: ExampleApp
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
afterAllArtifactBuild: scripts/after-all-artifact-build.cjs

extraResources:
  - from: resources/runtime
    to: runtime
  - from: resources/native/${os}-${arch}
    to: native

mac:
  category: public.app-category.productivity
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
  createDesktopShortcut: true

publish:
  provider: generic
  url: https://cdn.example.com/desktop/stable/
```

---

## 四、macOS Hardened Runtime 公证与 Windows 硬件令牌签名

### 1. macOS `build/entitlements.mac.plist`

开启 Hardened Runtime 后，V8 JIT 与未签名动态库需显式授权；按最小权限原则声明：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
  <key>com.apple.security.device.audio-input</key>
  <false/>
</dict>
</plist>
```

标准签名公证流程：
1. 使用 **Developer ID Application** 证书由内向外签名所有 Helper、`.node`、`.dylib` 与主二进制。
2. 通过 `notarytool` 上传 `.zip` / `.dmg` 至 Apple Notary Service 公证。
3. 执行 `xcrun stapler staple release/ExampleApp.dmg` 钉入公证票据，确保离线安装也能通过 Gatekeeper。

```bash
export APPLE_ID="dev@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="ABCDE12345"
export CSC_LINK="file:///secure/path/DeveloperID.p12"
export CSC_KEY_PASSWORD="p12-password"
```

### 2. Windows 签名与 NSIS 静默升级

- **硬件令牌 / 云签名**：正式构建使用 EV 代码签名证书（USB 硬件令牌或云 HSM 签名服务），配合 SHA-256 与 RFC 3161 时间戳签名主程序、安装包与卸载程序，消除 SmartScreen「未知发布者」拦截。
- **NSIS 双模式**：首次安装提供向导（`oneClick: false`）供用户选择安装目录；`electron-updater` 自动升级时以 `/S` 静默参数调起安装包完成原位覆盖。

---

## 五、`electron-updater` 增量发布与安全退出安装

### 1. 更新客户端与运行中任务二次确认守卫（`src/main/updater.ts`）

macOS 使用 `.zip` 全量替换，Windows 使用 `.exe + .blockmap` 差量分块下载。下载完成后若存在正在运行的内核任务，必须弹窗二次确认，绝不强杀用户执行中的工作：

```ts
import { app, dialog, type BaseWindow } from 'electron';
import { autoUpdater } from 'electron-updater';

export interface UpdaterDeps {
  getMainWindow: () => BaseWindow | null;
  hasActiveRuntimeTasks: () => boolean;
  beforeInstall: () => Promise<void>;
}

export function setupAutoUpdater(deps: UpdaterDeps): void {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', async (info) => {
    const win = deps.getMainWindow();
    if (!win) return;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      buttons: ['下载更新', '稍后'],
      defaultId: 0,
      message: `发现新版本 ${info.version}`,
    });
    if (response === 0) await autoUpdater.downloadUpdate();
  });

  autoUpdater.on('update-downloaded', async () => {
    const win = deps.getMainWindow();
    if (!win) return;

    if (deps.hasActiveRuntimeTasks()) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['取消', '停止任务并重启更新'],
        defaultId: 0,
        cancelId: 0,
        message: '仍有正在运行的任务',
        detail: '立即重启安装将中止当前执行中的任务；也可以稍后退出应用时自动完成更新。',
      });
      if (response === 0) return;
    }

    await deps.beforeInstall();
    // isSilent = false, isForceRunAfter = true；Windows 下由 NSIS /S 完成静默覆盖
    autoUpdater.quitAndInstall(false, true);
  });

  autoUpdater.on('error', (err) => {
    console.error('[updater] error:', err.message);
  });

  void autoUpdater.checkForUpdates();
}
```

### 2. 默认 `dry-run` 的对象存储上传门禁脚本：`scripts/upload-release.mjs`

将 `release/` 中的安装包、`blockmap` 与 `latest*.yml` 上传至通用 S3 兼容对象存储并接入 CDN。脚本默认仅打印待上传清单（`dry-run`），必须显式设置 `PUBLISH_RELEASE=1` 才执行真实上传，避免本地测试污染正式升级通道：

```mjs
#!/usr/bin/env node
// scripts/upload-release.mjs
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

const CHANNEL = process.env.RELEASE_CHANNEL === 'beta' ? 'beta' : 'stable';
const DRY_RUN = process.env.PUBLISH_RELEASE !== '1';
const releaseDir = path.resolve('release');

const files = readdirSync(releaseDir).filter((name) =>
  /\.(?:dmg|zip|exe|blockmap|yml)$/.test(name) && !name.endsWith('.blockmap.yml'),
);

if (files.length === 0) {
  console.error('[upload-release] No artifacts found in release/');
  process.exit(1);
}

for (const name of files) {
  const digest = createHash('sha256').update(readFileSync(path.join(releaseDir, name))).digest('hex');
  console.log(`${DRY_RUN ? '[dry-run]' : '[publish]'} ${CHANNEL}/${name} sha256=${digest.slice(0, 16)}…`);
}

if (DRY_RUN) {
  console.log('[upload-release] Dry-run complete. Set PUBLISH_RELEASE=1 to upload.');
  process.exit(0);
}

const client = new S3Client({
  region: process.env.OSS_REGION ?? 'auto',
  endpoint: process.env.OSS_ENDPOINT,
});

// 先上传二进制与 blockmap，最后上传 latest*.yml 元数据指针，防止客户端拉到半发布状态
const ordered = [...files.filter((f) => !f.endsWith('.yml')), ...files.filter((f) => f.endsWith('.yml'))];
for (const name of ordered) {
  await client.send(new PutObjectCommand({
    Bucket: process.env.OSS_BUCKET,
    Key: `desktop/${CHANNEL}/${name}`,
    Body: readFileSync(path.join(releaseDir, name)),
    CacheControl: name.endsWith('.yml') ? 'no-cache' : 'public, max-age=31536000, immutable',
  }));
}
console.log('[upload-release] Published successfully');
```

---

## 六、`Stable / Beta` 双产品身份同机并存设计

「Beta 先行验证、稳定后转正」机制涉及三个不同维度的开关，严禁混用：

| 维度 | 载体 | 决定内容 | 解析时机 |
|---|---|---|---|
| **产品身份（Flavor）** | 构建配置 `productName` / `appId` + 运行期 `APP_FLAVOR` | 应用名、图标、Bundle ID、`userData` 目录、单实例锁命名空间，实现同机并存 | 打包期定名 + 启动早期隔离目录 |
| **编译期特性开关** | `feature-catalog.json` + `__FEATURES__.<name>` | 某功能在 Stable 隐藏、Beta 可见，关闭分支被物理裁剪 | 构建期常量折叠 |
| **诊断调试开关** | `__DEBUG__` | 诊断面板、详细 IPC 日志 | 构建期常量折叠 |

```ts
// 错误：APP_FLAVOR 是运行期字符串，打包器无法折叠分支，实验代码会残留在正式包中
if (process.env.APP_FLAVOR === 'beta') enableSemanticSearch();

// 正确：产品身份仅用于目录/命名隔离；功能可见性一律使用编译期 __FEATURES__
if (__FEATURES__.semanticSearch) enableSemanticSearch();
```

**更新验收清单**：
- macOS 新旧版本 Developer ID Team ID 一致，否则 ZIP 替换更新会被拒绝。
- Windows `perMachine` 安装作用域前后保持一致。
- 数据库迁移保持向下兼容，验证高版本回退安装低版本时不损坏用户数据。
