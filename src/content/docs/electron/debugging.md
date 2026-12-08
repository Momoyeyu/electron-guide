---
title: 多进程调试、主进程抓包与疑难故障排查
description: 掌握多视图 DevTools、AppLogger 与主进程代理抓包，实测同步 execFileSync 冻结事件循环的延迟，并用分类器精确识别 Windows 退出码。
module: electron
order: 5
tags: [DevTools, AppLogger, HTTPS 抓包, 白屏, 退出码, 内存泄漏]
---

NoteDesk 在用户机器上白屏或闪退时，本地 DevTools 看不到现场。多进程排障的核心是：**分进程收集证据，用退出码和时序日志代替猜测**。

## 一、三端调试入口

- **多视图 DevTools**：每个 `WebContentsView` 有独立的 `webContents`，排查哪个视图就开哪个：`view.webContents.openDevTools({ mode: 'detach' })`。Preload 的 `console.log` 也输出在所属视图的控制台里；改了 Preload 未生效时，先检查 `out/preload/` 是否已重建。
- **主进程断点**：执行 `pnpm exec electron --inspect=5858 out/main/index.js`，在 Chrome 打开 `chrome://inspect` 附加主进程。正式包已通过 Fuse 关闭 `--inspect`，仅限开发态。

### 本地日志 `AppLogger` 与线上监控分工

连接重试、代际切换、锁冲突写本地滚动日志；未捕获异常与原生崩溃经限流脱敏后上报线上监控。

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
    } catch { /* 磁盘只读时降级为仅终端输出 */ }
  }
}
```

### 主进程 HTTPS 抓包

主进程的 `fetch` 不会出现在任何视图的 Network 面板里。注入 `HTTPS_PROXY` 与代理根证书即可在 mitmproxy / Charles 中查看明文：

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

---

## 二、Windows 整窗白屏：同步子进程调用冻结事件循环

Windows 安全软件（EDR）在拦截新拉起的子进程时，会把同步等待卡住数秒。主进程一旦调用 `execFileSync` 或 `spawnSync`，所有视图的导航提交与 IPC 握手全部停摆，窗口直接白屏。

![主线程同步 spawn 在 Windows 安全软件拦截下引发整窗白屏](/figures/electron/sync-spawn-freeze.svg)

用 20 行代码实测同步调用对主线程心跳的破坏（macOS/Linux 用 `sleep 0.3`，Windows 可用 `timeout`）：

```js
// freeze-demo.mjs
import { execFileSync, spawn } from 'node:child_process';

let last = Date.now();
const heartbeat = setInterval(() => {
  const now = Date.now();
  console.log(`heartbeat delay = ${now - last - 50}ms`);
  last = now;
}, 50);

// ❌ 同步调用：主线程被冻结 300ms
execFileSync('sleep', ['0.3']);
console.log('after execFileSync');

// ✅ 异步调用：主线程继续跳动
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

`execFileSync` 期间连一次 `50ms` 定时器都跑不出来，结束后一次性补跑，延迟高达 `302ms`。Windows 上被 EDR 扫描时，这段冻结会拉长到数秒。

**铁律**：主进程禁止一切 `*Sync` 子进程调用；注册表查询等高频系统调用改用 Rust `napi-rs` 原生扩展，彻底消除拉起外部 `.exe` 的开销。

---

## 三、Windows 渲染进程退出码精确分类器

拿到「应用闪退」反馈时，先看 `render-process-gone` 的 `exitCode`：`1073807364`（`0x40010004`）是外部安全软件调用 `TerminateProcess` 强杀；`-1073741819`（`0xC0000005`）是原生模块或 Chromium 内存访问违例真崩溃。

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

直接传入两个典型退出码验证：

```ts
console.log(classifyRendererExit({ reason: 'killed', exitCode: 1073807364 }));
console.log(classifyRendererExit({ reason: 'crashed', exitCode: -1073741819 }));
```

输出：

```text
{ category: 'external-termination', codeHex: '0x40010004', isTrueCrash: false, shouldAutoReload: false }
{ category: 'access-violation', codeHex: '0xC0000005', isTrueCrash: true, shouldAutoReload: true }
```

外部强杀应引导用户配置白名单，不计入崩溃率；访问违例必须采集崩溃转储，排查 `.node` 扩展 ABI 与空指针。

---

## 四、运行时断连与后台资源泄漏速查

| 症状 | 检索位置与证据 | 处置 |
|---|---|---|
| 运行时一直「连接已断开」 | `main.log` 搜 `runtime_exit`、`runner_lock_conflict` | 核对 `runner.lock` 的 `pid` 与 `processStartTime`；PID 被复用时严禁强杀，仅清理陈旧锁 |
| 后台风扇高速运转 | 隐藏视图 DevTools → Performance 火焰图 | 视图 `setVisible(false)` 时暂停轮询与 `requestAnimationFrame` |
| 主进程 CPU 持续偏高 | `chrome://inspect` → CPU Profile，看 `readdir` / `stat` 热点 | 文件监听必须忽略 `.git`、`node_modules` 与系统目录，禁止监听整个 Home |
| 内存持续上涨 | Heap Snapshot 对比 `Listener` / `Closure` 数量 | 检查未退订的 IPC 监听；共享 Composable 用引用计数释放 |
