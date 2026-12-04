---
title: 分层测试与自动化质量门禁
description: 建立 Vitest 纯逻辑单测、Playwright 真实 Electron E2E 测试与模块依赖边界检查，形成可持续的 CI 质量门禁。
module: engineering
order: 3
tags: [Vitest, Playwright, E2E, 依赖边界, CI]
---

多进程应用的回归测试按**纯函数与契约层 → 主进程服务层 → 跨进程真实 E2E 层**逐层组织，保证快速反馈与真实覆盖。

## 一、测试金字塔与职责划分

| 层级 | 工具 | 验证目标 | 运行特点 |
|---|---|---|---|
| **单元测试** | Vitest | 纯函数、状态机、Zod Schema、竞态守卫逻辑 | 毫秒级，无外部依赖 |
| **集成测试** | Vitest + Mock | IPC handler 参数校验、来源拦截、数据库读写 | 秒级，Mock 系统调用 |
| **端到端测试** | Playwright Electron | 真实启动打包后的应用，验证窗口、IPC、UI 交互 | 数十秒级，覆盖真实进程链路 |

---

## 二、Vitest 单元测试模板

### 1. 配置：`vitest.config.ts`

```ts
import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: { '@shared': path.resolve(__dirname, 'src/shared') },
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    coverage: { provider: 'v8', include: ['src/shared/**', 'src/main/services/**'] },
  },
});
```

### 2. 测试竞态守卫（控制 Promise 解决顺序）

```ts
// tests/unit/guarded-request.test.ts
import { describe, expect, it } from 'vitest';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('monotonic request guard', () => {
  it('ignores stale responses arriving after newer ones', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let latest = '';
    let tick = 0;

    const run = async (d: ReturnType<typeof deferred<string>>) => {
      const myTick = ++tick;
      const res = await d.promise;
      if (myTick === tick) latest = res;
    };

    const p1 = run(first);
    const p2 = run(second);

    second.resolve('new-result');
    await p2;
    first.resolve('stale-result');
    await p1;

    expect(latest).toBe('new-result');
  });
});
```

---

## 三、Playwright 真实 Electron E2E 模板

Playwright 内置 `_electron` 启动器，可直接启动编译后的 Electron 应用，同时拿到主进程上下文与窗口页面对象。

