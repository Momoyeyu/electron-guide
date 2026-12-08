export interface ModuleMeta {
  id: string;
  title: string;
  shortTitle: string;
  tagline: string;
  description: string;
  level: '必读' | '核心' | '进阶' | '速查';
  colorFrom: string;
  colorTo: string;
  glow: string;
  dot: string;
  icon: string;
}

export const modules: ModuleMeta[] = [
  {
    id: 'start',
    title: '快速开始与工程起步',
    shortTitle: '快速开始',
    tagline: '先 5 步跑起最小桌面应用，再展开工程全景',
    description: '从零运行最小笔记应用 NoteDesk、桌面壳与本地运行时全景架构、electron-vite 三端工作流与 AI 编码守则。',
    level: '必读',
    colorFrom: '#3B82F6',
    colorTo: '#8B5CF6',
    glow: 'rgba(99,102,241,0.15)',
    dot: '#3B82F6',
    icon: 'M9 6.75V15m6-6v8.25m.503 3.498l4.875-2.437c.381-.19.622-.58.622-1.006V4.82c0-.836-.88-1.38-1.628-1.006l-3.869 1.934c-.317.159-.69.159-1.006 0L9.503 3.252a1.125 1.125 0 00-1.006 0L3.622 5.689C3.24 5.88 3 6.27 3 6.695V19.18c0 .836.88 1.38 1.628 1.006l3.869-1.934c.317-.159.69-.159 1.006 0l4.994 2.497c.317.158.69.158 1.006 0z',
  },
  {
    id: 'typescript',
    title: 'JS/TS 核心速成',
    shortTitle: 'TypeScript',
    tagline: '读懂现代语法、类型契约与异步边界',
    description: 'Node 与 Chromium 宿主、模块工具链、ESM 语法、结构化类型与可辨识联合、泛型契约推导、事件循环与 Zod 边界校验。',
    level: '核心',
    colorFrom: '#06B6D4',
    colorTo: '#3B82F6',
    glow: 'rgba(6,182,212,0.15)',
    dot: '#06B6D4',
    icon: 'M17.25 6.75L22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3l-4.5 16.5',
  },
  {
    id: 'electron',
    title: 'Electron 架构与实战',
    shortTitle: 'Electron',
    tagline: '三进程隔离、类型安全 IPC 与响应式 UI',
    description: 'Main/Preload/Renderer 隔离模型、多视图组合、四段式 IPC 契约模板、Vue 3 状态流与竞态守卫、二进制加固与多进程调试。',
    level: '核心',
    colorFrom: '#8B5CF6',
    colorTo: '#EC4899',
    glow: 'rgba(139,92,246,0.15)',
    dot: '#8B5CF6',
    icon: 'M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253m-18.432 0A8.959 8.959 0 013 12c0-1.605.42-3.113 1.157-4.418',
  },
  {
    id: 'runtime',
    title: '本地运行时与控制面',
    shortTitle: '运行时内核',
    tagline: '壳与内核解耦、串行生命周期总闸与流式协议',
    description: '统一控制面路由、fd-rpc 与回环 WebSocket JSON-RPC、代际串行协调器、动态能力协商、SQLite 迁移与有界内存流式处理。',
    level: '进阶',
    colorFrom: '#10B981',
    colorTo: '#06B6D4',
    glow: 'rgba(16,185,129,0.15)',
    dot: '#10B981',
    icon: 'M8.25 3v1.5M4.5 8.25H3m18 0h-1.5M4.5 12H3m18 0h-1.5m-15 3.75H3m18 0h-1.5M8.25 19.5V21M12 3v1.5m0 15V21m3.75-18v1.5m0 15V21m-9-1.5h10.5a2.25 2.25 0 002.25-2.25V6.75a2.25 2.25 0 00-2.25-2.25H6.75A2.25 2.25 0 004.5 6.75v10.5a2.25 2.25 0 002.25 2.25zm.75-12h9v9h-9v-9z',
  },
  {
    id: 'engineering',
    title: '桌面端工程化交付',
    shortTitle: '工程化',
    tagline: '打包归档、签名更新、原生扩展与质量门禁',
    description: 'app.asar 与签名公证、electron-updater 增量更新、Rust napi-rs 原生模块、跨平台进程回收、Vitest 与 Playwright E2E。',
    level: '进阶',
    colorFrom: '#F59E0B',
    colorTo: '#EF4444',
    glow: 'rgba(245,158,18,0.15)',
    dot: '#F59E0B',
    icon: 'M21 7.5l-9-5.25L3 7.5m18 0l-9 5.25m9-5.25v9l-9 5.25M3 7.5l9 5.25M3 7.5v9l9 5.25m0-9v9',
  },
  {
    id: 'cheatsheet',
    title: '拿来即用速查手册',
    shortTitle: '速查手册',
    tagline: '命令、配置模板、报错对照与术语导航',
    description: '高频 pnpm 与构建命令、最小工程配置集合、常见报错定位表、核心术语表与官方文档导航。',
    level: '速查',
    colorFrom: '#F97316',
    colorTo: '#F59E0B',
    glow: 'rgba(249,115,22,0.15)',
    dot: '#F97316',
    icon: 'M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25',
  },
];

export function getModule(id: string): ModuleMeta {
  return modules.find((m) => m.id === id) ?? modules[0];
}
