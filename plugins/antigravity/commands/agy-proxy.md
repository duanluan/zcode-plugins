---
description: 查看或设置 Antigravity 访问 Google 的 HTTP 代理。示例：/agy-proxy status ｜ /agy-proxy http://127.0.0.1:7897 ｜ /agy-proxy off
argument-hint: [status|<http://代理地址>|off]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

查看或设置 Antigravity 访问 Google 的 HTTP 代理（`$ARGUMENTS` 按原值传入；没有参数时执行 `status`）。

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

- 用户给了参数：执行 `<CLI> proxy <参数1> <参数2> ...`（`$ARGUMENTS` 里的每个原始参数分别加双引号）。
- 用户没给参数：执行 `<CLI> proxy status`。

- 把输出原样汇报给用户：当前生效代理、已保存的代理配置，以及修改后是否重启了网关。
- `status`：查看当前生效代理和已保存配置。
- `<http://代理地址>`：保存代理地址并启用代理（可以省略 `http://`），正在运行的网关会自动重启；不支持 socks 代理。
- `off`：关闭代理并改为直连，忽略已保存代理、代理环境变量和本地代理自动探测；如果网关正在运行，会自动重启。之后再设置代理地址会重新启用代理。
