---
title: 渲染层实战：Vue 3、分层状态生命周期与流式 UI
description: 掌握 Vue 3 script setup 与响应式机制、渲染层领域分层、三级状态生命周期、单调 eventTick 状态调和器、高频流式投影模型与无闪烁主题/双层 i18n。
module: electron
order: 3
badge: 高频实战
tags: [Vue 3, Composable, 状态生命周期, eventTick, 流式 UI, 设计 Token, i18n]
---

渲染层负责将跨进程状态映射为交互界面。Vue 3 通过基于 `Proxy` 的响应式依赖追踪自动完成局部 DOM 更新；工业级桌面界面在此基础上叠加明确的领域分层、状态生命周期边界、竞态调和器与流式增量投影。

## 一、Vue 3 `<script setup lang="ts">` 核心机制

### 1. 单文件组件（SFC）三段结构

`.vue` 文件将逻辑、模板与局部样式集中在同一编译单元。`<script setup>` 中的顶层变量、函数与导入直接暴露给 `<template>`：

```vue
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

// 1. Props：父组件传入的只读输入；Emits：向父组件派发的类型化事件
const props = defineProps<{ conversationKey: string; readonly?: boolean }>();
const emit = defineEmits<{ submitted: [text: string] }>();

// 2. 响应式状态 ref：脚本内通过 .value 读写，模板中自动解包
const draft = ref('');
const sending = ref(false);

// 3. 派生状态 computed：缓存计算结果，仅在依赖变化时重算
const canSubmit = computed(() => !props.readonly && !sending.value && draft.value.trim().length > 0);

// 4. watch：监听状态变化并执行副作用（切换会话时清空草稿）
watch(
  () => props.conversationKey,
  () => {
    draft.value = '';
  },
);

async function onSubmit(): Promise<void> {
  if (!canSubmit.value) return;
  const text = draft.value.trim();
  sending.value = true;
  try {
    emit('submitted', text);
    draft.value = '';
  } finally {
    sending.value = false;
  }
}

onMounted(() => console.log('composer mounted'));
onUnmounted(() => console.log('composer unmounted'));
</script>

<template>
  <form class="flex gap-sm" @submit.prevent="onSubmit">
    <input v-model="draft" :disabled="readonly" placeholder="输入消息" class="bg-surface text-primary rounded-md" />
    <button type="submit" :disabled="!canSubmit" class="bg-accent text-on-accent rounded-md">发送</button>
  </form>
</template>
```

### 2. 4 类高频模板指令

| 写法 | 语义 | 工程要点 |
|---|---|---|
| `{{ expr }}` | 文本插值 | 自动 HTML 转义防 XSS；避免使用 `v-html` 渲染未消毒内容 |
| `:prop="expr"`（`v-bind`） | 动态绑定 DOM 属性或子组件 Prop | 如 `:disabled="!canSubmit"`、` :key="item.id"` |
| `@event="fn"`（`v-on`） | 监听 DOM 或组件 `emit` 事件 | 如 `@click="onSubmit"`、`@submit.prevent="onSubmit"` |
| `v-if` / `v-for` / `v-model` | 条件挂载 / 列表渲染 / 双向绑定 | `v-for` 必须使用稳定唯一 `:key`，禁止用数组下标 |

### 3. Composable（组合式函数）的本质

以 `use` 开头的 `.ts` 函数，内部组合 `ref` / `computed` / `watch` / 生命周期钩子，将有状态逻辑从 `.vue` 视图中剥离。视图只负责模板声明，状态转移、事件聚合与竞态守卫可在 Node 环境下直接用 Vitest 测试。

---

## 二、渲染层领域分层拓扑

本地工作台运行在 `app://bundle` 独立 Origin 下，目录按职责严格划分：

```text
src/renderer/src/
├── pages/                     # 页面壳：仅做组件装配、生命周期接线与跨领域编排
├── features/<domain>/         # 按业务域划分（conversations / workspace / runtime / settings）
│   ├── api/                   # 对外公开入口（按需导出，禁止急切加载全部 UI 的 barrel）
│   ├── model/                 # 状态模型、事件聚合、调和器（纯 TS，零 Vue SFC 依赖）
│   └── ui/                    # 领域私有 Vue 组件
├── bridges/                   # 唯一跨进程出口：封装 window.desktopApi，统一异常转换与 Mock 锚点
├── composables/               # 跨域复用 Composable（引用计数共享、请求守卫）
├── i18n/                      # 双层惰性多语言字典
└── styles/                    # 全局 CSS 变量、Tailwind @theme 与 Teleport 浮层样式
```

