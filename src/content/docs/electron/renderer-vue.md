---
title: 渲染层实战：Vue 3、分层状态生命周期与流式 UI
description: 把 NoteDesk 界面升级为 Vue 3 组件，跑通慢快照覆盖竞态复现与 eventTick 调和，落地流式 snapshot/delta 投影、共享引用计数与无闪烁主题。
module: electron
order: 3
badge: 高频实战
tags: [Vue 3, Composable, eventTick, 流式 UI, 设计 Token, i18n]
---

Quick Start 用 `document.querySelector` 手动改 DOM，只有两个元素时很轻。加上保存状态、字数统计、目录切换和流式 AI 摘要后，手动同步 DOM 很快就会漏改分支。

Vue 3 用响应式系统自动追踪依赖：你只改状态，框架负责局部更新界面。

## 一、35 行把 NoteDesk 升级为 Vue 3 组件

安装 `vue` 与 `@vitejs/plugin-vue` 并在 `electron.vite.config.ts` 的 `renderer.plugins` 中加入 `vue()`，新建 `src/renderer/src/NoteEditor.vue`：

```vue
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

const props = defineProps<{ noteId: string }>();
const emit = defineEmits<{ saved: [bytes: number] }>();

const draft = ref('');
const filePath = ref('');
const saving = ref(false);
const charCount = computed(() => draft.value.length);
const canSave = computed(() => !saving.value && draft.value.trim().length > 0);

async function onSave(): Promise<void> {
  if (!canSave.value) return;
  saving.value = true;
  try {
    const res = await window.notedesk.saveNote(draft.value);
    filePath.value = res.filePath;
    emit('saved', res.bytes);
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  const note = await window.notedesk.loadNote();
  draft.value = note.content;
  filePath.value = note.filePath;
});
</script>

<template>
  <section class="p-md">
    <textarea v-model="draft" rows="12" class="w-full bg-surface text-label-primary rounded-md" />
    <div class="flex items-center gap-sm">
      <button :disabled="!canSave" class="bg-accent text-on-accent rounded-md" @click="onSave">保存</button>
      <span>{{ charCount }} 字 · {{ filePath }}</span>
    </div>
  </section>
</template>
```

四个语法点直接对应代码：`ref` 在脚本里用 `.value` 读写、模板里自动解包；`computed` 缓存派生值；`v-model` 双向绑定输入框；`:disabled` 与 `@click` 分别是 `v-bind` 和 `v-on` 的简写。

以 `use` 开头的普通 TS 函数（Composable）可以把状态逻辑从 `.vue` 中抽出来，直接用 Vitest 测试。

---

## 二、渲染层分层与三种状态生命周期

目录按职责拆成四层，页面只负责装配：

- `pages/`：组装组件、安装订阅、做跨领域接线。
- `features/<domain>/{api,model,ui}/`：`model/` 放纯 TS 状态与事件聚合，不依赖 `.vue`，方便单测。
- `bridges/`：唯一跨进程出口，封装 `window.notedesk` 与异常转换。
- `composables/`、`i18n/`、`styles/`：跨域复用逻辑、字典与全局 Token。

改状态前先定好它活多久：

| 层级 | 典型状态 | 释放规则 |
|---|---|---|
| 组件 / 页签实例级 | 草稿、下拉展开态、单次搜索 | `onUnmounted` 取消在途请求与订阅 |
| 会话实例级 | 当前笔记正文、流式缓冲、`turnId` | 区分「清空 `clear`」与「切换 `switchSession`」 |
| 模块共享 + 引用计数 | 侧栏笔记列表、运行时连接状态 | 首个挂载订阅水合，最后卸载退订并使代际失效 |

### 1. 会话实例级：`clear` 与 `switchSession` 分开写

