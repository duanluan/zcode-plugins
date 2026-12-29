---
description: 登录 Google Antigravity 账号（OAuth，按邮箱自动匹配或新建档案；支持 --account <别名>、--logout 退出）。
argument-hint: [--account <别名>] [--logout] [--no-browser] [--wait 秒]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

登录 Google Antigravity 账号。没写参数时加 `--wait 90`，会打开浏览器并最多等 90 秒；`$ARGUMENTS` 里的参数按原值传入。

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

- 用户给了参数：执行 `<CLI> login <参数1> <参数2> ...`（`$ARGUMENTS` 里的每个原始参数分别加双引号）。
- 用户没给参数：执行 `<CLI> login --wait 90`。

- 命令会打印 Google 授权链接并尝试打开浏览器。出现 `等待授权超时` 时，告诉用户完成浏览器里的授权后回复继续，然后运行 `<CLI> status --no-quota` 或 `/agy-sync`。
- 登录成功但供应商配置还没写入时，提示用户运行 `/agy-sync`（或 `/agy-setup` 一次完成）。
- 带 `--logout`（或 `/agy logout [别名]`）只退出账号，不删除 ZCode 里已写入的供应商配置；要删除配置用 `/agy unsync`。多账号查看、手动切换、重命名或删除档案请用 `/agy-account`。
- 失败时把错误原文告诉用户，不要省略。
