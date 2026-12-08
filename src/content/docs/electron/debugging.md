---
title: 调试与故障排查
description: 多进程调试、主进程抓包、Windows 同步阻塞白屏实测与退出码分类。
module: electron
order: 8
badge: 排障
tags: [DevTools, 抓包, 白屏, 退出码]
---

多进程排障的核心是分进程收集证据，用退出码和时序日志代替猜测。

## 多进程调试入口

- **多视图 DevTools**：每个 `WebContentsView` 独立打开 `view.webContents.openDevTools({ mode: 'detach' })`。Preload 日志输出在所属视图控制台；修改未生效时先检查 `out/preload/` 是否重建。
- **主进程断点**：执行 `pnpm exec electron --inspect=5858 out/main/index.js`，在 Chrome `chrome://inspect` 附加。正式包已通过 Fuse 关闭 `--inspect`。

## 结构化磁盘日志

生命周期、重试与锁冲突写本地滚动日志，未捕获异常经脱敏限流后上报线上监控：

```ts
// src/main/services/logger.ts
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const SECRET_KEYS = new Set(['authorization', 'cookie', 'token', 'apiKey', 'password', 'secret']);

export function redactForLog(v: unknown, depth = 0): unknown {
  if (depth > 5) return '[MaxDepth]';
  if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
  if (typeof v === 'string') {
    return v.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').replace(/(\/Users\/|\/home\/)[^/\s]+/g, '$1[USER]');
  }
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redactForLog(x, depth + 1));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, SECRET_KEYS.has(k) ? '[REDACTED]' : redactForLog(val, depth + 1)]));
  }
  return v;
}

export class AppLogger {
  private readonly file: string;

  constructor(userDataDir: string, private readonly maxBytes = 10 * 1024 * 1024) {
    const dir = path.join(userDataDir, 'logs');
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'main.log');
  }

  info(event: string, fields: Record<string, unknown> = {}): void { this.write('info', event, fields); }
  warn(event: string, fields: Record<string, unknown> = {}): void { this.write('warn', event, fields); }
  error(event: string, fields: Record<string, unknown> = {}): void { this.write('error', event, fields); }

  private write(level: string, event: string, fields: Record<string, unknown>): void {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, level, event, ...redactForLog(fields) as object })}\n`;
    console.log(line.trim());
    try {
      if (existsSync(this.file) && statSync(this.file).size + line.length > this.maxBytes) {
        renameSync(this.file, `${this.file}.1`);
      }
      appendFileSync(this.file, line, 'utf8');
    } catch { /* 磁盘只读时仅输出终端 */ }
  }
}
```

## 主进程代理抓包

主进程的 `fetch` 不出现在渲染视图 Network 面板中。注入 `HTTPS_PROXY` 与代理根证书即可解密：

```mjs
#!/usr/bin/env node
// scripts/dev-with-proxy.mjs
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';

const ca = resolve(process.argv[2] ?? resolve(homedir(), 'proxy-ca-certificate.pem'));
const proxy = process.argv[3] ?? 'http://127.0.0.1:8888';
if (!existsSync(ca)) {
  console.error(`[dev-with-proxy] CA not found: ${ca}`);
  process.exit(1);
}

const child = spawn('pnpm', ['dev', '--', `--proxy-server=${proxy}`], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NODE_EXTRA_CA_CERTS: ca, NO_PROXY: '127.0.0.1,localhost' },
});
child.on('exit', (code) => process.exit(code ?? 0));
```

## 主线程同步阻塞实测

Windows 安全软件（EDR）拦截新拉起的子进程时，会把 `execFileSync` / `spawnSync` 卡住数秒，冻结主线程并导致视图导航丢失、整窗白屏。

![主线程同步 spawn 在 Windows 安全软件拦截下引发整窗白屏](/figures/electron/sync-spawn-freeze.svg)

用 20 行代码实测同步调用对心跳定时器的破坏：

```js
// freeze-demo.mjs
import { execFileSync, spawn } from 'node:child_process';

let last = Date.now();
const heartbeat = setInterval(() => {
  const now = Date.now();
  console.log(`heartbeat delay = ${now - last - 50}ms`);
  last = now;
}, 50);

execFileSync('sleep', ['0.3']);
console.log('after execFileSync');

const child = spawn('sleep', ['0.3']);
child.on('exit', () => {
  console.log('after async spawn');
  clearInterval(heartbeat);
});
```

输出：

```text
after execFileSync
heartbeat delay = 302ms
heartbeat delay = 0ms
heartbeat delay = 1ms
heartbeat delay = 0ms
heartbeat delay = 0ms
heartbeat delay = 1ms
after async spawn
```

主进程禁止一切 `*Sync` 子进程调用。高频系统查询改用 Rust 原生扩展直接调用系统 API。

## 渲染进程退出码分类

Windows 下 `1073807364`（`0x40010004`）是外部安全软件 `TerminateProcess` 强杀，`-1073741819`（`0xC0000005`）是原生内存访问违例真崩溃：

```ts
// src/main/window/classify-renderer-exit.ts
export interface RendererExitDetails {
  reason: 'clean-exit' | 'crashed' | 'killed' | 'oom' | 'abnormal-exit';
  exitCode: number;
}

export function classifyRendererExit(details: RendererExitDetails) {
  const codeHex = `0x${(details.exitCode >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;

  if (details.reason === 'clean-exit' || details.exitCode === 0) {
    return { category: 'normal', codeHex, isTrueCrash: false, shouldAutoReload: false };
  }
  if (process.platform === 'win32' || details.exitCode === 1073807364 || details.exitCode === -1073741819) {
    if (codeHex === '0x40010004') {
      return { category: 'external-termination', codeHex, isTrueCrash: false, shouldAutoReload: false };
    }
    if (codeHex === '0xC0000005') {
      return { category: 'access-violation', codeHex, isTrueCrash: true, shouldAutoReload: true };
    }
  }
  if (details.reason === 'oom') {
    return { category: 'oom', codeHex, isTrueCrash: true, shouldAutoReload: false };
  }
  return { category: 'unknown', codeHex, isTrueCrash: details.reason === 'crashed', shouldAutoReload: details.reason === 'crashed' };
}
```

```ts
console.log(classifyRendererExit({ reason: 'killed', exitCode: 1073807364 }));
console.log(classifyRendererExit({ reason: 'crashed', exitCode: -1073741819 }));
```

输出：

```text
{ category: 'external-termination', codeHex: '0x40010004', isTrueCrash: false, shouldAutoReload: false }
{ category: 'access-violation', codeHex: '0xC0000005', isTrueCrash: true, shouldAutoReload: true }
```

## 断连与泄漏排查

| 症状 | 定位证据 | 处置 |
|---|---|---|
| 内核一直连接断开 | `main.log` 搜 `runner_lock_conflict` | 核对 `pid + processStartTime`，PID 复用时严禁强杀，仅清理陈旧锁 |
| 后台风扇高速运转 | 隐藏视图 Performance 火焰图 | 视图隐藏时暂停轮询与 `requestAnimationFrame` |
| 主进程 CPU 偏高 | CPU Profile 观察 `readdir` / `stat` 热点 | 文件监听忽略 `.git`、`node_modules`，禁止监听整个 Home |
| 内存持续上涨 | Heap Snapshot 对比监听器数量 | 卸载时退订 IPC，共享状态用引用计数释放 |
