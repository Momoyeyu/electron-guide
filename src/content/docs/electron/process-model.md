---
title: 三进程隔离、多视图窗口与生命周期管理
description: 落地 Flavor 身份与 userData 隔离、单实例 Deep Link 唤醒、重入安全退出排空、app://bundle/ 特权协议，以及 BaseWindow + WebContentsView 多视图与空闲回收体系。
module: electron
order: 1
badge: 核心架构
tags: [进程隔离, Flavor, Deep Link, 特权协议, WebContentsView, 内存回收]
---

Electron 沿用 Chromium 的多进程安全模型：主进程持有系统级控制权，每个网页视图运行在独立地址空间的渲染进程中，预加载脚本在隔离上下文里建立受控能力桥接。

## 一、三进程隔离边界

| 角色 | 数量 | 运行环境 | 职责与崩溃影响 |
|---|---|---|---|
| **Main（主进程）** | 全局唯一 | Node.js + Electron 主进程 API | 管理生命周期、窗口、控制面与内核子进程；崩溃即应用退出 |
| **Preload（预加载）** | 每个 `WebContents` 主框架一份 | `contextIsolation` 隔离上下文（受限 `ipcRenderer`） | 页面加载前注入白名单桥接；异常仅影响对应视图桥接 |
| **Renderer（渲染进程）** | 每个 `WebContents` 独立进程 | Chromium 渲染环境 + OS 沙箱 | 排版与交互；单视图崩溃由主进程捕获 `render-process-gone` 并按策略恢复 |

开启 `contextIsolation: true` 后，Preload 与网页拥有各自独立的 JS 全局对象与原型链。网页中的脚本无法读取或篡改 Preload 持有的 `ipcRenderer` 引用，双方仅通过 `contextBridge.exposeInMainWorld` 暴露的冻结代理函数通信。

---

## 二、应用身份隔离、单实例锁与退出排空

### 1. Flavor 身份与 `userData` 目录隔离

Stable、Beta 与开发实例需要在同一台机器上并存，且自动化测试必须使用临时目录。`userData` 决定了 Chromium Cookie、IndexedDB、LocalStorage、缓存以及业务 SQLite 的落盘根路径，必须在 `app.whenReady()` 之前落定。

```ts
// src/main/flavor.ts
import path from 'node:path';
import { app } from 'electron';

export const APP_FLAVORS = ['stable', 'beta', 'dev'] as const;
export type AppFlavor = (typeof APP_FLAVORS)[number];

export interface AppIdentity {
  flavor: AppFlavor;
  productName: string;
  appId: string;
  userDataDir: string;
}

function parseFlavor(raw: string | undefined): AppFlavor {
  if (!app.isPackaged) return 'dev';
  if (raw === 'stable' || raw === 'beta' || raw === 'dev') return raw;
  return 'stable';
}

export function resolveAppIdentity(): AppIdentity {
  const flavor = parseFlavor(process.env.APP_FLAVOR);
  const suffix = flavor === 'stable' ? '' : `-${flavor}`;
  const productName = `ExampleApp${flavor === 'beta' ? ' Beta' : flavor === 'dev' ? ' Dev' : ''}`;
  const appId = `com.example.desktop${suffix}`;

  // 测试环境可通过 APP_DATA_DIR 指向 mkdtemp 临时目录
  const userDataDir = process.env.APP_DATA_DIR
    ? path.resolve(process.env.APP_DATA_DIR)
    : path.join(app.getPath('appData'), `ExampleApp${suffix}`);

  return { flavor, productName, appId, userDataDir };
}
```

### 2. 主进程入口：单实例、Deep Link 与重入安全退出（`src/main/index.ts`）

