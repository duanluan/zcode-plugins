// hr-multi 实例端口分配的回归：instances 里的残留分组键必须被清掉，
// 否则残留键会一直指向某个端口，让面板显示不存在的实例、新的分组被迫跳端口。
// 零依赖，HR_HEADROOM_CONFIG 隔离到临时目录，端口走 3879x 段，不碰真机。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'hooks', 'hr-multi.mjs');

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

const dir = mkdtempSync(join(tmpdir(), 'hr-multi-plan-'));
const cfgFile = join(dir, 'headroom.json');

// 两条链 + 一个残留键（指向已经不存在的 18731 分组），预置成和真机一样的形态
writeFileSync(cfgFile, JSON.stringify({
  providers: [
    { id: 'a', name: 'A', format: 'anthropic', upstream: 'https://a.example/v1', keyHash: 'aaa', chainTarget: 'http://127.0.0.1:18741' },
    { id: 'b', name: 'B', format: 'anthropic', upstream: 'https://b.example/v1', keyHash: 'bbb', chainTarget: 'http://127.0.0.1:18742' },
  ],
  instances: {
    'anthropic|chain:http://127.0.0.1:18741': 38790,
    'anthropic|chain:http://127.0.0.1:18742': 38791,
    // 残留：没有任何 provider 用这个分组
    'anthropic|chain:http://127.0.0.1:18743': 38792,
    'anthropic|https://gone.example/v1': 38793,
  },
}, null, 2) + '\n');

const env = { ...process.env, HR_HEADROOM_CONFIG: cfgFile };
// 用 ensure：只有它会走 plan()，status 是只读的、不做清理
let out = '';
try {
  out = execFileSync(process.execPath, [script, 'ensure'], { env, encoding: 'utf8', timeout: 120000 });
} catch (e) {
  out = String(e.stdout || '') + String(e.stderr || '');
}

const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
const keys = Object.keys(cfg.instances || {});

assert(!keys.includes('anthropic|chain:http://127.0.0.1:18743'), '残留的 chain 分组键被清掉');
assert(!keys.includes('anthropic|https://gone.example/v1'), '残留的 upstream 分组键被清掉');
assert(keys.includes('anthropic|chain:http://127.0.0.1:18741'), '仍在用的分组键保留（18741）');
assert(keys.includes('anthropic|chain:http://127.0.0.1:18742'), '仍在用的分组键保留（18742）');

const p1 = cfg.instances['anthropic|chain:http://127.0.0.1:18741'];
const p2 = cfg.instances['anthropic|chain:http://127.0.0.1:18742'];
assert(p1 !== p2, `两个在用分组分到不同端口（${p1} / ${p2}）`);

// —— 链分组忽略供应商级 proxy：出口是本机转发器，带 proxy 会用代理连本机端口 → 502 ——
{
  const dir2 = mkdtempSync(join(tmpdir(), 'hr-multi-chainproxy-'));
  const cfg2 = join(dir2, 'headroom.json');
  writeFileSync(cfg2, JSON.stringify({
    providers: [
      // 两个供应商同格式同 chainTarget，一个带 proxy 一个不带：
      // 必须落进同一个分组（带 proxy 的不许再按 proxy 分叉）
      { id: 'a', name: 'A', format: 'anthropic', upstream: 'https://a.example/v1', keyHash: 'aaa', chainTarget: 'http://127.0.0.1:18741', proxy: 'http://127.0.0.1:7897' },
      { id: 'b', name: 'B', format: 'anthropic', upstream: 'https://b.example/v1', keyHash: 'bbb', chainTarget: 'http://127.0.0.1:18741' },
      // 直连的照旧按 proxy 分组（原行为不变）
      { id: 'c', name: 'C', format: 'anthropic', upstream: 'https://c.example/v1', keyHash: 'ccc' },
      { id: 'd', name: 'D', format: 'anthropic', upstream: 'https://c.example/v1', keyHash: 'ddd', proxy: 'http://127.0.0.1:7897' },
    ],
    instances: {},
  }, null, 2) + '\n');
  const env2 = { ...process.env, HR_HEADROOM_CONFIG: cfg2 };
  try { execFileSync(process.execPath, [script, 'ensure'], { env: env2, encoding: 'utf8', timeout: 120000 }); } catch { /* 输出不重要，看配置 */ }
  const after = JSON.parse(readFileSync(cfg2, 'utf8'));
  const keys = Object.keys(after.instances || {});
  assert(keys.includes('anthropic|chain:http://127.0.0.1:18741'),
    `链分组键不带 proxy 后缀（实际键：${keys.filter((k) => k.includes('chain')).join(', ')}）`);
  assert(!keys.some((k) => /^anthropic\|chain:.*\|/.test(k)), '没有任何「链 + proxy」的混合分组键');
  assert(keys.includes('anthropic|https://c.example/v1') && keys.includes('anthropic|https://c.example/v1|http://127.0.0.1:7897'),
    `直连分组仍按 proxy 区分（实际：${keys.filter((k) => !k.includes('chain')).join(', ')}）`);
  try { execFileSync(process.execPath, [script, 'stop'], { env: env2, encoding: 'utf8', timeout: 60000 }); } catch { /* ignore */ }
}

// 状态文件里的残留也要清
let state = {};
try { state = JSON.parse(readFileSync(join(dir, 'hr-multi-test.state'), 'utf8')); } catch { /* 可能没写 */ }
const stKeys = Object.keys(state.instances || []);
assert(!stKeys.includes('anthropic|chain:http://127.0.0.1:18743'), '状态文件里的残留分组也被清掉');

// 清理：把 status 顺手拉起的实例停掉，别留在 3879x 段
try { execFileSync(process.execPath, [script, 'stop'], { env, encoding: 'utf8', timeout: 60000 }); } catch { /* ignore */ }

if (failed) { console.error('\n实例端口分配测试有失败项'); process.exit(1); }
console.log('\n实例端口分配测试全部通过');
