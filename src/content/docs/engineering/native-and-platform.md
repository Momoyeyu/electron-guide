---
title: Monorepo、Rust 原生扩展与跨平台进程治理
description: 掌握 pnpm workspace 与依赖门禁、Rust napi-rs 原生模块模板，以及 Windows MAX_PATH、零孤儿进程树回收、大小写敏感、HOME 保留与多架构五大跨平台解法。
module: engineering
order: 2
badge: 跨平台
tags: [pnpm workspaces, napi-rs, Rust, MAX_PATH, Job Object, 进程树回收]
---

当桌面应用需要全局快捷键、系统注册表读写、屏幕捕获、Windows Job Object 内核级进程托管或高吞吐文件扫描时，需要通过 `napi-rs` 编写 Rust 原生扩展，并处理好不同操作系统在路径、文件系统与环境变量上的语义差异。

## 一、`pnpm-workspace.yaml` 多包协作与依赖门禁

Monorepo 通过 `workspace:*` 协议链接内部包，无需发布到公共 registry：

```yaml
# pnpm-workspace.yaml
packages:
  - "packages/*"
  - "native/crates/*"
```

新增第三方 npm 依赖前，必须通过体积与开源许可证门禁，防止引入 Copyleft 传染性协议或巨型传递依赖：

```mjs
#!/usr/bin/env node
// scripts/check-deps.mjs
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const ALLOWED_LICENSES = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'CC0-1.0']);
const MAX_SINGLE_PACKAGE_KIB = 2048;

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
const violations = [];

for (const dep of runtimeDeps) {
  try {
    const meta = JSON.parse(execFileSync('pnpm', ['view', dep, 'license', 'dist.unpackedSize', '--json'], { encoding: 'utf8' }));
    const license = typeof meta.license === 'string' ? meta.license : meta.license?.type;
    const sizeKiB = Math.ceil((meta.dist?.unpackedSize ?? 0) / 1024);
    if (!ALLOWED_LICENSES.has(license)) violations.push(`${dep}: disallowed license "${license}"`);
    if (sizeKiB > MAX_SINGLE_PACKAGE_KIB) violations.push(`${dep}: unpacked size ${sizeKiB} KiB exceeds ${MAX_SINGLE_PACKAGE_KIB} KiB`);
  } catch (err) {
    violations.push(`${dep}: metadata check failed (${err.message})`);
  }
}

if (violations.length > 0) {
  console.error(`[check-deps]\n${violations.join('\n')}`);
  process.exit(1);
}
console.log(`[check-deps] OK (${runtimeDeps.length} runtime dependencies)`);
```

---

## 二、完整的 Rust `napi-rs` 原生模块模板

`napi-rs` 基于稳定的 Node-API（N-API）ABI 将 Rust 编译为 `.node` 动态库。同一编译产物可跨兼容的 Node / Electron 大版本直接加载，无需 `electron-rebuild`。

### 1. `native/Cargo.toml` 与 `native/crates/host-kit/Cargo.toml`

```toml
# native/Cargo.toml
[workspace]
resolver = "2"
members = ["crates/host-kit"]

[profile.release]
lto = true
codegen-units = 1
strip = true
```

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
  "Win32_System_JobObjects",
  "Win32_System_Threading",
  "Win32_Foundation",
  "Win32_Security",
] }

[build-dependencies]
napi-build = "2"
```

### 2. `native/crates/host-kit/src/lib.rs`

异步 CPU 密集任务通过 `napi::Task` 调度到 Tokio 线程池执行，保持 JS 事件循环零阻塞；同时提供 Windows Job Object 绑定能力：

```rust
use napi::bindgen_prelude::*;
use napi_derive::napi;

pub struct DirectoryDigestTask {
    pub root: String,
}

#[napi]
impl Task for DirectoryDigestTask {
    type Output = u64;
    type JsValue = u32;

    fn compute(&mut self) -> Result<Self::Output> {
        // 在后台线程执行高吞吐遍历，不触碰 V8 Isolate
        let mut count = 0u64;
        for entry in std::fs::read_dir(&self.root)? {
            if entry?.file_type()?.is_file() {
                count += 1;
            }
        }
        Ok(count)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output as u32)
    }
}

/// 异步返回 Promise<number>
#[napi]
pub fn count_files_async(root: String) -> AsyncTask<DirectoryDigestTask> {
    AsyncTask::new(DirectoryDigestTask { root })
}

