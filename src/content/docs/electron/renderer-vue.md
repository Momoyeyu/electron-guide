---
title: Vue 3 与状态分层
description: 单文件组件核心语法、领域分层、三级状态生命周期与主题多语言基建。
module: electron
order: 5
badge: 渲染层
tags: [Vue 3, Composable, 状态分层, 设计 Token, i18n]
---

手动操作 DOM 同步复杂状态容易漏改分支。Vue 3 通过响应式依赖追踪自动完成局部 DOM 更新，配合 Composable 把状态逻辑从视图中剥离出来独立测试。

## 单文件组件核心语法

`<script setup>` 中的顶层变量直接暴露给 `<template>`：

```vue
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { pickWorkspaceDirectory, onWorkspaceChanged } from '../bridges/workspaceBridge';

const props = defineProps<{ readonly?: boolean }>();
const emit = defineEmits<{ changed: [path: string] }>();

const workspacePath = ref('');
const picking = ref(false);
const hasWorkspace = computed(() => workspacePath.value.length > 0);
let stop: (() => void) | undefined;

async function onPick(): Promise<void> {
  if (props.readonly || picking.value) return;
  picking.value = true;
  try {
    const dir = await pickWorkspaceDirectory('选择工作区');
    if (dir) workspacePath.value = dir;
  } finally {
    picking.value = false;
  }
}

onMounted(() => {
  stop = onWorkspaceChanged((path) => {
    workspacePath.value = path;
    emit('changed', path);
  });
});
onUnmounted(() => stop?.());
</script>

<template>
  <div class="flex items-center gap-sm">
    <button :disabled="picking || readonly" class="bg-accent text-on-accent rounded-md" @click="onPick">
      选择目录
    </button>
    <span v-if="hasWorkspace" class="text-label-primary">{{ workspacePath }}</span>
    <span v-else class="text-label-secondary">未选择工作区</span>
  </div>
</template>
```

`ref` 在脚本内用 `.value` 读写、模板自动解包；`computed` 缓存派生值；`:disabled` 绑定属性，`@click` 监听事件；`v-if` 控制挂载，列表 `v-for` 必须配唯一 `:key`。

## 渲染层领域分层

按职责划分目录，页面只负责装配：

- `pages/`：组装组件、安装订阅、做跨领域接线。
- `features/<domain>/{api,model,ui}/`：`model/` 放纯 TS 状态与事件聚合，不依赖 `.vue`。
- `bridges/`：唯一跨进程出口，封装 `window.desktopApi` 与异常转换。
- `composables/`、`i18n/`、`styles/`：跨域复用逻辑、字典与全局 Token。

## 状态生命周期层级

| 层级 | 典型状态 | 释放规则 |
|---|---|---|
| 组件实例级 | 输入草稿、展开态 | `onUnmounted` 取消请求与订阅 |
| 会话实例级 | 当前对话正文、执行中 Turn | 区分清空内容与切换会话 |
| 模块共享加引用计数 | 侧栏列表、全局连接状态 | 首个挂载订阅水合，最后卸载退订并递增代际 |

会话实例中，「清空当前内容」与「切换到另一会话」的重置范围不同，必须分开实现：

```ts
export function createConversationSession(initialId: string) {
  let sessionId = initialId;
  let generation = 0;
  let inflight: AbortController | null = null;
  let text = '';
  const scrollPositions = new Map<string, number>();

  const abortCurrent = (): void => {
    generation += 1;
    inflight?.abort();
    inflight = null;
  };

  return {
    clear() { abortCurrent(); text = ''; },
    switchSession(next: string) {
      abortCurrent(); text = ''; scrollPositions.clear(); sessionId = next;
    },
    get id() { return sessionId; },
    get generation() { return generation; },
  };
}
```

## 引用计数共享状态

多个组件同时消费会话列表时，只保留一份 IPC 订阅，无消费者时彻底释放并使在途请求失效：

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
        generation += 1;
        cleanup?.();
        cleanup = undefined;
      }
    });

    return current.state;
  };
}
```

## 主题与设计令牌

业务组件禁止散落硬编码色值，统一使用 `@app/ui` 语义变量与 Tailwind v4 `@theme`：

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

`<Teleport to="body">` 挂载的浮层脱离了组件 DOM 层级，其共用样式必须写在全局 CSS 中。

## 双层惰性多语言

主进程在加载 URL 上带 `?theme=dark&locale=zh-CN`，入口在 `mount` 前同步写入 `.dark` 并按需合并基础字典与领域字典：

```ts
// src/renderer/src/i18n/index.ts
import { createI18n } from 'vue-i18n';

export type Locale = 'zh-CN' | 'en-US';
type Dict = Record<string, string>;

const base: Record<Locale, Dict> = {
  'zh-CN': { 'common.confirm': '确认', 'common.cancel': '取消' },
  'en-US': { 'common.confirm': 'Confirm', 'common.cancel': 'Cancel' },
};
const loaders: Record<Locale, () => Promise<{ default: Dict }>> = {
  'zh-CN': () => import('./locales/zh-CN/workbench'),
  'en-US': () => import('./locales/en-US/workbench'),
};

export async function createLazyI18n(locale: Locale) {
  const domain = (await loaders[locale]()).default;
  const fallback = locale === 'zh-CN' ? domain : (await loaders['zh-CN']()).default;
  return createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: {
      [locale]: { ...base[locale], ...domain },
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
