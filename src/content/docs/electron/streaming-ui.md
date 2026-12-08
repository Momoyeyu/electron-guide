---
title: 竞态调和与流式 UI
description: 单调版本号防慢快照覆盖，流式增量原地追加与终态事件解耦。
module: electron
order: 6
badge: 流式实战
tags: [竞态调和, eventTick, snapshot, delta]
---

实时推送与快照拉取并发时，界面最容易出现两类 bug：慢返回的旧快照覆盖刚收到的新事件；高频流式帧重拷贝整条列表导致掉帧。

## 慢快照竞态复现

先订阅推送，再调 `getStatus()` 拉快照。请求发出时状态是 `connecting`，返回前主进程已推送 `ready`，无守卫的慢快照会把 UI 改回 `connecting`：

![「先订阅、再拉快照」的慢回包竞态与单调 eventTick 调和](/figures/electron/race-reconciler.svg)

保存为 `race.mjs` 运行对比：

```js
let resolveSnapshot;
const slowSnapshot = new Promise((r) => { resolveSnapshot = r; });

let rawUI = 'unknown';
async function syncRaw() { rawUI = await slowSnapshot; }

let guardedUI = 'unknown';
let eventTick = 0;
const applyGuarded = (s) => { eventTick++; guardedUI = s; };
async function syncGuarded() {
  const tickAtRequest = eventTick;
  const snap = await slowSnapshot;
  if (eventTick === tickAtRequest) guardedUI = snap;
}

const p1 = syncRaw();
const p2 = syncGuarded();
rawUI = 'ready';
applyGuarded('ready');
console.log('推送事件后:', { rawUI, guardedUI });
resolveSnapshot('connecting');
await Promise.all([p1, p2]);
console.log('慢快照返回后:', { rawUI, guardedUI });
```

输出：

```text
推送事件后: { rawUI: 'ready', guardedUI: 'ready' }
慢快照返回后: { rawUI: 'connecting', guardedUI: 'ready' }
```

## 单调版本号调和器

冷启动时连接可能尚未就绪。完整调和器先用 `whenReady()` 等待首个 `ready` 事件，再发起带 `eventTick` 校验的快照拉取：

```ts
// src/renderer/src/features/runtime/model/status-reconciler.ts
export interface ReconcilerDeps<T> {
  fetchSnapshot: () => Promise<T>;
  subscribe: (onEvent: (v: T) => void) => () => void;
  isReady: (v: T) => boolean;
  onChange: (v: T) => void;
}

export function createStatusReconciler<T>(deps: ReconcilerDeps<T>) {
  let eventTick = 0;
  let latest: T | null = null;
  let waiters: Array<() => void> = [];
  let disposed = false;
  let stop: (() => void) | null = null;

  const notifyIfReady = (v: T): void => {
    if (deps.isReady(v) && waiters.length > 0) {
      const all = waiters;
      waiters = [];
      all.forEach((r) => r());
    }
  };

  const applyEvent = (v: T): void => {
    if (disposed) return;
    eventTick += 1;
    latest = v;
    deps.onChange(v);
    notifyIfReady(v);
  };

  async function syncSnapshot(): Promise<void> {
    const tickAtRequest = eventTick;
    const snap = await deps.fetchSnapshot();
    if (disposed || eventTick !== tickAtRequest) return;
    latest = snap;
    deps.onChange(snap);
    notifyIfReady(snap);
  }

  return {
    start(): void {
      stop = deps.subscribe(applyEvent);
      void this.whenReady().then(syncSnapshot).catch(() => undefined);
    },
    whenReady(): Promise<void> {
      if (latest && deps.isReady(latest)) return Promise.resolve();
      return new Promise((resolve) => waiters.push(resolve));
    },
    dispose(): void {
      disposed = true;
      stop?.();
      waiters = [];
    },
  };
}
```

## 流式增量投影

协议拆成两类帧：**`snapshot`** 建立结构与周期校准，**`delta`** 携带 `cumulativeLength` 做原地追加：

![流式消息投影：Snapshot 锚定、Delta 原地追加、漏帧检测与终态解耦](/figures/electron/stream-snapshot-delta.svg)

用一个 4 帧序列跑通投影，第 3 帧故意制造漏帧：

```js
let text = '';
let needsResync = false;
let running = true;

function onFrame(f) {
  if (!running) return;
  if (f.type === 'snapshot') { text = f.text; needsResync = false; }
  else if (f.type === 'delta') {
    if (needsResync || f.cumulativeLength !== text.length + f.text.length) needsResync = true;
    else text += f.text;
  } else if (f.type === 'complete') { running = false; }
  console.log(f.type, JSON.stringify({ text, needsResync, running }));
}

onFrame({ type: 'snapshot', text: '你' });
onFrame({ type: 'delta', text: '好世界', cumulativeLength: 4 });
onFrame({ type: 'delta', text: '!!', cumulativeLength: 9 });
onFrame({ type: 'snapshot', text: '你好世界!!' });
onFrame({ type: 'complete' });
```

输出：

```text
snapshot {"text":"你","needsResync":false,"running":true}
delta {"text":"你好世界","needsResync":false,"running":true}
delta {"text":"你好世界","needsResync":true,"running":true}
snapshot {"text":"你好世界!!","needsResync":false,"running":true}
complete {"text":"你好世界!!","needsResync":false,"running":false}
```

## 终态与请求解耦

`complete` / `error` / `cancelled` 事件可能先于发送 RPC 的 Promise 返回到达。解锁输入框以终态事件为准，迟到的 RPC 结果不能重复报错：

```ts
// src/renderer/src/features/conversations/model/stream-conversation.ts
import { reactive, ref } from 'vue';

export interface StreamFrame {
  conversationKey: string;
  turnId: string;
  type: 'snapshot' | 'delta' | 'complete' | 'error' | 'cancelled';
  text: string;
  cumulativeLength?: number;
}

export function createStreamConversation(
  conversationKey: string,
  subscribe: (cb: (f: StreamFrame) => void) => () => void,
) {
  const part = reactive({ text: '' });
  const running = ref(false);
  const finished = new Set<string>();
  let activeTurn: string | null = null;
  let needsResync = false;

  const stop = subscribe((f) => {
    if (f.conversationKey !== conversationKey || f.turnId !== activeTurn || finished.has(f.turnId)) return;
    if (f.type === 'snapshot') {
      part.text = f.text;
      needsResync = false;
    } else if (f.type === 'delta') {
      if (needsResync || f.cumulativeLength !== part.text.length + f.text.length) needsResync = true;
      else part.text += f.text;
    } else {
      finished.add(f.turnId);
      running.value = false;
    }
  });

  return {
    part,
    running,
    async send(turnId: string, rpc: () => Promise<unknown>): Promise<void> {
      part.text = ''; needsResync = false; activeTurn = turnId; running.value = true;
      try {
        await rpc();
      } catch {
        if (!finished.has(turnId)) { finished.add(turnId); running.value = false; }
      }
    },
    dispose: stop,
  };
}
```
