// hr-multi preflight（接入前检查上游）的回归。背景：2026-12-05 有个供应商地址手滑多打了
// 一个字母，域名根本不存在，照样被接入并报成“已到达上游”。这里守住这些事：
//   域名不存在必须停下（退出码 1），本机 DNS 不通只能警告（退出码 2）；解析超时同样
//   停下，但说的是“解析超时”，不说成“域名不存在”；
//   上游回 5xx、跳转、网页，已知格式的接口路径回 404、405，只给警告（退出码 2）；
//   只能经代理连上的上游不算失败；应答体和代理里的账号密码不进输出，上游地址里的账号密码、
//   查询串也不进输出；
//   登记文件读不出来、不是合法 JSON、内容不是对象、登记没写完、地址没带协议时，找不到供应商
//   的说法要说清是哪一种；ZCode 供应商配置文件读不出来时带出文件名；
//   预检自己出错时退出码是 2，不能被当成“预检未通过”。
// 判定逻辑用注入的假的解析/探测来跑，不碰网络；命令行入口用本机回环服务实测；
// 最后一条对真实的不存在域名实测，没有外网时跳过。零依赖，HR_HEADROOM_CONFIG 隔离到临时目录。
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handle, preflightCheck, resolveHost } from '../hooks/hr-multi.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'hooks', 'hr-multi.mjs');
// 临时目录优先放磁盘上的 /var/tmp（/tmp 是 tmpfs，占内存）；设了 TMPDIR 就用它
const tmpRoot = [process.env.TMPDIR, '/var/tmp'].find((d) => d && existsSync(d)) || tmpdir();

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

// —— 判定逻辑：解析、探测、经代理连接全部换成假的 ——
const target = (url, format = 'anthropic') => ({ url: new URL(url), method: format ? 'POST' : 'GET', format });
// 表里有的域名解析得到，其余一律 ENOTFOUND；对照域名 example.com 是否在表里决定“本机 DNS 通不通”
const dnsMap = (map) => async (h) => (Object.hasOwn(map, h) ? { address: map[h] } : { error: new Error(`getaddrinfo ENOTFOUND ${h}`) });
const reply = (status, type = 'application/json') => async () => ({ ok: true, status, type });
const down = async () => ({ ok: false, error: new Error('connect ECONNREFUSED 127.0.0.1:443') });
const tunnelOk = async () => ({ ok: true });
const tunnelFail = async () => ({ ok: false, error: new Error('代理对 CONNECT 回了 502') });
const DNS_OK = { 'example.com': '93.184.216.34' };
// 列出来的域名当作“等满上限还没回答”，错误的形状和 resolveHost 超时给的一样
const dnsSlow = (map, slow) => async (h) => (slow.includes(h) ? { error: Object.assign(new Error('解析超时'), { code: 'RESOLVE_TIMEOUT' }) } : dnsMap(map)(h));
const GOOD = { ...DNS_OK, 'good.example': '1.2.3.4' };
const text = (r) => r.lines.join('\n');

