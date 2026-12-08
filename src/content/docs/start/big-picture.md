---
title: 桌面全景架构：壳、多视图与本地运行时内核
description: 从 NoteDesk 扩展需求出发，看清 Desktop Shell 与 Runtime Kernel 解耦拓扑、三条数据链路，并用 30 行代码跑通 ControlPlane 来源白名单路由。
module: start
order: 2
badge: 架构全景
tags: [系统架构, Desktop Shell, Runtime Kernel, ControlPlane, 进程隔离]
---

NoteDesk 跑通后，需求很快会超出单个窗口：左边是本地高权限工作台，右边要嵌第三方在线文档，后台还要跑 AI 摘要与全文索引。把这些职责混在主进程里，一次底层崩溃就会带走所有窗口。

工业级桌面应用把它拆成两层：**Electron 桌面壳（Desktop Shell）** 管窗口、多信任级视图与系统调用；**本地运行时内核（Runtime Kernel 子进程）** 管重状态任务、Agent 工具循环与 SQLite 持久化。

## 一、全局拓扑与三条数据链路

![桌面壳与本地运行时内核的解耦拓扑与三条数据链路](/figures/start/shell-and-kernel.svg)

依赖方向严格单向向下：`Renderer → Typed Bridge → Preload → Main / ControlPlane → RuntimeSessionCoordinator → Runtime Kernel`。跨端共享的纯类型与 Zod Schema 放在 `src/shared/` 与 `packages/runtime-shared/`，只描述契约，不持有状态。

图中有三条典型链路：

- **链路 A（本地工作台）**：Vue 组件经 `window.desktopApi` 发起调用。`app.*` 由主进程直接处理，如选目录、发通知；`runtime.*` 经代际总闸转发给内核，流式结果沿通知通道推回视图。
- **链路 B（受限远端网页）**：独立 `WebContentsView` 只挂极窄的 `window.hostBridge`，仅开放版本查询与白名单外链，碰不到本地文件与内核。
- **链路 C（外部第二客户端）**：手机或 CLI 经中继接入同一个 `ControlPlane`，请求标记为 `origin: 'remote'`，必须过 `REMOTE_METHOD_ALLOWLIST` 白名单。

---

## 二、30 行跑通：迷你 `ControlPlane` 来源白名单演示

为什么外部客户端不能直接复用本地 UI 的通道？把下面这段保存为 `control-demo.mjs`，用 `node control-demo.mjs` 直接运行：

```js
// control-demo.mjs
const LOCAL_METHODS = {
  'app.getVersion': () => ({ version: '0.1.0' }),
  'app.selectDirectory': () => ({ path: '/Users/you/notes' }),
};

const REMOTE_ALLOWLIST = new Set(['app.getVersion', 'runtime.notes.list']);

async function dispatch(origin, req) {
  if (origin === 'remote' && !REMOTE_ALLOWLIST.has(req.method)) {
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32003, message: `Method "${req.method}" is not allowed for remote clients` },
    };
  }
  if (req.method.startsWith('app.')) {
    const fn = LOCAL_METHODS[req.method];
    if (!fn) return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } };
    return { jsonrpc: '2.0', id: req.id, result: fn(req.params) };
  }
  return { jsonrpc: '2.0', id: req.id, result: { forwardedToKernel: req.method.slice(8) } };
}

console.log(await dispatch('ipc', { jsonrpc: '2.0', id: '1', method: 'app.selectDirectory' }));
console.log(await dispatch('remote', { jsonrpc: '2.0', id: '2', method: 'app.getVersion' }));
console.log(await dispatch('remote', { jsonrpc: '2.0', id: '3', method: 'app.selectDirectory' }));
```

输出：

```text
{ jsonrpc: '2.0', id: '1', result: { path: '/Users/you/notes' } }
{ jsonrpc: '2.0', id: '2', result: { version: '0.1.0' } }
{
  jsonrpc: '2.0',
  id: '3',
  error: { code: -32003, message: 'Method "app.selectDirectory" is not allowed for remote clients' }
}
```

同一个 `app.selectDirectory`，`ipc` 来源正常返回路径，`remote` 来源在碰系统对话框之前就被拦下。权限判断放在统一入口，新增业务方法时就不会漏检。

---

## 三、三条全局架构铁律

1. **渲染层隔离**：Renderer 严禁直接 `import 'electron'`、`import 'node:*'` 或使用裸 `ipcRenderer`。所有能力必须经所属 Typed Bridge 与 Preload 白名单。
2. **生命周期单总闸**：内核启动、停止、切号、登出、修复全部经 `RuntimeSessionCoordinator` 串行处理。切号未确认或旧进程未退出期间，请求一律 fail-closed，抛出 `RuntimeUnavailableError`。
3. **动态能力协商**：TS 类型里写了某个方法，不代表当前运行的内核已注册它。实验特性关闭时路由表不注册该方法，客户端必须先查 `capabilities.get` 并优雅处理 `METHOD_NOT_FOUND`。

---

## 四、主进程加载守卫：守住特权视图入口

Quick Start 的 `src/main/index.ts` 已包含关键加载守卫。这里单独摘出最容易被写错的三行：

```ts
// ❌ 踩坑：正式包读取了外部环境变量，攻击者可用 ELECTRON_RENDERER_URL 劫持特权窗口
if (process.env.ELECTRON_RENDERER_URL) {
  void win.loadURL(process.env.ELECTRON_RENDERER_URL);
}

// ✅ 修复：只有未打包的开发进程才允许加载 Vite Dev Server
if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
  void win.loadURL(process.env.ELECTRON_RENDERER_URL);
} else {
  void win.loadFile(path.join(__dirname, '../renderer/index.html'));
}
```

两个细节值得记牢：

- 业务区分开发与生产统一读 `app.isPackaged`，并在构建期把 `process.env.NODE_ENV` 替换为字符串字面量。
- 随包分发的内核 bundle 与外部二进制从 `process.resourcesPath` 解析；`out/` 内编译产物从 `__dirname` 解析。
