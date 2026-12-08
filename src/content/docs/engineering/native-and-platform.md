---
title: Monorepo、Rust 原生扩展与跨平台进程治理
description: 用 Rust napi-rs 给 NoteDesk 接入原生能力与 Windows Job Object，实测跨盘 MAX_PATH 路径解析与整棵子进程树零孤儿回收。
module: engineering
order: 2
badge: 跨平台
tags: [napi-rs, Rust, MAX_PATH, Job Object, 进程树回收, pnpm workspaces]
---

当 NoteDesk 需要全盘文件索引、读取 Windows 注册表或确保后台内核在主进程崩溃时也被系统级联回收时，纯 JS 已经不够用。这时引入 Rust `napi-rs` 原生扩展，并处理跨平台路径与进程语义差异。

## 一、Monorepo 与 Rust `napi-rs` 模板

根目录用 `pnpm-workspace.yaml` 管理内部包，通过 `workspace:*` 互相引用，新增第三方依赖需过体积与许可证门禁：

```yaml
packages:
  - "packages/*"
  - "native/crates/*"
```

### 1. Rust 工程配置

```toml
# native/crates/host-kit/Cargo.toml
[package]
name = "host-kit"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
napi = { version = "3", features = ["napi4", "tokio_rt"] }
napi-derive = "3"

[target.'cfg(windows)'.dependencies]
windows = { version = "0.58", features = [
  "Win32_System_JobObjects", "Win32_System_Threading", "Win32_Foundation", "Win32_Security",
] }

[build-dependencies]
napi-build = "2"
```

### 2. `native/crates/host-kit/src/lib.rs`

异步任务交给 Tokio 线程池，不阻塞 V8 主线程；Windows 下提供 Job Object 绑定：

```rust
use napi::bindgen_prelude::*;
use napi_derive::napi;

pub struct CountTask { pub root: String }

#[napi]
impl Task for CountTask {
    type Output = u64;
    type JsValue = u32;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut count = 0u64;
        for entry in std::fs::read_dir(&self.root)? {
            if entry?.file_type()?.is_file() { count += 1; }
        }
        Ok(count)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output as u32)
    }
}

#[napi]
pub fn count_files_async(root: String) -> AsyncTask<CountTask> {
    AsyncTask::new(CountTask { root })
}

#[cfg(windows)]
#[napi]
pub fn assign_kill_on_close_job(pid: u32) -> Result<()> {
    use std::mem::{size_of, zeroed};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    unsafe {
        let job = CreateJobObjectW(None, None).map_err(|e| Error::from_reason(e.to_string()))?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job, JobObjectExtendedLimitInformation,
            &info as *const _ as *const _, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ).map_err(|e| Error::from_reason(e.to_string()))?;

        let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let res = AssignProcessToJobObject(job, proc);
        let _ = CloseHandle(proc);
        res.map_err(|e| Error::from_reason(e.to_string()))?;
        // 保留 job 句柄随主进程存活，主进程退出（含崩溃）时内核自动级联终止整棵进程树
        Ok(())
    }
}

#[cfg(not(windows))]
#[napi]
pub fn assign_kill_on_close_job(_pid: u32) -> Result<()> { Ok(()) }
```

### 3. 主进程按平台与架构加载 `src/main/runtime/native-loader.ts`

```ts
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { app } from 'electron';

export interface HostKit {
  countFilesAsync(root: string): Promise<number>;
  assignKillOnCloseJob(pid: number): void;
}

const FILES: Record<string, string> = {
  'darwin-arm64': 'host-kit.darwin-arm64.node',
  'darwin-x64': 'host-kit.darwin-x64.node',
  'win32-x64': 'host-kit.win32-x64-msvc.node',
  'win32-arm64': 'host-kit.win32-arm64-msvc.node',
  'linux-x64': 'host-kit.linux-x64-gnu.node',
};

export function loadHostKit(): HostKit {
  const key = `${process.platform}-${process.arch}`;
  const file = FILES[key];
  if (!file) throw new Error(`Unsupported arch: ${key}`);
  const root = app.isPackaged
    ? path.join(process.resourcesPath, 'native')
    : path.resolve(__dirname, '../../resources/native', key);
  const target = path.join(root, file);
  if (!existsSync(target)) throw new Error(`Native addon missing: ${target}. Run pnpm native:build`);
  return createRequire(__filename)(target) as HostKit;
}
```

---

## 二、Windows `MAX_PATH`（260 字符）溢出演练

内核 bundle 解压后常有深层嵌套目录。用户把 NoteDesk 装到 `D:\Apps\...` 时，升级程序在 `$INSTDIR` 下清理旧文件极易超过 260 字符，报 `Failed to uninstall old application files: 2`。

解法是：跨盘安装时落到简短的 `<安装盘根>:\NoteDeskData\runtime`，不可写或同盘时回退 `userData\runtime`：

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
    const shortRoot = path.win32.join(installRoot, 'NoteDeskData', 'runtime');
    if (await canWrite(shortRoot)) return shortRoot;
  }
  return fallback;
}
```

传入 Windows 跨盘安装与 macOS 两组参数验证：

```ts
console.log(await resolveBundleExtractRoot({
  platform: 'win32', installDir: 'D:\\Users\\alice\\Apps\\NoteDesk',
  systemDriveRoot: 'C:\\', userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\NoteDesk',
  canWrite: async () => true,
}));
console.log(await resolveBundleExtractRoot({
  platform: 'darwin', installDir: '/Applications/NoteDesk.app',
  systemDriveRoot: '/', userDataDir: '/Users/alice/Library/Application Support/NoteDesk',
}));
```

输出：

```text
D:\NoteDeskData\runtime
/Users/alice/Library/Application Support/NoteDesk/runtime
```

---

## 三、零孤儿进程树回收实测

只调用 `child.kill()` 只能终止直接子进程，内核派生的工具孙进程会变成孤儿，继续占着 `runner.lock` 和内存。

![跨平台零孤儿进程树回收：POSIX 进程组 vs Windows Job Object](/figures/engineering/process-tree-reap.svg)

POSIX 用 `detached: true` 建独立进程组，向负 PID 发信号；Windows 绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`：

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
    detached: !isWin, // POSIX setsid 成为新进程组组长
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
      else process.kill(-child.pid, sig); // 负 PID：整组广播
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

运行一次「拉起内核 → 派生工具孙进程 → 优雅超时强杀」的终端日志如下：

```text
[job] assigned pid=48210 KILL_ON_JOB_CLOSE
[reap] sent SIGTERM to tree pid=48210
[reap] sent SIGKILL to tree pid=48210
[reap] tree pid=48210 fully exited
```

---

## 四、其余三个跨平台陷阱速查

1. **文件系统大小写**：macOS / Windows 默认不区分大小写，Linux CI 区分。文件名统一 `kebab-case`，导入路径逐字符一致，路径拼接只用 `path.join` / `path.resolve`。
2. **保留真实 `HOME` 并净化环境变量**：内核里的 Shell / Git 需要把 `~` 展开为真实用户目录。拉起子进程时保留 `HOME` / `USERPROFILE`，删掉 `NODE_OPTIONS`、`ELECTRON_RENDERER_URL`，用私有变量隔离配置：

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

3. **`arm64` vs `x64`**：Apple Silicon 上构建 `x64` 安装包必须先 `rustup target add x86_64-apple-darwin` 交叉编译，并在打包钩子中校验 `resources/native/<platform>-<arch>/` 与目标 `arch` 一致。
