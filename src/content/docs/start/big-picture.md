---
title: 全景架构
description: 看清桌面壳与运行时内核解耦拓扑及统一控制面路由。
module: start
order: 2
badge: 架构
tags: [Desktop Shell, Runtime Kernel, ControlPlane]
---

窗口管理、原生系统集成与重状态任务放在同一进程会互相拖累。工业级桌面应用拆成 **Electron 桌面壳** 与 **Runtime Kernel 子进程**：前者管窗口、视图与系统调用，后者管会话状态、工具循环与 SQLite 持久化。

## 壳与内核拓扑

![桌面壳与本地运行时内核的解耦拓扑与三条数据链路](/figures/start/shell-and-kernel.svg)

依赖方向严格单向向下：`Renderer → Typed Bridge → Preload → Main / ControlPlane → RuntimeSessionCoordinator → Runtime Kernel`。

图中有三条链路：

- **本地工作台**：经 `window.desktopApi` 调用。`app.*` 由主进程处理，`runtime.*` 经代际总闸转发内核。
- **受限远端网页**：独立视图只挂极窄 `window.hostBridge`，碰不到本地文件与内核。
- **外部第二客户端**：手机或 CLI 标记为 `origin: 'remote'`，必须过 `REMOTE_METHOD_ALLOWLIST` 白名单。

## 控制面路由演示

外部客户端不能直接复用本地 UI 的全部权限。保存为 `control-demo.mjs` 运行：

```js
const LOCAL = {
  'app.getVersion': () => ({ version: '0.1.0' }),
  'app.selectDirectory': () => ({ path: '/Users/you/workspace' }),
};
const REMOTE_ALLOWLIST = new Set(['app.getVersion', 'runtime.tasks.list']);

async function dispatch(origin, req) {
  if (origin === 'remote' && !REMOTE_ALLOWLIST.has(req.method)) {
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32003, message: `Method "${req.method}" is not allowed for remote clients` },
    };
  }
  if (req.method.startsWith('app.')) {
    const fn = LOCAL[req.method];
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
{ jsonrpc: '2.0', id: '1', result: { path: '/Users/you/workspace' } }
{ jsonrpc: '2.0', id: '2', result: { version: '0.1.0' } }
{
  jsonrpc: '2.0',
  id: '3',
  error: { code: -32003, message: 'Method "app.selectDirectory" is not allowed for remote clients' }
}
```

同一个 `app.selectDirectory`，`ipc` 放行，`remote` 在碰系统对话框之前就被拦截。

## 全局架构铁律

1. **渲染层隔离**：Renderer 禁止直接 `import 'electron'`、`import 'node:*'` 或使用裸 `ipcRenderer`，统一走 Typed Bridge。
2. **生命周期单总闸**：内核启动、切号、登出、修复全部经 `RuntimeSessionCoordinator` 串行执行。身份未确认期间请求一律 fail-closed。
3. **动态能力协商**：TS 类型存在不代表内核已注册该方法。客户端先查 `capabilities.get`，优雅处理 `METHOD_NOT_FOUND`。

## 特权视图加载守卫

开发服务器地址必须放在 `!app.isPackaged` 守卫之内：

```ts
// ❌ 正式包可能被外部 ELECTRON_RENDERER_URL 劫持到恶意站点
if (process.env.ELECTRON_RENDERER_URL) {
  void win.loadURL(process.env.ELECTRON_RENDERER_URL);
}

// ✅ 仅未打包开发进程允许加载 Vite Dev Server
if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
  void win.loadURL(process.env.ELECTRON_RENDERER_URL);
} else {
  void win.loadFile(path.join(__dirname, '../renderer/index.html'));
}
```

环境分支统一读 `app.isPackaged`；随包分发的二进制与内核 bundle 从 `process.resourcesPath` 解析。
