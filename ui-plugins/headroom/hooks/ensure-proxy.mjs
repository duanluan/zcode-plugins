#!/usr/bin/env node
// 跨平台代理生命周期入口（与 ensure-proxy.sh 同一套动作语义，hooks.json 无参调用
// ensure，/hr-proxy 等命令带动作调用）：
//
//   ensure-proxy.mjs [ensure|start]   确保代理在跑（已监听则跳过），按需拉起监视器
//   ensure-proxy.mjs stop             停代理 + 停监视器
//   ensure-proxy.mjs restart          stop + ensure
//   ensure-proxy.mjs status           打印端口/进程/后端/电源状态
//   ensure-proxy.mjs backend <值>     设置 kompressBackend（cpu|auto|headroom 原生值）并重启生效
//   ensure-proxy.mjs power <模式>     省电自动切换模式：battery | saver | off
//
// Windows 没有 POSIX sh，本文件在 win32 上原生实现（逻辑在 headroom-lib.mjs），
// 其余平台原样委托同目录的 ensure-proxy.sh（sh 版久经考验，不动）。
// 配置/状态文件与 sh 版共用同一套路径与格式（~/.zcode/headroom.json 等）。

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { acquireLifecycleLock, writeFileAtomic } from './headroom-lib.mjs';

const args = process.argv.slice(2);
const action = args[0] || 'ensure';
const here = path.dirname(fileURLToPath(import.meta.url));

// —— 生命周期动作跨进程互斥 ——
// 锁的实现与竞争策略在 headroom-lib.mjs 的 acquireLifecycleLock（与 hr-multi.mjs
// 直跑入口共用同一把锁）：SessionStart 钩子补上 resume 匹配后，应用启动时多个恢复
// 的会话会在几秒内连发多个 ensure，同时 spawn 实例会抢同一端口、留下孤儿进程；
// /hr 命令、设置面板的重启也可能撞上。status 只读，不加锁。
let releaseLock = () => {};
if (action !== 'status') {
  const lock = await acquireLifecycleLock(action);
  if (lock.status === 'skipped') process.exit(0);
  releaseLock = lock.release;
}

// SIGTERM/SIGINT（钩子 8 秒超时被强杀时不触发 exit 事件）：先把终止信号转给还在跑
// 的 sh 子进程并等它退出（约 3 秒，超时强杀），再释放锁退出。直接退出会留下仍在
// 执行的 ensure-proxy.sh，和下一次 ensure 双跑抢同一端口
let hookChild = null;
const shutdown = async () => {
  if (hookChild && hookChild.exitCode === null) {
    try { hookChild.kill('SIGTERM'); } catch { /* ignore */ }
    for (let i = 0; i < 30 && hookChild.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
    if (hookChild.exitCode === null) { try { hookChild.kill('SIGKILL'); } catch { /* ignore */ } }
  }
  releaseLock();
  process.exit(0);
};
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });

