---
title: 目录与构建
description: 建立单向依赖的标准目录拓扑与多入口 electron-vite 构建。
module: start
order: 3
badge: 工程骨架
tags: [electron-vite, 目录拓扑, 多入口]
---

工程按运行环境和进程边界划分目录。单包起步只建 `src/{shared,main,preload,renderer}`，规模扩大再启用 `packages/*` 与 `native/`。全站代码模板均对齐这套拓扑。

## 三端编译与热更新

![electron-vite 三端独立编译目标、共享契约与热更新粒度](/figures/start/vite-three-targets.svg)

| 修改目录 | 触发行为 | 运行现场 |
|---|---|---|
| `src/renderer/**` | Vite HMR 局部替换 | 保留组件状态 |
| `src/preload/**` | 重编并 Reload 视图 | 渲染层状态重置 |
| `src/main/**` | 重启 Electron 主进程 | 窗口重建，内存态清空 |
| 构建配置与特性目录 | 重启构建进程 | 编译期常量重新求值 |

| 目录 | 可用宿主 API | 禁止引入 |
|---|---|---|
| `src/shared/` | ECMAScript 标准库、`zod` | `electron`、`node:*`、`vue`、DOM |
| `src/main/` | `electron`、`node:*`、`worker_threads` | DOM、`.vue`、`src/renderer` |
| `src/preload/` | `contextBridge`、`ipcRenderer` | 业务状态、任意文件读写 |
| `src/renderer/` | DOM、Vue 3、`fetch` | `electron`、`node:*`、裸 `ipcRenderer` |
| `packages/runtime-kernel/` | `node:*` 含 `node:sqlite` | `electron`、Core 反向依赖 Control |

## 标准目录拓扑

```text
desktop-app/
├── electron.vite.config.ts          # 三端构建与编译期常量固化
├── electron-builder.yml             # asar 归档、Fuses、签名与更新
├── feature-catalog.json             # 实验特性目录与到期版本
├── pnpm-workspace.yaml              # Monorepo 子包声明
├── package.json                     # "main": "./out/main/index.js"
├── tsconfig.node.json               # main + preload + shared + packages
├── tsconfig.web.json                # renderer（vue-tsc）
├── tsconfig.e2e.json                # tests/e2e
├── build/                           # entitlements.mac.plist 等签名配置
├── resources/                       # 内核 bundle 与原生二进制
├── src/
│   ├── shared/                      # ipc-contract.ts · sensitive-files.ts · cancellation.ts
│   ├── main/
│   │   ├── index.ts                 # Flavor 隔离 · 单实例锁 · 退出排空
│   │   ├── protocol.ts              # app://bundle/ 特权协议
│   │   ├── security.ts              # webPreferences 基线与导航守卫
│   │   ├── updater.ts
│   │   ├── ipc/                     # assert-sender.ts · workspace-ipc.ts
│   │   ├── window/                  # content-surface-controller.ts · surface-reap-policy.ts
│   │   ├── control-plane/           # control-plane.ts · remote-policy.ts · local-methods.ts
│   │   ├── runtime/                 # session-coordinator.ts · runner-lock.ts · process-supervisor.ts
│   │   ╰── services/                # logger.ts · telemetry.ts
│   ├── preload/                     # index.ts · panel.ts · web.ts · index.d.ts
│   ╰── renderer/
│       ├── index.html · panel.html
│       ╰── src/                     # pages · features/{api,model,ui} · bridges · composables · i18n
├── packages/
│   ├── ui/                          # @app/ui 设计系统
│   ├── runtime-shared/src/          # protocol.ts · fd-rpc.ts · ws-server.ts · client.ts
│   ╰── runtime-kernel/src/          # server/control · core · engine-adapter · runner
├── native/crates/host-kit/          # Rust napi-rs
├── scripts/                         # after-pack.cjs · verify-fuses.mjs · check-architecture.mjs 等
╰── tests/                           # unit/ · e2e/harness.ts
```

## 构建配置模板

核心配置解决三件事：固化 `process.env.NODE_ENV` 字面量、多视图多入口、纯 JS 依赖内联以支持零 `node_modules` 分发。

```ts
// electron.vite.config.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'electron-vite';

const catalog = JSON.parse(readFileSync(resolve('feature-catalog.json'), 'utf8'));

function resolveFeatures(channel: 'stable' | 'beta'): Record<string, boolean> {
  const parent = catalog.experimental[channel];
  return Object.fromEntries(
    Object.entries(catalog.features).map(([name, f]: [string, any]) => [
      name,
      f[channel] && (f.requiresExperimental ? parent : true),
    ]),
  );
}

export default defineConfig(({ mode }) => {
  const isProd = mode === 'production';
  const channel = process.env.BUILD_CHANNEL === 'stable' ? 'stable' : 'beta';

  const sharedDefine = {
    'process.env.NODE_ENV': JSON.stringify(isProd ? 'production' : 'development'),
    __DEBUG__: JSON.stringify(!isProd),
    __FEATURES__: JSON.stringify(resolveFeatures(channel)),
  };
  const sharedAlias = {
    '@shared': resolve('src/shared'),
    '@runtime-shared': resolve('packages/runtime-shared/src'),
  };

  return {
    main: {
      define: sharedDefine,
      resolve: { alias: sharedAlias },
      build: {
        outDir: 'out/main',
        minify: isProd ? 'esbuild' : false,
        rollupOptions: { input: { index: resolve('src/main/index.ts') }, external: ['electron'] },
      },
    },
    preload: {
      define: sharedDefine,
      resolve: { alias: sharedAlias },
      build: {
        outDir: 'out/preload',
        rollupOptions: {
          input: {
            index: resolve('src/preload/index.ts'),
            panel: resolve('src/preload/panel.ts'),
            web: resolve('src/preload/web.ts'),
          },
          external: ['electron'],
          output: { format: 'cjs', entryFileNames: '[name].js' },
        },
      },
    },
    renderer: {
      root: 'src/renderer',
      define: sharedDefine,
      resolve: { alias: { ...sharedAlias, '@renderer': resolve('src/renderer/src') } },
      plugins: [vue()],
      build: {
        outDir: 'out/renderer',
        emptyOutDir: true,
        rollupOptions: {
          input: { index: resolve('src/renderer/index.html'), panel: resolve('src/renderer/panel.html') },
        },
      },
    },
  };
});
```

保留运行时 `process.env.NODE_ENV` 判断会让外部通过 `NODE_ENV=development ELECTRON_RENDERER_URL=...` 劫持正式包特权视图，编译期替换为字面量可彻底堵死该入口。

## 产物验证

```json
{
  "main": "./out/main/index.js",
  "scripts": {
    "dev": "electron-vite dev",
    "build": "electron-vite build",
    "start": "electron-vite preview",
    "typecheck:node": "tsc --noEmit -p tsconfig.node.json",
    "typecheck:web": "vue-tsc --noEmit -p tsconfig.web.json",
    "typecheck:e2e": "tsc --noEmit -p tsconfig.e2e.json",
    "typecheck": "pnpm typecheck:node && pnpm typecheck:web && pnpm typecheck:e2e",
    "dist": "pnpm build && electron-builder"
  }
}
```

执行构建并列出产物：

```bash
pnpm build && find out -maxdepth 2 -type f | sort
```

输出：

```text
out/main/index.js
out/preload/index.js
out/preload/panel.js
out/preload/web.js
out/renderer/index.html
out/renderer/panel.html
```