---

## 三、三种状态生命周期层级与完整模板

修改状态前先明确其所有者与存活周期：

| 层级 | 典型场景 | 生命周期规则 |
|---|---|---|
| **1. 组件 / 页签实例级** | 输入框草稿、下拉展开态、单个连接面板 | 每次组件挂载创建独立状态；`onUnmounted` 释放订阅与计时器 |
| **2. 会话实例级** | 对话消息流、当前 Turn 执行态、会话内上下文缓存 | 随 `conversationKey` 切换重置执行态；「清空内容 `clear`」与「切换会话 `switchSession`」重置范围严格区分 |
| **3. 模块共享 + 引用计数级** | 侧栏会话列表、全局运行时连接状态 | 首个消费者挂载时订阅并水合；最后一个消费者卸载时退订并递增代际使在途请求失效 |

### 1. 组件 / 页签实例级：带竞态守卫的请求

```ts
// src/renderer/src/composables/useGuardedRequest.ts
import { onUnmounted, ref, type Ref } from 'vue';

export function useGuardedRequest<TInput, TOutput>(
  fetcher: (input: TInput, signal: AbortSignal) => Promise<TOutput>,
) {
  const data = ref<TOutput | null>(null) as Ref<TOutput | null>;
  const loading = ref(false);
  const error = ref<string | null>(null);
  let latestTick = 0;
  let controller: AbortController | null = null;

  async function execute(input: TInput): Promise<void> {
    const tick = ++latestTick;
    controller?.abort();
    controller = new AbortController();
    loading.value = true;
    error.value = null;
    try {
      const result = await fetcher(input, controller.signal);
      if (tick === latestTick) data.value = result;
    } catch (err) {
      if (tick !== latestTick || (err instanceof Error && err.name === 'AbortError')) return;
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (tick === latestTick) loading.value = false;
    }
  }

  onUnmounted(() => {
    latestTick += 1;
    controller?.abort();
  });

  return { data, loading, error, execute };
}
```

### 2. 会话实例级：`clear` 与 `switchSession` 的区分

会话实例持有两类状态：**对话执行状态**（消息、流式缓冲、当前 `turnId`）与**跨对话观察索引**（如已读位置、插件名称缓存）。清空当前对话仅重置前者；切换会话需同时取消在途流并重置会话级上下文：

```ts
export function createConversationSession(initialKey: string) {
  let conversationKey = initialKey;
  let activeTurnId: string | null = null;
  let generation = 0;
  let abortController: AbortController | null = null;
  const messages: string[] = [];
  const readMarkers = new Map<string, number>();

  function cancelInFlight(): void {
    generation += 1;
    abortController?.abort();
    abortController = null;
    activeTurnId = null;
  }

  return {
    /** 清空当前会话正文：保留会话身份与跨会话观察缓存 */
    clear(): void {
      cancelInFlight();
      messages.length = 0;
    },
    /** 切换到另一会话：重置正文、执行代际与当前会话绑定的观察状态 */
    switchSession(nextKey: string): void {
      cancelInFlight();
      messages.length = 0;
      readMarkers.clear();
      conversationKey = nextKey;
    },
    get key(): string {
      return conversationKey;
    },
    get generation(): number {
      return generation;
    },
  };
}
```

### 3. 模块共享 + 引用计数级：`createSharedComposable`

侧栏、标题栏与设置面板可能同时消费会话列表。使用工厂创建带引用计数的共享 Composable，确保任意时刻只有一份 IPC 订阅，且在无消费者时彻底释放：

