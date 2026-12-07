---
title: 多进程调试、主进程抓包与疑难故障排查
description: 掌握多 WebContentsView 独立 DevTools、主进程断点、AppLogger 磁盘日志、HTTPS 代理抓包，以及 Windows 白屏、退出码分类、锁冲突与内存泄漏定位。
module: electron
order: 5
tags: [DevTools, AppLogger, HTTPS 抓包, 白屏, 退出码, 内存泄漏]
---

多进程桌面应用的故障现场分散在主进程、多个渲染视图、Preload 与运行时内核中。高效排障依赖**分进程观测手段 + 结构化退出证据 + 确定的复现路径**。

## 一、多进程断点调试

### 1. 多 `WebContentsView` 独立 DevTools 定位

`BaseWindow + WebContentsView` 架构下，每个视图拥有独立的 `webContents` 与独立的 DevTools 窗口。排查工作台问题前，需确认打开的是工作台视图的控制台：

```ts
// 开发模式下按视图用途打开分离式 DevTools
if (!app.isPackaged) {
  workbenchView.webContents.openDevTools({ mode: 'detach', title: 'DevTools - Workbench' });
  // remoteView.webContents.openDevTools({ mode: 'detach', title: 'DevTools - Remote Web' });
}
```

- **Elements / Console / Network**：仅反映当前 `WebContents` 的 DOM 与渲染进程请求，不包含主进程发起的 `fetch`。
- **Preload 调试**：Preload 的 `console.log` 输出在同一视图的 Console 中。修改 Preload 后需等待 `electron-vite` 完成 `out/preload/` 重建并触发页面 Reload；若逻辑未更新，检查 `out/preload/index.js` 的时间戳与内容。

### 2. 主进程 `--inspect` 断点调试

主进程是 Node.js 进程，通过 `--inspect` 暴露 V8 Inspector 协议：

```bash
# 直接启动编译产物并监听调试端口
pnpm exec electron --inspect=5858 out/main/index.js
```

随后在 Chrome 访问 `chrome://inspect`，点击 `inspect` 即可在 **Sources** 与 **Memory** 面板中对主进程打断点、抓取堆快照。VS Code `launch.json` 配置：

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Debug Electron Main",
      "type": "node",
      "request": "launch",
      "runtimeExecutable": "pnpm",
      "runtimeArgs": ["exec", "electron", "--inspect=5858", "out/main/index.js"],
      "console": "integratedTerminal",
      "outFiles": ["${workspaceFolder}/out/**/*.js"]
    }
  ]
}
```

正式包已通过 Fuses 关闭 `EnableNodeCliInspectArguments`，该方式仅用于开发与测试构建。

---

## 二、结构化磁盘日志 `AppLogger` 与线上监控的职责边界

| 通道 | 承载内容 | 保留与约束 |
|---|---|---|
| **本地磁盘日志 `AppLogger`** | 生命周期、内核启动/退出、代际切换、锁冲突、可恢复重试、诊断上下文 | 按大小滚动（单文件 10 MiB × 3），写入前递归脱敏，留存于 `userData/logs` |
| **线上异常监控** | 未捕获异常、原生崩溃、致命协议错误 | 经 `createFloodGuard` 限流与路径/Token 脱敏后上报，严禁承载普通状态消息 |

### 完整实现：`src/main/services/logger.ts`

```ts
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
  'password',
]);

export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MaxDepth]';
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/([A-Za-z]:\\Users\\|\/Users\/|\/home\/)[^\\\s/]+/g, '$1[USER]');
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactForLog(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        SENSITIVE_KEYS.has(k) ? '[REDACTED]' : redactForLog(v, depth + 1),
      ]),
    );
  }
  return value;
}

export class AppLogger {
  private readonly logDir: string;
  private readonly filePath: string;

  constructor(
    userDataDir: string,
    private readonly maxBytes = 10 * 1024 * 1024,
    private readonly maxFiles = 3,
  ) {
    this.logDir = path.join(userDataDir, 'logs');
    this.filePath = path.join(this.logDir, 'main.log');
    mkdirSync(this.logDir, { recursive: true });
  }

  info(event: string, fields: Record<string, unknown> = {}): void {
    this.write('info', event, fields);
  }

  warn(event: string, fields: Record<string, unknown> = {}): void {
    this.write('warn', event, fields);
  }

  error(event: string, fields: Record<string, unknown> = {}): void {
    this.write('error', event, fields);
  }

