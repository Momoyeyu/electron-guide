# Electron Guide

面向生产环境的工业级 Electron 桌面应用实战教程。从最小 Demo 与生命周期起步，全站自包含提供可直接复制运行的 TypeScript、Vue 3、Rust、YAML 与 MJS 工程模板，逐篇拆解三进程隔离、类型安全 IPC、流式 UI、本地运行时内核、二进制加固与跨平台交付的完整工程闭环。

**在线阅读**：<https://momoyeyu.github.io/electron-guide/>
**仓库地址**：<https://github.com/Momoyeyu/electron-guide>

## 知识模块（6 大模块 · 30 篇单主题实战文档 · 18 张双主题 SVG 图解）

| 模块 | 篇数 | 单主题文档 |
|---|---|---|
| **快速起步** | 4 | 快速开始 · 全景架构 · 目录与构建 · AI 编码协作 |
| **JS 与 TypeScript** | 4 | JS 运行机制 · 类型与收窄 · 泛型与契约推导 · 异步与边界校验 |
| **Electron 核心** | 8 | 三进程与生命周期 · 多视图与特权协议 · IPC 通信与桥接 · 声明式 IPC 契约 · Vue 3 与状态分层 · 竞态调和与流式 UI · 安全基线与 Fuses · 调试与故障排查 |
| **运行时内核** | 6 | 内核分层与控制面 · 双传输 JSON-RPC · 生命周期串行总闸 · 能力协商与执行链路 · 持久化与流式分页 · 特性物理裁剪 |
| **工程化交付** | 6 | ASAR 打包与门禁 · 签名公证与自动更新 · Monorepo 与原生扩展 · 跨平台与进程回收 · 静态门禁与单测 · Playwright 端到端测试 |
| **速查手册** | 2 | 命令与报错速查 · 术语与模板索引 |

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
- **构建期图解内联**：`src/plugins/rehype-inline-svg.mjs` 自动将 `/figures/*.svg` 转为响应式双主题 `<figure>`。
- **子路径适配**：所有站内导航均通过 `withBase()` 在构建期直连解析，兼容根路径与 GitHub Pages 子路径部署。
- **自动部署**：推送至 `main` 分支或在 Actions 中手动触发 `Deploy to GitHub Pages` 工作流（`.github/workflows/deploy-pages.yml`），自动构建并发布至 GitHub Pages。
