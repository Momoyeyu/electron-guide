---
title: 三进程隔离、多视图窗口与生命周期管理
description: 用 30 行代码给 NoteDesk 搭出本地笔记 + 远端文档双视图窗口，再补齐 Flavor 隔离、单实例锁、app://bundle/ 协议与空闲视图回收。
module: electron
order: 1
badge: 核心架构
tags: [WebContentsView, Flavor, 单实例锁, 特权协议, 内存回收]
---

Quick Start 用 `BrowserWindow` 把窗口和网页绑在一起。当 NoteDesk 需要左边编辑本地笔记、右边嵌入在线帮助文档时，两边信任级别不同，不能共用同一个渲染进程。

`BaseWindow` 只提供原生窗口壳，里面用多个 `WebContentsView` 拼出分栏布局，每个视图有独立进程、独立 Preload。

## 一、30 行跑通：NoteDesk 双视图分栏

把 Quick Start 的 `createWindow` 换成下面这段，保存后 `pnpm dev` 即可看到左右分栏：

```ts
// src/main/index.ts（双视图版）
import path from 'node:path';
import { app, BaseWindow, WebContentsView } from 'electron';

app.whenReady().then(() => {
  const win = new BaseWindow({ width: 1200, height: 760, title: 'NoteDesk Split' });

  const editor = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const docs = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  win.contentView.addChildView(editor);
  win.contentView.addChildView(docs);

  const layout = (): void => {
    const [w, h] = win.getContentSize();
    editor.setBounds({ x: 0, y: 0, width: Math.floor(w * 0.6), height: h });
    docs.setBounds({ x: Math.floor(w * 0.6), y: 0, width: w - Math.floor(w * 0.6), height: h });
  };
  layout();
  win.on('resize', layout);

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void editor.webContents.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void editor.webContents.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  void docs.webContents.loadURL('https://www.electronjs.org/docs/latest/');
});
```

每个视图的隔离边界与后台回收策略如下图所示：

![BaseWindow 承载多个 WebContentsView 的信任隔离布局与空闲回收](/figures/electron/multi-surface-window.svg)

- 左侧本地视图挂完整业务 Preload，常驻保活；右侧远端网页只挂极窄 Preload，空闲超时即可销毁释放内存。
- 切换主内容只调 `view.setVisible()`，原生窗口不重建，切换零闪烁。

---

## 二、Flavor 目录隔离、单实例锁与二次启动唤醒

Stable、Beta 与开发版需要同机并存，自动化测试要用临时目录。`userData` 必须在 `app.whenReady()` 之前落定：

```ts
// src/main/flavor.ts
import path from 'node:path';
import { app } from 'electron';

export type AppFlavor = 'stable' | 'beta' | 'dev';

export function resolveAppIdentity() {
  const flavor: AppFlavor = !app.isPackaged
    ? 'dev'
    : process.env.APP_FLAVOR === 'beta' ? 'beta' : 'stable';
  const suffix = flavor === 'stable' ? '' : `-${flavor}`;
  const userDataDir = process.env.APP_DATA_DIR
    ? path.resolve(process.env.APP_DATA_DIR)
    : path.join(app.getPath('appData'), `NoteDesk${suffix}`);
  return { flavor, appId: `com.example.notedesk${suffix}`, userDataDir };
}
```

主进程入口依次完成：目录隔离 → 单实例锁 → Deep Link 唤醒 → 重入安全退出排空：