```ts
// src/renderer/src/composables/createSharedComposable.ts
import { onMounted, onUnmounted } from 'vue';

export interface SharedResource<T> {
  state: T;
  start(generation: number): void | (() => void) | Promise<void | (() => void)>;
  isCurrent(generation: number): boolean;
}

export function createSharedComposable<T>(createResource: () => SharedResource<T>): () => T {
  let resource: SharedResource<T> | null = null;
  let refCount = 0;
  let generation = 0;
  let cleanup: (() => void) | void;
  let startSeq = 0;

  return function useShared(): T {
    if (!resource) {
      resource = createResource();
      generation = 0;
    }
    const current = resource;

    onMounted(() => {
      refCount += 1;
      if (refCount === 1) {
        const gen = generation;
        const seq = ++startSeq;
        void Promise.resolve(current.start(gen)).then((dispose) => {
          // 若在 start 异步完成前已全部卸载，立即执行刚返回的清理函数
          if (seq !== startSeq) {
            dispose?.();
          } else {
            cleanup = dispose;
          }
        });
      }
    });

    onUnmounted(() => {
      refCount = Math.max(0, refCount - 1);
      if (refCount === 0) {
        startSeq += 1;
        generation += 1; // 递增代际：所有在途拉取结果自动作废
        cleanup?.();
        cleanup = undefined;
      }
    });

    return current.state;
  };
}
```

---

## 四、冷启动 `whenReady` 守卫与单调 `eventTick` 状态调和器

### 两类经典竞态

1. **冷启动未就绪**：工作台挂载时主进程与 Runtime Kernel 的 WebSocket 尚未握手，立即拉取会报连接未就绪。
2. **快照与实时事件竞态**：
   - 先 `await getStatus()` 再订阅 → 拉取期间的跳变丢失；
   - 先订阅再 `await getStatus()` → 慢返回的旧快照覆盖已到达的新事件。

### 完整实现：`createStatusReconciler`

在「先订阅、再拉快照」的基础上引入单调递增 `eventTick`：每收到一次实时推送即推进版本号；快照发起时记录 `tickAtRequest`，返回时若版本号已变化，说明快照已过时，直接丢弃。

```ts
// src/renderer/src/features/runtime/model/status-reconciler.ts
export type ConnectionPhase = 'connecting' | 'ready' | 'unavailable' | 'transitioning';

export interface RuntimeStatus {
  phase: ConnectionPhase;
  generation: number;
  detail?: string;
}

export interface StatusReconcilerDeps<T> {
  fetchSnapshot: () => Promise<T>;
  subscribe: (onEvent: (value: T) => void) => () => void;
  isReady: (value: T) => boolean;
  onChange: (value: T) => void;
}

export function createStatusReconciler<T>(deps: StatusReconcilerDeps<T>) {
  let eventTick = 0;
  let latestValue: T | null = null;
  let unsubscribe: (() => void) | null = null;
  let syncPromise: Promise<void> | null = null;
  let readyWaiters: Array<() => void> = [];
  let disposed = false;

  function applyEvent(value: T): void {
    if (disposed) return;
    eventTick += 1;
    latestValue = value;
    deps.onChange(value);
    if (deps.isReady(value) && readyWaiters.length > 0) {
      const waiters = readyWaiters;
      readyWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  async function syncFromSnapshot(): Promise<void> {
    if (disposed) return;
    const tickAtRequest = eventTick;
    const snapshot = await deps.fetchSnapshot();
    if (disposed) return;
    // 拉取在途期间有实时事件到达：快照已过时，以实时事件为准
    if (eventTick === tickAtRequest) {
      latestValue = snapshot;
      deps.onChange(snapshot);
      if (deps.isReady(snapshot) && readyWaiters.length > 0) {
        const waiters = readyWaiters;
        readyWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
  }

  return {
    /** 1. 先订阅实时事件，2. 若当前未就绪则等待 ready，3. 发起快照调和 */
    start(): void {
      unsubscribe = deps.subscribe(applyEvent);
      syncPromise = this.whenReady()
        .then(() => syncFromSnapshot())
        .catch(() => undefined);
    },

    whenReady(): Promise<void> {
      if (latestValue && deps.isReady(latestValue)) return Promise.resolve();
      return new Promise((resolve) => readyWaiters.push(resolve));
    },

    refresh(): Promise<void> {
      return syncFromSnapshot();
    },

    async dispose(): Promise<void> {
      disposed = true;
      unsubscribe?.();
      unsubscribe = null;
      readyWaiters = [];
      await syncPromise;
    },
  };
}
```

---

## 五、高频流式消息投影模型：`useStreamConversation`

Runtime Kernel 推送两类消息帧：**全量帧 `snapshot`**（首帧、新结构块出现、周期性校准）与**增量帧 `delta`**（连续文本追加，携带 `cumulativeLength` 校验连续性）。渲染层按 `conversationKey + turnId` 过滤并原地追加，避免每帧深拷贝整条消息列表。

### 终态与发送 RPC 返回解耦

