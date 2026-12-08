---
title: 跨平台与进程回收
description: Windows 长路径解压、零孤儿进程树回收与环境变量净化。
module: engineering
order: 4
badge: 跨平台
tags: [MAX_PATH, Job Object, 进程组, 环境变量]
---

Windows 路径长度上限、POSIX 与 Windows 迥异的进程树语义、文件系统大小写差异，是桌面端跨平台交付的三大高频坑。

## 长路径解压目录解析

内核 bundle 解压后常有深层嵌套文件。安装在 `D:\Apps\...` 下时，升级程序在 `$INSTDIR` 清理旧文件极易突破 Windows `MAX_PATH`（260 字符），报 `Failed to uninstall old application files: 2`。

跨盘安装时落到简短的 `<安装盘根>:\ExampleAppData\runtime`，不可写或同盘时回退 `userData\runtime`：

```ts
// src/main/runtime/bundle-path.ts
import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';

export async function resolveBundleExtractRoot(opts: {
  platform: NodeJS.Platform;
  installDir: string;
  systemDriveRoot: string;
  userDataDir: string;
  canWrite?: (dir: string) => Promise<boolean>;
}): Promise<string> {
  const fallback = path.join(opts.userDataDir, 'runtime');
  if (opts.platform !== 'win32') return fallback;

  const installRoot = path.win32.parse(opts.installDir).root;
  const systemRoot = path.win32.parse(opts.systemDriveRoot).root;
  const canWrite = opts.canWrite ?? (async (d: string) => {
    try { await mkdir(d, { recursive: true }); await access(d, constants.W_OK); return true; }
    catch { return false; }
  });

  if (installRoot.toUpperCase() !== systemRoot.toUpperCase()) {
    const shortRoot = path.win32.join(installRoot, 'ExampleAppData', 'runtime');
    if (await canWrite(shortRoot)) return shortRoot;
  }
  return fallback;
}
```

```ts
console.log(await resolveBundleExtractRoot({
  platform: 'win32', installDir: 'D:\\Users\\alice\\Apps\\ExampleApp',
  systemDriveRoot: 'C:\\', userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\ExampleApp',
  canWrite: async () => true,
}));
console.log(await resolveBundleExtractRoot({
  platform: 'darwin', installDir: '/Applications/ExampleApp.app',
  systemDriveRoot: '/', userDataDir: '/Users/alice/Library/Application Support/ExampleApp',
}));
```

输出：

```text
D:\ExampleAppData\runtime
/Users/alice/Library/Application Support/ExampleApp/runtime
```

## 零孤儿进程树回收

只调 `child.kill()` 只能终止直接子进程，孙进程会变成孤儿继续占用内存与 `runner.lock`。

![跨平台零孤儿进程树回收：POSIX 进程组 vs Windows Job Object](/figures/engineering/process-tree-reap.svg)

POSIX 用 `detached: true` 建独立进程组并向负 PID 发信号；Windows 绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`：

```ts
// src/main/runtime/process-supervisor.ts
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { loadHostKit } from './native-loader';

export interface SupervisedProcess {
  child: ChildProcess;
  stop(graceMs?: number): Promise<void>;
}

export function spawnSupervised(command: string, args: string[], opts: {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  stdio?: SpawnOptions['stdio'];
  log?: (msg: string) => void;
}): SupervisedProcess {
  const isWin = process.platform === 'win32';
  const child = spawn(command, args, {
    cwd: opts.cwd, env: opts.env,
    stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
    detached: !isWin,
    windowsHide: true,
  });

  const exited = new Promise<void>((r) => { child.once('exit', () => r()); child.once('error', () => r()); });

  if (isWin && child.pid) {
    loadHostKit().assignKillOnCloseJob(child.pid);
    opts.log?.(`[job] assigned pid=${child.pid} KILL_ON_JOB_CLOSE`);
  }

  const signalTree = (sig: 'SIGTERM' | 'SIGKILL'): void => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (isWin) child.kill(sig);
      else process.kill(-child.pid, sig);
      opts.log?.(`[reap] sent ${sig} to tree pid=${child.pid}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  };

  return {
    child,
    async stop(graceMs = 3000) {
      if (child.exitCode !== null) return;
      child.stdin?.end();
      signalTree('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, graceMs))]);
      if (child.exitCode === null && child.signalCode === null) signalTree('SIGKILL');
      await exited;
      opts.log?.(`[reap] tree pid=${child.pid} fully exited`);
    },
  };
}
```

输出：

```text
[job] assigned pid=48210 KILL_ON_JOB_CLOSE
[reap] sent SIGTERM to tree pid=48210
[reap] sent SIGKILL to tree pid=48210
[reap] tree pid=48210 fully exited
```

## 环境变量净化

内核执行 Shell 与 Git 命令时需要把 `~` 展开为真实用户目录。拉起子进程时**保留真实 `HOME` / `USERPROFILE`**，剔除 `NODE_OPTIONS` 等危险注入变量，用私有变量隔离应用配置：

```ts
// src/main/runtime/env.ts
export function buildKernelEnv(userDataDir: string, token: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'NODE_OPTIONS' || k === 'ELECTRON_RUN_AS_NODE' || k === 'ELECTRON_RENDERER_URL' || k.startsWith('APP_')) {
      delete env[k];
    }
  }
  env.APP_CONFIG_DIR = `${userDataDir}/config`;
  env.APP_STATE_DIR = `${userDataDir}/state`;
  env.APP_RUNTIME_TOKEN = token;
  return env;
}
```

## 路径与架构规范

- **大小写敏感**：macOS 与 Windows 默认不区分大小写，Linux CI 区分。文件名统一 `kebab-case`，导入路径逐字符一致，拼接一律用 `path.join` / `path.resolve`。
- **多架构分发**：Apple Silicon 上构建 `x64` 包需先 `rustup target add x86_64-apple-darwin` 交叉编译，并在打包钩子中校验 `resources/native/<platform>-<arch>/` 与目标 `arch` 一致。