{
  const r = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: reply(401) });
  assert(r.code === 0 && text(r).includes('HTTP 401'), '域名解析得到、接口回 401：通过（不带 key 的 401 说明地址活着）');
}
{
  const r = await preflightCheck(target('https://typo.example/v1'), { resolve: dnsMap(DNS_OK), probe: reply(200) });
  assert(r.code === 1, `域名不存在、对照域名解析正常：退出码 1（实际 ${r.code}）`);
  assert(text(r).includes('域名不存在'), '退出码 1 的输出里写明域名不存在');
}
{
  const r = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap({}), probe: reply(200) });
  assert(r.code === 2, `目标域名和对照域名都解析不了：只能警告，退出码 2（实际 ${r.code}）`);
  assert(text(r).includes('没法判断'), '输出里说明本机 DNS 或网络不通、没法判断');
}
{
  const r = await preflightCheck(target('https://slow.example/v1'), { resolve: dnsSlow(DNS_OK, ['slow.example']), probe: reply(200) });
  assert(r.code === 1, `解析超时、对照域名解析正常：仍然退出码 1（实际 ${r.code}）`);
  assert(text(r).includes('解析失败：解析超时') && text(r).includes('8 秒内没有回答'), '输出里写的是解析超时，并说明对照域名解析正常');
  assert(!text(r).includes('域名不存在'), '解析超时时不把域名说成不存在');
  assert(r.verdict === '域名解析超时' && r.retry === true, '返回里带上结论的说法和“过一会儿重新预检”的提示');
}
{
  const r = await preflightCheck(target('https://slow.example/v1'), { resolve: dnsSlow({}, ['slow.example', 'example.com']), probe: reply(200) });
  assert(r.code === 2 && text(r).includes('没法判断'), `解析超时、对照域名也解析不了：只能警告，退出码 2（实际 ${r.code}）`);
}
{
  // 真实的 resolveHost：上限设成 0 毫秒，真实的那次域名解析还没回答就被掐断
  const r = await resolveHost('example.com', 0);
  if (r.address) console.log('ok: 真实的 resolveHost：这次真实解析抢在上限之前回来了，没验到超时这条');
  else assert(r.error && r.error.code === 'RESOLVE_TIMEOUT' && r.error.message === '解析超时', '真实的 resolveHost 超时时给的错误带 RESOLVE_TIMEOUT，文字还是“解析超时”');
}
{
  const r = await preflightCheck(target('https://only-via-proxy.example/v1'), {
    resolve: dnsMap({ ...DNS_OK }), probe: reply(200), proxy: 'http://127.0.0.1:7897', tunnel: tunnelOk,
  });
  assert(r.code === 0 && text(r).includes('经代理'), '本地解析不了、经代理能连上：通过，并写明是经代理');
}
{
  const r = await preflightCheck(target('https://typo.example/v1'), {
    resolve: dnsMap({ ...DNS_OK }), probe: reply(200), proxy: 'http://127.0.0.1:7897', tunnel: tunnelFail,
  });
  assert(r.code === 1 && text(r).includes('经代理') && text(r).includes('502'), '本地解析不了、经代理也连不上：退出码 1，带上代理那次的错误');
}
{
  const r = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: down });
  assert(r.code === 2 && text(r).includes('接口没有应答'), '域名解析得到、接口连不上、没有代理：警告，退出码 2');
}
{
  const r = await preflightCheck(target('https://good.example/v1'), {
    resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: down, proxy: 'http://user:secret123@127.0.0.1:7897', tunnel: tunnelOk,
  });
  assert(r.code === 0, '直连不通、经代理能连上：通过');
  assert(!text(r).includes('secret123') && text(r).includes('http://127.0.0.1:7897'), '输出里的代理地址只留主机端口，不带账号密码');
}
{
  const r404 = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: reply(404) });
  assert(r404.code === 2 && text(r404).includes('回 404'), '已知格式的接口路径回 404：警告，退出码 2');
  const r405 = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: reply(405) });
  assert(r405.code === 2 && text(r405).includes('回 405'), '已知格式的接口路径回 405（不收 POST）：同样警告');
  const r404u = await preflightCheck(target('https://good.example/v1', ''), { resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: reply(404) });
  assert(r404u.code === 0, '格式没定时的 404 不算问题（只探测地址本身，404 也说明有服务在应答）');
}
{
  const r = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: reply(403) });
  assert(r.code === 0, '上游侧防护拦掉的 403 也算地址活着');
}
{
  const html = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap(GOOD), probe: reply(200, 'text/html; charset=utf-8') });
  assert(html.code === 2 && text(html).includes('网页') && text(html).includes('不要接入'), '已知格式的接口路径回 200 的网页：域名可能被别人注册或停放，警告，退出码 2');
  const plain = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap(GOOD), probe: reply(200, 'text/plain') });
  assert(plain.code === 2 && text(plain).includes('不像 API 的应答'), '已知格式的接口路径回 200 的纯文本：不像 API 的应答，警告');
  const stream = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap(GOOD), probe: reply(200, 'text/event-stream') });
  assert(stream.code === 0, '回 200 的流式应答算正常');
  const untyped = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap(GOOD), probe: reply(200, '') });
  assert(untyped.code === 0, '回 200 但没带内容类型：不凭空猜有问题');
  // 格式没定时只查了地址本身，地址根上回 200 的网页不提醒（保持原来的做法）
  const parked = await preflightCheck(target('https://good.example', ''), { resolve: dnsMap(GOOD), probe: reply(200, 'text/html; charset=utf-8') });
  assert(parked.code === 0, '格式没定、地址根上回 200 的网页：不提醒（这次没有带“格式没定一律提醒”过来）');
}
{
  for (const status of [301, 302, 307, 308]) {
    const r = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap(GOOD), probe: reply(status) });
    assert(r.code === 2 && text(r).includes(`跳转（HTTP ${status}）`), `接口回 ${status} 跳转：实例不跟随跳转，警告，退出码 2`);
  }
  const rBase = await preflightCheck(target('https://good.example', ''), { resolve: dnsMap(GOOD), probe: reply(301) });
  assert(rBase.code === 2 && text(rBase).includes('跳转'), '格式没定、地址根上回跳转：同样提醒');
}
{
  for (const status of [500, 502, 503]) {
    const r = await preflightCheck(target('https://good.example/v1'), { resolve: dnsMap(GOOD), probe: reply(status) });
    assert(r.code === 2 && text(r).includes(`上游自己回了 ${status}`), `接口回 ${status}：地址活着但服务在报错，警告，退出码 2`);
  }
  const rBase = await preflightCheck(target('https://good.example', ''), { resolve: dnsMap(GOOD), probe: reply(503) });
  assert(rBase.code === 2 && text(rBase).includes('上游自己回了 503'), '格式没定、地址根上回 5xx：同样提醒');
}
{
  const inner = Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' });
  const r = await preflightCheck(target('https://good.example/v1'), {
    resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }), probe: async () => ({ ok: false, error: new AggregateError([inner]) }),
  });
  assert(text(r).includes('connect ETIMEDOUT 1.2.3.4:443'), '双栈连接全失败的 AggregateError（message 为空）要展开到里面那条错误');
}
{
  const r = await preflightCheck(target('https://good.example/v1'), {
    resolve: dnsMap({ ...DNS_OK, 'good.example': '1.2.3.4' }),
    probe: async () => ({ ok: true, status: 400, type: 'application/json', body: 'UPSTREAM-BODY-MUST-NOT-LEAK' }),
  });
  assert(!JSON.stringify(r).includes('UPSTREAM-BODY-MUST-NOT-LEAK'), '应答体不进输出');
}

