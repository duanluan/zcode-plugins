---
description: Google Antigravity 供应商管理（命令 /agy）：查看状态、多账号档案、登录、同步供应商配置、管理模型、冷却熔断、代理、体检与测试。示例：/agy status ｜ /agy account list ｜ /agy cooldown status ｜ /agy doctor ｜ /agy test --tools
argument-hint: [status|login|logout|account|cooldown|sync|unsync|models|quota|proxy|test|start|stop|restart|doctor]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

执行 Antigravity 插件的命令行入口；没有参数时执行 `status`。首次使用请运行 `/agy-setup`。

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

- 用户给了参数：执行 `<CLI> <参数1> <参数2> ...`（`$ARGUMENTS` 里的每个原始参数分别加双引号）。
- 用户没给参数：执行 `<CLI> status`。

把命令输出原样汇报给用户；失败时把错误原因说清楚，不要省略错误信息。子命令：`status` 看状态与额度，`login`/`logout` 登录或退出，`account [list|add|use|rename|remove]` 管理多账号档案，`cooldown [status|clear]` 查看或清除冷却熔断，`sync`/`unsync` 写入或删除 ZCode 供应商配置，`models` 管理启用模型（含上游动态发现模型），`quota` 看额度，`proxy [status|<url>|off]` 查看或设置访问 Google 的 HTTP 代理，`test [模型id] [--tools]` 发小请求验证（`--tools` 测工具回环），`doctor [--offline]` 分层端到端体检，`start`/`stop`/`restart` 管理本地网关。登录、账号或同步细节分别见 `/agy-login`、`/agy-account`、`/agy-sync`；代理、帮助见 `/agy-proxy`、`/agy-help`。