```ts
export function createNoteSession(initialId: string) {
  let noteId = initialId;
  let generation = 0;
  let inflight: AbortController | null = null;
  let text = '';
  const cursorHistory = new Map<string, number>();

  const abortCurrent = (): void => {
    generation += 1;
    inflight?.abort();
    inflight = null;
  };

  return {
    clear() { abortCurrent(); text = ''; },                    // 保留 noteId 与光标记录
    switchSession(next: string) {                              // 全部重置
      abortCurrent(); text = ''; cursorHistory.clear(); noteId = next;
    },
    get id() { return noteId; },
    get generation() { return generation; },
  };
}
```

### 2. 模块共享 + 引用计数：`createSharedComposable`

侧栏和工具栏同时消费笔记列表时，只保留一份 IPC 订阅：

```ts
// src/renderer/src/composables/createSharedComposable.ts
import { onMounted, onUnmounted } from 'vue';

export interface SharedResource<T> {
  state: T;
  start(generation: number): void | (() => void) | Promise<void | (() => void)>;
}

export function createSharedComposable<T>(factory: () => SharedResource<T>): () => T {
  let resource: SharedResource<T> | null = null;
  let refs = 0;
  let generation = 0;
  let startSeq = 0;
  let cleanup: (() => void) | void;

  return function useShared(): T {
    resource ??= factory();
    const current = resource;

    onMounted(() => {
      refs += 1;
      if (refs === 1) {
        const seq = ++startSeq;
        void Promise.resolve(current.start(generation)).then((dispose) => {
          if (seq !== startSeq) dispose?.();
          else cleanup = dispose;
        });
      }
    });

    onUnmounted(() => {
      refs = Math.max(0, refs - 1);
      if (refs === 0) {
        startSeq += 1;
        generation += 1; // 在途请求代际失效，返回结果直接丢弃
        cleanup?.();
        cleanup = undefined;
      }
    });

    return current.state;
  };
}
```

---

## 三、竞态实测：慢快照覆盖新事件与 `eventTick` 调和

NoteDesk 冷启动时，页面挂载后先订阅状态推送，再调 `getStatus()` 拉快照。如果快照请求发出时是 `connecting`，返回前主进程已推送 `ready`，慢返回的旧快照就会把界面改回「连接中」。

![「先订阅、再拉快照」的慢回包竞态与单调 eventTick 调和](/figures/electron/race-reconciler.svg)

把下面这段保存为 `race.mjs` 直接运行，对比有无守卫的结果：

```js
let resolveSnapshot;
const slowSnapshot = new Promise((r) => { resolveSnapshot = r; });

// ❌ 无守卫：快照返回时不检查期间是否有新事件
let rawUI = 'unknown';
let rawTick = 0;
const applyRaw = (s) => { rawTick++; rawUI = s; };
async function syncRaw() { rawUI = await slowSnapshot; }

// ✅ eventTick 调和器：拉取在途期间 tick 变了就丢弃快照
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
applyRaw('ready');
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

冷启动还有第二个坑：挂载时 WebSocket 尚未握手，直接拉快照会报错。完整调和器用 `whenReady()` 等待首个 `ready` 事件再发起快照：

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
      stop = deps.subscribe(applyEvent); // 1. 先订阅
      void this.whenReady().then(syncSnapshot).catch(() => undefined); // 2. 就绪后再拉快照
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

---

## 四、流式 UI：`snapshot` + `delta` 原地追加与终态解耦

给 NoteDesk 加 AI 摘要时，每吐一个字就重拷贝整条消息列表会造成严重掉帧。协议拆成两类帧：**`snapshot`** 建立结构与周期校准，**`delta`** 携带 `cumulativeLength` 做原地追加。

![流式消息投影：Snapshot 锚定、Delta 原地追加、漏帧检测与终态解耦](/figures/electron/stream-snapshot-delta.svg)

用一个 4 帧序列跑通投影逻辑，第 3 帧故意制造漏帧：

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
onFrame({ type: 'delta', text: '!!', cumulativeLength: 9 }); // 本地 4 + 2 ≠ 9，判定漏帧
onFrame({ type: 'snapshot', text: '你好世界!!' });           // 周期快照校准恢复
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

**终态与发送 RPC 返回解耦**：`complete` 事件可能先于 `send` 的 RPC Promise 返回到达。解锁输入框要以终态事件为准，迟到的 RPC 异常不能重复报错：

```ts
// src/renderer/src/features/notes/model/stream-summary.ts
import { reactive, ref } from 'vue';