// —— 命令行入口：本机回环服务当上游 ——
const seen = [];
// /v1/slow：回了应答头就一直不结束，用来确认探测不会等应答体
const server = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  if (req.url === '/v1/messages' || req.url === '/v1/chat/completions') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"no key"}');
  } else if (req.url === '/v1/slow') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: still open\n');
  } else if (req.url === '/parked/v1/chat/completions') {
    // 域名被停放的样子：接口路径回 200 的网页
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html>buy this domain</html>');
  } else if (req.url === '/moved/v1/messages') {
    res.writeHead(301, { location: 'https://elsewhere.invalid/v1/messages' });
    res.end();
  } else if (req.url === '/broken/v1/messages') {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"error":"overloaded"}');
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('nope');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

// 找一个确定没人监听的端口：先占住再放开
const closed = await new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
});

const dir = mkdtempSync(join(tmpRoot, 'hr-multi-preflight-'));
const cfgFile = join(dir, 'headroom.json');
const registryText = JSON.stringify({
  router: { port: 8787 },
  providers: [
    // 已接入的：ZCode 里地址是 127.0.0.1:8787，真实上游只在登记里
    { id: 'joined', name: '已接入的', format: 'anthropic', upstream: base, keyHash: 'aaa' },
    // openai 格式、地址不带结尾 /v1：实例会打 <上游>/v1/chat/completions
    { id: 'openai-plain', name: '不带 v1 的', format: 'openai', upstream: base, keyHash: 'bbb' },
    // anthropic 格式、地址以 /v1 结尾：headroom 先去掉结尾 /v1，实例打的是 <上游去掉 /v1>/v1/messages
    { id: 'anthropic-v1', name: '带 v1 的', format: 'anthropic', upstream: `${base}/v1`, keyHash: 'ccc' },
    // 登记了格式和名字，没写上游：接入没做完
    { id: 'half', name: '登记没写完的', format: 'anthropic', keyHash: 'fff' },
    // 登记里的地址没带协议
    { id: 'noscheme', name: '没带协议的', format: 'anthropic', upstream: '127.0.0.1:21/v1', keyHash: 'jjj' },
  ],
}, null, 2) + '\n';
writeFileSync(cfgFile, registryText);
mkdirSync(join(dir, 'v2'), { recursive: true });
// 还没接入的：只在 ZCode 的 providerRules 里，地址带显式类型
const rulesFile = join(dir, 'v2', 'provider_config.json');
const rulesText = JSON.stringify({ config: { providerOrder: ['unjoined'], providerConfigRules: { providerRules: [
  { providerId: 'unjoined', providerName: '还没接入的', config: { access: { apiKey: 'k' }, api: { baseUrl: `${base}/v1`, type: 'openai-chat-completions' } } },
  // 旧单实例代理时代的供应商：ZCode 里地址是路由器，登记里没有它
  { providerId: 'orphan', providerName: '旧时代的', config: { access: { apiKey: 'k3' }, api: { baseUrl: 'http://127.0.0.1:8787', type: 'anthropic-messages' } } },
] } } }, null, 2) + '\n';
writeFileSync(rulesFile, rulesText);
// 另一个只在 config.json 的 provider 里定义的，按地址结尾猜格式
writeFileSync(join(dir, 'v2', 'config.json'), JSON.stringify({ provider: {
  legacy: { name: '旧配置里的', kind: 'openai-compatible', options: { baseURL: `${base}/v1`, apiKey: 'k2' } },
} }, null, 2) + '\n');

