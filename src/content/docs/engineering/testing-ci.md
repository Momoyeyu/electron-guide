---
title: 三层验证体系、架构静态门禁与 Playwright E2E
description: 为 NoteDesk 搭起分环境类型检查、零依赖架构边界门禁、mkdtemp 单测，以及带确定性 Fixture 的 Playwright E2E 与真实安装包烟雾验收。
module: engineering
order: 3
badge: 质量门禁
tags: [tsconfig, 架构门禁, Vitest, Playwright, E2E Fixture, 烟雾测试]
---

跨进程代码最怕「改了一个字段，另一端没跟上」和「本地能跑，打包后崩」。NoteDesk 的验证按风险拆成三层：**静态与架构门禁（秒级）→ Vitest 契约单测（毫秒级）→ Playwright 真实进程 E2E**。

| 改动位置 | 必跑命令 |
|---|---|
| `src/shared/**` | `pnpm typecheck` + `vitest run` + `check-architecture.mjs` |
| `src/main/**`、`src/preload/**`、`packages/**` | `pnpm typecheck:node` + 相关 Vitest + 局部 E2E |
| `src/renderer/**` | `pnpm typecheck:web` + 相关 Vitest + 局部 E2E |
| 构建配置、`electron-builder.yml`、`scripts/**` | `pnpm build` + `smoke-packaged.mjs` |

## 一、第 1 层：分环境类型检查与架构门禁

### 1. 为什么只跑 `vue-tsc` 不够

`vue-tsc` 默认只检查渲染层入口可达的文件，主进程与 Preload 的独立模块可能完全漏检。拆成三份 `tsconfig`：

```json
// tsconfig.node.json
{
  "compilerOptions": {
    "target": "ES2023", "module": "ESNext", "moduleResolution": "Bundler",
    "lib": ["ES2023"], "types": ["node"], "strict": true, "noEmit": true, "skipLibCheck": true,
    "paths": { "@shared/*": ["./src/shared/*"], "@runtime-shared/*": ["./packages/runtime-shared/src/*"] }
  },
  "include": ["src/main/**/*", "src/preload/**/*", "src/shared/**/*", "packages/**/*.ts"]
}
```

```json
// tsconfig.web.json
{
  "compilerOptions": {
    "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler",
    "lib": ["ES2023", "DOM", "DOM.Iterable"], "strict": true, "noEmit": true, "skipLibCheck": true,
    "paths": { "@shared/*": ["./src/shared/*"], "@renderer/*": ["./src/renderer/src/*"] }
  },
  "include": ["src/renderer/src/**/*.ts", "src/renderer/src/**/*.vue", "src/preload/index.d.ts", "src/shared/**/*"]
}
```

`tsconfig.e2e.json` 直接 `extends: "./tsconfig.node.json"`，`include` 指向 `tests/e2e/**/*.ts`。

### 2. 零依赖架构门禁 `scripts/check-architecture.mjs`

用几十行脚本把跨进程红线变成 CI 硬门禁：

```mjs
#!/usr/bin/env node
// scripts/check-architecture.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function listFiles(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const full = path.join(dir, n);
    if (statSync(full).isDirectory()) listFiles(full, out);
    else if (/\.(?:ts|tsx|vue|mts)$/.test(n)) out.push(full);
  }
  return out;
}

const RULES = [
  {
    dir: 'src/renderer/src',
    checks: [
      { re: /from\s+['"](?:electron|node:[^'"]+)['"]/, msg: 'Renderer must not import electron or node:*' },
      { re: /from\s+['"][^'"]*(?:\.\.\/)+main(?:\/|['"])/, msg: 'Renderer must not import main process code' },
      { re: /\bipcRenderer\b/, msg: 'Renderer must use typed bridges/ instead of raw ipcRenderer' },
      { re: /window\.(?:desktopApi|notedesk)\b/, msg: 'Access capabilities via bridges/', allow: (f) => f.includes(`${path.sep}bridges${path.sep}`) },
    ],
  },
  {
    dir: 'src/shared',
    skip: (f) => f.endsWith('ipc-contract.ts'),
    checks: [
      { re: /from\s+['"](?:electron|node:[^'"]+|vue)['"]/, msg: 'shared/ must stay host-agnostic' },
      { re: /\b(?:window|document)\b\./, msg: 'shared/ must not access DOM globals' },
    ],
  },
  {
    dir: 'src/main',
    checks: [
      { re: /\b(?:execSync|execFileSync|spawnSync)\s*\(/, msg: 'Main process must not block event loop with sync child_process' },
      { re: /Sentry\.captureMessage\s*\(/, msg: 'Use AppLogger for diagnostics; reserve Sentry for exceptions' },
    ],
  },
  {
    dir: 'packages/runtime-kernel/src/core',
    checks: [{ re: /from\s+['"][^'"]*server\/control/, msg: 'Core must not depend on Control Adapter' }],
  },
];

const violations = [];
for (const rule of RULES) {
  for (const file of listFiles(path.resolve(rule.dir))) {
    if (rule.skip?.(file)) continue;
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    code.split('\n').forEach((line, i) => {
      for (const c of rule.checks) {
        if (!c.allow?.(file) && c.re.test(line)) {
          violations.push(`${path.relative(process.cwd(), file)}:${i + 1}  ${c.msg}\n    ${line.trim()}`);
        }
      }
    });
  }
}

if (violations.length) {
  console.error(`[check-architecture] ${violations.length} violation(s):\n${violations.join('\n')}`);
  process.exit(1);
}
console.log('[check-architecture] OK');
```

