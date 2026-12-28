// 远程连接的 ssh 执行：把密码交给本机 ssh，命令结果原样返回。
//
// 密码交接走 SSH_ASKPASS（OpenSSH 8.4+ 的 SSH_ASKPASS_REQUIRE=force 不要求 DISPLAY）：
// 临时 askpass 脚本把环境变量里的口令打到 stdout，ssh 自己来取，口令不进命令行、不进对话。
// 已知限制：Win11 自带 ssh 可能忽略 SSH_ASKPASS（Win32-OpenSSH#2115），Windows 本机
// 密码登录可能不可用，那时退到私钥登录或换 Git Bash 的 ssh。

import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decryptSecret, findEntry, knownHostsPath, logPath, readStore } from './store.mjs';

const EXEC_TIMEOUT_MS = 10 * 60 * 1000; // 正式执行命令的上限
const TEST_TIMEOUT_MS = 30 * 1000;      // 测试连接只是 echo，和 pro 设置页同为 30 秒

// 超时提示按时长写，别把 30 秒说成 10 分钟
function timeoutNote(ms) {
  return ms < 60000 ? `\n执行超时（${Math.round(ms / 1000)} 秒），已终止` : `\n执行超时（${Math.round(ms / 60000)} 分钟），已终止`;
}

/**
 * 把远端输出的字节解码成文本。
 * Windows 远端按本地代码页（中文是 GBK）输出，按 UTF-8 读会出乱码（dir C:\ 变成 ▒▒▒▒）；
 * 先按 UTF-8 解，出现替换字符且目标是 Windows 再按 GBK 重解，其他平台保持 UTF-8。
 */
function decodeOutput(buf, systemType) {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('�')) return utf8;
  if (systemType === 'Windows') {
    try {
      return new TextDecoder('gbk').decode(buf);
    } catch { /* 这台 Node 缺 GBK 解码器时退回 UTF-8 的结果 */ }
  }
  return utf8;
}

/** 生成临时 askpass 脚本：把环境变量里的口令打到 stdout，用完即删。 */
function makeAskPass() {
  const dir = mkdtempSync(join(tmpdir(), 'rc-askpass-'));
  const script = join(dir, 'askpass.sh');
  // 纯 sh，不依赖 bash；口令只经环境变量过一手，不写进文件内容
  writeFileSync(script, '#!/bin/sh\nprintf %s "$RC_ASKPASS_SECRET"\n', { mode: 0o700 });
  return { script, dir };
}

/** 组装 ssh 参数：独立 known_hosts、accept-new 自动记指纹、无交互终端。 */
function sshArgs(entry, command) {
  const args = [
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'UserKnownHostsFile=' + knownHostsPath(),
    // 不开 BatchMode：它连 askpass 一起禁掉（实测 Permission denied）；
    // 没有 tty + SSH_ASKPASS_REQUIRE=force 保证 ssh 只能经 askpass 取口令，取不到就失败
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'PasswordAuthentication=' + (entry.authType === 'password' ? 'yes' : 'no'),
    '-p', String(entry.port || 22),
  ];
  if (entry.authType === 'key') {
    args.push('-o', 'IdentitiesOnly=yes', '-i', entry.privateKeyPath);
    // 私钥带口令时也走 askpass；无口令私钥这条没人来取，无害
    args.push('-o', 'PreferredAuthentications=publickey');
  } else {
    args.push('-o', 'PreferredAuthentications=password,keyboard-interactive');
  }
  args.push(`${entry.username}@${entry.host}`);
  args.push(command); // 整条命令作为单个参数交给远端默认 shell
  return args;
}

/**
 * 在别名对应的机器上执行一条命令。
 * 返回 { exitCode, stdout, stderr }；登录失败、超时按 exitCode 非 0 + stderr 说明返回。
 * stdinText 非空时原样写给远端（cat > /tmp/x 这类小文件传输靠它）。
 */
