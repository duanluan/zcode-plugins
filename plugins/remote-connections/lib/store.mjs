// 远程连接的共享存储：条目清单 + 加密密钥。
//
// 文件布局（ADR 0015，zcode-pro 与插件共用这一份）：
//   ~/.zcode/remote-connections.json   条目与设置（密码/私钥口令字段是密文）
//   ~/.zcode/remote-connections.key    解密密钥（随机生成，只有本人能读写）
//   ~/.zcode/remote-connections.log    执行记录（每次一行）
//   ~/.zcode/remote-connections-known-hosts  主机指纹（独立 known_hosts）
//
// 密文格式：`enc:v1:<base64(iv + tag + 密文)>`，AES-256-GCM，12 字节 iv，16 字节 tag。
// 文件格式带版本号和密钥来源字段，以后换密钥来源（如系统密钥环）不用迁移数据。

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const STORE_VERSION = 1;
const ENC_PREFIX = 'enc:v1:';

const dataDir = () => join(homedir(), '.zcode');
export const storePath = () => join(dataDir(), 'remote-connections.json');
export const keyPath = () => join(dataDir(), 'remote-connections.key');
export const logPath = () => join(dataDir(), 'remote-connections.log');
export const knownHostsPath = () => join(dataDir(), 'remote-connections-known-hosts');

const EMPTY_STORE = () => ({
  version: STORE_VERSION,
  keySource: 'file',
  // 默认关：声明确认门要用户先勾“我已阅读并理解”再打开（Q10），不能一装上就是开的
  settings: { enabled: false, injectionSource: 'auto' },
  entries: [],
});

/** 读存储文件；不存在给空结构，格式非法直接抛错（不静默吞掉半损坏的文件）。 */
export function readStore() {
  const path = storePath();
  if (!existsSync(path)) return EMPTY_STORE();
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('存储文件格式非法');
  return {
    ...EMPTY_STORE(),
    ...raw,
    settings: { ...EMPTY_STORE().settings, ...(raw.settings || {}) },
    entries: Array.isArray(raw.entries) ? raw.entries : [],
  };
}

/** 写存储文件：先写临时文件再改名（原子替换，崩溃不会留下半截 JSON），权限只有本人可读写。
 * 临时文件名带 pid 和时间戳：等锁超时的无锁写路径上两个进程不能共用同一个 .tmp（会互相撕裂）。 */
export function writeStore(store) {
  mkdirSync(dataDir(), { recursive: true });
  const path = storePath();
  const tmp = `${path}.${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* 清不掉留给临时目录清理 */ }
    throw err;
  }
}

// —— 共用存储的跨进程写锁 ——————————————————————————————————————
// 插件服务和 zcode-pro 的 helper 是两个进程，都对 remote-connections.json 整份读改写；
// 不互斥时各拿旧快照写回，会把对方刚加的条目盖掉。协议与 zcode-pro 侧一致：
// 锁 = 存储文件名 + '.lock' 的目录（mkdir 原子抢占），holder.json 记持有者（pid + 随机 token），
// 锁龄超过 10 秒或持有者已死按悬挂接管，等锁最多 5 秒，等不到带提示继续尽力而为。
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function tryAcquireLock(lockDir, token) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lockDir);
      try {
        writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({ pid: process.pid, token }), 'utf8');
      } catch { /* 持有者信息写失败不影响锁本身 */ }
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        let alive = true;
        try {
          const holder = JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'));
          alive = pidAlive(Number(holder.pid));
        } catch { alive = true; } // 持有者信息缺失/写坏：只按锁龄判悬挂
        stale = Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS || !alive;
      } catch { stale = true; }
      if (!stale) return false;
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { return false; }
    }
  }
  return false;
}

function releaseLock(lockDir, token) {
  try {
    const holder = JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'));
    if (holder.token !== token) return; // 被接管后不能把别人的锁删掉
  } catch { return; }
  try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** 在跨进程锁内同步执行 fn（读改写整段持锁）；等锁超时带提示继续尽力而为。 */
export function withStoreLock(fn) {
  const lockDir = storePath() + '.lock';
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryAcquireLock(lockDir, token)) {
    if (Date.now() >= deadline) {
      console.error('[remote-connections] 等存储写锁超时，不带锁继续写（可能与另一进程互相覆盖）');
      return fn();
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  try {
    return fn();
  } finally {
    releaseLock(lockDir, token);
  }
}

/** 取解密密钥；没有就地生成一份（只有本人可读写）。 */
function loadKey() {
  const path = keyPath();
  if (existsSync(path)) return readFileSync(path);
  mkdirSync(dataDir(), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}

/** 把明文口令加密成可存进条目的密文。 */
export function encryptSecret(plaintext) {
  const key = loadKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/** 解密条目里的密文口令；内容被改动过会在这里抛错（GCM 认证失败）。 */
export function decryptSecret(secretEnc) {
  if (typeof secretEnc !== 'string' || !secretEnc.startsWith(ENC_PREFIX)) {
    throw new Error('密文格式不对');
  }
  const buf = Buffer.from(secretEnc.slice(ENC_PREFIX.length), 'base64');
  const key = loadKey();
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

/** 按别名取一条目；没有返回 undefined。 */
export function findEntry(store, alias) {
  return store.entries.find((e) => e.alias === alias);
}