export interface SummaryFrame {
  noteId: string;
  turnId: string;
  type: 'snapshot' | 'delta' | 'complete' | 'error' | 'cancelled';
  text: string;
  cumulativeLength?: number;
}

export function createStreamSummary(noteId: string, onFrame: (cb: (f: SummaryFrame) => void) => () => void) {
  const part = reactive({ text: '' });
  const running = ref(false);
  const finished = new Set<string>();
  let activeTurn: string | null = null;
  let needsResync = false;

  const stop = onFrame((f) => {
    if (f.noteId !== noteId || f.turnId !== activeTurn || finished.has(f.turnId)) return;
    if (f.type === 'snapshot') {
      part.text = f.text;
      needsResync = false;
    } else if (f.type === 'delta') {
      if (needsResync || f.cumulativeLength !== part.text.length + f.text.length) needsResync = true;
      else part.text += f.text; // 原地追加，仅更新当前文本节点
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

---

## 五、语义化 Token、无闪烁主题与双层惰性 i18n

### 1. Tailwind v4 语义 Token

业务组件禁止散落 `#fff`、`text-gray-700` 等硬编码色值，统一使用 `@app/ui` 的语义变量：

```css
/* src/renderer/src/styles/tokens.css */
@import 'tailwindcss';
@custom-variant dark (&:where(.dark, .dark *));

:root {
  --bg-surface: #f5f6f8; --text-primary: #17191d; --accent: #2563eb; --on-accent: #fff;
}
.dark {
  --bg-surface: #181b22; --text-primary: #f2f4f8; --accent: #3b82f6; --on-accent: #fff;
}

@theme inline {
  --color-surface: var(--bg-surface);
  --color-label-primary: var(--text-primary);
  --color-accent: var(--accent);
  --color-on-accent: var(--on-accent);
}
```

`<Teleport to="body">` 挂载的弹层脱离了组件 DOM 层级，吃不到 `<style scoped>`，其样式必须写在全局 CSS 中。

### 2. 挂载前注入主题 + 双层字典 i18n

主进程在 URL 上带 `?theme=dark&locale=zh-CN`，入口在 `mount` 前同步设置 `.dark`，并按需合并基础字典与领域字典：

```ts
// src/renderer/src/i18n/index.ts
import { createI18n } from 'vue-i18n';

export type Locale = 'zh-CN' | 'en-US';
type Dict = Record<string, string>;

const base: Record<Locale, Dict> = {
  'zh-CN': { 'common.save': '保存', 'common.cancel': '取消' },
  'en-US': { 'common.save': 'Save', 'common.cancel': 'Cancel' },
};
const loaders: Record<Locale, () => Promise<{ default: Dict }>> = {
  'zh-CN': () => import('./locales/zh-CN/notes'),
  'en-US': () => import('./locales/en-US/notes'),
};

export async function createLazyI18n(locale: Locale) {
  const domain = (await loaders[locale]()).default;
  const fallback = locale === 'zh-CN' ? domain : (await loaders['zh-CN']()).default;
  return createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: {
      [locale]: { ...base[locale], ...domain },       // 领域同名键优先覆盖
      'zh-CN': { ...base['zh-CN'], ...fallback },
    },
  });
}
```

```ts
// src/renderer/src/main.ts
const q = new URLSearchParams(location.search);
document.documentElement.classList.toggle('dark', q.get('theme') === 'dark');
const locale = q.get('locale') === 'en-US' ? 'en-US' : 'zh-CN';
createApp(App).use(await createLazyI18n(locale)).mount('#app');
```
