---
title: 静态门禁与单测
description: 分环境类型检查、架构边界扫描、密钥拦截与临时目录行为契约单测。
module: engineering
order: 5
badge: 质量门禁
tags: [tsconfig, 架构门禁, Vitest, mkdtemp]
---

跨进程红线不能只靠口头约定。分环境类型检查与零依赖静态扫描把边界变成 CI 硬门禁，Vitest 负责毫秒级验证状态机与持久化契约。

## 分环境类型检查

只跑 `vue-tsc` 会漏检主进程与 Preload 的独立模块，必须拆成三份 `tsconfig`：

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

`tsconfig.e2e.json` 继承 `tsconfig.node.json`，`include` 指向 `tests/e2e/**/*.ts`。

## 架构边界静态扫描

自动拦截渲染层越界引用、裸 `ipcRenderer`、主进程同步阻塞与 Core 反向依赖 Control：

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
      { re: /window\.desktopApi\b/, msg: 'Access capabilities via bridges/', allow: (f) => f.includes(`${path.sep}bridges${path.sep}`) },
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

渲染层组件误引 `electron` 时的终端输出：

```text
[check-architecture] 2 violation(s):
src/renderer/src/WorkspacePicker.vue:3  Renderer must not import electron or node:*
    import { ipcRenderer } from 'electron'
src/renderer/src/WorkspacePicker.vue:9  Renderer must use typed bridges/ instead of raw ipcRenderer
    await ipcRenderer.invoke('workspace:select-directory')
```

## 密钥泄露拦截

在 pre-commit 与 CI 中扫描暂存区文件：

```mjs
#!/usr/bin/env node
// scripts/check-secrets.mjs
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

## 临时目录契约单测

涉及文件系统与锁的测试全部用 `mkdtemp` 隔离，测行为与边界，不绑定私有实现：

```ts
// tests/unit/runner-lock.test.ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acquireRunnerLock, RunnerLockConflictError } from '../../src/main/runtime/runner-lock';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'lock-test-')); });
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
