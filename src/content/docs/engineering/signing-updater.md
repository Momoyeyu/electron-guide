---
title: 签名公证与自动更新
description: 系统签名公证、更新退出守卫、上传门禁与双渠道身份。
module: engineering
order: 2
badge: 发布更新
tags: [签名公证, electron-updater, Flavor]
---

未签名或未公证的安装包会被 macOS Gatekeeper 与 Windows SmartScreen 拦截；自动更新若在任务执行中强杀重启，会直接破坏用户工作。

## 系统签名与公证

### macOS 强化运行时与公证

`build/entitlements.mac.plist` 按最小权限声明 V8 JIT 与自定义动态库加载：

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
</dict>
</plist>
```

用 Developer ID Application 证书由内向外签名全部 Helper 与 `.node`，上传 Apple Notary Service 公证后钉入票据：

```bash
xcrun stapler staple release/ExampleApp.dmg
```

### Windows 签名与静默升级

使用 EV 硬件令牌或云 HSM 配合 RFC 3161 时间戳签名。NSIS 首次安装走向导（`oneClick: false`），`electron-updater` 自动升级时以 `/S` 静默覆盖。

## 自动更新退出守卫

下载完成时若存在正在运行的内核任务，必须弹窗二次确认：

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
        message: '仍有正在运行的任务，确认立即重启更新吗？',
      });
      if (response === 0) return;
    }
    await deps.beforeInstall();
    autoUpdater.quitAndInstall(false, true);
  });

  void autoUpdater.checkForUpdates();
}
```

macOS 新旧版本证书 Team ID 必须一致，Windows `perMachine` 安装作用域前后保持一致，数据库迁移需保持向下兼容以支持回滚。

## 发布上传门禁

上传到通用 S3 对象存储加 CDN。默认 `dry-run` 仅打印清单，先传二进制与 `blockmap`，最后传 `latest*.yml` 指针：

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

for (const f of ordered) console.log(`${dryRun ? '[dry-run]' : '[publish]'} desktop/${channel}/${f}`);
if (dryRun) process.exit(0);

const s3 = new S3Client({ region: process.env.OSS_REGION ?? 'auto', endpoint: process.env.OSS_ENDPOINT });
for (const f of ordered) {
  await s3.send(new PutObjectCommand({
    Bucket: process.env.OSS_BUCKET,
    Key: `desktop/${channel}/${f}`,
    Body: readFileSync(path.join(dir, f)),
    CacheControl: f.endsWith('.yml') ? 'no-cache' : 'public, max-age=31536000, immutable',
  }));
}
```

输出：

```text
[dry-run] desktop/stable/ExampleApp-1.0.0-arm64.dmg
[dry-run] desktop/stable/ExampleApp-1.0.0-arm64.zip
[dry-run] desktop/stable/latest-mac.yml
```

## 双渠道身份隔离

Stable 与 Beta 同机并存依赖两个不同维度的开关，严禁混用：

| 维度 | 载体 | 职责 |
|---|---|---|
| 产品身份 Flavor | `appId` / `productName` + `APP_FLAVOR` | 决定应用名、图标、`userData` 目录与单实例锁命名空间 |
| 功能开关 | `__FEATURES__.<name>` | 编译期常量折叠，控制功能在 Beta 可见、Stable 物理剔除 |

禁止写 `if (process.env.APP_FLAVOR === 'beta') enableFeature()`，运行期字符串无法被折叠，实验代码会残留进正式包。
