#!/usr/bin/env node
// PreToolUse 钩子：remote_exec 执行前按“会话权限模式 + 条目严格执行前确认开关”决定要不要弹 ZCode 确认框。
//
// 输入是 ZCode 传来的 hook JSON（stdin），里面有 toolName、toolInput 和 mode（会话权限模式）；
// 输出 JSON 的 permissionDecision=ask 表示要用户确认（ZCode 弹自己的框）。
//
// 确认规则（和会话权限绑定，2026-12-28 修订 ADR 0016）：
//   条目开着“严格执行前确认”→ 任何模式都问（敏感机器用这个）。
//   否则跟随会话权限：
//     yolo（完全访问）→ 不问。完全访问就是少问的意思，远程命令不例外。
//     guarded（自主模式）→ 只对有风险的命令问。远端命令要到这一步才第一次可见，
//       ZCode 自己的危险命令表看不到 ssh 参数里的远端命令，这里扫一遍补上。
//     build / edit / plan 等其他模式 → 不额外问。ZCode 对非只读工具本来就会问
//       （build/edit）或拒绝（plan），这时用户自己的权限规则（“始终允许”）说了算——
//       钩子再插一脚的话“始终允许”永远攒不住，就会每次都弹。
//     auto（ZCode 里的预留档，还没启用）→ 按 guarded 保守处理。
//   mode 没传（旧客户端）→ 按 guarded 保守处理。

import { findEntry, readStore } from '../lib/store.mjs';

// 远端命令里有风险的写法（不区分大小写）。看得见命令文本，扫的是整条命令，
// 包了 sh -c / powershell -c 的也能扫到里面。命中就问，宁可多问不漏问。
const RISKY = [
  /\brm\b/, /\brmdir\b/, /\bdel\b/, /\brd\s/, /remove-item/,   // 删文件/目录
  /mkfs/, /dd\s+if=/, /\bdiskpart\b/, /\bfdisk\b/, /mkswap/, /wipefs/, /shred\b/, /truncate\b/,
  /\bparted\b/, />\s*\/dev\/(sd|hd|nvme|vd)/,                  // 动磁盘
  /shutdown/, /reboot/, /poweroff/, /\bhalt\b/, /stop-computer/, /restart-computer/, // 关机重启
  /git\s+reset\s+--hard/, /git\s+clean\b/, /git\s+push\b[^|;&]*(-f|--force)/, /git\s+branch\s+-[a-z]*D/,
  /drop\s+(table|database|schema)\b/, /truncate\s+table\b/,    // 删库删表
  /taskkill/, /sc\s+delete/, /reg\s+delete/, /bcdedit/, /cipher\s+\/w/,
  /systemctl\s+(stop|disable|mask)\b/, /service\s+\S+\s+stop\b/,
  /chmod\s+-[a-z]*r/i, /chown\s+-[a-z]*r/i, /kill\s+-9\s+1\b/, /:\(\)\s*{/,
];

function isRisky(command) {
  const text = String(command || '').toLowerCase();
  return RISKY.some((re) => re.test(text));
}

let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let out = {};
  try {
    const input = JSON.parse(raw);
    const toolName = String(input.toolName || '');
    if (toolName.endsWith('remote_exec') || toolName === 'remote_exec') {
      const alias = input.toolInput?.alias;
      const command = input.toolInput?.command;
      const mode = String(input.mode ?? input.permission_mode ?? '');
      const store = readStore();
      const entry = alias ? findEntry(store, alias) : undefined;

      // 严格执行前确认：条目自己要求每次都问，不看会话模式
      const strict = entry && entry.confirmBeforeRun === true;
      // 其余跟随会话权限：只在自主模式问有风险的命令；mode 缺失按自主模式保守处理
      const followMode = entry && (mode === 'guarded' || mode === 'auto' || mode === '') && isRisky(command);

      if (strict || followMode) {
        const why = strict
          ? '条目开了“严格执行前确认”，每次执行都问'
          : '自主模式下这是一条有风险的命令';
        out = {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: `远程连接 ${entry.alias}（${entry.username}@${entry.host}）：${why}。确认只对本次执行生效；想少问就把会话切到完全访问，或在条目上关掉严格执行前确认。`,
          },
        };
      }
    }
  } catch { /* 输入坏了就放行，别把会话卡死 */ }
  process.stdout.write(JSON.stringify(out));
});