```ts
import path from 'node:path';
import { app, BaseWindow, shell } from 'electron';
import { resolveAppIdentity, type AppIdentity } from './flavor';
import { registerAppProtocol, buildWorkbenchUrl, APP_SCHEME } from './protocol';
import { ContentSurfaceController } from './window/content-surface-controller';
import { RuntimeSessionCoordinator } from './runtime/session-coordinator';
import { AppLogger } from './services/logger';

const identity: AppIdentity = resolveAppIdentity();
app.setPath('userData', identity.userDataDir);
if (process.platform === 'win32') app.setAppUserModelId(identity.appId);

// 特权协议必须在 app ready 前声明
registerAppProtocol(identity);

let quitting = false;
let surfaces: ContentSurfaceController | null = null;
const coordinator = new RuntimeSessionCoordinator({ logger: new AppLogger(identity.userDataDir) });

function extractDeepLink(argv: string[]): string | null {
  return argv.find((arg) => arg.startsWith('myapp://')) ?? null;
}

function focusMainWindow(deepLink: string | null): void {
  const win = surfaces?.window;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else if (app.isReady()) {
    createMainWindow();
  }
  if (deepLink) routeDeepLink(deepLink);
}

function routeDeepLink(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'myapp:') return;
  if (parsed.hostname === 'conversation' && parsed.pathname.length > 1) {
    surfaces?.activate('workbench');
    surfaces?.sendTo('workbench', 'app:deep-link', {
      route: 'conversation',
      key: decodeURIComponent(parsed.pathname.slice(1)),
    });
  }
}

function createMainWindow(): void {
  const win = new BaseWindow({ width: 1280, height: 820, show: false });
  surfaces = new ContentSurfaceController(win, { identity, coordinator });
  void surfaces.activate('workbench', buildWorkbenchUrl('index', { theme: 'dark', locale: 'zh-CN' }));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { surfaces = null; });
}

// Windows 安装/卸载时 Squirrel/NSIS 协议注册：正式包注册可执行文件，开发态注册 electron + 入口
if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient('myapp', process.execPath, [path.resolve(process.argv[1]!)]);
} else {
  app.setAsDefaultProtocolClient('myapp');
}

const gotLock = app.requestSingleInstanceLock({ deepLink: extractDeepLink(process.argv) });
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, _cwd, additionalData) => {
    const data = additionalData as { deepLink?: string | null };
    focusMainWindow(data.deepLink ?? extractDeepLink(argv));
  });

  // macOS 点击已注册的 myapp:// 链接
  app.on('open-url', (event, url) => {
    event.preventDefault();
    focusMainWindow(url);
  });

  app.whenReady().then(() => {
    createMainWindow();
    const initialLink = extractDeepLink(process.argv);
    if (initialLink) routeDeepLink(initialLink);

    app.on('activate', () => {
      if (BaseWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // 重入安全的异步排空序列：阻止默认退出 → 回收视图/内核 → 再次调用 app.quit()
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void (async () => {
      try {
        surfaces?.disposeAll();
        await coordinator.shutdown();
      } finally {
        app.quit();
      }
    })();
  });
}
```

---

## 三、自定义特权协议 `app://bundle/...`

`file://` 页面在 Chromium 中属于不透明源（Opaque Origin），且本机任意 HTML 文件共享 `file://` 前缀，无法精确锚定发送方身份。注册 `app://bundle/` 标准特权协议后，工作台获得固定 Origin `app://bundle`，支持标准 `fetch` / URL 解析、CSP 注入与首屏参数透传。

