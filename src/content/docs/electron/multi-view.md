---
title: 多视图与特权协议
description: BaseWindow 多视图分栏、自定义特权协议与后台空闲视图回收。
module: electron
order: 2
badge: 多视图
tags: [WebContentsView, 特权协议, 内存回收]
---

当同一个窗口需要同时承载本地高权限工作台与远端不可信网页时，两边不能共用同一个渲染进程。`BaseWindow` 只提供原生窗口壳，内部用多个 `WebContentsView` 拼出分栏与浮层。

## 双视图分栏最小实现

左侧加载本地编译产物，右侧加载远端文档，窗口缩放时同步更新矩形：

```ts
// src/main/split-window.ts
import path from 'node:path';
import { app, BaseWindow, WebContentsView } from 'electron';

export function createSplitWindow(): void {
  const win = new BaseWindow({ width: 1200, height: 760 });

  const local = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const remote = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  win.contentView.addChildView(local);
  win.contentView.addChildView(remote);

  const layout = (): void => {
    const [w, h] = win.getContentSize();
    const left = Math.floor(w * 0.6);
    local.setBounds({ x: 0, y: 0, width: left, height: h });
    remote.setBounds({ x: left, y: 0, width: w - left, height: h });
  };
  layout();
  win.on('resize', layout);

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void local.webContents.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void local.webContents.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  void remote.webContents.loadURL('https://www.electronjs.org/docs/latest/');
}
```

每个视图的信任边界与后台回收策略如下：

![BaseWindow 承载多个 WebContentsView 的信任隔离布局与空闲回收](/figures/electron/multi-surface-window.svg)

切换主内容只调 `view.setVisible()`，原生窗口不重建，切换零闪烁。

## 自定义特权协议

`file://` 是不透明源，本机任意 HTML 都共享该前缀。注册 `app://bundle/` 后，本地工作台拥有固定 Origin，还能通过 URL 参数 `?theme=dark` 消除首屏主题闪烁：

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

路径解析后必须校验 `target.startsWith(root + path.sep)`，阻断 `../../` 目录穿越读取系统文件。

## 空闲视图回收

后台网页视图驻留过多会吃掉大量内存。按 **LRU + 空闲超时 + 后台数量上限** 回收：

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

## 多视图控制器

```ts
// src/main/window/content-surface-controller.ts
import path from 'node:path';
import { BaseWindow, WebContentsView } from 'electron';
import { SurfaceReapPolicy } from './surface-reap-policy';
import { webPreferencesBaseline, installNavigationGuards } from '../security';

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

  constructor(public readonly window: BaseWindow) {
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

被回收的视图下次激活时重新创建，渲染层挂载后通过订阅与快照调和恢复展示状态。
