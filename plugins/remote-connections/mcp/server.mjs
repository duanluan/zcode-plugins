#!/usr/bin/env node
// 远程连接 MCP 服务：给会话里的 AI 提供查机器、执行命令的工具。
//
// 工具只把别名和命令交给 lib/exec.mjs，密码在执行进程里交给 ssh，不进工具结果。
// 协议：stdio 上的 MCP（JSON-RPC 2.0，按行分隔），手写实现（与 headroom-ui 同款）。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runOnEntry, testEntry, confirmHookActive } from '../lib/exec.mjs';
import { findEntry, readStore, writeStore, encryptSecret, decryptSecret, storePath, keyPath, logPath, withStoreLock } from '../lib/store.mjs';

const SERVER_INFO = { name: 'remote-connections', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_URI = 'ui://remote-connections/panel.html';

const APP_ONLY = { ui: { visibility: ['app'] } };

const TOOLS = [
  {
    name: 'remote_list',
    description: '列出已保存的远程连接（别名、地址、登录方式、系统类型、说明），不含密码。执行命令用 remote_exec。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'remote_exec',
    description: '在已保存的远程连接对应的机器上执行一条命令，返回输出和退出码。命令原样交给对方机器的默认 shell，没有交互终端（sudo 要密码、vim 这类用不了）。',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: '远程连接的别名（remote_list 里的名字）' },
        command: { type: 'string', description: '要执行的命令，原样交给对方默认 shell' },
        stdin: { type: 'string', description: '可选，原样写给远端标准输入（小文件传输用 cat > /tmp/x）' },
      },
      required: ['alias', 'command'],
    },
  },
  {
    name: 'remote_test',
    description: '测试一条远程连接能不能登录（跑一条 echo），返回连通结果。',
    inputSchema: {
      type: 'object',
      properties: { alias: { type: 'string', description: '远程连接的别名' } },
      required: ['alias'],
    },
  },
  {
    name: 'remote_manage',
    description: '打开远程连接管理面板（增删改条目、录密码、测试连接、开关功能）。用户要管理远程连接时调用它。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['model', 'app'] } },
  },
  // —— 以下只给管理面板调用（callServerTool），不进模型工具表 ——
  {
    name: 'rc_manage_list',
    description: '管理面板：读条目与设置（不含密码明文）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY,
  },
  {
    name: 'rc_manage_save',
    description: '管理面板：新增或按别名覆盖一条远程连接，密码在参数里加密后入库。',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string' }, host: { type: 'string' }, port: { type: 'number' },
        username: { type: 'string' }, authType: { type: 'string', enum: ['password', 'key'] },
        secret: { type: 'string', description: '密码或私钥口令，明文只在面板到本服务的内部通道里传' },
        privateKeyPath: { type: 'string' }, systemType: { type: 'string' }, note: { type: 'string' },
        confirmBeforeRun: { type: 'boolean' },
      },
      required: ['alias', 'host', 'username', 'authType'],
    },
    _meta: APP_ONLY,
  },
  {
    name: 'rc_manage_delete',
    description: '管理面板：按别名删除一条远程连接。',
    inputSchema: {
      type: 'object',
      properties: { alias: { type: 'string' } },
      required: ['alias'],
    },
    _meta: APP_ONLY,
  },
  {
    name: 'rc_manage_settings',
    description: '管理面板：更新功能开关与清单注入方。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        injectionSource: { type: 'string', enum: ['auto', 'pro', 'plugin', 'off'] },
      },
    },
    _meta: APP_ONLY,
  },
  {
    name: 'rc_manage_test',
    description: '管理面板：测试一条远程连接。',
    inputSchema: {
      type: 'object',
      properties: { alias: { type: 'string' } },
      required: ['alias'],
    },
    _meta: APP_ONLY,
  },
];


// ssh 的目的地参数会被 getopt 当选项解析（username 以 - 开头就变成 -oProxyCommand=… 这类注入），
// 保存时就拦下；规则：不能以 - 开头、不能含 @ 或空白/控制字符
function badSshTarget(v) {
  return /^-|[\s@]|[\x00-\x20]/.test(String(v || ''));
}