/// 将子进程绑定到当前进程持有的 Job Object，主进程退出时内核级联终止整棵子进程树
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
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .map_err(|e| Error::from_reason(e.to_string()))?;

        let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let assigned = AssignProcessToJobObject(job, process);
        let _ = CloseHandle(process);
        assigned.map_err(|e| Error::from_reason(e.to_string()))?;
        // 故意不关闭 job 句柄：句柄随主进程生命周期存活，主进程退出（含崩溃）时内核自动触发 KillOnClose
        Ok(())
    }
}

#[cfg(not(windows))]
#[napi]
pub fn assign_kill_on_close_job(_pid: u32) -> Result<()> {
    Ok(())
}
```

### 3. 主进程按 `platform + arch` 安全加载器：`src/main/runtime/native-loader.ts`

```ts
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { app } from 'electron';

export interface HostKitNative {
  countFilesAsync(root: string): Promise<number>;
  assignKillOnCloseJob(pid: number): void;
}

const PLATFORM_PACKAGES: Record<string, string> = {
  'darwin-arm64': 'host-kit.darwin-arm64.node',
  'darwin-x64': 'host-kit.darwin-x64.node',
  'win32-x64': 'host-kit.win32-x64-msvc.node',
  'win32-arm64': 'host-kit.win32-arm64-msvc.node',
  'linux-x64': 'host-kit.linux-x64-gnu.node',
};

export function loadHostKit(): HostKitNative {
  const key = `${process.platform}-${process.arch}`;
  const filename = PLATFORM_PACKAGES[key];
  if (!filename) {
    throw new Error(`Unsupported platform/architecture for native module: ${key}`);
  }

  const nativeRoot = app.isPackaged
    ? path.join(process.resourcesPath, 'native')
    : path.resolve(__dirname, '../../resources/native', key);
  const binaryPath = path.join(nativeRoot, filename);

  if (!existsSync(binaryPath)) {
    throw new Error(`Native module missing: ${binaryPath}. Run pnpm native:build first.`);
  }

  const require = createRequire(__filename);
  return require(binaryPath) as HostKitNative;
}
```

---

## 三、跨平台五大经典工程陷阱与完整解法

### 陷阱 1：Windows `MAX_PATH`（260 字符）路径溢出

运行时内核 bundle 解压后常包含成千上万个深层嵌套文件。若用户将应用安装在 `D:\Program Files\Users\Name\Applications\ExampleApp\`，升级时安装器在 `$INSTDIR` 下复制/清理旧文件极易突破 260 字符限制，报 `Failed to uninstall old application files: 2`。

**解法**：Windows 跨盘安装时，将解压根目录落盘至 `<安装盘根>:\<AppName>Data\runtime`；同盘安装或根目录不可写时回退到简短的 `userData\runtime`：

```ts
// src/main/runtime/bundle-path.ts
import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface BundleRootOptions {
  platform: NodeJS.Platform;
  installDir: string;
  systemDriveRoot: string; // 如 'C:\\'
  userDataDir: string;
  appDirName: string;      // 如 'ExampleAppData'
  canWrite: (dir: string) => Promise<boolean>;
}

