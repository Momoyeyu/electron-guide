---
title: 核心术语表与官方文档导航
description: Electron、TypeScript 与桌面工程化核心术语速览，以及权威官方文档索引。
module: cheatsheet
order: 2
tags: [术语表, 官方文档, 参考导航]
---

## 一、核心术语表

| 术语 | 定义 |
|---|---|
| **Main Process** | Electron 应用的主进程，运行 Node.js 环境，负责窗口管理、系统调用与全局生命周期 |
| **Renderer Process** | 基于 Chromium 的渲染进程，负责页面排版与 UI 交互，运行在独立地址空间与沙箱中 |
| **Preload Script** | 在页面加载前执行的脚本，通过 `contextBridge` 向渲染层暴露受限的系统能力 |
| **WebContents** | Electron 中代表一个网页实例的对象，负责加载页面、发送 IPC 消息与控制 DevTools |
| **BaseWindow / WebContentsView** | 原生窗口容器与可组合网页视图，用于在同一窗口内构建多进程分栏布局 |
| **IPC (Inter-Process Communication)** | 进程间通信机制，Electron 中通过 `ipcMain` 与 `ipcRenderer` 基于序列化消息实现 |
| **Context Isolation** | 上下文隔离，确保 Preload 脚本与网页运行在不同的 JavaScript 全局环境中 |
| **Structured Clone** | HTML 标准的序列化算法，用于跨进程拷贝复杂数据结构（支持 Map/Set/ArrayBuffer，排除函数与原型） |
| **Sandbox** | Chromium 操作系统级沙箱，限制渲染进程直接调用系统调用 |
| **Fuses** | Electron 二进制熔断开关，在打包期永久禁用高风险运行时特性（如 `RunAsNode`） |
| **ASAR** | Electron 只读归档格式，将应用源码与依赖打包为单一文件 |
| **Hardened Runtime & Notarization** | macOS 强化运行时与应用公证机制，用于通过 Gatekeeper 安全校验 |
| **Job Object** | Windows 内核对象，用于将子进程树绑定到父进程生命周期，实现自动回收 |
| **N-API (Node-API)** | Node.js 稳定的原生扩展 ABI，使 `.node` 动态库跨 Node/Electron 版本兼容 |
| **Discriminated Union** | 可辨识联合，通过公共字面量字段区分联合类型的不同分支，配合 `never` 实现穷尽检查 |
| **AbortController** | 标准异步取消控制器，通过 `AbortSignal` 协作中断网络请求与流式读取 |

---

## 二、官方文档导航

### Electron 核心
- [Electron 官方文档](https://www.electronjs.org/docs/latest/)：API 总览与版本发布说明
- [进程模型 (Process Model)](https://www.electronjs.org/docs/latest/tutorial/process-model)：Main 与 Renderer 架构详解
- [上下文隔离 (Context Isolation)](https://www.electronjs.org/docs/latest/tutorial/context-isolation)：Preload 与 `contextBridge` 规范
- [安全清单 (Security Checklist)](https://www.electronjs.org/docs/latest/tutorial/security)：官方安全基线
- [WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)：多视图组合 API

### 工具链与语言
- [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/intro.html)：类型系统权威参考
- [MDN Web Docs - JavaScript](https://developer.mozilla.org/zh-CN/docs/Web/JavaScript)：ECMAScript 语法、事件循环与 Web API
- [electron-vite 文档](https://electron-vite.org/)：三端构建配置与插件指南
- [Vue 3 官方文档](https://cn.vuejs.org/guide/introduction.html)：组合式 API 与 `<script setup>`
- [Zod 文档](https://zod.dev/)：运行时 Schema 校验

### 工程化与测试
- [electron-builder](https://www.electron.build/)：打包、签名与发布配置
- [electron-updater](https://www.electron.build/auto-update)：自动更新机制
- [@electron/fuses](https://www.electronjs.org/docs/latest/tutorial/fuses)：二进制安全加固
- [napi-rs](https://napi.rs/)：Rust 编写 Node/Electron 原生扩展
- [Playwright Electron](https://playwright.dev/docs/api/class-electron)：Electron 端到端自动化测试

---

## 三、开源参考仓库

### [Momoyeyu/momo](https://github.com/Momoyeyu/momo)（MIT License）

开源 AI 陪伴桌面应用，技术栈为 Electron + TypeScript + React + Python/FastAPI（PyInstaller 冻结为本地 Sidecar），使用 Electron Forge、`@electron/fuses` 与 Playwright CDP 完成打包加固与原生验收。仓库中与本教程直接对应的工程文件：

| 文件路径 | 工程实践 |
|---|---|
| `app/desktop/main/index.ts` | 开发/测试/正式数据目录隔离、单实例窗口恢复、`before-quit` 异步拦截退出回收后端 |
| `app/desktop/contracts.ts` · `app/desktop/preload/index.ts` | 共享 `DesktopBridge` 类型契约、`Object.freeze` 窄接口桥接、订阅清理句柄 |
| `app/desktop/main/security.ts` · `app/desktop/main/protocol.ts` | 自定义 `momo://` 安全协议、主框架与发送方 ID 绑定校验、动态回环源 CSP 注入 |
| `app/desktop/main/backend.ts` | Sidecar 环境变量净化、随机端口 + Nonce 就绪握手、POSIX 进程组与 Windows PID 树精确回收 |
| `app/forge.config.cjs` · `app/desktop/packaging/resources.cjs` | Electron Forge 白名单打包、FusesPlugin 二进制加固、外部资源符号链接闭包校验 |
| `app/desktop/test/backend.test.ts` | 伪造 Nonce、启动超时、挂起强杀、意外退出熔断等子进程边界单测 |
| `app/desktop/test/native-smoke.mjs` | 针对真实 `.app` 可执行文件的 Playwright CDP 烟雾测试、单实例与退出回收断言 |