在网络与跨进程调度中，`complete` / `error` / `cancelled` 事件可能先于 `conversations.send` 的 RPC Promise 返回到达。输入框解锁与 `running` 状态复位**必须以终态事件为准**；发送 RPC 的返回仅用于捕获「请求未能被服务端受理」的失败（如 `RuntimeUnavailableError`），且需检查该 Turn 是否已有终态，防止重复报错。

```ts
// src/renderer/src/features/conversations/model/stream-conversation.ts
import { reactive, ref } from 'vue';
import { sendConversationMessage, onConversationFrame } from '../../../bridges/conversationBridge';

export interface MessagePart {
  id: string;
  kind: 'text' | 'reasoning' | 'tool';
  text: string;
}

export type ConversationFrame =
  | { type: 'snapshot'; conversationKey: string; turnId: string; parts: MessagePart[] }
  | {
      type: 'delta';
      conversationKey: string;
      turnId: string;
      partId: string;
      kind: 'text' | 'reasoning';
      text: string;
      cumulativeLength: number;
    }
  | { type: 'complete' | 'error' | 'cancelled'; conversationKey: string; turnId: string; message?: string };

export function createStreamConversation(conversationKey: string) {
  const parts = reactive<MessagePart[]>([]);
  const running = ref(false);
  const terminalError = ref<string | null>(null);

  let activeTurnId: string | null = null;
  const partIndex = new Map<string, MessagePart>();
  const textLengths = new Map<string, number>();
  const finishedTurns = new Set<string>();
  let needsResync = false;

  function resetBuffer(): void {
    parts.splice(0, parts.length);
    partIndex.clear();
    textLengths.clear();
    needsResync = false;
  }

  function applyFrame(frame: ConversationFrame): void {
    if (frame.conversationKey !== conversationKey) return;
    if (frame.turnId !== activeTurnId || finishedTurns.has(frame.turnId)) return;

    switch (frame.type) {
      case 'snapshot': {
        resetBuffer();
        for (const part of frame.parts) {
          const copy: MessagePart = { ...part };
          parts.push(copy);
          partIndex.set(part.id, copy);
          textLengths.set(part.id, part.text.length);
        }
        break;
      }
      case 'delta': {
        const target = partIndex.get(frame.partId);
        const expected = textLengths.get(frame.partId);
        if (!target || expected === undefined || frame.cumulativeLength !== expected + frame.text.length) {
          // 漏帧或乱序：标记失同步，等待下一帧周期性 snapshot 校准，禁止盲目拼接
          needsResync = true;
          return;
        }
        if (needsResync) return;
        // 原地修改 reactive 对象的字符串字段，仅触发该文本节点的局部更新
        target.text += frame.text;
        textLengths.set(frame.partId, frame.cumulativeLength);
        break;
      }
      case 'complete': {
        finishedTurns.add(frame.turnId);
        running.value = false;
        break;
      }
      case 'cancelled': {
        finishedTurns.add(frame.turnId);
        running.value = false;
        break;
      }
      case 'error': {
        finishedTurns.add(frame.turnId);
        running.value = false;
        terminalError.value = frame.message ?? 'Turn failed';
        break;
      }
    }
  }

  const stop = onConversationFrame(applyFrame);

  return {
    parts,
    running,
    terminalError,
    async send(turnId: string, text: string): Promise<void> {
      resetBuffer();
      terminalError.value = null;
      activeTurnId = turnId;
      running.value = true;
      try {
        await sendConversationMessage({ conversationKey, turnId, text });
      } catch (err) {
        // 若终态事件已先行到达，忽略迟到的 RPC 结果
        if (finishedTurns.has(turnId)) return;
        finishedTurns.add(turnId);
        running.value = false;
        terminalError.value = err instanceof Error ? err.message : String(err);
      }
    },
    dispose(): void {
      stop();
    },
  };
}
```

---

## 六、语义化设计 Token、无闪烁主题与双层惰性 i18n

### 1. `@app/ui` 设计系统与 Tailwind v4 Token 纪律

所有颜色、字号、圆角统一由设计系统 `@app/ui` 的 CSS 变量与 Tailwind v4 `@theme` 语义类驱动。业务侧禁止散落硬编码色值（如 `#ffffff`、`text-gray-700`），禁止通过 `<style scoped>` 覆盖 `@app/ui` 组件内部样式；规格差异应收敛到设计系统组件的 `variant` / `size` 属性中演进。

