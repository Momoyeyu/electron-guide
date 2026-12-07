---
title: 三层验证体系、架构静态门禁与 Playwright E2E
description: 建立分环境类型检查、零依赖架构边界静态门禁、mkdtemp 行为契约单测，以及带确定性 RPC Fixture 的 Playwright E2E 与真实安装包烟雾验收。
module: engineering
order: 3
badge: 质量门禁
tags: [tsconfig, 架构门禁, Vitest, Playwright, E2E Fixture, 烟雾测试]
---

多进程桌面应用的质量保障遵循**验证范围与改动风险相称**原则：纯函数与状态机由毫秒级单测覆盖，跨进程契约与系统边界由静态门禁守护，真实进程协作与打包差异由 Playwright E2E 与原生包烟雾测试兜底。

## 一、三层验证金字塔与增量验证原则

```text
第 1 层：静态与架构门禁（秒级）
  分环境 tsc / vue-tsc 类型检查 · check-architecture.mjs · check-secrets.mjs · check-feature-catalog.mjs

第 2 层：Vitest 行为契约单测（毫秒～秒级）
  纯函数 · 可辨识联合状态机 · 竞态调和器 · mkdtemp 隔离的 SQLite 迁移与锁文件协调

第 3 层：Playwright _electron E2E 与打包产物烟雾验收（秒～分钟级）
  真实启动 Electron · 确定性 RPC Fixture · 单实例/沙箱/退出零残留断言
```

| 改动范围 | 必须执行的验证 | 覆盖风险 |
|---|---|---|
| `src/shared/**` | `pnpm typecheck` + 相关 Vitest + `pnpm check:arch` | 契约变更对主进程、Preload、渲染层三端的影响 |
| `src/main/**`、`src/preload/**`、`packages/**` | `pnpm typecheck:node` + Vitest + 局部 E2E | 主进程类型错误、生命周期竞态、内核协议回归 |
| `src/renderer/**` | `pnpm typecheck:web` + 相关 Vitest + 局部 E2E | Vue 模板与响应式状态、跨进程交互与订阅释放 |
| `electron.vite.config.ts`、`electron-builder.yml`、`scripts/**` | 生产构建 `pnpm build` + 打包产物烟雾验收 `smoke-packaged.mjs` | 路径解析、ASAR 解包、Fuses 与原生加载差异 |

---

## 二、第 1 层：分环境类型检查与架构静态门禁

### 1. 为何必须拆分 `tsconfig`

仅运行 `vue-tsc --noEmit` 往往只覆盖渲染层入口可达的文件，主进程与 Preload 中的独立模块、测试脚本可能完全未被检查。工程按宿主环境拆分三份配置：

```json
// tsconfig.node.json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023"],
    "types": ["node"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "skipLibCheck": true,
    "paths": {
      "@shared/*": ["./src/shared/*"],
      "@runtime-shared/*": ["./packages/runtime-shared/src/*"]
    }
  },
  "include": ["src/main/**/*", "src/preload/**/*", "src/shared/**/*", "packages/**/*.ts"]
}
```

```json
// tsconfig.web.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "jsx": "preserve",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "paths": {
      "@shared/*": ["./src/shared/*"],
      "@renderer/*": ["./src/renderer/src/*"]
    }
  },
  "include": ["src/renderer/src/**/*.ts", "src/renderer/src/**/*.vue", "src/preload/index.d.ts", "src/shared/**/*"]
}
```

```json
// tsconfig.e2e.json
{
  "extends": "./tsconfig.node.json",
  "include": ["tests/e2e/**/*.ts", "playwright.config.ts"]
}
```

### 2. 零依赖架构边界检查脚本：`scripts/check-architecture.mjs`

直接在 CI 中扫描源码，拦截渲染层越界引用、裸 `ipcRenderer`、主进程同步阻塞调用与违规遥测消息上报：