  private write(level: LogLevel, event: string, fields: Record<string, unknown>): void {
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      pid: process.pid,
      level,
      event,
      ...redactForLog(fields) as Record<string, unknown>,
    })}\n`;

    if (level === 'error' || level === 'warn') console.error(line.trim());
    else console.log(line.trim());

    try {
      this.rotateIfNeeded(Buffer.byteLength(line));
      // 日志追加仅限小体积行；严禁在主进程用同步 I/O 读写大文件
      appendFileSync(this.filePath, line, 'utf8');
    } catch {
      // 磁盘只读或权限不足时降级为仅终端输出，绝不因写日志崩溃主进程
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!existsSync(this.filePath)) return;
    if (statSync(this.filePath).size + incomingBytes <= this.maxBytes) return;

    for (let i = this.maxFiles - 1; i >= 1; i -= 1) {
      const src = `${this.filePath}.${i}`;
      if (existsSync(src)) renameSync(src, `${this.filePath}.${i + 1}`);
    }
    renameSync(this.filePath, `${this.filePath}.1`);
  }
}
```

---

## 三、主进程 HTTPS 抓包完整配置

渲染层请求可在 DevTools Network 面板查看；主进程 Node `fetch` / `net.request`（登录、配置下发、更新检查）不会出现在任何渲染视图的 Network 面板中。

通过 `HTTPS_PROXY` 指定代理地址，并用 `NODE_EXTRA_CA_CERTS` 将代理根证书（如 mitmproxy 或 Charles 导出的 PEM）注入 Node 信任链，即可解密主进程 HTTPS 流量：

```mjs
#!/usr/bin/env node
// scripts/dev-with-proxy.mjs
// 用法：node scripts/dev-with-proxy.mjs [ca-cert-path] [proxy-url]
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const caPath = resolve(
  process.argv[2] ?? resolve(homedir(), 'proxy-ca-certificate.pem'),
);
const proxyUrl = process.argv[3] ?? 'http://127.0.0.1:8888';

if (!existsSync(caPath)) {
  console.error(`[dev-with-proxy] CA certificate not found: ${caPath}`);
  process.exit(1);
}

const env = {
  ...process.env,
  HTTPS_PROXY: proxyUrl,
  HTTP_PROXY: proxyUrl,
  NODE_EXTRA_CA_CERTS: caPath,
  NO_PROXY: '127.0.0.1,localhost', // 本地内核回环通信不走代理
};

const child = spawn('pnpm', ['dev', '--', '--proxy-server=' + proxyUrl], {
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32',
});

child.on('exit', (code) => process.exit(code ?? 0));
```

同时在 `package.json` 中登记 `"dev:capture": "node scripts/dev-with-proxy.mjs"`。该脚本仅用于本地调试，严禁将 `--ignore-certificate-errors` 带入生产配置。

---

## 四、生产环境四大高频疑难排查

### 1. Windows 启动 / 切视图整窗白屏：主线程零同步进程调用铁律

**现象**：Windows 用户双击图标后窗口全白，或在切换多视图时新视图一直空白，且无前端报错。

**根因**：主进程启动或视图激活路径上调用了 `execSync` / `execFileSync` / `spawnSync`（例如同步查询注册表 `reg.exe`、同步检查 CLI 版本）。Windows 安全软件（EDR / 杀毒引擎）在拦截或扫描新拉起的子进程时，会挂起同步等待长达数秒甚至永久阻塞，直接冻结 Electron 主线程。主线程被冻结期间，`WebContentsView` 的导航提交与 IPC 握手消息无法被处理，导致视图导航丢失并呈现白屏。

**铁律与解法**：
- 主进程**严禁**调用任何 `*Sync` 子进程 API；子进程操作统一使用异步 `spawn` / `execFile` 并设置超时。
- 高频系统信息查询（如 Windows 注册表读取）改用 Rust `napi-rs` 原生扩展直接调用 Win32 API，彻底消除拉起外部 `.exe` 的开销与 EDR 拦截风险。
- 在 CI 中启用 `scripts/check-architecture.mjs` 静态扫描，自动拦截主进程中的同步进程调用。

### 2. Windows 渲染进程退出码精确分类器

用户反馈「闪退」时，`render-process-gone` 的 `details.exitCode` 是区分**外部安全软件强杀**与**真实内存崩溃**的决定性证据：

| 退出码（有符号十进制） | 十六进制 | 精确含义 | 处置策略 |
|---|---|---|---|
| `1073807364` | `0x40010004` | 外部进程调用 `TerminateProcess` 强杀（常见于 EDR / 杀毒软件），属于外部环境干预 | 记录诊断日志，提示用户加白名单；不计入原生崩溃率 |
| `-1073741819` | `0xC0000005` | `STATUS_ACCESS_VIOLATION` 访问违例（空指针 / 越界），通常由 `.node` 原生模块、Rust/C++ 扩展或 Chromium 底层缺陷引发 | 真实崩溃：必须采集原生转储与调用栈排查 |
| `-1073740791` | `0xC0000409` | `STATUS_STACK_BUFFER_OVERRUN` 栈缓冲区溢出 / 安全检查失败 | 真实崩溃：排查原生代码与 ABI 匹配 |