```ts
// src/main/protocol.ts
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, net, protocol } from 'electron';
import type { AppIdentity } from './flavor';

export const APP_SCHEME = 'app';
export const APP_HOST = 'bundle';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

export function registerAppProtocol(identity: AppIdentity): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,        // 遵循 RFC URL 解析规则，锚定 host 为 Origin 组成部分
        secure: true,          // 视为安全上下文（等价 HTTPS）
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);

  app.whenReady().then(() => {
    const rendererRoot = path.resolve(__dirname, '../renderer');

    protocol.handle(APP_SCHEME, async (request) => {
      const url = new URL(request.url);
      if (url.hostname !== APP_HOST) {
        return new Response('Not Found', { status: 404 });
      }

      // 路径穿越防护：解码后解析绝对路径，并强制约束在 rendererRoot 之内
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        return new Response('Bad Request', { status: 400 });
      }
      const relative = decodedPath.replace(/^\/+/, '') || 'index.html';
      const targetPath = path.resolve(rendererRoot, relative);
      if (targetPath !== rendererRoot && !targetPath.startsWith(rendererRoot + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }

      try {
        const info = await stat(targetPath);
        if (!info.isFile()) return new Response('Not Found', { status: 404 });
      } catch {
        return new Response('Not Found', { status: 404 });
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const body = await readFile(targetPath);

      return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          // 动态 CSP：仅允许同源资源，开发期按需追加 HMR WebSocket 源
          'Content-Security-Policy': buildCsp(identity),
        },
      });
    });
  });
}

function buildCsp(_identity: AppIdentity): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** 通过 URL 查询参数在 HTML 解析前注入主题与语言，消除首屏主题闪烁 */
export function buildWorkbenchUrl(
  entry: 'index' | 'panel',
  params: { theme: 'light' | 'dark'; locale: string },
): string {
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    const base = process.env.ELECTRON_RENDERER_URL.replace(/\/$/, '');
    const query = new URLSearchParams(params).toString();
    return `${base}/${entry}.html?${query}`;
  }
  const query = new URLSearchParams(params).toString();
  return `${APP_ORIGIN}/${entry}.html?${query}`;
}
```

> **零拷贝流式变体**：若静态资源体积较大，可直接返回 `net.fetch(pathToFileURL(targetPath).toString())` 并在其 `Response.headers` 上覆写 CSP，由 Electron 内部按流读取磁盘文件。

---

## 四、`BaseWindow + WebContentsView` 多视图体系

`BrowserWindow` 将原生窗口与单个网页视图绑定；`BaseWindow` 仅提供原生窗口容器，通过 `contentView.addChildView` 组合多个 `WebContentsView`：

```text
BaseWindow (1280 × 820 原生窗口)
 ├── workbench : WebContentsView（本地高权限 Vue 工作台，preload/index.js，常驻保活）
 ├── web-*     : WebContentsView（远端不可信网页，preload/web.js，后台空闲自动回收）
 └── panel     : WebContentsView（本地浮动工具层，preload/panel.js，置于顶层）
```

三项工程收益：
1. **零闪烁切换**：切换主内容时仅调整各子视图的可见性与矩形区域，原生窗口与导航栏保持稳定。
2. **权限最小化**：远端网页与本地工作台分属独立进程，挂载不同信任级别的 Preload。
3. **故障隔离与弹性内存**：后台网页视图空闲超时后释放渲染进程，再次激活时重新创建并通过快照恢复。

### 1. 后台空闲视图回收策略：`src/main/window/surface-reap-policy.ts`

```ts
export interface ReapCandidate {
  id: string;
  kind: string;
  active: boolean;
  pinned: boolean;
  lastActiveAt: number;
  hasRunningTask: () => boolean;
}

export interface SurfaceReapOptions {
  idleTimeoutMs?: number;
  sweepIntervalMs?: number;
  maxBackgroundSurfaces?: number;
}

export class SurfaceReapPolicy {
  private readonly idleTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private readonly maxBackgroundSurfaces: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly reap: (id: string) => void,
    options: SurfaceReapOptions = {},
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 30_000;
    this.maxBackgroundSurfaces = options.maxBackgroundSurfaces ?? 3;
  }

  start(getCandidates: () => ReadonlyArray<ReapCandidate>): void {
    this.stop();
    this.timer = setInterval(() => this.sweep(getCandidates()), this.sweepIntervalMs);
    this.timer.unref();
  }

  sweep(candidates: ReadonlyArray<ReapCandidate>, now = Date.now()): string[] {
    const background = candidates
      .filter((c) => !c.active && !c.pinned && !c.hasRunningTask())
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt); // LRU：最久未活跃排前

    const toReap: string[] = [];
    for (const [index, item] of background.entries()) {
      const idleTooLong = now - item.lastActiveAt >= this.idleTimeoutMs;
      const overCapacity = background.length - toReap.length > this.maxBackgroundSurfaces;
      if (idleTooLong || overCapacity) {
        toReap.push(item.id);
      } else {
        break;
      }
    }
    for (const id of toReap) this.reap(id);
    return toReap;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
```