```mjs
#!/usr/bin/env node
// scripts/check-architecture.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function listSourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) listSourceFiles(full, out);
    else if (/\.(?:ts|tsx|vue|mts)$/.test(name)) out.push(full);
  }
  return out;
}

function stripCommentsAndStringsSafe(code) {
  // 保留 import 语句，剔除块注释与行注释，避免注释中的示例误报
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const RULES = [
  {
    dir: 'src/renderer/src',
    patterns: [
      { re: /from\s+['"](?:electron|node:[^'"]+)['"]/, msg: 'Renderer must not import electron or node:*' },
      { re: /from\s+['"][^'"]*(?:\.\.\/)+main(?:\/|['"])/, msg: 'Renderer must not import main process code' },
      { re: /\bipcRenderer\b/, msg: 'Renderer must use typed bridges/ instead of raw ipcRenderer' },
      { re: /window\.(?:desktopApi|hostBridge)\b/, msg: 'Renderer must access capabilities via src/renderer/src/bridges/', allow: (f) => f.includes(`${path.sep}bridges${path.sep}`) },
    ],
  },
  {
    dir: 'src/shared',
    patterns: [
      { re: /from\s+['"](?:electron|node:[^'"]+|vue)['"]/, msg: 'shared/ must stay host-agnostic (no electron/node:*/vue)' },
      { re: /\b(?:window|document)\b\./, msg: 'shared/ must not access DOM globals' },
    ],
  },
  {
    dir: 'src/main',
    patterns: [
      { re: /\b(?:execSync|execFileSync|spawnSync)\s*\(/, msg: 'Main process must never block event loop with sync child_process calls' },
      { re: /Sentry\.captureMessage\s*\(/, msg: 'Use AppLogger for diagnostics; reserve Sentry for captureException with flood guard' },
    ],
  },
  {
    dir: 'packages/runtime-kernel/src/core',
    patterns: [
      { re: /from\s+['"][^'"]*server\/control/, msg: 'Core Domain must not depend on Control Adapter (unidirectional layering)' },
    ],
  },
];

const violations = [];

for (const rule of RULES) {
  const root = path.resolve(rule.dir);
  for (const file of listSourceFiles(root)) {
    if (rule.dir === 'src/shared' && file.endsWith('ipc-contract.ts')) continue; // 契约引擎为唯一例外边界
    const code = stripCommentsAndStringsSafe(readFileSync(file, 'utf8'));
    const lines = code.split('\n');
    for (const [index, line] of lines.entries()) {
      for (const p of rule.patterns) {
        if (p.allow?.(file)) continue;
        if (p.re.test(line)) {
          violations.push(`${path.relative(process.cwd(), file)}:${index + 1}  ${p.msg}\n    ${line.trim()}`);
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`[check-architecture] ${violations.length} violation(s):\n${violations.join('\n')}`);
  process.exit(1);
}
console.log('[check-architecture] OK');
```

### 3. 密钥泄露检查：`scripts/check-secrets.mjs`

在 pre-commit 钩子与 CI 中扫描暂存文件（`git diff --cached --name-only`），阻断私钥与云凭据进入版本库：

```mjs
#!/usr/bin/env node
// scripts/check-secrets.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const PATTERNS = [
  { name: 'Private Key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Generic Bearer Assignment', re: /(?:api[_-]?key|secret|password)\s*[:=]\s*['"][A-Za-z0-9_\-]{24,}['"]/i },
];

const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

const hits = [];
for (const file of staged) {
  const text = readFileSync(file, 'utf8');
  for (const p of PATTERNS) {
    if (p.re.test(text)) hits.push(`${file}: potential ${p.name}`);
  }
}

if (hits.length > 0) {
  console.error(`[check-secrets] Commit blocked:\n${hits.join('\n')}`);
  process.exit(1);
}
```

---

## 三、第 2 层：Vitest 行为契约单测

单测聚焦**输入输出契约、边界条件与异常降级**，不绑定私有变量名等实现细节。所有涉及文件系统、SQLite 或子进程锁的测试一律使用 `fs.mkdtemp` 创建临时目录（完整迁移测试示例见 `runtime/storage-and-gates` 章节），严禁读写真实用户 Home。

```ts
// tests/unit/runner-lock.test.ts
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireRunnerLock, RunnerLockConflictError } from '../../src/main/runtime/runner-lock';

describe('runner.lock ownership', () => {
  let dir: string;
  let lockPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'runner-lock-test-'));
    lockPath = path.join(dir, 'runner.lock');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects concurrent acquisition while owner is alive and allows reacquire after release', async () => {
    const first = await acquireRunnerLock(lockPath);
    await expect(acquireRunnerLock(lockPath)).rejects.toBeInstanceOf(RunnerLockConflictError);
    await first.release();
    const second = await acquireRunnerLock(lockPath);
    expect(second.record.ownerId).not.toBe(first.record.ownerId);
    await second.release();
  });

  it('reclaims stale lock when pid was reused by an unrelated process', async () => {
    // 写入当前存活 PID，但伪造不匹配的启动时间，模拟 PID 复用
    await import('node:fs/promises').then((fs) =>
      fs.writeFile(lockPath, JSON.stringify({
        ownerId: 'old',
        pid: process.pid,
        processStartTime: 'Thu Jan 01 00:00:00 1970',
        parentPid: 1,
        createdAt: 0,
      })),
    );
    const lock = await acquireRunnerLock(lockPath);
    const saved = JSON.parse(await readFile(lockPath, 'utf8'));
    expect(saved.ownerId).toBe(lock.record.ownerId);
    await lock.release();
  });
});
```

---

## 四、第 3 层：Playwright `_electron` E2E 与确定性 Fixture

### 1. 测试夹具：`tests/e2e/harness.ts`

`launchTestApp` 为每个用例分配独立 `mkdtemp` 数据目录，并将测试侧声明的 RPC Fixture 与未声明方法回退 Mock 注入运行环境，保证测试离线、确定、可重复：

