---
description: 查看 Antigravity 插件状态：激活账号与档案数、本地网关、冷却熔断、ZCode 供应商配置、当前启用模型与 5小时/周额度。
argument-hint: [--no-quota] [--json]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

查看 Antigravity 插件状态（`$ARGUMENTS` 按原值传入）。

先定位插件目录并准备命令调用前缀。每次执行命令都是独立的 shell，变量不保留；所有调用都通过插件自带的启动器执行（启动器会找 node，找不到时使用 ZCode 自带运行时，不要直接写 `node`）。

- 甲（Linux、macOS、装了 Git 的 Windows）：先执行一次，记下输出的插件目录（结尾是 `antigravity/<版本号>`；有多行时选版本号最大的一行，不要带 `/lib`）：

```sh
ls -d ~/.zcode/cli/plugins/cache/*/antigravity/*
```

甲的调用前缀：`sh "<插件目录>/hooks/runtime.cmd" "<插件目录>/lib/cli.mjs"`

- 乙（没装 Git 的 Windows，命令在 cmd 中执行）：先按甲执行；第一条命令报 `ls` 不是内部或外部命令 / `is not recognized` 时改用乙。定位插件目录（有多行时选版本号最大的一行）：

```bat
for /d %M in ("%USERPROFILE%\.zcode\cli\plugins\cache\*") do @for /d %V in ("%M\antigravity\*") do @echo %V
```

乙的调用前缀：`"<插件目录>\hooks\runtime-win.cmd" "<插件目录>\lib\cli.mjs"`

下文用 `<CLI>` 代替对应平台的完整调用前缀；执行时把 `<CLI>` 替换成实际前缀。用户参数要逐个用双引号括起来作为独立参数传入，不要直接把未加引号的 `$ARGUMENTS` 拼进 shell。

- 用户给了参数：执行 `<CLI> status <参数1> <参数2> ...`（`$ARGUMENTS` 里的每个原始参数分别加双引号）。
- 用户没给参数：执行 `<CLI> status`。

把输出原样汇报给用户（激活账号、档案数、网关端口、冷却熔断、供应商配置与 5小时/周额度）。按输出里的问题给下一步建议：

- 配置未初始化或未登录 → 运行 `/agy-setup` 或 `/agy-login`。
- 代理显示“直连”或连接失败 → 运行 `/agy doctor` 诊断，或用 `/agy-proxy <地址>` 设置代理后重试。
- 网关未运行 → 运行 `/agy-sync`（会自动拉起网关），或 `/agy start`。
- 存在活跃冷却熔断 → 运行 `/agy cooldown status` 查看详情，确认恢复后可用 `/agy cooldown clear` 解除。
- ZCode 供应商配置未写入或地址与网关端口不一致 → 运行 `/agy-sync`。
- 额度读取失败 → 把错误原文给用户；可先运行 `/agy doctor` 排查代理与上游认证，或 `/agy-login` 重新登录再试。
