---
title: 声明式 IPC 契约
description: 声明一次契约自动生成双端桥接并缓冲首屏事件。
module: electron
order: 4
badge: 契约引擎
tags: [IPC, 契约引擎, 事件缓冲, 子框架隔离]
---

独立子窗口、听写浮层、设置面板等模块，用 `command()` 与 `event()` 声明一次契约，即可自动生成带 Zod 校验、子框架守卫与加载前事件缓冲的双端代码。

## 契约引擎完整实现

```ts
// src/shared/ipc-contract.ts
import { ipcMain, ipcRenderer, type IpcRendererEvent, type WebContents } from 'electron';
import type { ZodType } from 'zod';

export type IpcArgs<P> = [P] extends [void | undefined] ? [] : [payload: P];

export interface CommandDef<Req = unknown, Res = unknown> {
  readonly kind: 'command';
  readonly channel: string;
  readonly schema?: ZodType<Req>;
  readonly _req?: (r: Req) => void;
  readonly _res?: () => Res;
}
export interface EventDef<P = unknown> {
  readonly kind: 'event';
  readonly channel: string;
  readonly schema?: ZodType<P>;
  readonly _p?: (p: P) => void;
}
export interface IpcContract {
  commands: Record<string, CommandDef>;
  events: Record<string, EventDef>;
}

export const command = <Req = void, Res = void>(channel: string, schema?: ZodType<Req>): CommandDef<Req, Res> =>
  ({ kind: 'command', channel, ...(schema ? { schema } : {}) });
export const event = <P>(channel: string, schema?: ZodType<P>): EventDef<P> =>
  ({ kind: 'event', channel, ...(schema ? { schema } : {}) });

type ReqOf<D> = D extends CommandDef<infer R, unknown> ? R : never;
type ResOf<D> = D extends CommandDef<unknown, infer R> ? Awaited<R> : never;
type PayloadOf<D> = D extends EventDef<infer P> ? P : never;

export type PreloadApi<C extends IpcContract> = {
  readonly [K in keyof C['commands']]: (...args: IpcArgs<ReqOf<C['commands'][K]>>) => Promise<ResOf<C['commands'][K]>>;
} & {
  readonly [K in keyof C['events'] as `on${Capitalize<string & K>}`]: (
    listener: (payload: PayloadOf<C['events'][K]>) => void,
  ) => () => void;
};

export type MainHandlers<C extends IpcContract> = {
  [K in keyof C['commands']]: (
    req: ReqOf<C['commands'][K]>,
    ctx: { sender: WebContents },
  ) => ResOf<C['commands'][K]> | Promise<ResOf<C['commands'][K]>>;
};

export function createPreload<C extends IpcContract>(contract: C): PreloadApi<C> {
  if (!process.isMainFrame) return Object.freeze({}) as PreloadApi<C>;
  const api: Record<string, unknown> = {};

  for (const [key, def] of Object.entries(contract.commands)) {
    api[key] = (...args: unknown[]) => ipcRenderer.invoke(def.channel, args[0]);
  }
  for (const [key, def] of Object.entries(contract.events)) {
    const name = `on${key[0]!.toUpperCase()}${key.slice(1)}`;
    api[name] = (listener: (p: unknown) => void) => {
      const wrapped = (_e: IpcRendererEvent, raw: unknown): void => listener(def.schema ? def.schema.parse(raw) : raw);
      ipcRenderer.on(def.channel, wrapped);
      return () => ipcRenderer.removeListener(def.channel, wrapped);
    };
  }
  return Object.freeze(api) as PreloadApi<C>;
}

export function implementMain<C extends IpcContract>(contract: C, wc: WebContents, handlers: MainHandlers<C>) {
  const channels: string[] = [];
  const queue: Array<{ channel: string; payload: unknown }> = [];
  let loaded = !wc.isLoadingMainFrame();

  const flush = (): void => {
    loaded = true;
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (!wc.isDestroyed()) wc.send(item.channel, item.payload);
    }
  };
  wc.on('did-finish-load', flush);

  for (const [key, def] of Object.entries(contract.commands)) {
    ipcMain.removeHandler(def.channel);
    ipcMain.handle(def.channel, async (e, raw: unknown) => {
      if (e.sender.id !== wc.id || e.senderFrame !== wc.mainFrame) throw new Error('Untrusted IPC sender');
      const req = def.schema ? def.schema.parse(raw) : raw;
      return handlers[key]!(req as never, { sender: e.sender });
    });
    channels.push(def.channel);
  }

  const dispose = (): void => {
    wc.off('did-finish-load', flush);
    channels.forEach((c) => ipcMain.removeHandler(c));
    queue.length = 0;
  };
  wc.once('destroyed', dispose);

  return {
    emit<K extends keyof C['events']>(key: K, payload: PayloadOf<C['events'][K]>): void {
      if (wc.isDestroyed()) return;
      const def = contract.events[key];
      const parsed = def.schema ? def.schema.parse(payload) : payload;
      if (!loaded) queue.push({ channel: def.channel, payload: parsed });
      else wc.send(def.channel, parsed);
    },
    dispose,
  };
}
```

## 子框架守卫与事件缓冲

引擎内置两条关键防线：

- **子框架零暴露**：`createPreload` 首行检查 `process.isMainFrame`，内嵌 iframe 拿不到任何命令或订阅函数。
- **加载前事件缓冲**：`implementMain` 在 `did-finish-load` 之前把 `emit` 的事件推入队列，页面就绪后按序冲刷，解决主进程初始化早于渲染层订阅导致的首屏状态丢失。

## 业务接入示例

以听写浮层为例，声明契约后双端直接获得完整类型推导：

```ts
// src/shared/dictation-contract.ts
import { z } from 'zod';
import { command, event } from './ipc-contract';

export const dictationContract = {
  commands: {
    start: command<{ locale: string }, { sessionId: string }>('dictation:start', z.object({ locale: z.string() })),
    stop: command<void, void>('dictation:stop'),
  },
  events: {
    partial: event<{ text: string; final: boolean }>(
      'dictation:partial',
      z.object({ text: z.string(), final: z.boolean() }),
    ),
  },
} as const;
```

```ts
// 主进程：注册实现并推送初始状态
const dictation = implementMain(dictationContract, panelView.webContents, {
  start: async ({ locale }) => ({ sessionId: `dict-${locale}-${Date.now()}` }),
  stop: () => undefined,
});
dictation.emit('partial', { text: '', final: false }); // 页面未加载完成则自动入队
```

```ts
// Preload：冻结暴露，组件卸载时调用返回的退订函数
const dictationApi = createPreload(dictationContract);
const unsubscribe = dictationApi.onPartial((p) => console.log(p.text, p.final));
unsubscribe();
```