```ts
// src/main/index.ts（生命周期装配）
import path from 'node:path';
import { app, BaseWindow } from 'electron';
import { resolveAppIdentity } from './flavor';
import { registerAppProtocol, buildWorkbenchUrl } from './protocol';
import { ContentSurfaceController } from './window/content-surface-controller';
import { coordinator } from './runtime/singleton';

const identity = resolveAppIdentity();
app.setPath('userData', identity.userDataDir);
app.setAsDefaultProtocolClient('notedesk');
registerAppProtocol();

let surfaces: ContentSurfaceController | null = null;
let quitting = false;

function focusOrCreate(deepLink?: string): void {
  if (!surfaces) {
    const win = new BaseWindow({ width: 1280, height: 820, show: false });
    surfaces = new ContentSurfaceController(win, { coordinator });
    void surfaces.activate('workbench', buildWorkbenchUrl('index', { theme: 'dark', locale: 'zh-CN' }));
    win.once('ready-to-show', () => win.show());
  } else {
    if (surfaces.window.isMinimized()) surfaces.window.restore();
    surfaces.window.focus();
  }
  if (deepLink?.startsWith('notedesk://note/')) {
    surfaces?.sendTo('workbench', 'app:deep-link', { id: deepLink.slice('notedesk://note/'.length) });
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    console.log('[Main] second-instance -> focus existing window');
    focusOrCreate(argv.find((a) => a.startsWith('notedesk://')));
  });

  app.whenReady().then(() => focusOrCreate(process.argv.find((a) => a.startsWith('notedesk://'))));

  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void (async () => {
      surfaces?.disposeAll();
      await coordinator.shutdown();
      app.quit(); // quitting 已为 true，直接放行退出
    })();
  });
}
```

保持第一个实例运行，在另一个终端用同一目录启动第二次并打开 Deep Link：

```bash
notedesk://note/n-42
```

输出：

```text
# 实例 A 终端：
[Main] second-instance -> focus existing window
# 实例 B 终端：立即以退出码 0 退出，不创建新窗口
```

---

## 三、特权协议 `app://bundle/`

`file://` 是不透明源，本机任意 HTML 都共享这个前缀，无法精确校验发送方。注册 `app://bundle/` 后，工作台拥有固定 Origin，还能在 URL 上带 `?theme=dark` 消除首屏闪烁：

```ts
// src/main/protocol.ts
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { app, protocol } from 'electron';

export const APP_ORIGIN = 'app://bundle';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export function registerAppProtocol(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ]);

  app.whenReady().then(() => {
    const root = path.resolve(__dirname, '../renderer');
    protocol.handle('app', async (request) => {
      const url = new URL(request.url);
      if (url.hostname !== 'bundle') return new Response('Not Found', { status: 404 });

      let rel: string;
      try {
        rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
      } catch {
        return new Response('Bad Request', { status: 400 });
      }

      const target = path.resolve(root, rel);
      // 路径穿越防护：必须落在 root 之内
      if (target !== root && !target.startsWith(root + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      try {
        if (!(await stat(target)).isFile()) return new Response('Not Found', { status: 404 });
      } catch {
        return new Response('Not Found', { status: 404 });
      }

      const body = await readFile(target);
      return new Response(new Uint8Array(body), {
        headers: {
          'Content-Type': MIME[path.extname(target)] ?? 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'",
        },
      });
    });
  });
}

export function buildWorkbenchUrl(entry: 'index' | 'panel', q: { theme: string; locale: string }): string {
  const query = new URLSearchParams(q).toString();
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    return `${process.env.ELECTRON_RENDERER_URL.replace(/\/$/, '')}/${entry}.html?${query}`;
  }
  return `${APP_ORIGIN}/${entry}.html?${query}`;
}
```

---

## 四、生产级多视图管理与空闲回收

后台网页视图驻留过多会吃掉数百 MB 内存。回收策略按 **LRU + 空闲超时 + 后台数量上限** 触发：

```ts
// src/main/window/surface-reap-policy.ts
export interface ReapCandidate {
  id: string;
  active: boolean;
  pinned: boolean;
  lastActiveAt: number;
  hasRunningTask: () => boolean;
}

export class SurfaceReapPolicy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly reap: (id: string) => void,
    private readonly opts = { idleTimeoutMs: 5 * 60_000, sweepIntervalMs: 30_000, maxBackground: 3 },
  ) {}

  start(getAll: () => ReadonlyArray<ReapCandidate>): void {
    this.timer = setInterval(() => this.sweep(getAll()), this.opts.sweepIntervalMs);
    this.timer.unref();
  }

  sweep(all: ReadonlyArray<ReapCandidate>, now = Date.now()): string[] {
    const idle = all
      .filter((s) => !s.active && !s.pinned && !s.hasRunningTask())
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    const victims: string[] = [];
    for (const s of idle) {
      if (now - s.lastActiveAt >= this.opts.idleTimeoutMs || idle.length - victims.length > this.opts.maxBackground) {
        victims.push(s.id);
      } else break;
    }
    victims.forEach(this.reap);
    return victims;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
```