```css
/* src/renderer/src/styles/tokens.css */
@import 'tailwindcss';

@custom-variant dark (&:where(.dark, .dark *));

:root {
  --app-bg-primary: #ffffff;
  --app-bg-surface: #f5f6f8;
  --app-text-primary: #17191d;
  --app-text-secondary: #5b6270;
  --app-accent: #2563eb;
  --app-on-accent: #ffffff;
  --app-radius-md: 8px;
  --app-space-sm: 8px;
}

.dark {
  --app-bg-primary: #0f1115;
  --app-bg-surface: #181b22;
  --app-text-primary: #f2f4f8;
  --app-text-secondary: #9aa3b2;
  --app-accent: #3b82f6;
  --app-on-accent: #ffffff;
}

@theme inline {
  --color-primary: var(--app-bg-primary);
  --color-surface: var(--app-bg-surface);
  --color-accent: var(--app-accent);
  --color-on-accent: var(--app-on-accent);
  --color-label-primary: var(--app-text-primary);
  --color-label-secondary: var(--app-text-secondary);
  --radius-md: var(--app-radius-md);
  --spacing-sm: var(--app-space-sm);
}
```

业务组件统一使用 `bg-primary`、`bg-surface`、`text-label-primary`、`text-label-secondary`、`rounded-md` 等语义类。

### 2. URL `?theme=` 挂载前同步注入与 Teleport 浮层

独立 Origin 的本地工作台无法读取远端网页 Cookie 中的主题设置，由主进程在加载 URL 上附加 `?theme=dark&locale=zh-CN`，入口脚本在 `createApp().mount()` 之前同步写入 `<html class="dark">`：

```ts
// src/renderer/src/main.ts
import { createApp } from 'vue';
import App from './App.vue';
import './styles/tokens.css';
import { createLazyI18n } from './i18n';

const params = new URLSearchParams(window.location.search);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const locale = params.get('locale') === 'en-US' ? 'en-US' : 'zh-CN';
document.documentElement.classList.toggle('dark', theme === 'dark');

async function bootstrap(): Promise<void> {
  const i18n = await createLazyI18n(locale);
  createApp(App).use(i18n).mount('#app');
}

void bootstrap();
```

通过 `<Teleport to="body">` 挂载的菜单、浮卡与弹窗脱离了组件 DOM 层级，无法命中组件 `<style scoped>` 的 `data-v-*` 选择器，其共用外观样式必须定义在全局样式文件（如 `styles/overlays.css`）中。

### 3. 基础字典 + 领域字典合并的 `createLazyI18n`

采用双层惰性字典：先加载与宿主共享的基础字典 `baseMessages`，再按需动态导入当前语言的工作台领域字典并深合并（领域同名子键优先覆盖），避免首屏打包全部语种与全部领域词条。

```ts
// src/renderer/src/i18n/index.ts
import { createI18n } from 'vue-i18n';

export type AppLocale = 'zh-CN' | 'en-US';
type MessageTree = { [key: string]: string | MessageTree };

const baseMessages: Record<AppLocale, MessageTree> = {
  'zh-CN': { common: { confirm: '确认', cancel: '取消', retry: '重试' } },
  'en-US': { common: { confirm: 'Confirm', cancel: 'Cancel', retry: 'Retry' } },
};

const domainLoaders: Record<AppLocale, () => Promise<{ default: MessageTree }>> = {
  'zh-CN': () => import('./locales/zh-CN/workbench'),
  'en-US': () => import('./locales/en-US/workbench'),
};

function mergeMessages(base: MessageTree, override: MessageTree): MessageTree {
  const out: MessageTree = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const prev = out[key];
    if (typeof value === 'object' && typeof prev === 'object' && prev !== null) {
      out[key] = mergeMessages(prev, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export async function createLazyI18n(locale: AppLocale) {
  const domain = (await domainLoaders[locale]()).default;
  const fallbackDomain = locale === 'zh-CN' ? domain : (await domainLoaders['zh-CN']()).default;

  return createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: {
      [locale]: mergeMessages(baseMessages[locale], domain),
      'zh-CN': mergeMessages(baseMessages['zh-CN'], fallbackDomain),
    },
  });
}
```

视图与组件中统一使用 `$t('namespace.key')` 渲染文案；E2E 断言锁定状态与语义角色，不绑定随语言切换变化的文本。