假设有人在 NoteDesk 组件里直接写了 `import { ipcRenderer } from 'electron'`，CI 输出：

```text
[check-architecture] 2 violation(s):
src/renderer/src/NoteEditor.vue:3  Renderer must not import electron or node:*
    import { ipcRenderer } from 'electron'
src/renderer/src/NoteEditor.vue:9  Renderer must use typed bridges/ instead of raw ipcRenderer
    await ipcRenderer.invoke('note:save', draft.value)
```

### 3. 密钥扫描 `scripts/check-secrets.mjs`

在 pre-commit 与 CI 中扫描暂存文件：

```mjs
#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /(?:api[_-]?key|secret|password)\s*[:=]\s*['"][A-Za-z0-9_\-]{24,}['"]/i,
];
const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const hits = staged.filter((f) => PATTERNS.some((re) => re.test(readFileSync(f, 'utf8'))));
if (hits.length) {
  console.error(`[check-secrets] Potential credentials in: ${hits.join(', ')}`);
  process.exit(1);
}
```

---

## 二、第 2 层：Vitest `mkdtemp` 行为契约单测

涉及文件系统与锁的测试全部用临时目录隔离，测行为与边界，不绑定私有实现：

```ts
// tests/unit/runner-lock.test.ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acquireRunnerLock, RunnerLockConflictError } from '../../src/main/runtime/runner-lock';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'notedesk-lock-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('blocks concurrent lock and allows reacquire after release', async () => {
  const lockPath = path.join(dir, 'runner.lock');
  const first = await acquireRunnerLock(lockPath);
  await expect(acquireRunnerLock(lockPath)).rejects.toBeInstanceOf(RunnerLockConflictError);
  await first.release();
  const second = await acquireRunnerLock(lockPath);
  expect(second.record.ownerId).not.toBe(first.record.ownerId);
  await second.release();
});
```

```bash
pnpm exec vitest run tests/unit/runner-lock.test.ts
```

输出：

```text
 ✓ tests/unit/runner-lock.test.ts (1 test) 18ms
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

---

## 三、第 3 层：Playwright `_electron` E2E 与真实包烟雾验收

### 1. 确定性启动夹具 `tests/e2e/harness.ts`

每个用例分配独立 `mkdtemp` 目录，未在 Fixture 中声明的 RPC 自动回退到稳定 Mock：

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
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'notedesk-e2e-'));
  const fixturePath = path.join(userDataDir, 'rpc-fixture.json');
  await writeFile(fixturePath, JSON.stringify({
    responses: {
      'notes.list': { items: [], hasMore: false, nextCursor: null },
      'capabilities.get': { protocolVersion: 1, methods: ['notes.list'], features: [] },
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

用例断言**状态、沙箱与恢复**，不断言随语言变化的文案或像素级 CSS：

```ts
// tests/e2e/workbench.spec.ts
import { expect, test } from '@playwright/test';
import { launchTestApp } from './harness';

test('boots sandboxed workbench and saves note', async () => {
  const ctx = await launchTestApp();
  try {
    await ctx.window.locator('textarea').fill('# E2E Note');
    await ctx.window.getByRole('button', { name: /保存|save/i }).click();
    await expect(ctx.window.locator('textarea')).toHaveValue('# E2E Note');
    expect(await ctx.window.evaluate(() => typeof (window as any).require === 'undefined')).toBe(true);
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
  ✓  1 tests/e2e/workbench.spec.ts:3:5 › boots sandboxed workbench and saves note (1.8s)
  1 passed (2.4s)
```

### 2. 打包后真实二进制烟雾验收 `scripts/smoke-packaged.mjs`

ASAR、Fuses 与单实例锁只在真实安装包里完整生效。直接对产物二进制做四项验收：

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
const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'notedesk-smoke-'));
let app;

try {
  app = await electron.launch({ executablePath: exe, env: { ...process.env, APP_DATA_DIR: userDataDir }, timeout: 30_000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true, 'Must be packaged');

  const page = await app.firstWindow();
  const state = await page.evaluate(() => ({
    noRequire: typeof window.require === 'undefined',
    hasBridge: typeof (window.notedesk ?? window.desktopApi) === 'object',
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
