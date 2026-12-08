---
title: ASAR 打包与门禁
description: 归档与解包边界、零 node_modules 结构断言与构建配置。
module: engineering
order: 1
badge: 打包
tags: [electron-builder, app.asar, afterPack]
---

「开发正常、打包白屏」大多出在原生模块未解包、依赖闭包误打包或缺失编译入口。打包流水线在签名前后各设一道硬门禁。

![从源码到可信安装包：三端编译、ASAR 归档、签名公证与双门禁](/figures/engineering/build-sign-pipeline.svg)

## 归档与解包边界

`asar` 把海量 JS 小文件合并成只读归档 `app.asar`。Node 的 `fs.readFile` 能透明读取它，但操作系统底层加载器不认识虚拟路径，以下两类资产必须放入 `asarUnpack`：

1. **原生动态库**（`.node` / `.dll` / `.dylib` / `.so`）：`dlopen` / `LoadLibraryW` 需要真实磁盘路径。
2. **按文件路径创建的 `worker_threads` 脚本**（如 `*.worker.js`）：Worker 加载器无法直接执行 asar 内脚本。

同时必须声明 `!node_modules/**`：当 `electron-vite` 已将纯 JS 依赖内联进 `out/` 后，若不排除 `node_modules`，构建器会把整棵传递依赖闭包塞进安装包，体积凭空增加数百 MB。

## 打包结构断言

在签名前检查 asar 内部清单与外部内核资源，缺失或误带依赖立即中止构建：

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

依赖未内联导致 `node_modules` 泄漏时的终端报错：

```text
⨯ [after-pack] Package structure assertion failed:
app.asar must not contain node_modules (found 42 entries, e.g. /node_modules/zod/package.json)
```

修正后通过输出：

```text
[after-pack] Structure assertions passed
```

## 构建器生产配置

```yaml
# electron-builder.yml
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
  url: https://cdn.example.com/desktop/stable/
```
