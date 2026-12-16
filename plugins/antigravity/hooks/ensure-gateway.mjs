#!/usr/bin/env node
// SessionStart 钩子入口：只在已配置且已登录时确保本地网关在跑。
// 出错不阻塞会话（fail-open），详细信息写到 stderr。

import { ensureGateway } from '../lib/daemon.mjs';
import { loadPluginConfig } from '../lib/config.mjs';
import { credentialPath } from '../lib/paths.mjs';
import fs from 'node:fs';

async function main() {
  const config = loadPluginConfig();
  if (!config || !config.apiKey) return;
  if (config.autoStart === false) return;
  if (!fs.existsSync(credentialPath())) return;
  const res = await ensureGateway({ createConfig: false });
  if (res.running && !res.reused) {
    console.error(`antigravity: 已启动本地网关 http://127.0.0.1:${res.port}`);
  }
}

main().catch((error) => {
  console.error(`antigravity: 会话启动检查网关失败（不影响使用）：${error instanceof Error ? error.message : String(error)}`);
}).finally(() => {
  process.exit(0);
});