### 2. 多视图管理器：`src/main/window/content-surface-controller.ts`

```ts
import path from 'node:path';
import { BaseWindow, WebContentsView, type Rectangle } from 'electron';
import { SurfaceReapPolicy } from './surface-reap-policy';
import type { AppIdentity } from '../flavor';
import type { RuntimeSessionCoordinator } from '../runtime/session-coordinator';
import { webPreferencesBaseline } from '../security';
import { installNavigationGuards } from '../security';

export type SurfaceKind = 'workbench' | 'web' | 'panel';

interface ManagedSurface {
  id: string;
  kind: SurfaceKind;
  url: string;
  view: WebContentsView;
  active: boolean;
  pinned: boolean;
  lastActiveAt: number;
}

export interface SurfaceControllerDeps {
  identity: AppIdentity;
  coordinator: RuntimeSessionCoordinator;
}

export class ContentSurfaceController {
  private readonly surfaces = new Map<string, ManagedSurface>();
  private activeContentId: string | null = null;
  private readonly reaper: SurfaceReapPolicy;

  constructor(
    public readonly window: BaseWindow,
    private readonly deps: SurfaceControllerDeps,
  ) {
    this.reaper = new SurfaceReapPolicy((id) => this.destroySurface(id));
    this.reaper.start(() =>
      [...this.surfaces.values()].map((s) => ({
        id: s.id,
        kind: s.kind,
        active: s.active,
        pinned: s.pinned,
        lastActiveAt: s.lastActiveAt,
        hasRunningTask: () => s.kind === 'web' && !s.view.webContents.isLoadingMainFrame(),
      })),
    );

    this.window.on('resize', () => this.layout());
    this.window.on('closed', () => this.disposeAll());
  }

  async activate(id: string, url?: string): Promise<void> {
    let surface = this.surfaces.get(id);
    if (!surface) {
      if (!url) throw new Error(`Surface "${id}" requires a URL on first activation`);
      surface = this.createSurface(id, 'workbench', url, true);
    }
    this.showContent(surface);
  }

  async openWebSurface(id: string, remoteUrl: string): Promise<void> {
    const existing = this.surfaces.get(id);
    if (existing) {
      this.showContent(existing);
      return;
    }
    const surface = this.createSurface(id, 'web', remoteUrl, false);
    this.showContent(surface);
  }

  togglePanel(panelUrl: string, rect?: Partial<Rectangle>): void {
    const existing = this.surfaces.get('panel');
    if (existing) {
      existing.view.setVisible(!existing.view.getVisible());
      return;
    }
    const panel = this.createSurface('panel', 'panel', panelUrl, true);
    this.window.contentView.addChildView(panel.view, this.window.contentView.children.length);
    this.layoutPanel(panel.view, rect);
    panel.view.setVisible(true);
  }

  sendTo(id: string, channel: string, payload: unknown): void {
    const target = this.surfaces.get(id);
    if (target && !target.view.webContents.isDestroyed()) {
      target.view.webContents.send(channel, payload);
    }
  }

  private showContent(target: ManagedSurface): void {
    this.activeContentId = target.id;
    const now = Date.now();
    for (const surface of this.surfaces.values()) {
      if (surface.kind === 'panel') continue;
      const isTarget = surface.id === target.id;
      surface.active = isTarget;
      if (isTarget) surface.lastActiveAt = now;
      surface.view.setVisible(isTarget);
    }
    this.layout();
    target.view.webContents.focus();
  }

  private createSurface(id: string, kind: SurfaceKind, url: string, pinned: boolean): ManagedSurface {
    const preloadName = kind === 'workbench' ? 'index.js' : kind === 'panel' ? 'panel.js' : 'web.js';
    const preloadPath = path.join(__dirname, '../preload', preloadName);
    const trust = kind === 'web' ? 'remote-untrusted' : 'local-privileged';

    const view = new WebContentsView({
      webPreferences: webPreferencesBaseline(trust, preloadPath),
    });
    view.setBackgroundColor(kind === 'panel' ? '#00000000' : '#0f1115');
    installNavigationGuards(view.webContents, trust);

    const surface: ManagedSurface = {
      id,
      kind,
      url,
      view,
      active: false,
      pinned,
      lastActiveAt: Date.now(),
    };
    this.surfaces.set(id, surface);
    this.window.contentView.addChildView(view);
    void view.webContents.loadURL(url);
    return surface;
  }

  private layout(): void {
    if (this.window.isDestroyed()) return;
    const [width, height] = this.window.getContentSize();
    for (const surface of this.surfaces.values()) {
      if (surface.kind === 'panel') continue;
      surface.view.setBounds({ x: 0, y: 0, width, height });
    }
    const panel = this.surfaces.get('panel');
    if (panel) this.layoutPanel(panel.view);
  }

  private layoutPanel(view: WebContentsView, override?: Partial<Rectangle>): void {
    const [width, height] = this.window.getContentSize();
    const panelWidth = Math.min(override?.width ?? 360, width);
    const panelHeight = Math.min(override?.height ?? 480, height);
    view.setBounds({
      x: override?.x ?? width - panelWidth - 16,
      y: override?.y ?? height - panelHeight - 16,
      width: panelWidth,
      height: panelHeight,
    });
  }

  destroySurface(id: string): void {
    const surface = this.surfaces.get(id);
    if (!surface || surface.active) return;
    this.window.contentView.removeChildView(surface.view);
    if (!surface.view.webContents.isDestroyed()) surface.view.webContents.close();
    this.surfaces.delete(id);
  }

  disposeAll(): void {
    this.reaper.stop();
    for (const surface of this.surfaces.values()) {
      if (!surface.view.webContents.isDestroyed()) surface.view.webContents.close();
    }
    this.surfaces.clear();
  }
}
```

