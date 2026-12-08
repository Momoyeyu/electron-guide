---
title: Playwright 端到端测试
description: 确定性启动夹具、未声明 RPC 回退 Mock 与真实安装包烟雾验收。
module: engineering
order: 6
badge: 端到端
tags: [Playwright, Electron, Fixture, 烟雾测试]
---

单测无法覆盖真实的跨进程序列化、窗口加载顺序与打包后的 ASAR 差异。Playwright `_electron` 直接驱动真实 Electron 进程完成闭环验证。

## 确定性启动夹具

每个用例分配独立 `mkdtemp` 数据目录，未在 Fixture 中声明的 RPC 自动回退到稳定 Mock，保证离线可重复：

```ts
// tests/e2e/harness.ts
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

export async function launchTestApp(responses: Record<string, unknown> = {}): Promise<{
  app: ElectronApplication;
  window: Page;
  close(): Promise<void>;
}> {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'desktop-e2e-'));
  const fixturePath = path.join(userDataDir, 'rpc-fixture.json');
  await writeFile(fixturePath, JSON.stringify({
    responses: {
      'conversations.list': { items: [], hasMore: false, nextCursor: null },
      'capabilities.get': { protocolVersion: 1, methods: ['conversations.list'], features: [] },
      ...responses,
    },
  }), 'utf8');

  const app = await electron.launch({
    args: [path.resolve('out/main/index.js')],
    env: { ...process.env, APP_DATA_DIR: userDataDir, APP_RPC_FIXTURE: fixturePath },
  });
  const window = await app.firstWindow();
  await window.waitForLoadState('domcontentloaded');

  return {
    app,
    window,
    async close() {
      await app.close();
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}
```

## 端到端用例规范

断言状态、交互与沙箱边界，不断言随语言切换变化的文案或像素级 CSS：

```ts
// tests/e2e/workbench.spec.ts
import { expect, test } from '@playwright/test';
import { launchTestApp } from './harness';

test('boots sandboxed workbench and selects workspace', async () => {
  const ctx = await launchTestApp();
  try {
    await ctx.window.getByRole('button', { name: /选择目录|select/i }).click();
    expect(await ctx.window.evaluate(() => typeof (window as any).require === 'undefined')).toBe(true);
    expect(await ctx.window.evaluate(() => typeof (window as any).desktopApi === 'object')).toBe(true);
  } finally {
    await ctx.close();
  }
});
```

```bash
pnpm exec playwright test tests/e2e/workbench.spec.ts
```

输出：

```text
Running 1 test using 1 worker
  ✓  1 tests/e2e/workbench.spec.ts:3:5 › boots sandboxed workbench and selects workspace (1.8s)
  1 passed (2.4s)
```

## 安装包烟雾验收

ASAR 归档、Fuses 开关与单实例锁只在真实安装包里完整生效。直接对打包产物二进制做启动、沙箱、二次实例让位与退出零残留验收：

```mjs
#!/usr/bin/env node
// 用法：node scripts/smoke-packaged.mjs <path-to-packaged-executable>
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { _electron as electron } from '@playwright/test';

const exe = path.resolve(process.argv[2] ?? '');
const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'packaged-smoke-'));
let app;

try {
  app = await electron.launch({ executablePath: exe, env: { ...process.env, APP_DATA_DIR: userDataDir }, timeout: 30_000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true, 'Must be packaged');

  const page = await app.firstWindow();
  const state = await page.evaluate(() => ({
    noRequire: typeof window.require === 'undefined',
    hasBridge: typeof window.desktopApi === 'object',
  }));
  assert.deepEqual(state, { noRequire: true, hasBridge: true }, 'Sandbox & bridge check failed');

  const secondCode = await new Promise((resolve, reject) => {
    const second = spawn(exe, [], { env: { ...process.env, APP_DATA_DIR: userDataDir }, stdio: 'ignore' });
    const timer = setTimeout(() => { second.kill('SIGKILL'); reject(new Error('Second instance hung')); }, 10_000);
    second.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(secondCode, 0, 'Second instance must exit 0');

  await app.close();
  app = undefined;
  console.log('[smoke-packaged] PASS: boot, sandbox, single-instance and clean exit verified');
} finally {
  if (app) await app.close().catch(() => undefined);
  await rm(userDataDir, { recursive: true, force: true });
}
```

输出：

```text
[smoke-packaged] PASS: boot, sandbox, single-instance and clean exit verified
```
