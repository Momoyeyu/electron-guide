---
title: 现代工程目录拓扑与 electron-vite 工作流
description: 标准化的 Electron 工程目录划分、单向依赖规则，以及 electron-vite 三端构建与 HMR 开发工作流。
module: start
order: 2
tags: [electron-vite, 目录结构, 依赖边界, HMR]
---

生产级 Electron 工程采用 **`src/{main,preload,renderer,shared}`** 四区结构，配合 `electron-vite` 统一完成三套环境的编译与热更新。

## 一、标准目录拓扑

```text
electron-app/
├── electron.vite.config.ts      # 三端构建配置（main / preload / renderer）
├── electron-builder.yml         # 安装包、签名、Fuses 与更新配置
├── package.json                 # "main": "./out/main/index.js"
├── tsconfig.json                # 基础 TS 配置与路径别名
├── resources/                   # 图标、原生二进制、静态资源（打包时拷贝）
├── build/                       # 安装包图标（icon.icns / icon.ico）
├── src/
│   ├── shared/                  # 三端共享：IPC 契约、Zod Schema、纯工具函数
│   │   ├── ipc-contract.ts
│   │   └── types.ts
│   ├── main/                    # 主进程：窗口管理、系统 API、文件与网络服务
│   │   ├── index.ts             # 入口：app 生命周期与窗口创建
│   │   ├── windows.ts           # BaseWindow / WebContentsView 管理
│   │   ├── ipc-handlers.ts      # ipcMain.handle / on 注册与来源校验
│   │   └── services/            # 业务服务（数据库、网络、任务队列）
│   ├── preload/                 # 预加载脚本：contextBridge 白名单桥接
│   │   ├── index.ts
│   │   └── index.d.ts           # window.api 全局类型声明
│   └── renderer/                # 渲染进程：纯 Web 前端工程
│       ├── index.html           # 渲染层 HTML 入口
│       └── src/
│           ├── main.ts          # Vue 应用挂载入口
│           ├── App.vue
│           ├── components/
│           └── composables/
├── tests/
│   ├── unit/                    # Vitest 纯逻辑单测
│   └── e2e/                     # Playwright Electron 端到端测试
└── out/                         # 构建产物：out/{main,preload,renderer}
```

## 二、严格单向依赖规则

编译边界决定了代码能访问哪些全局对象。依赖方向保持单向，防止运行时出现 `require is not defined` 或 `window is not defined`：

```text
main/ ─────┐
preload/ ──┼──► shared/（纯类型、纯函数、Schema，禁止引入 electron 或 DOM）
renderer/ ─┘

renderer/ ──► preload/（仅通过编译时类型 import type，运行时仅访问 window.api）
main/       ──✕ renderer/（禁止直接 import）
```

| 目录 | 可用宿主 API | 禁止引入 |
|---|---|---|
| `shared/` | ECMAScript 标准库 | `electron`、`node:*`、`window`、`document` |
| `main/` | `electron`、`node:fs`、`node:net`、`worker_threads` | `window`、`document`、Vue 组件 |
| `preload/` | `contextBridge`、`ipcRenderer`、受限 Node API（取决于 sandbox 配置） | 任意文件系统直接操作 |
| `renderer/` | `window`、`document`、Vue、浏览器 `fetch` | `node:fs`、`ipcRenderer`、`electron` |

---

## 三、electron-vite 配置模板

`electron-vite` 读取同一份配置对象，分别按 Node CJS（主进程/预加载）与 Web ESM（渲染层）目标打包：

```ts
// electron.vite.config.ts
import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve('src/shared') },
    },
    build: {
      rollupOptions: {
        input: { index: resolve('src/main/index.ts') },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve('src/shared') },
    },
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@renderer': resolve('src/renderer/src'),
      },
    },
    plugins: [vue()],
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html') },
      },
    },
  },
});
```

> **`externalizeDepsPlugin()` 的作用**：将 `dependencies` 中的包保留为运行时 `require()`，打进 `node_modules` 交给安装器处理，避免把原生模块或 CommonJS 包强行打包成 ESM 导致加载失败。

---

## 四、开发工作流与更新粒度

执行 `pnpm dev` 启动 `electron-vite dev` 后，三端的修改触发不同级别的更新：

| 修改区域 | 触发的行为 | 对调试状态的影响 |
|---|---|---|
| `src/renderer/**` | Vite HMR 局部热替换 | 保留当前组件状态与打开的面板 |
| `src/preload/**` | 重新加载渲染层页面（Reload） | 组件状态重置，需重新触发交互 |
| `src/main/**` | 重启 Electron 主进程 | 所有窗口重建，主进程内存状态清空 |
| `electron.vite.config.ts` | 重启构建进程与 Electron | 全部状态重置 |

### 最小脚本集合

```json
{
  "name": "electron-app",
  "version": "1.0.0",
  "main": "./out/main/index.js",
  "scripts": {
    "dev": "electron-vite dev",
    "typecheck": "tsc --noEmit",
    "build": "electron-vite build",
    "start": "electron-vite preview",
    "dist": "electron-vite build && electron-builder",
    "test:unit": "vitest run",
    "test:e2e": "playwright test"
  }
}
```

- **`pnpm dev`**：启动开发服务器与 Electron 窗口，支持 HMR。
- **`pnpm build`**：编译三端代码到 `out/`，用于交付前的生产代码验证。
- **`pnpm start`**：以生产模式加载 `out/` 运行 Electron，提前暴露路径解析（`app.isPackaged`）问题。
- **`pnpm dist`**：调用 `electron-builder` 生成可分发的 `.dmg` / `.exe` 安装包。
