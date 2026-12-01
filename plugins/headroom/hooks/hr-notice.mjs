#!/usr/bin/env node
// 原 SessionStart 钩子：把供应商登记对账的结果塞进会话上下文，由模型在会话开头
// 转达给用户。现在不再这么做了——提示改由 zcode-pro 的右下角卡片显示
//（zcode-pro 的 src/inject/features/hr-notice.js 轮询同一个 hr-reconcile-notice.json）。
//
// 为什么不保留：SessionStart 钩子按“每个会话的第一轮”触发，不是按应用启动触发
//（见 zcode.cjs 的 runSessionStartHooks("startup", ...)，在 executeTurn 里、
// contextInitialized 为假时调用）。结果就是每开一个新会话都会重复转达同一条待办，
// 用户体感是“频繁提醒”。交给界面卡片后，卡片自己按启动与时间戳去重。
//
// 文件保留是为了兼容：hooks.json 已不再注册它，但升级到一半的旧安装仍可能调用。
// 直跑时静默退出 0，不输出任何 JSON。

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// 生成给模型看的一段说明。保留导出（老调用方可能还在 import），但当前没有任何
// 钩子会把它写进会话上下文。
export function noticeText() {
  return '';
}

function main() {
  // 有意什么都不输出：不带 additionalContext 的 SessionStart 钩子等价于不存在。
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch {
    // 钩子任何失败都不该挡住会话启动
  }
  // 用 exitCode 而不是 process.exit()：后者在 stdout 是管道时会截断未 flush 的缓冲
  process.exitCode = 0;
}