完整分类器实现：`src/main/window/classify-renderer-exit.ts`

```ts
export type RendererExitCategory =
  | 'normal'
  | 'external-termination'
  | 'access-violation'
  | 'stack-overrun'
  | 'oom'
  | 'killed-by-signal'
  | 'unknown';

export interface RendererExitDetails {
  reason: 'clean-exit' | 'abnormal-exit' | 'killed' | 'crashed' | 'oom' | 'launch-failed' | 'integrity-failure';
  exitCode: number;
}

export interface ClassifiedRendererExit {
  category: RendererExitCategory;
  codeHex: string;
  isExternalKill: boolean;
  isTrueCrash: boolean;
  shouldAutoReload: boolean;
}

export function toUint32Hex(exitCode: number): string {
  return `0x${(exitCode >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

export function classifyRendererExit(details: RendererExitDetails): ClassifiedRendererExit {
  const codeHex = toUint32Hex(details.exitCode);

  if (details.reason === 'clean-exit' || details.exitCode === 0) {
    return { category: 'normal', codeHex, isExternalKill: false, isTrueCrash: false, shouldAutoReload: false };
  }

  if (process.platform === 'win32') {
    if (codeHex === '0x40010004') {
      return {
        category: 'external-termination',
        codeHex,
        isExternalKill: true,
        isTrueCrash: false,
        shouldAutoReload: false,
      };
    }
    if (codeHex === '0xC0000005') {
      return {
        category: 'access-violation',
        codeHex,
        isExternalKill: false,
        isTrueCrash: true,
        shouldAutoReload: true,
      };
    }
    if (codeHex === '0xC0000409') {
      return {
        category: 'stack-overrun',
        codeHex,
        isExternalKill: false,
        isTrueCrash: true,
        shouldAutoReload: true,
      };
    }
  }

  if (details.reason === 'oom') {
    return { category: 'oom', codeHex, isExternalKill: false, isTrueCrash: true, shouldAutoReload: false };
  }

  if (details.reason === 'killed') {
    return { category: 'killed-by-signal', codeHex, isExternalKill: true, isTrueCrash: false, shouldAutoReload: false };
  }

  return {
    category: 'unknown',
    codeHex,
    isExternalKill: false,
    isTrueCrash: details.reason === 'crashed',
    shouldAutoReload: details.reason === 'crashed',
  };
}
```

### 3. 本地运行时断连与 `runner.lock` 冲突排查

工作台提示「运行时连接已断开」或持续转圈时，按以下顺序检索 `main.log`：

1. **确认退出阶段**：搜索 `runtime_exit`、`heal_outcome` 或 `status=crashed`，检查内核是否因端口拒绝、配置损坏或内存超限退出。
2. **检查锁冲突**：搜索 `runner_lock_conflict`。`runner.lock` 记录了持有者的 `pid`、`processStartTime` 与 `parentPid`：
   - 若锁文件中的 PID 存活且 `processStartTime` 匹配，说明已有另一个实例（如残留的后台内核或另一 Flavor 进程）持有该数据目录，应使用独立 `APP_DATA_DIR` 或正常退出该实例。
   - 若 PID 已被操作系统复用给其他无关进程（`processStartTime` 不匹配），协调器**严禁误杀该 PID**，仅判定原持有者已消亡并安全回收陈旧锁文件。
3. **检查传输握手**：fd-rpc 模式下确认 `stdio` 描述符 3/4 未提前关闭；WebSocket 模式下确认请求头携带 `Authorization: Bearer <token>` 而非 URL query。

### 4. 后台隐藏视图与文件监听导致的内存 / CPU 泄漏

**现象**：应用切到后台数小时后风扇高速运转，或主进程/渲染进程内存持续攀升。

| 泄漏源 | 定位方法 | 治理方案 |
|---|---|---|
| **隐藏视图定时器 / `requestAnimationFrame`** | 在对应视图 DevTools → **Performance** 录制 10 秒火焰图 | 视图 `setVisible(false)` 时通过 IPC 通知渲染层暂停轮询；启用 `SurfaceReapPolicy` 回收空闲网页视图 |
| **无过滤的文件系统监听** | 主进程 `chrome://inspect` → CPU Profile，观察 `readdir` / `stat` 热点 | 监听工作区时必须忽略 `.git/`、`node_modules/`、构建产物与系统目录，禁止监听整个用户 Home |
| **未退订的 IPC / 事件监听器** | Memory → Heap Snapshot 对比两次快照的 `Listener` / `Closure` 实例数 | 强制所有订阅返回 `unsubscribe`，模块级共享状态使用 `createSharedComposable` 引用计数释放 |
| **文件描述符耗尽** | macOS/Linux `lsof -p <pid>`；Windows Process Explorer Handles 列 | 流式读取在 `finally` 中销毁流，子进程退出后关闭全部管道 |
