# Electron Guide

面向生产环境的工业级 Electron 桌面应用实战教程。全站自包含提供可直接复制运行的 TypeScript、Vue 3、Rust、YAML 与 MJS 工程模板，系统讲解从语言机制、三进程隔离、类型安全 IPC，到本地运行时内核、统一控制面协议、二进制加固与跨平台交付的完整工程闭环。

**在线阅读**：<https://momoyeyu.github.io/electron-guide/>
**仓库地址**：<https://github.com/Momoyeyu/electron-guide>

## 知识模块（6 大模块 · 21 篇实战文档 · 18 张双主题 SVG 图解）

| 模块 | 篇数 | 核心内容 |
|---|---|---|
| **快速开始与工程起步** | 4 | 5 步跑起最小桌面应用 NoteDesk、桌面壳与运行时内核全景拓扑、标准目录结构与 electron-vite 三端工作流、AI 编码守则 |
| **JS/TS 核心速成** | 4 | 值模型与 ESM 模块、结构化类型与可辨识联合穷尽检查、泛型与条件类型契约推导、单线程事件循环、级联取消与 Zod 边界校验 |
| **Electron 架构与实战** | 5 | Flavor 隔离与特权协议、`BaseWindow + WebContentsView` 多视图与空闲回收、四段式模块与声明式 IPC 契约引擎、Vue 3 分层状态与流式竞态调和、Fuses 加固与敏感信息保护、多进程抓包与疑难故障排查 |
| **本地运行时与控制面** | 3 | 壳与内核四层解耦、统一 `ControlPlane` 与双传输 JSON-RPC（`fd-rpc` / 回环 WebSocket）、代际串行 `RuntimeSessionCoordinator`、三级会话身份与流式 Turn 链路、SQLite WAL 幂等迁移、有界内存流式读取与特性物理裁剪 |
| **桌面端工程化交付** | 3 | `app.asar` 归档与结构断言、签名公证与 `electron-updater` 增量更新、Rust `napi-rs` 原生扩展、跨平台进程树回收与 `MAX_PATH` 治理、三层验证体系与 Playwright 原生包验收 |
| **拿来即用速查手册** | 2 | 高频命令与安全配置速查、常见报错定位对照表、核心术语表与全站可复用代码模板索引 |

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
- **子路径适配**：所有站内导航均通过 `withBase()` 在构建期直连解析，兼容根路径与 GitHub Pages 子路径部署。
- **自动部署**：推送至 `main` 分支或在 Actions 中手动触发 `Deploy to GitHub Pages` 工作流（`.github/workflows/deploy-pages.yml`），自动构建并发布至 GitHub Pages。