### 1. 配置：`playwright.config.ts`

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1, // 本地应用使用独立数据目录时可按需提升并发
  reporter: [['list'], ['html', { open: 'never' }]],
});
```

### 2. 完整 E2E 测试：`tests/e2e/ipc-smoke.spec.ts`

```ts
import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test.describe('Electron App Smoke', () => {
  test('boots main window and completes typed IPC round-trip', async () => {
    // 为每次测试分配隔离的用户数据目录，避免污染真实配置
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'electron-e2e-'));

    const app = await electron.launch({
      args: ['out/main/index.js', `--user-data-dir=${userDataDir}`],
      env: { ...process.env, NODE_ENV: 'test' },
    });

    try {
      // 1. 验证主进程状态
      const isPackaged = await app.evaluate(({ app }) => app.isPackaged);
      expect(isPackaged).toBe(false);

      // 2. 获取首个窗口并等待渲染完成
      const window = await app.firstWindow();
      await window.waitForLoadState('domcontentloaded');
      await expect(window.locator('#ping-btn')).toBeVisible();

      // 3. 触发跨进程 IPC 并断言 UI 渲染结果
      await window.locator('#ping-btn').click();
      await expect(window.locator('#output')).toContainText('pong');

      // 4. 断言主进程与渲染进程 PID 隔离
      const pids = await window.locator('#output').textContent();
      expect(pids).toMatch(/"pid":\s*\d+/);
    } finally {
      await app.close();
      await fs.rm(userDataDir, { recursive: true, force: true });
    }
  });
});
```

### E2E 稳定性守则

- **环境隔离**：每个测试用例使用独立的临时 `userDataDir` 与端口，测试结束强制清理。
- **确定性等待**：使用 `expect(locator).toContainText()` 自动重试断言，禁止硬编码 `waitForTimeout(2000)`。
- **失败留痕**：CI 中开启 `screenshot: 'only-on-failure'` 与 `trace: 'retain-on-failure'`。

---

## 四、模块依赖边界自动检查

使用 `dependency-cruiser` 将跨进程依赖规则变成 CI 硬门禁：

```js
// .dependency-cruiser.cjs
module.exports = {
  forbidden: [
    {
      name: 'shared-no-host-apis',
      comment: 'shared/ 仅允许纯 JS/TS 与校验库',
      severity: 'error',
      from: { path: '^src/shared' },
      to: { path: '^(electron|node:|src/main|src/renderer)' },
    },
    {
      name: 'renderer-no-node',
      comment: '渲染层禁止直接引入 Node 或主进程代码',
      severity: 'error',
      from: { path: '^src/renderer' },
      to: { path: '^(electron|node:|src/main)' },
    },
  ],
  options: { tsPreCompilationDeps: true },
};
```

在 `package.json` 中加入 `"lint:deps": "depcruise src --config .dependency-cruiser.cjs"`，任何越界 `import` 都会在 CI 阶段直接失败。

---

## 五、开源实例：momo 的原生安装包烟雾测试

`asar` 归档、Fuses 二进制位、冻结后端的动态库链接与系统权限弹窗只在真实打包产物中完整呈现。[momo](https://github.com/Momoyeyu/momo) 在 `app/desktop/test/native-smoke.mjs` 中直接启动构建产出的可执行文件，完成端到端验收：

```bash
MOMO_E2E_APP=/absolute/path/momo.app/Contents/MacOS/momo node desktop/test/native-smoke.mjs
```

### 1. 启动真实二进制并通过 CDP 接管

```js
const profile = await mkdtemp(path.join(tmpdir(), 'momo-electron-smoke-'));
child = spawn(
  executable,
  ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
  { env: { ...process.env, MOMO_DESKTOP_DATA_DIR: profile }, stdio: ['ignore', 'pipe', 'pipe'] },
);
// 从 stderr 提取 DevTools listening on ws://127.0.0.1:<port>/...
browser = await chromium.connectOverCDP(endpoint);
page = browser.contexts().flatMap((context) => context.pages())[0];
runtime = await page.evaluate(() => window.momoDesktop.getRuntime());
assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
```

### 2. 关键断言设计

| 验收维度 | 具体做法 |
|---|---|
| **环境隔离** | 每次运行分配独立 `mkdtemp` 目录并传入 `MOMO_DESKTOP_DATA_DIR`，测试结束递归删除；首次启动与二次重启均在该目录内完成 |
| **渲染层沙箱** | 页面内断言 `typeof window.require === 'undefined'`，确认打包产物未开启 Node 集成 |
| **本地 API 鉴权** | 携带 `x-momo-token` 与 `Origin: momo://app` 请求 `/api/health` 返回 `200`；缺失令牌或伪造 `Origin: https://untrusted.invalid` 均返回 `403` |
| **单实例锁** | 使用同一数据目录再次 `spawn` 可执行文件，断言其在 10 秒内以退出码 `0` 退出，且首个实例的运行时地址保持不变 |
| **确定性对话流** | 在测试进程内启动 `node:http` 模拟 `/v1/chat/completions` 的 JSON 与 SSE 流式响应，全程离线验证真实聊天链路 |
| **退出精确回收** | 关闭页面后等待原生进程在 12 秒内退出，随后断言访问 `runtime.baseUrl + '/api/health'` 连接被拒绝，证实 Sidecar 已随主进程一并回收 |

回环调试端口仅在专用测试候选包中临时开启；正式发行构建通过 Fuses 关闭 `EnableNodeCliInspectArguments`。
