---
title: Monorepo 与原生扩展
description: pnpm 工作区门禁、Rust napi-rs 异步扩展与多平台加载。
module: engineering
order: 3
badge: 原生扩展
tags: [pnpm workspaces, napi-rs, Rust]
---

全局快捷键、系统注册表、屏幕捕获与 Windows Job Object 等能力需要原生扩展。`napi-rs` 基于稳定的 N-API ABI 把 Rust 编译为 `.node`，跨兼容的 Node 与 Electron 版本直接复用。

## 多包工作区与依赖门禁

根目录用 `pnpm-workspace.yaml` 管理内部包，通过 `workspace:*` 互相引用：

```yaml
packages:
  - "packages/*"
  - "native/crates/*"
```

新增第三方运行时依赖需过体积与开源许可证门禁：

```mjs
#!/usr/bin/env node
// scripts/check-deps.mjs
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const ALLOWED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);
const MAX_KIB = 2048;
const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
const violations = [];

for (const dep of Object.keys(pkg.dependencies ?? {})) {
  try {
    const meta = JSON.parse(execFileSync('pnpm', ['view', dep, 'license', 'dist.unpackedSize', '--json'], { encoding: 'utf8' }));
    const license = typeof meta.license === 'string' ? meta.license : meta.license?.type;
    const sizeKiB = Math.ceil((meta.dist?.unpackedSize ?? 0) / 1024);
    if (!ALLOWED.has(license)) violations.push(`${dep}: disallowed license "${license}"`);
    if (sizeKiB > MAX_KIB) violations.push(`${dep}: unpacked size ${sizeKiB} KiB exceeds ${MAX_KIB} KiB`);
  } catch (err) {
    violations.push(`${dep}: metadata check failed (${err.message})`);
  }
}

if (violations.length) {
  console.error(`[check-deps]\n${violations.join('\n')}`);
  process.exit(1);
}
console.log('[check-deps] OK');
```

## 原生扩展接口实现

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

异步任务交给 Tokio 线程池，不阻塞 V8 主线程；同时导出 Windows Job Object 绑定函数：

```rust
// native/crates/host-kit/src/lib.rs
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
        // 保留 job 句柄随主进程存活，主进程退出时内核自动级联终止整棵进程树
        Ok(())
    }
}

#[cfg(not(windows))]
#[napi]
pub fn assign_kill_on_close_job(_pid: u32) -> Result<()> { Ok(()) }
```

## 多平台安全加载器

按 `process.platform` 与 `process.arch` 精确匹配预编译产物：

```ts
// src/main/runtime/native-loader.ts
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
