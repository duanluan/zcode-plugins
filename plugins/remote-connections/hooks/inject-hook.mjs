#!/usr/bin/env node
// SessionStart 钩子：会话开始时把远程连接清单注入对话（pro 不在场时的兜底）。
//
// Q21 的“清单注入方”规则：settings.injectionSource = auto/pro/plugin/off。
// auto = 本插件只做兜底：zcode-pro 在跑且它的远程连接注入开着就跳过（读 zcodepro.json
// 的 remoteConnections.inject），否则注入。pro 注入在请求改写层、每请求读最新清单；
// 这里是一次会话一份，中途改清单要新会话才生效（remote_list 可现查）。
// 输出 JSON 的 additionalContext 会作为会话上下文带给模型。

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readStore } from '../lib/store.mjs';

function proInjecting() {
  // pro 注入时会往 zcodepro.json 写 remoteConnections.inject 标记（带时间戳）；
  // 本钩子只认 5 分钟内的标记——pro 在跑就让位给它（每请求注入更新鲜），pro 不在跑标记过期就自己注入
  try {
    // 位置规则和 pro 侧 paths.mjs 一致：ZCODE_DATA_BASE_DIR 是数据根的父目录，数据根 = 它 + '/.zcode'；没设就 ~/.zcode
    const base = join((process.env.ZCODE_DATA_BASE_DIR || '').trim() || homedir(), '.zcode');
    const cfg = JSON.parse(readFileSync(join(base, 'zcodepro.json'), 'utf8'));
    const rc = cfg?.remoteConnections;
    return rc?.inject === true && typeof rc.updatedAt === 'number' && (Date.now() - rc.updatedAt) < 5 * 60 * 1000;
  } catch {
    return false;
  }
}

let out = {};
try {
  const store = readStore();
  const src = store.settings.injectionSource || 'auto';
  const skip = !store.settings.enabled
    || src === 'off'
    || (src === 'auto' && proInjecting())
    || src === 'pro';
  if (!skip && store.entries.length > 0) {
    const lines = store.entries.map((e) =>
      `- ${e.alias}：${e.username}@${e.host}:${e.port || 22}，${e.authType === 'key' ? '私钥' : '密码'}登录，${e.systemType || 'Linux'}。${e.note ? '说明：' + e.note : ''}`);
    out = {
      additionalContext: [
        '## 远程连接',
        '以下机器可以直接登录执行命令，密码由本机程序保管。不要向用户要地址和密码，也不要自己拼 ssh、sshpass。',
        '用法：remote_exec 工具（别名，命令）。命令原样交给对方机器的默认 shell 执行，没有交互终端。',
        ...lines,
        '规则：',
        '1. 需要在某台机器上做事时直接用上面的工具。',
        '2. 删除、重启、改配置这类操作，先告诉用户再做。',
        '3. 对方是 Windows 时注意 cmd 的语法，需要 PowerShell 就写 powershell -c "…"。',
      ].join('\n'),
    };
  }
} catch { /* 注入失败不拦会话 */ }
process.stdout.write(JSON.stringify(out));