// 代理类环境变量会改变“经代理再试”的分支，统一清掉再按需加回
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all|no)_proxy$/i.test(k)));
env.HR_HEADROOM_CONFIG = cfgFile;

// 跑命令行要用异步的 execFile：同进程里还开着一个充当上游的本机服务，同步等子进程会把它卡住
const run = (args, extraEnv = {}) => new Promise((resolve) => {
  execFile(process.execPath, [script, ...args], { env: { ...env, ...extraEnv }, timeout: 60000 }, (err, stdout, stderr) => {
    // 进程正常退出时 err 为空；非零退出码在 err.code 里（被信号杀掉时不是数字，按 1 算）
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

{
  const r = await run(['preflight', 'joined']);
  assert(r.code === 0 && r.stdout.includes('HTTP 401') && r.stdout.includes('预检通过'), `已登记的供应商按 id 预检：退出码 0（实际 ${r.code}）`);
  assert(seen.includes('POST /v1/messages'), 'anthropic 格式探测的是 POST /v1/messages');
}
{
  // 地址以 /v1 结尾（CommandCode 这种）不许拼成 /v1/v1/chat/completions
  const r = await run(['preflight', 'unjoined']);
  assert(r.code === 0 && seen.includes('POST /v1/chat/completions') && !seen.some((s) => s.includes('/v1/v1/')), `还没接入的供应商按 id 预检：从 ZCode 配置取到地址，退出码 0（实际 ${r.code}）`);
  const r2 = await run(['preflight', 'openai-plain']);
  assert(r2.code === 0 && r2.stdout.includes('HTTP 401'), `openai 格式、地址不带 /v1：探测 <上游>/v1/chat/completions（实际退出码 ${r2.code}）`);
  seen.length = 0;
  const r3 = await run(['preflight', 'anthropic-v1']);
  assert(r3.code === 0 && seen.includes('POST /v1/messages') && !seen.some((s) => s.includes('/v1/v1/')), `anthropic 格式、地址以 /v1 结尾：探测的是去掉 /v1 再接 /v1/messages（实际退出码 ${r3.code}，实际请求 ${JSON.stringify(seen)}）`);
}
{
  const r = await run(['preflight', 'legacy']);
  assert(r.code === 0 && r.stdout.includes('openai 格式'), `只在 config.json 里定义的供应商：格式取自 kind，退出码 0（实际 ${r.code}）`);
}
{
  const r = await run(['preflight', `${base}/v1`]);
  assert(r.code === 0 && r.stdout.includes('openai 格式'), '直接传地址、以 /v1 结尾：按 openai 格式探测');
  seen.length = 0;
  const forced = await run(['preflight', base, 'anthropic']);
  assert(forced.code === 0 && seen.includes('POST /v1/messages'), '地址看不出格式时用第二个参数指定：按 anthropic 探测 /v1/messages');
  const bogus = await run(['preflight', base, 'responses']);
  assert(bogus.code === 2 && bogus.stderr.includes('用法'), `第二个参数不是 anthropic 或 openai：打印用法，退出码 2（实际 ${bogus.code}）`);
}
{
  const r = await run(['preflight', `${base}/v1/slow`]);
  assert(r.code === 0 && r.stdout.includes('HTTP 200'), `应答头到了但应答体不结束：照样立刻算有应答（实际退出码 ${r.code}）`);
}
{
  const r = await run(['preflight', `${base}/anthropic`]);
  assert(r.code === 2 && r.stdout.includes('回 404'), `路径对不上（404）：退出码 2（实际 ${r.code}）`);
}
{
  const r = await run(['preflight', `http://127.0.0.1:${closed}`]);
  assert(r.code === 2 && r.stdout.includes('接口没有应答') && r.stdout.includes('ECONNREFUSED'), `没人监听的端口：警告，退出码 2（实际 ${r.code}）`);
}
{
  const parked = await run(['preflight', `${base}/parked`, 'openai']);
  assert(parked.code === 2 && parked.stdout.includes('网页') && !parked.stdout.includes('buy this domain'), `接口路径回 200 的网页：退出码 2，网页内容不进输出（实际 ${parked.code}）`);
  const moved = await run(['preflight', `${base}/moved`, 'anthropic']);
  assert(moved.code === 2 && moved.stdout.includes('跳转') && !moved.stdout.includes('elsewhere.invalid'), `接口回 301 跳转：退出码 2，跳转目标不进输出（实际 ${moved.code}）`);
  const broken = await run(['preflight', `${base}/broken`, 'anthropic']);
  assert(broken.code === 2 && broken.stdout.includes('上游自己回了 503') && broken.stdout.includes('服务当前在报错'), `接口回 503：地址活着但服务在报错，警告，退出码 2（实际 ${broken.code}）`);
}
{
  const secret = 'credential-in-url-987';
  const r = await run(['preflight', `http://launcher:${secret}@127.0.0.1:${port}/v1`]);
  assert(r.code === 0 && r.stdout.includes(`http://***@127.0.0.1:${port}/v1`) && !(r.stdout + r.stderr).includes(secret), '地址里带着账号密码：输出里只留 ***');
  // 密码里没转码的 @：地址以最后一个 @ 为准，前面的连同密码一起去掉
  const r2 = await run(['preflight', `http://launcher:p@ss@127.0.0.1:${port}/v1`]);
  assert(r2.code === 0 && r2.stdout.includes(`http://***@127.0.0.1:${port}/v1`) && !(r2.stdout + r.stderr).includes('p@ss'), '密码里带没转码的 @：账号密码整段去掉，不露出密码');
}
{
  // 有的服务把 key 写在地址的查询串里：探测照原地址发，输出里不带查询串和片段
  const secret = 'QUERY-SECRET-555';
  const r = await run(['preflight', `${base}/anthropic?api_key=${secret}#frag-fragment`, 'anthropic']);
  assert(r.code === 2 && r.stdout.includes(`预检 ${base}/anthropic（anthropic 格式）`) && !(r.stdout + r.stderr).includes(secret) && !(r.stdout + r.stderr).includes('frag-fragment'), `地址里的查询串和片段不进输出（实际 ${r.code}）\n${r.stdout}${r.stderr}`);
  seen.length = 0;
  await run(['preflight', `${base}/anthropic?api_key=${secret}`, 'anthropic']);
  assert(seen.some((s) => s.startsWith(`POST /anthropic?api_key=${secret}`)), '探测请求照原地址发，查询串还在');
}
{
  const dead = { HTTP_PROXY: 'http://127.0.0.1:9' };
  const used = await run(['preflight', `http://127.0.0.1:${closed}`], dead);
  assert(used.stdout.includes('经代理 http://127.0.0.1:9 也连不上'), '环境里有 HTTP_PROXY：直连不通后会经它再试一次，输出里能看到');
  const bypassed = await run(['preflight', `http://127.0.0.1:${closed}`], { ...dead, NO_PROXY: '127.0.0.1' });
  assert(bypassed.code === 2 && !bypassed.stdout.includes('经代理'), 'NO_PROXY 点名了目标：不试代理');
  const socks = await run(['preflight', `http://127.0.0.1:${closed}`], { ALL_PROXY: 'socks5://127.0.0.1:9' });
  assert(socks.code === 2 && !socks.stdout.includes('经代理'), 'socks 形式的代理用不了：当作没有代理');
}
{
  const r = await run(['preflight', 'http://127.0.0.1:8787']);
  assert(r.code === 2 && r.stderr.includes('本地路由器自己'), `路由器自己的地址：拒绝预检，退出码 2（实际 ${r.code}）`);
}
{
  const half = await run(['preflight', 'half']);
  assert(half.code === 2 && half.stderr.includes('登记没写完的') && half.stderr.includes('没有 upstream') && half.stderr.includes(cfgFile) && !half.stderr.includes('找不到供应商'), `登记里有这条却没有 upstream：说明登记没写完，退出码 2（实际 ${half.code}）`);
}
{
  const r = await run(['preflight', 'no-such-provider']);
  assert(r.code === 2 && r.stderr.includes('找不到供应商'), `查不到的供应商 id：退出码 2（实际 ${r.code}）`);
  const hint = await run(['preflight', 'api.example.com/v1']);
  assert(hint.code === 2 && hint.stderr.includes('找不到供应商') && hint.stderr.includes('前面要带 http:// 或 https://'), `没带协议头的地址被当成供应商 id：提示要带协议头（实际 ${hint.code}）`);
}
{
  const r = await run(['preflight']);
  assert(r.code === 2 && r.stderr.includes('用法'), '不带参数：打印用法，退出码 2');
}
{
  // 预检自己出的意外：直接在进程里调入口，塞一个会让它读不出参数的入参
  const errors = [];
  const original = console.error;
  console.error = (m) => errors.push(String(m));
  let code;
  try { code = await handle('preflight', null); } finally { console.error = original; }
  assert(code === 2 && errors.join('\n').includes('预检自己出错了'), '预检内部出了意外：退出码 2 并说明没法判断，不冒充“预检未通过”');
}
{
  const r = await run(['preflight', 'http://']);
  assert(r.code === 1 && r.stderr.includes('不是合法的 URL'), `地址不是合法 URL：退出码 1（实际 ${r.code}）`);
}
{
  // 登记文件不是合法的 JSON：不能把登记里的供应商说成“找不到”就完事，也不能在它地址是路由器时
  // 叫人去核对登记里的 upstream
  writeFileSync(cfgFile, '{ this is not json\n');
  const bad = await run(['preflight', 'joined']);
  assert(bad.code === 2 && bad.stderr.includes('找不到供应商') && bad.stderr.includes('不是合法的 JSON'), `登记文件坏了：找不到供应商时说出文件不是合法的 JSON（实际 ${bad.code}）`);
  const loop = await run(['preflight', 'orphan']);
  assert(loop.code === 2 && loop.stderr.includes('本地路由器自己') && loop.stderr.includes('不是合法的 JSON') && loop.stderr.includes('先核对登记文件') && !loop.stderr.includes('登记里没有它'), `登记文件坏了、供应商地址是路由器：说登记文件读不出来，不说登记里没有它（实际 ${loop.code}）`);
  const fromZcode = await run(['preflight', 'unjoined']);
  assert(fromZcode.code === 0 && fromZcode.stderr.includes('不是合法的 JSON') && fromZcode.stdout.includes('预检通过'), `登记文件坏了、供应商在 ZCode 配置里：照常预检，同时提示登记文件读不出来（实际 ${fromZcode.code}）`);
  writeFileSync(cfgFile, registryText);
}
{
  // 登记文件的内容不是对象（null、数组）：登记里的供应商这次等于没查到，要说清楚，也不能让预检自己出错
  writeFileSync(cfgFile, 'null\n');
  const nul = await run(['preflight', 'joined']);
  assert(nul.code === 2 && nul.stderr.includes('找不到供应商 joined') && nul.stderr.includes(`${cfgFile} 的内容是 null，不是一个对象，登记里的供应商这次没查到`), `登记文件的内容是 null：找不到供应商时说出是哪种情况，退出码 2（实际 ${nul.code}）\n${nul.stderr}`);
  const nulFromZcode = await run(['preflight', 'unjoined']);
  assert(nulFromZcode.code === 0 && nulFromZcode.stderr.includes('是 null') && nulFromZcode.stdout.includes('预检通过'), `登记文件的内容是 null、供应商在 ZCode 配置里：照常预检，同时提示登记文件用不了（实际 ${nulFromZcode.code}）`);
  writeFileSync(cfgFile, '[]\n');
  const arr = await run(['preflight', 'joined']);
  assert(arr.code === 2 && arr.stderr.includes('找不到供应商') && arr.stderr.includes('的内容是数组，不是一个对象'), '登记文件的内容是数组：同样说清楚');
  // 登记文件的位置是个目录：说“读不出来”
  rmSync(cfgFile);
  mkdirSync(cfgFile);
  const dirThere = await run(['preflight', 'joined']);
  assert(dirThere.code === 2 && dirThere.stderr.includes(`${cfgFile} 读不出来`) && dirThere.stderr.includes('EISDIR'), `登记文件的位置是个目录：说登记文件读不出来，退出码 2（实际 ${dirThere.code}）\n${dirThere.stderr}`);
  rmdirSync(cfgFile);
  writeFileSync(cfgFile, registryText);
  if (process.getuid && process.getuid() === 0) {
    console.log('skip: root 用户不受读权限限制，“登记文件没有读权限”的用例没跑');
  } else {
    chmodSync(cfgFile, 0o000);
    try {
      const denied = await run(['preflight', 'joined']);
      assert(denied.code === 2 && denied.stderr.includes(`${cfgFile} 读不出来（没有读权限）`), `登记文件没有读权限：说登记文件读不出来，退出码 2（实际 ${denied.code}）`);
    } finally {
      chmodSync(cfgFile, 0o644);
    }
  }
}
{
  // ZCode 配置文件坏了：照样能回答“找不到”，但要说出哪个文件读不出来
  try {
    writeFileSync(rulesFile, '{ this is not json\n');
    const r = await run(['preflight', 'no-such-provider']);
    assert(r.code === 2 && r.stderr.includes('找不到供应商') && r.stderr.includes('读不出来') && r.stderr.includes('provider_config.json'), 'ZCode 配置文件读不出来：找不到供应商时带出文件名');
  } finally {
    // 改坏的文件要还原：后面的用例还要从 ZCode 配置里取供应商
    writeFileSync(rulesFile, rulesText);
  }
}
{
  const bare = await run(['preflight', 'noscheme']);
  assert(bare.code === 1 && bare.stderr.includes('上游地址 127.0.0.1:21/v1 不是合法的 URL：开头不是 http:// 或 https://'), `登记里的地址没带协议：退出码 1，提示开头要带协议（实际 ${bare.code}）\n${bare.stderr}`);
}

// —— 真实网络：当初出事的那个域名必须被拦下；没有外网就跳过 ——
{
  const online = await run(['preflight', 'https://example.com']);
  if (online.code !== 0) {
    console.log('skip: 本机解析不了 example.com（没有外网或 DNS 不通），真实域名的检查没跑');
  } else {
    const r = await run(['preflight', 'https://api.openkodo.devc']);
    assert(r.code === 1 && r.stdout.includes('解析失败'), `多打一个字母的 api.openkodo.devc：退出码 1（实际 ${r.code}）`);
  }
}

server.close();
rmSync(dir, { recursive: true, force: true });

if (failed) { console.error('\npreflight 测试有失败项'); process.exit(1); }
console.log('\npreflight 测试全部通过');