`ContentSurfaceController` 负责按信任级别创建视图、同步矩形并回收：

```ts
// src/main/window/content-surface-controller.ts
import path from 'node:path';
import { BaseWindow, WebContentsView } from 'electron';
import { SurfaceReapPolicy } from './surface-reap-policy';
import { webPreferencesBaseline, installNavigationGuards } from '../security';
import type { RuntimeSessionCoordinator } from '../runtime/session-coordinator';

interface Surface {
  id: string;
  kind: 'workbench' | 'web' | 'panel';
  view: WebContentsView;
  active: boolean;
  pinned: boolean;
  lastActiveAt: number;
}

export class ContentSurfaceController {
  private readonly map = new Map<string, Surface>();
  private readonly reaper = new SurfaceReapPolicy((id) => this.destroy(id));

  constructor(
    public readonly window: BaseWindow,
    private readonly deps: { coordinator: RuntimeSessionCoordinator },
  ) {
    this.reaper.start(() => [...this.map.values()].map((s) => ({
      id: s.id, active: s.active, pinned: s.pinned, lastActiveAt: s.lastActiveAt,
      hasRunningTask: () => s.kind === 'web' && s.view.webContents.isLoadingMainFrame(),
    })));
    window.on('resize', () => this.layout());
  }

  async activate(id: string, url?: string, kind: Surface['kind'] = 'workbench'): Promise<void> {
    let s = this.map.get(id);
    if (!s) {
      if (!url) throw new Error(`Missing URL for new surface ${id}`);
      s = this.create(id, kind, url);
    }
    for (const item of this.map.values()) {
      if (item.kind === 'panel') continue;
      item.active = item.id === id;
      if (item.active) item.lastActiveAt = Date.now();
      item.view.setVisible(item.active);
    }
    this.layout();
    s.view.webContents.focus();
  }

  private create(id: string, kind: Surface['kind'], url: string): Surface {
    const preloadName = kind === 'web' ? 'web.js' : kind === 'panel' ? 'panel.js' : 'index.js';
    const trust = kind === 'web' ? 'remote-untrusted' : 'local-privileged';
    const view = new WebContentsView({
      webPreferences: webPreferencesBaseline(trust, path.join(__dirname, '../preload', preloadName)),
    });
    view.setBackgroundColor(kind === 'panel' ? '#00000000' : '#0f1115');
    installNavigationGuards(view.webContents, trust);
    view.webContents.on('render-process-gone', () => this.destroy(id));

    const s: Surface = { id, kind, view, active: false, pinned: kind !== 'web', lastActiveAt: Date.now() };
    this.map.set(id, s);
    this.window.contentView.addChildView(view);
    void view.webContents.loadURL(url);
    return s;
  }

  sendTo(id: string, channel: string, payload: unknown): void {
    const s = this.map.get(id);
    if (s && !s.view.webContents.isDestroyed()) s.view.webContents.send(channel, payload);
  }

  private layout(): void {
    const [width, height] = this.window.getContentSize();
    for (const s of this.map.values()) {
      if (s.kind !== 'panel') s.view.setBounds({ x: 0, y: 0, width, height });
    }
  }

  destroy(id: string): void {
    const s = this.map.get(id);
    if (!s || s.active) return;
    this.window.contentView.removeChildView(s.view);
    if (!s.view.webContents.isDestroyed()) s.view.webContents.close();
    this.map.delete(id);
  }

  disposeAll(): void {
    this.reaper.stop();
    for (const s of this.map.values()) if (!s.view.webContents.isDestroyed()) s.view.webContents.close();
    this.map.clear();
  }
}
```

被回收的远端视图下次激活时会重新创建。渲染层挂载后用「先订阅、再拉快照」恢复展示状态，具体实现见下一章与渲染层章节。
