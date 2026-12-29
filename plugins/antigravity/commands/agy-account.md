---
description: 管理 Antigravity 多账号档案（手动切换、严格隔离，不做自动轮换）。用法：/agy-account list ｜ /agy-account add [别名] ｜ /agy-account use <别名> ｜ /agy-account rename <旧> <新> ｜ /agy-account remove <别名>
argument-hint: [list|add [别名]|use <别名>|rename <旧> <新>|remove <别名>]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

管理 Antigravity 多账号档案（`$ARGUMENTS` 按原值传入；无参数时列出全部档案）。每个账号档案独立保存凭据、项目标识、启用模型清单、目录缓存与冷却状态，切号时自动按新账号的启用模型重同步 ZCode 供应商配置。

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

- 用户给了参数：执行 `<CLI> account <参数1> <参数2> ...`（`$ARGUMENTS` 里的每个原始参数分别加双引号）。
- 用户没给参数：执行 `<CLI> account list`。

- `add` 触发浏览器授权；超时时提醒用户完成浏览器授权后回复继续，再用 `<CLI> account list` 检查。
- `use` 切号后会自动同步 ZCode 供应商配置；如模型列表有增删，提醒用户按需完全退出并重开 ZCode。
- `remove` 删除当前激活账号且仍有其他档案时会自动切换并重同步 ZCode 供应商配置；删除非激活账号不改动 ZCode 配置；删除最后一个账号不会自动移除 ZCode 供应商配置（如需移除用 `/agy unsync`）。
- 失败时把错误原文告诉用户，不要省略。