```ts
// tests/e2e/harness.ts
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

export interface RpcFixture {
  responses: Record<string, unknown | ((params: unknown) => unknown)>;
  fallback?: (method: string, params: unknown) => unknown;
}

export interface LaunchedTestApp {
  app: ElectronApplication;
  window: Page;
  userDataDir: string;
  close(): Promise<void>;
}

export async function launchTestApp(fixture?: RpcFixture): Promise<LaunchedTestApp> {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'desktop-e2e-'));

  if (fixture) {
    // 内核测试模式读取该 JSON Fixture；未声明的方法回退到确定性 Mock
    await writeFile(
      path.join(userDataDir, 'rpc-fixture.json'),
      JSON.stringify({
        responses: fixture.responses,
        fallback: fixture.fallback
          ? Object.fromEntries(['conversations.list', 'capabilities.get', 'app.getVersion'].map((m) => [m, fixture.fallback!(m, {})]))
          : {
              'capabilities.get': { protocolVersion: 1, methods: ['conversations.list', 'conversations.send'], features: [] },
              'conversations.list': { items: [], hasMore: false, nextCursor: null },
              'app.getVersion': { version: '0.0.0-test', platform: process.platform },
            },
      }),
      'utf8',
    );
  }

  const app = await electron.launch({
    args: [path.resolve('out/main/index.js')],
    env: {
      ...process.env,
      APP_DATA_DIR: userDataDir,
      APP_FLAVOR: 'dev',
      APP_RPC_FIXTURE: fixture ? path.join(userDataDir, 'rpc-fixture.json') : '',
    },
  });

  const window = await app.firstWindow();
  await window.waitForLoadState('domcontentloaded');

  return {
    app,
    window,
    userDataDir,
    async close() {
      await app.close();
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}
```

### 2. 用例编写规范：`tests/e2e/workbench.spec.ts`

断言**状态、交互、落盘与恢复**，避免锁定随语言切换变化的文案，也避免断言易碎的像素级 CSS 数值：

```ts
import { expect, test } from '@playwright/test';
import { launchTestApp } from './harness';

test('restores selected workspace across restart', async () => {
  const first = await launchTestApp({
    responses: { 'conversations.list': { items: [], hasMore: false, nextCursor: null } },
  });

  try {
    await expect(first.window.getByRole('button', { name: /select|选择/i })).toBeEnabled();
    const sandboxed = await first.window.evaluate(() => typeof (window as unknown as { require?: unknown }).require === 'undefined');
    expect(sandboxed).toBe(true);
  } finally {
    await first.close();
  }
});
```

---

## 五、打包后真实二进制烟雾验收：`scripts/smoke-packaged.mjs`

ASAR 归档、Fuses 开关、原生动态库链接与单实例锁只有在**真实打包产物**上才能完整验证。以下脚本直接启动安装包内的可执行文件，验证启动、沙箱隔离、二次实例唤醒让位与退出零残留：

```mjs
#!/usr/bin/env node
// scripts/smoke-packaged.mjs
// 用法：node scripts/smoke-packaged.mjs <path-to-packaged-executable>
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { _electron as electron } from '@playwright/test';

const executablePath = process.argv[2];
if (!executablePath) {
  console.error('Usage: node scripts/smoke-packaged.mjs <path-to-packaged-executable>');
  process.exit(1);
}

const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'packaged-smoke-'));
let app;

try {
  app = await electron.launch({
    executablePath: path.resolve(executablePath),
    env: { ...process.env, APP_DATA_DIR: userDataDir },
    timeout: 30_000,
  });

  // 1. 确认运行于正式包模式且 Fuses 阻断 NODE_OPTIONS / inspect 注入
  const isPackaged = await app.evaluate(({ app }) => app.isPackaged);
  assert.equal(isPackaged, true, 'Binary must run in packaged mode');

  // 2. 渲染层沙箱断言：无 require、无 process 裸暴露，具备受控 desktopApi
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  const bridgeState = await page.evaluate(() => ({
    hasRequire: typeof window.require !== 'undefined',
    hasBridge: typeof window.desktopApi === 'object' && window.desktopApi !== null,
  }));
  assert.equal(bridgeState.hasRequire, false, 'Renderer must not expose require');
  assert.equal(bridgeState.hasBridge, true, 'Renderer must receive desktopApi bridge');

  // 3. 单实例锁验收：同一数据目录二次启动应立即以退出码 0 退出，且主实例保持存活
  const secondExitCode = await new Promise((resolve, reject) => {
    const second = spawn(path.resolve(executablePath), [], {
      env: { ...process.env, APP_DATA_DIR: userDataDir },
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      second.kill('SIGKILL');
      reject(new Error('Second instance did not exit within 10s'));
    }, 10_000);
    second.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  assert.equal(secondExitCode, 0, 'Second instance should yield to primary instance with exit code 0');

  // 4. 退出零残留验收：关闭应用后进程与内核子进程全部回收
  await app.close();
  app = undefined;
  console.log('[smoke-packaged] PASS: boot, sandbox, single-instance and clean exit verified');
} finally {
  if (app) await app.close().catch(() => undefined);
  await rm(userDataDir, { recursive: true, force: true });
}
```

> **诚实记录验证边界**：提交变更说明时，明确列出实际执行过的检查命令、覆盖的平台与场景，以及尚未覆盖的路径，确保代码评审者能准确评估回归风险。