// 多供应商压缩路由（hr-multi）：providers 已配置时由它接管 ensure/start/restart/status；
// backend/power 先写配置再转 hr-multi 重启实例（旧代理的重启语义在多实例模式下不适用，
// 且转给 hr-multi 会因动作名不认识被打"用法"错误）；stop 无论何种状态都"双跑"
// （multi 停路由器与实例 + 旧代理停单实例）——迁移切换时旧 headroom 占着 8787，
// 只跑 multi 的 stop 会让旧实例漏网、路由器起不来。配置路径跟随 HR_HEADROOM_CONFIG，
// 与 hr-multi 保持同一视图（自测时不误碰真机）
{
  // 自愈：清掉指向死端口的 chainTarget。zcode-pro 的代理链转发器（1873x 段）
  // 随它的进程退出而死，但写进本文件的 chainTarget 没人清的话，实例会把请求
  // 发到死端口——所有经 8787 的供应商全部 502，原生 ZCode 也一样断。
  // zcode-pro 正常退出时自己会清；这里兜底崩溃/被 kill -9 的情况：
  // 每次会话启动（本钩子）检查一遍，端口不通就摘掉该字段，实例按真实上游重建
  if (['ensure', 'start', 'restart'].includes(action)) {
    try {
      const cfgPath0 = process.env.HR_HEADROOM_CONFIG || path.join(homedir(), '.zcode', 'headroom.json');
      const doc = JSON.parse(readFileSync(cfgPath0, 'utf8'));
      const stale = (Array.isArray(doc.providers) ? doc.providers : [])
        .filter((p) => p && typeof p.chainTarget === 'string' && /^http:\/\/127\.0\.0\.1:(\d{4,5})\/?$/i.test(p.chainTarget.trim()));
      if (stale.length) {
        const portAlive = (port) => new Promise((resolve) => {
          const s = net.connect({ port, host: '127.0.0.1', timeout: 400 });
          s.once('connect', () => { s.destroy(); resolve(true); });
          s.once('error', () => resolve(false));
          s.once('timeout', () => { s.destroy(); resolve(false); });
        });
        const dead = [];
        for (const p of stale) {
          const port = Number(/^http:\/\/127\.0\.0\.1:(\d{4,5})/i.exec(p.chainTarget.trim())[1]);
          if (!(await portAlive(port))) dead.push(p); // eslint-disable-line no-await-in-loop
        }
        if (dead.length) {
          // 写前必须重读：上面探测每个端口最多等 400ms，期间 helper 的链对齐、
          // hr-multi 的分组、hr-reconcile 的登记都可能刚写过 headroom.json。
          // 拿开头那份旧文档整份写回，会把别人刚写的 chainTarget / 登记一并抹掉。
          // 重读后只删确认死掉的 id 的 chainTarget，其余字段以最新为准
          const fresh = JSON.parse(readFileSync(cfgPath0, 'utf8'));
          const names = [];
          const deadIds = new Set(dead.map((p) => p.id));
          for (const p of (Array.isArray(fresh.providers) ? fresh.providers : [])) {
            if (p && typeof p.id === 'string' && deadIds.has(p.id) && typeof p.chainTarget === 'string') {
              delete p.chainTarget;
              names.push(p.name || p.id);
            }
          }
          if (names.length) {
            writeFileAtomic(cfgPath0, JSON.stringify(fresh, null, 2) + '\n');
            console.error(`headroom: ${names.join('、')} 的代理链出口已失效（转发端口不在监听），已还原为直连上游；下次启动 zcode-pro 会自动重新接入`);
          }
        }
      }
    } catch (err) {
      console.error(`headroom: chainTarget 自愈检查失败（不影响代理）：${err?.message || err}`);
    }
  }

  // 先对账再判定：界面换了 key、或供应商接了路由却没登记时，先补齐/更新 providers，
  // 否则下面的 hasProviders 会按旧配置判定，路由器继续按旧哈希 502（且新补的条目
  // 会让 hasProviders 从 false 变 true，必须在对账之后重读配置）
  if (['ensure', 'start', 'restart'].includes(action)) {
    try {
      const { reconcileAndNotify } = await import('./hr-reconcile.mjs');
      const r = reconcileAndNotify();
      // 走 stderr：本进程 stdout 是人读状态行，也可能被 SessionStart 钩子当 JSON 解析
      if (r.fixed.length) {
        // 对账的动作有三种：key = 更新密钥，rename = 登记里的名称跟着 ZCode 改名，
        // removed = 供应商在 ZCode 里被删、登记跟着删。以前除了 key 都写成“补登记”
        const ACTION_LABEL = { key: '更新密钥', rename: '同步名称', removed: '删除登记' };
        const names = r.fixed.map((x) => `${x.name}（${ACTION_LABEL[x.action] || '补登记'}）`).join('、');
        console.error(`headroom: 已自动同步供应商登记：${names}`);
      }
      if (r.pending.length) {
        const names = r.pending.map((x) => x.name).join('、');
        console.error(`headroom: ${names} 指向本地路由但未登记，且无法推断原上游，请跑 /hr-join 接入`);
      }
    } catch (err) {
      // 对账失败不能挡住代理启动
      console.error(`headroom: 供应商登记对账失败（不影响代理）：${err?.message || err}`);
    }
  }

  const { handle } = await import('./hr-multi.mjs');
  const cfgPath = process.env.HR_HEADROOM_CONFIG || path.join(homedir(), '.zcode', 'headroom.json');
  let hasProviders = false;
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    hasProviders = Array.isArray(cfg.providers) && cfg.providers.length > 0;
  } catch { /* 配置缺失 = 未接入 */ }
  if (hasProviders && ['ensure', 'start', 'restart', 'status'].includes(action)) {
    const r = await handle(action);
    if (r !== null) process.exit(r === 3 ? 0 : r);
  } else if (hasProviders && action === 'backend' && args[1]) {
    const { configSet, configFile } = await import('./headroom-lib.mjs');
    configSet('kompressBackend', args[1]);
    const r = await handle('restart');
    console.log(`kompressBackend=${args[1]} 已写入 ${configFile()} 并重启实例生效`);
    process.exit(r === 3 ? 0 : r);
  } else if (hasProviders && action === 'power' && ['battery', 'saver', 'off'].includes(args[1])) {
    const { configSet } = await import('./headroom-lib.mjs');
    configSet('powerSaveCpu', args[1]);
    console.log(`省电自动切换已写入配置（${args[1]}）。注意：多实例模式下电源监视器不自动重启实例（避免误停路由器）；要立即切换压缩后端用 backend 动作`);
    process.exit(0);
  } else if (action === 'stop' && hasProviders) {
    await handle('stop'); // 继续落到旧代理 stop（双跑）
  }
}

if (platform() !== 'win32') {
  // POSIX：委托 sh 版（systemd 协作、pgrep/pkill 等逻辑都在那边）。
  // HR_LIFECYCLE_LOCK_HELD=1 告诉 sh 侧锁已由本进程持有，别再抢同一把——否则父子互锁
  hookChild = spawn('/bin/sh', [path.join(here, 'ensure-proxy.sh'), ...args],
    { stdio: 'inherit', env: { ...process.env, HR_LIFECYCLE_LOCK_HELD: '1' } });
  hookChild.on('error', (err) => { console.error(String(err?.message || err)); process.exit(1); });
  hookChild.on('close', (code) => process.exit(code ?? 1));
} else {
  import('./headroom-lib.mjs').then((lib) => runWindows(lib, action, args.slice(1)))
    .then((code) => process.exit(code))
    .catch((err) => { console.error(String(err?.message || err)); process.exit(1); });
}