function contentText(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

async function callTool(name, args) {
  if (name === 'remote_list') {
    const store = readStore();
    return contentText({
      enabled: store.settings.enabled,
      entries: store.entries.map((e) => ({
        alias: e.alias, host: e.host, port: e.port || 22, username: e.username,
        authType: e.authType, systemType: e.systemType, note: e.note,
      })),
    });
  }
  if (name === 'remote_exec') {
    const store = readStore();
    if (!store.settings.enabled) {
      return { isError: true, content: [{ type: 'text', text: '远程连接功能已关闭，在 zcode-pro 设置或 /remote 面板里开启。' }] };
    }
    if (!confirmHookActive(PLUGIN_ROOT)) {
      return { isError: true, content: [{ type: 'text', text: '执行前确认的钩子未登记，拒绝执行。请重新启用 remote-connections 插件或在设置里重新登记。' }] };
    }
    // 类型也校验（inputSchema 不拦调用）：command 不是字符串 spawn 会抛、stdin 不是字符串写管道会抛
    if (typeof args.command !== 'string' || !args.command.trim()) {
      return { isError: true, content: [{ type: 'text', text: '命令必须是非空字符串' }] };
    }
    if (args.stdin != null && typeof args.stdin !== 'string') {
      return { isError: true, content: [{ type: 'text', text: 'stdin 必须是字符串' }] };
    }
    const result = await runOnEntry(args.alias, args.command, { stdinText: args.stdin });
    return contentText(`exit ${result.exitCode}\n${result.stdout}${result.stderr ? '\n[stderr] ' + result.stderr : ''}`);
  }
  if (name === 'remote_test') {
    // 功能关掉时 AI 这边一律拒绝（含测试）；管理面板自己的测试（rc_manage_test）不受影响
    const store = readStore();
    if (!store.settings.enabled) {
      return { isError: true, content: [{ type: 'text', text: '远程连接功能已关闭，在 zcode-pro 设置或 /remote 面板里开启。' }] };
    }
    const r = await testEntry(args.alias);
    // 两段都带上（和 rc_manage_test 一致）：stderr 非空时别把 stdout 的部分输出丢掉
    return contentText(r.ok ? `连接 ${args.alias} 正常` : `连接 ${args.alias} 失败（exit ${r.exitCode}）\n${[r.stdout, r.stderr].filter(Boolean).join('\n')}`);
  }
  if (name === 'remote_manage') {
    return contentText('管理面板已在下方打开：增删改条目、录密码、测试连接、开关功能都在面板里操作。');
  }
  // —— 管理面板内部工具 ——
  if (name === 'rc_manage_list') {
    const store = readStore();
    return contentText({
      settings: store.settings,
      entries: store.entries.map((e) => ({
        alias: e.alias, host: e.host, port: e.port || 22, username: e.username,
        authType: e.authType, systemType: e.systemType, note: e.note,
        confirmBeforeRun: e.confirmBeforeRun === true,
        hasSecret: !!e.secretEnc, privateKeyPath: e.privateKeyPath || '',
      })),
    });
  }
  if (name === 'rc_manage_save') {
    // 服务端也校验（inputSchema 不拦调用），和 pro 侧同一句必填规则：空用户名会拼出 ssh @主机 这种没法用的条目
    if (!args.alias || !args.host || !args.username || !args.authType) {
      return { isError: true, content: [{ type: 'text', text: '别名、地址、用户名、登录方式不能为空' }] };
    }
    if (badSshTarget(args.username) || badSshTarget(args.host)) {
      return { isError: true, content: [{ type: 'text', text: '用户名或地址含非法字符（不能以 - 开头，不能含 @ 或空白字符）' }] };
    }
    if (!['password', 'key'].includes(args.authType)) {
      return { isError: true, content: [{ type: 'text', text: '登录方式只能是 password 或 key' }] };
    }
    if (args.authType === 'key' && !args.privateKeyPath) {
      return { isError: true, content: [{ type: 'text', text: '私钥登录必须填私钥路径' }] };
    }
    // 整段读改写持锁，避免和 pro 面板的写入互相覆盖
    return withStoreLock(() => {
      const store = readStore();
      const existing = findEntry(store, args.alias);
      const entry = {
        alias: args.alias, host: args.host, port: Number(args.port) || 22, username: args.username,
        authType: args.authType, systemType: args.systemType || 'Linux', note: args.note || '',
        // “严格执行前确认”默认关：默认跟随会话权限（完全访问不确认），敏感机器再打开
        confirmBeforeRun: args.confirmBeforeRun === true,
        privateKeyPath: args.authType === 'key' ? (args.privateKeyPath || '') : '',
        // 没输新口令且登录方式没变就保留旧密文；输了就加密覆盖。
        // 换了登录方式（密码↔私钥）时旧口令不是那类口令，留空不沿用，免得把旧密码当私钥口令发给 ssh
        secretEnc: args.secret
          ? encryptSecret(args.secret)
          : (existing && existing.authType === args.authType ? existing.secretEnc : ''),
      };
      if (existing) Object.assign(existing, entry);
      else store.entries.push(entry);
      writeStore(store);
      return contentText({ ok: true, alias: entry.alias });
        });
  }
  if (name === 'rc_manage_delete') {
    return withStoreLock(() => {
      const store = readStore();
      const before = store.entries.length;
      store.entries = store.entries.filter((e) => e.alias !== args.alias);
      writeStore(store);
      return contentText({ ok: store.entries.length < before, alias: args.alias });
        });
  }
  if (name === 'rc_manage_settings') {
    return withStoreLock(() => {
      const store = readStore();
      if (typeof args.enabled === 'boolean') store.settings.enabled = args.enabled;
      if (args.injectionSource) {
        if (!['auto', 'pro', 'plugin', 'off'].includes(args.injectionSource)) {
          return { isError: true, content: [{ type: 'text', text: '清单注入方只能是 auto、pro、plugin、off' }] };
        }
        store.settings.injectionSource = args.injectionSource;
      }
      writeStore(store);
      return contentText({ ok: true, settings: store.settings });
        });
  }
  if (name === 'rc_manage_test') {
    const r = await testEntry(args.alias);
    // stdout 和 stderr 都带上：超时提示在 stderr，原来 stdout 非空时会被丢掉
    return contentText({ ok: r.ok, exitCode: r.exitCode, output: [r.stdout, r.stderr].filter(Boolean).join('\n') });
  }
  return { isError: true, content: [{ type: 'text', text: `未知工具 ${name}` }] };
}

// —— stdio 上的 MCP（JSON-RPC 2.0，按行分隔）——
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handleLine(line);
  }
});

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

// 协议报错要走 JSON-RPC 的 error 字段；包进 result 里客户端当成功，提示就丢了
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  } else if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
  } else if (method === 'tools/call') {
    callTool(params?.name, params?.arguments ?? {})
      .then((r) => reply(id, r))
      .catch((err) => reply(id, { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] }));
  } else if (method === 'resources/list') {
    reply(id, {
      resources: [{ uri: PANEL_URI, name: '远程连接管理', mimeType: 'text/html;profile=mcp-app', description: '增删改远程连接条目、录密码、测试连接、开关功能' }],
    });
  } else if (method === 'resources/read') {
    const uri = String(params?.uri || '');
    if (uri === PANEL_URI) {
      try {
        reply(id, {
          contents: [{ uri: PANEL_URI, mimeType: 'text/html;profile=mcp-app', text: readFileSync(join(PLUGIN_ROOT, 'dist', 'panel.html'), 'utf8') }],
        });
      } catch (e) {
        replyError(id, -32002, `面板产物缺失（dist/panel.html），请构建插件：${e?.message || e}`);
      }
    } else {
      replyError(id, -32002, `未知资源：${uri}`);
    }
  } else if (id !== undefined) {
    reply(id, {});
  }
}