export async function defaultCanWrite(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveBundleExtractRoot(options: BundleRootOptions): Promise<string> {
  const fallback = path.join(options.userDataDir, 'runtime');
  if (options.platform !== 'win32') return fallback;

  const installRoot = path.parse(path.resolve(options.installDir)).root; // 如 'D:\\'
  const systemRoot = path.parse(path.resolve(options.systemDriveRoot)).root;
  const isCrossDrive = installRoot.toUpperCase() !== systemRoot.toUpperCase();

  if (isCrossDrive) {
    const shortRoot = path.join(installRoot, options.appDirName, 'runtime');
    if (await options.canWrite(shortRoot)) return shortRoot;
  }
  return fallback;
}
```

### 陷阱 2：零孤儿进程树回收

仅调用 `child.kill()` 只能终止直接子进程，其子进程派生的孙进程会变成孤儿进程，持续占用内存与 `runner.lock`。

完整跨平台子进程托管器：`src/main/runtime/process-supervisor.ts`

```ts
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { loadHostKit } from './native-loader';

export interface SupervisedProcess {
  child: ChildProcess;
  stop(graceMs?: number): Promise<void>;
}

export interface SupervisorOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  stdio?: SpawnOptions['stdio'];
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export function spawnSupervised(
  command: string,
  args: string[],
  options: SupervisorOptions,
): SupervisedProcess {
  const isWindows = process.platform === 'win32';
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    // POSIX：setsid 创建独立进程组组长；Windows：隐藏控制台窗口并启用 BREAK 信号支持
    detached: !isWindows,
    windowsHide: true,
  });

  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      options.onExit?.(code, signal);
      resolve();
    });
    child.once('error', () => resolve());
  });

  if (isWindows && child.pid) {
    // 绑定 Windows Job Object（KILL_ON_JOB_CLOSE），即使主进程崩溃也由内核回收
    try {
      loadHostKit().assignKillOnCloseJob(child.pid);
    } catch (err) {
      console.error('[supervisor] failed to assign job object:', err);
    }
  }

  function signalTree(sig: 'SIGTERM' | 'SIGKILL'): void {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (isWindows) {
        child.kill(sig);
      } else {
        // 负 PID：向整个独立进程组广播信号
        process.kill(-child.pid, sig);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    }
  }

  return {
    child,
    async stop(graceMs = 5000) {
      if (child.exitCode !== null || child.signalCode !== null) return;

      // 1. 优先关闭 stdin 并发送优雅终止信号
      child.stdin?.end();
      signalTree('SIGTERM');

      // 2. 等待宽限期，超时则升级为 SIGKILL / TerminateProcess
      await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(resolve, graceMs)),
      ]);

      if (child.exitCode === null && child.signalCode === null) {
        signalTree('SIGKILL');
      }
      await exited;
    },
  };
}
```

### 陷阱 3：大小写敏感文件系统与 `node:path` 规范

macOS（APFS）与 Windows（NTFS）默认**大小写不敏感**，Linux 生产环境与 CI 容器**大小写敏感**。`import './components/Button.vue'` 与磁盘上的 `button.vue` 在本机可运行，到 Linux 构建即失败。

- 文件名统一采用 `kebab-case`（如 `content-surface-controller.ts`），导入路径与磁盘名逐字符一致。
- 拼接路径一律使用 `path.join` / `path.resolve`，禁止 `dir + '/' + name`。
- 跨进程 JSON-RPC 传输 Windows 路径时，使用 `JSON.stringify` 自动处理反斜杠转义，禁止手工字符串拼接 JSON。

### 陷阱 4：保留真实 `HOME` / `USERPROFILE` 并净化危险环境变量

内核执行 Shell 命令、Git 操作或调用 CLI 工具时，需要将 `~` 展开为真实用户目录（`/Users/<name>` 或 `C:\Users\<name>`）。因此拉起内核子进程时**保留真实的 `HOME` 与 `USERPROFILE`**，通过显式私有环境变量隔离应用状态，同时剔除 `NODE_OPTIONS` 等注入变量：

```ts
// src/main/runtime/env.ts
export function buildKernelEnv(userDataDir: string, token: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };

  // 1. 净化可能导致代码注入、调试劫持或路径污染的变量
  for (const key of Object.keys(env)) {
    if (
      key === 'NODE_OPTIONS' ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'ELECTRON_RENDERER_URL' ||
      key.startsWith('APP_')
    ) {
      delete env[key];
    }
  }

  // 2. 保留真实 HOME / USERPROFILE，显式注入私有配置与状态目录
  env.APP_CONFIG_DIR = `${userDataDir}/config`;
  env.APP_STATE_DIR = `${userDataDir}/state`;
  env.APP_RUNTIME_TOKEN = token;
  return env;
}
```

### 陷阱 5：`arm64` 与 `x64` 架构分支校验

Apple Silicon（`arm64`）与 Intel（`x64`）、Windows ARM64 的原生二进制互不通用。开发机为 `arm64` 时，构建 `x64` 安装包必须交叉编译 Rust 目标（如 `rustup target add x86_64-apple-darwin`），并在 CI 打包钩子中校验目标 `arch` 与 `resources/native/<platform>-<arch>/` 实际产物一致：

```ts
export function assertNativeArch(targetArch: string, stagedArchDir: string): void {
  const expected = `${process.platform}-${targetArch}`;
  if (!stagedArchDir.endsWith(expected)) {
    throw new Error(`Architecture mismatch: building for ${expected}, but staged native dir is ${stagedArchDir}`);
  }
}
```