// ===========================================================================
// Windows 原生实现（动作语义与 ensure-proxy.sh 逐条对应）
// ===========================================================================

async function runWindows(lib, act, rest) {
  switch (act) {
    case 'ensure': case 'start':
      await hrEnsure(lib);
      return 0;
    case 'stop':
      await hrStop(lib);
      console.log('已停止插件管理的 Headroom 代理与电源监视器');
      return 0;
    case 'restart':
      await hrStop(lib);
      await lib.sleep(1000);
      await hrEnsure(lib);
      console.log('已重启');
      return 0;
    case 'status':
      await hrStatus(lib);
      return 0;
    case 'backend': {
      const v = rest[0];
      if (!v) { console.error('用法: ensure-proxy.mjs backend <cpu|auto|onnx|coreml|mps|torch…>'); return 1; }
      lib.configSet('kompressBackend', v);
      await hrStop(lib);
      await lib.sleep(1000);
      await hrEnsure(lib);
      console.log(`kompressBackend=${v} 已写入 ${lib.configFile()} 并重启代理生效`);
      return 0;
    }
    case 'power': {
      const mode = rest[0];
      if (!['battery', 'saver', 'off'].includes(mode)) {
        console.error('用法: ensure-proxy.mjs power <battery|saver|off>\n  battery 拔电即 CPU；saver 仅省电档 CPU；off 关闭');
        return 1;
      }
      lib.configSet('powerSaveCpu', mode);
      if (mode === 'off') {
        lib.watchStop();
        console.log('省电自动切换已关闭（当前后端保持不变，重启代理后回到 kompressBackend 配置值）');
      } else {
        lib.watchStart(here);
        console.log(mode === 'battery'
          ? '省电自动切换已设为 battery：拔电（电池放电）→ CPU 压缩，插电切回'
          : '省电自动切换已设为 saver：仅系统省电档 → CPU 压缩，退出切回（拔电但档位非省电不动）');
      }
      return 0;
    }
    default:
      console.error('用法: ensure-proxy.mjs [ensure|start|stop|restart|status|backend <值>|power <battery|saver|off>]');
      return 1;
  }
}

async function hrEnsure(lib) {
  const port = Number(process.env.HEADROOM_PROXY_PORT) || 8787;
  if (await lib.portUp(port)) {
    if (lib.powerSaveMode() !== 'off') lib.watchStart(here);
    return;
  }
  // 与 sh 版同语义：HEADROOM_PROXY_AUTOSTART 缺省视为 1，任何非 1 值都不自启
  if (String(process.env.HEADROOM_PROXY_AUTOSTART ?? '1') !== '1') return;
  const backend = await lib.desiredBackend();
  if (!(await lib.proxyStart(port, backend))) return;
  if (lib.powerSaveMode() !== 'off') lib.watchStart(here);
}

async function hrStop(lib) {
  lib.watchStop();
  const port = Number(process.env.HEADROOM_PROXY_PORT) || Number(lib.stateGet('port', 8787)) || 8787;
  await lib.proxyStop(port);
}

async function hrStatus(lib) {
  const port = Number(process.env.HEADROOM_PROXY_PORT) || Number(lib.stateGet('port', 8787)) || 8787;
  const up = await lib.portUp(port);
  console.log(`proxy: ${up ? 'up' : 'down'} (127.0.0.1:${port})`);
  const procOut = await lib.powershellSync(
    `Get-CimInstance Win32_Process -Filter "Name='headroom.exe'" | ` +
    `Where-Object {$_.CommandLine -match 'proxy'} | ` +
    `ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`);
  const procs = (procOut || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (procs.length) for (const p of procs) console.log(p);
  else console.log('process: none');
  console.log(`managed-by-plugin: ${lib.stateGet('managed', 'no')}`);
  console.log(`current-backend: ${lib.stateGet('backend', '?')}`);
  if (process.env.HEADROOM_KOMPRESS_BACKEND) console.log(`env-override: HEADROOM_KOMPRESS_BACKEND=${process.env.HEADROOM_KOMPRESS_BACKEND}`);
  delete process.env.HEADROOM_KOMPRESS_BACKEND;
  console.log(`desired-backend: ${await lib.desiredBackend()}`);
  console.log(`power-mode: ${await lib.powerMode()}`);
  console.log(`power-save-auto-cpu: ${lib.powerSaveMode()} (interval ${lib.watchInterval()}s)`);
  console.log('saver-detect: ok'); // Windows 用 PowerShell 检测，无 powerprofilesctl 依赖
  if (lib.watchRunning()) {
    console.log(`watcher: running (pid ${readFileSync(lib.watchPidFile(), 'utf8').trim().split(/\s+/)[0]})`);
  } else {
    console.log('watcher: stopped');
  }
  console.log(`config: ${lib.configFile()}`);
}
