---
title: 构建归档、签名公证与自动更新
description: 讲清 app.asar 与 asarUnpack 机制、依赖裁剪、macOS 签名公证与 Windows 签名、electron-updater 更新链路与编译期 Feature Flag。
module: engineering
order: 1
tags: [electron-builder, asar, 签名公证, electron-updater, Feature Flag]
---

从源码到用户桌面，Electron 应用需要经过**三端编译 → 资源归档 → 签名与公证 → 生成安装包与增量更新清单**的完整流水线。

## 一、`app.asar` 与 `asarUnpack` 机制

### 1. 什么是 `app.asar`

`asar` 是 Electron 专用的只读归档格式。打包器将应用代码与依赖合并为单个 `app.asar` 文件，减少海量小文件带来的安装耗时与防病毒扫描开销。

```text
MyApp.app/Contents/Resources/
├── app.asar                  # out/{main,preload,renderer} + 裁剪后的 node_modules
├── app.asar.unpacked/        # 需要在文件系统中以独立文件存在的资源
│   └── node_modules/native-addon/build/Release/addon.node
└── bin/                      # extraResources 拷贝的外部二进制
```

### 2. 为什么需要 `asarUnpack`

操作系统动态链接器（`dlopen` / `LoadLibrary`）与子进程创建（`spawn`）需要真实的文件系统路径，无法直接执行 `app.asar` 虚拟文件系统内的二进制文件。以下内容必须配置 `asarUnpack`：

- 原生扩展：`**/*.node`
- 动态库：`**/*.{dll,dylib,so}`
- 可执行工具：`**/*.exe`、无扩展名的命令行二进制

---

## 二、`electron-builder.yml` 生产配置模板

```yaml
appId: com.example.desktop
productName: ExampleApp
directories:
  buildResources: build
  output: release

files:
  - out/**/*
  - package.json
  # 排除开发期文件与源码
  - "!**/*.{ts,tsx,vue,map}"
  - "!node_modules/.pnpm/**/{test,tests,__tests__}/**"

asar: true
asarUnpack:
  - "**/*.node"
  - "**/*.{dll,dylib,so}"

afterPack: scripts/after-pack.ts

extraResources:
  - from: resources/bin
    to: bin
    filter: ["**/*"]

mac:
  category: public.app-category.developer-tools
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
      arch: [x64]
  signtoolOptions:
    certificateSubjectName: "Example Inc."
    signingHashAlgorithms: [sha256]
    rfc3161TimeStampServer: "http://timestamp.digicert.com"

nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true

publish:
  provider: generic
  url: https://releases.example.com/desktop/
```

### 排除冗余 `node_modules`

`electron-vite` 通过 `externalizeDepsPlugin()` 保留运行时依赖。构建前建议：

- 业务代码全部通过打包器内联进 `out/`，运行时外部依赖仅保留数据库驱动、原生扩展等必要包。
- 将构建工具、测试框架全部放在 `devDependencies` 中，避免进入安装包。

### Electron Forge 资源打包：momo 的白名单与链接闭包校验

[momo](https://github.com/Momoyeyu/momo) 采用 Electron Forge 将编译后的桌面壳、React 静态产物与冻结的 Python 运行时组装为单一安装包（`app/forge.config.cjs`）：

- **打包白名单**：`packagerConfig.ignore` 使用正则白名单，仅放行编译输出 `.desktop/{main,preload}`、`.desktop/contracts.js`、`frontend/dist`、应用图标与权限引导页，源码、测试脚本与开发缓存均留在安装包外。
- **外部运行时随包交付**：通过 `extraResource` 将 `backend`（PyInstaller 冻结产物）、`models`、`node`、`plugin-host`、`helpers` 拷贝至 `Contents/Resources/`，应用启动时由 `desktop/main/resources.ts` 的 `resourcePaths()` 逐项执行 `existsSync` 完整性检查，缺项立即中止启动并提示重装。
- **符号链接闭包校验**：`afterCopyExtraResources` 钩子调用 `desktop/packaging/resources.cjs` 的 `normalizeResourceLinks()`，把构建机上的绝对符号链接改写为安装目录内的相对链接，并拒绝任何解析后逃逸出安装根目录的链接，确保构建输入删除后包内动态库依然可读；Windows 平台同时将 `vcruntime140.dll` 与 `vcruntime140_1.dll` 复制到主程序同级目录，保证可执行文件在加载 `resources/` 前即具备 CRT 运行库。
- **本机稳定签名身份**：远程 CI 只产出未签名候选包，本机通过 `desktop/packaging/signing.cjs` 绑定钥匙串中唯一的证书指纹签名，并校验旧版本的 `designated requirement` 绑定证书锚点，保证覆盖升级与系统权限授权连续有效。

---

## 三、macOS 签名公证与 Windows 签名

### macOS：Developer ID + Notarization

未签名或未公证的应用在 macOS Gatekeeper 下会被拦截。标准流程：

1. 使用 **Developer ID Application** 证书签名主二进制与所有内嵌 `.dylib` / `.node` / Helper。
2. 开启 **Hardened Runtime**，并在 `entitlements` 中按需声明 JIT（`com.apple.security.cs.allow-jit`）与网络权限。
3. 上传 Apple Notary Service 公证，并将公证票据 Staple 到 `.dmg`。

CI 环境变量配置：

```bash
export APPLE_ID="dev@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="ABCDE12345"
export CSC_LINK="file:///path/to/DeveloperID.p12"
export CSC_KEY_PASSWORD="p12-password"
```

### Windows：Authenticode 代码签名

使用 EV 代码签名证书（USB Token 或云签名服务）配合 SHA-256 与 RFC 3161 时间戳服务器签名 `.exe` 与卸载程序，消除 SmartScreen 未知发布者警告。

---

## 四、`electron-updater` 自动更新

`electron-updater` 读取安装包同目录生成的 `latest-mac.yml` / `latest.yml`，支持 Windows NSIS 静默增量更新与 macOS ZIP 替换更新。

```ts
// src/main/updater.ts
import { app } from 'electron';
import { autoUpdater } from 'electron-updater';

export function setupAutoUpdater(): void {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = false;
  autoUpdater.logger = console;

  autoUpdater.on('update-available', (info) => {
    console.log('Update available:', info.version);
    void autoUpdater.downloadUpdate();
  });

  autoUpdater.on('update-downloaded', () => {
    autoUpdater.quitAndInstall();
  });

  autoUpdater.on('error', (err) => {
    console.error('Updater error:', err.message);
  });

  void autoUpdater.checkForUpdates();
}
```

**更新验收清单**：
- macOS 新旧版本的证书 Team ID 一致，否则替换更新会失败。
- Windows 安装模式（per-user / per-machine）前后保持一致。
- 回滚演练：验证高版本安装后用户数据目录向下兼容。

---

## 五、编译期 Feature Flag

通过 Vite 的 `define` 在编译期替换常量，未启用的分支会被 Tree-shaking 彻底移除：

```ts
// electron.vite.config.ts
export default defineConfig({
  main: {
    define: {
      __FEATURE_CLOUD_SYNC__: JSON.stringify(process.env.FEATURE_CLOUD_SYNC === '1'),
    },
  },
});
```

```ts
// src/shared/env.d.ts
declare const __FEATURE_CLOUD_SYNC__: boolean;
```

```ts
// 业务代码中直接使用，关闭时代码不会进入产物
if (__FEATURE_CLOUD_SYNC__) {
  startCloudSync();
}
```
