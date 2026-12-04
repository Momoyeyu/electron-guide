---
title: 现代渲染层组件、状态流与竞态守卫
description: 以 Vue 3 script setup 为例讲透声明式渲染、ref/computed/watch、Composable 抽离，以及单调版本号防慢回包竞态模板。
module: electron
order: 3
tags: [Vue 3, 响应式, Composable, 竞态守卫, 流式 UI]
---

渲染层负责将状态映射为界面。声明式组件框架通过响应式系统自动追踪依赖，开发者只需修改状态，框架负责高效更新 DOM。

## 一、声明式组件模型：Vue 3 `<script setup>`

一个单文件组件（`.vue`）由脚本逻辑、模板结构与局部样式组成：

```vue
<script setup lang="ts">
import { ref, computed } from 'vue';

// 1. 响应式状态：ref 包装基本类型或对象，通过 .value 读写
const count = ref(0);
const multiplier = ref(2);

// 2. 派生状态：computed 缓存计算结果，依赖变化时自动重算
const doubled = computed(() => count.value * multiplier.value);

// 3. 修改状态的方法
function increment(): void {
  count.value += 1;
}
</script>

<template>
  <div class="counter">
    <p>Count: {{ count }} · Doubled: {{ doubled }}</p>
    <button @click="increment">Increment</button>
  </div>
</template>
```

### 核心概念对照

| API | 作用 | 关键注意点 |
|---|---|---|
| `ref(value)` | 创建响应式引用 | JS 中通过 `.value` 访问；`<template>` 中自动解包 |
| `reactive(obj)` | 创建深层响应式对象 | 整体替换引用会丢失响应性，优先用 `ref` |
| `computed(fn)` | 派生只读状态 | 保持纯函数，内部禁止修改其他状态或执行副作用 |
| `watch(source, cb)` | 监听状态变化并执行副作用 | 用于发起请求、写本地存储；避免用 `watch` 模拟 `computed` |
| `onMounted` / `onUnmounted` | 组件挂载与卸载钩子 | 在挂载时注册 IPC 订阅，在卸载时调用清理函数 |

---

## 二、用 Composable 抽离状态逻辑

将跨组件复用或与 UI 解耦的异步逻辑抽离为 `useXxx` 函数（Composable），放入 `src/renderer/src/composables/`。

### 竞态问题：慢回包覆盖新状态

```text
t0: 用户输入 "a"    → 发起请求 A（耗时 800ms）
t1: 用户输入 "ab"   → 发起请求 B（耗时 100ms）
t2: 请求 B 返回     → UI 显示 "ab" 的结果
t3: 请求 A 返回     → 慢回包把 UI 覆盖回 "a" 的旧结果（Bug）
```

### 解决方案：单调递增版本号 + `AbortController`

每次发起新请求时递增版本号 `tick`，仅允许最新版本号的结果写入状态；同时取消前一个仍在传输的请求以释放连接。

---

## 三、拿来即用：带竞态守卫的搜索 Composable 模板

```ts
// src/renderer/src/composables/useGuardedRequest.ts
import { ref, onUnmounted, type Ref } from 'vue';

export interface GuardedRequestState<T> {
  data: Ref<T | null>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
}

export function useGuardedRequest<TInput, TOutput>(
  fetcher: (input: TInput, signal: AbortSignal) => Promise<TOutput>,
) {
  const data = ref<TOutput | null>(null) as Ref<TOutput | null>;
  const loading = ref(false);
  const error = ref<string | null>(null);

  // 单调递增版本号：只有等于当前最新 tick 的回包才允许写入
  let latestTick = 0;
  let activeController: AbortController | null = null;

  async function execute(input: TInput): Promise<void> {
    const tick = ++latestTick;

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    loading.value = true;
    error.value = null;

    try {
      const result = await fetcher(input, controller.signal);
      if (tick !== latestTick) return; // 丢弃过期响应
      data.value = result;
    } catch (err: unknown) {
      if (tick !== latestTick) return;
      if (err instanceof Error && err.name === 'AbortError') return;
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (tick === latestTick) {
        loading.value = false;
      }
    }
  }

  function reset(): void {
    latestTick += 1;
    activeController?.abort();
    data.value = null;
    error.value = null;
    loading.value = false;
  }

  onUnmounted(() => {
    latestTick += 1;
    activeController?.abort();
  });

  return { data, loading, error, execute, reset };
}
```

---

## 四、流式 UI 更新：带守卫的 IPC 订阅模板

处理主进程推送的流式数据（如日志、生成式文本）时，同样需要保证：切换会话时旧会话的流事件不会写入新会话，组件卸载后订阅被清理。

```ts
// src/renderer/src/composables/useSessionStream.ts
import { ref, onUnmounted } from 'vue';

interface StreamChunk {
  sessionId: string;
  delta: string;
}

export function useSessionStream() {
  const activeSessionId = ref<string | null>(null);
  const streamedText = ref('');

  // 注册一次全局监听，通过 sessionId 过滤
  const stopListening = window.api.on('session:stream', (chunk: StreamChunk) => {
    if (chunk.sessionId !== activeSessionId.value) return;
    streamedText.value += chunk.delta;
  });

  function switchSession(sessionId: string): void {
    activeSessionId.value = sessionId;
    streamedText.value = '';
  }

  onUnmounted(() => {
    stopListening();
  });

  return { activeSessionId, streamedText, switchSession };
}
```

---

## 五、渲染层性能与状态规范

- **列表 `key` 使用稳定唯一 ID**：`v-for="item in list" :key="item.id"`，避免使用数组下标作为动态列表的 key。
- **大列表虚拟滚动**：超过数百行的日志或聊天记录使用虚拟列表组件，限制 DOM 节点总数。
- **避免深层 `watch` 滥用**：优先用 `computed` 表达派生数据；仅在需要触发 I/O 或跨进程通知时使用 `watch`。
- **防抖与节流**：高频输入事件（搜索框、窗口缩放同步）在渲染层做 `debounce`（如 150ms），减少不必要的 IPC 与后端查询。
