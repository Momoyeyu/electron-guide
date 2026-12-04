# Electron Guide

面向生产环境的 Electron 桌面应用工程实战知识库，系统梳理 JavaScript / TypeScript 核心机制、Main / Preload / Renderer 三进程隔离、类型安全 IPC、二进制安全加固与跨平台安装包交付，并结合开源桌面项目 [momo](https://github.com/Momoyeyu/momo) 解析真实工程设计。

**在线阅读**：<https://momoyeyu.github.io/electron-guide/>

## 知识模块

| 模块 | 核心内容 |
|---|---|
| **全景与工程起步** | 分层学习路径、AI 编码协作与 Code Review 守则、标准目录拓扑与 electron-vite 开发工作流 |
| **JS/TS 核心速成** | Node 与 Chromium 宿主差异、ESM 模块、结构化类型与可辨识联合、泛型契约、事件循环与 Zod 边界校验 |
| **Electron 架构与实战** | 三进程隔离与多视图组合、四段式类型安全 IPC、Vue 3 状态流与竞态守卫、Fuses 安全基线与多进程调试 |
| **桌面端工程化交付** | app.asar 与 Electron Forge / electron-builder 打包、签名公证与自动更新、Sidecar 子进程回收、Vitest 与 Playwright 原生包测试 |
| **拿来即用速查手册** | 高频命令、最小安全配置集合、常见报错定位表、核心术语与开源参考仓库索引 |

## 本地开发

环境要求：Node.js 22+、pnpm 10+。

```bash
# 安装依赖
pnpm install

# 启动本地开发服务器（http://127.0.0.1:4322）
pnpm dev

# 构建生产站点到 dist/
pnpm build

# 预览构建产物
pnpm preview

# 以 GitHub Pages 子路径模式构建
SITE_URL=https://momoyeyu.github.io BASE_PATH=/electron-guide pnpm build
```

## 技术栈与部署

- **站点框架**：Astro 5 + MDX + Tailwind CSS 4 + TypeScript
- **自动部署**：推送至 `main` 分支或在 Actions 中手动触发 `Deploy to GitHub Pages` 工作流（`.github/workflows/deploy-pages.yml`），自动构建并发布至 GitHub Pages。