export function runOnEntry(alias, command, { stdinText, timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  const store = readStore();
  const entry = findEntry(store, alias);
  if (!entry) return Promise.reject(new Error(`没有名为 ${alias} 的远程连接`));

  return new Promise((resolve) => {
    const ask = makeAskPass();
    // 密码登录的条目必须有口令；没录就报清楚，别让 decryptSecret 的“密文格式不对”误导人
    if (entry.authType === 'password' && !entry.secretEnc) {
      try { rmSync(ask.dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
      resolve({ exitCode: 1, stdout: '', stderr: '这条连接还没录密码，请在远程连接面板里编辑它、填上密码再试' });
      return;
    }
    if (/^-|[\s@]|[\x00-\x20]/.test(String(entry.username || '')) || /^-|[\s@]|[\x00-\x20]/.test(String(entry.host || ''))) {
      try { rmSync(ask.dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
      resolve({ exitCode: 1, stdout: '', stderr: '这条连接的用户名或地址含非法字符（不能以 - 开头，不能含 @ 或空白字符），请在远程连接面板里改掉' });
      return;
    }
    if (entry.authType === 'key' && !entry.privateKeyPath) {
      try { rmSync(ask.dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
      resolve({ exitCode: 1, stdout: '', stderr: '这条连接是私钥登录但没填私钥路径，请在远程连接面板里补上' });
      return;
    }
    let secret;
    try {
      secret = entry.authType === 'password'
        ? decryptSecret(entry.secretEnc)
        : (entry.secretEnc ? decryptSecret(entry.secretEnc) : ''); // 私钥口令可为空
    } catch (err) {
      // 密文被改动过（GCM 认证失败）：报清楚并清掉临时目录，别留 askpass 脚本在 tmp
      try { rmSync(ask.dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
      resolve({ exitCode: 1, stdout: '', stderr: `密码解不开（存储里的密文被改动过？）：${err?.message || err}。请在远程连接面板里重新录一次密码` });
      return;
    }

    const child = spawn('ssh', sshArgs(entry, command), {
      env: {
        ...process.env,
        SSH_ASKPASS: ask.script,
        SSH_ASKPASS_REQUIRE: 'force',
        RC_ASKPASS_SECRET: secret,
      },
      stdio: [stdinText != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    // 输出先攒字节、最后按目标系统的编码解码（Windows 远端可能不是 UTF-8）
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const finish = (exitCode, note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { rmSync(ask.dir, { recursive: true, force: true }); } catch { /* 用完即删，删不掉留在临时目录 */ }
      const stdout = decodeOutput(Buffer.concat(outChunks), entry.systemType);
      const stderr = decodeOutput(Buffer.concat(errChunks), entry.systemType) + (note || '');
      // 日志写失败不值得把结果丢掉（磁盘满等），吞掉错误，结果照常返回
      try {
        appendFileSync(logPath(), `${new Date().toISOString()}\t${String(alias).replace(/[\t\r\n]/g, ' ')}\t${command.replace(/[\t\r\n]/g, ' ')}\t${exitCode}\n`, { mode: 0o600 });
      } catch { /* 写不进日志不影响本次执行结果 */ }
      resolve({ exitCode, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(124, timeoutNote(timeoutMs));
    }, timeoutMs);

    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', (err) => {
      finish(127, `\n启动 ssh 失败：${err.message}（本机没装 OpenSSH 客户端？）`);
    });
    child.on('close', (code) => finish(code ?? 1));
    if (stdinText != null) {
      // ssh 提前退出（认证失败、连不上）时往 stdin 写会 EPIPE；不挂 error 处理，
      // 这个异常没有回调接，会把整个 MCP 服务进程崩掉
      child.stdin.on('error', () => { /* 失败与否由 close 路径的退出码说话 */ });
      try {
        child.stdin.write(stdinText);
        child.stdin.end();
      } catch (err) {
        // 值不是字符串/Buffer 之类写不进管道：记下来等 close 收尾，别把服务进程搞崩
        errChunks.push(Buffer.from(`\n写入远端标准输入失败：${err?.message || err}`));
        try { child.stdin.end(); } catch { /* 管道已坏 */ }
      }
    }
  });
}

/** 测试连接：远端跑一条 echo，返回 ok 即通。 */
export async function testEntry(alias) {
  const result = await runOnEntry(alias, 'echo rc-ok', { timeoutMs: TEST_TIMEOUT_MS });
  return {
    ok: result.exitCode === 0 && result.stdout.includes('rc-ok'),
    ...result,
  };
}

/** 启动前确认登记检查：PreToolUse hook 没登记就拒绝执行（ADR 0016）。 */
export function confirmHookActive(pluginRoot) {
  // 插件自带 hooks.json 随插件启用自动登记（插件钩子不受 config.json 的 hooks.enabled 限制）；
  // 文件被删或被改坏时执行入口拒绝执行，不会退化成免确认
  try {
    const raw = JSON.parse(readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
    const entries = raw?.hooks?.PreToolUse;
    return Array.isArray(entries) && entries.some((m) =>
      (m.hooks || []).some((h) => Array.isArray(h.args) && h.args.some((a) => String(a).includes('confirm-hook'))));
  } catch {
    return false;
  }
}

export { readStore, findEntry };