### 3. 多视图工程要点

- **视图重建后的状态恢复**：被回收的远端网页视图重新创建后，渲染层通过 `whenReady` 守卫等待桥接就绪，并执行「先订阅、再拉快照」调和，恢复到回收前的展示状态。
- **层级顺序**：`addChildView(view, index)` 决定遮挡关系；浮动工具层始终在 `children` 末尾。
- **来源区分**：主进程通过 `event.sender.id`（即 `webContents.id`）匹配注册表中的具体视图，禁止仅凭通道名信任调用方。
- **渲染进程崩溃监听**：对每个视图监听 `webContents.on('render-process-gone', ...)`，结合退出码分类器决定自动重载或提示用户。

---

## 五、渲染进程崩溃监听与自动恢复

多视图窗口需对每个 `WebContentsView` 独立注册崩溃与无响应监听，避免单个网页视图卡死拖垮整个窗口：

```ts
view.webContents.on('render-process-gone', (_event, details) => {
  if (surface.kind === 'workbench' && details.reason !== 'clean-exit') {
    // 工作台短暂延迟后重载；远端网页视图则销毁并等待用户下次激活时重建
    setTimeout(() => {
      if (!view.webContents.isDestroyed()) void view.webContents.reload();
    }, 500);
  } else {
    this.destroySurface(surface.id);
  }
});

view.webContents.on('unresponsive', () => {
  // 记录诊断日志，提示用户关闭高负载页面
});
view.webContents.on('responsive', () => {
  // 恢复提示
});
```

配套的 `webPreferencesBaseline`、`installNavigationGuards`、`RuntimeSessionCoordinator` 与 `AppLogger` 实现均收录在本站后续章节中（可通过速查手册的核心模板索引直达），文件路径与 `start/repo-tour` 目录拓扑一一对应。
