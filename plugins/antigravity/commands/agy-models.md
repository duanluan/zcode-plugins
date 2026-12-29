---
description: 查看或修改当前激活账号的 Antigravity 启用模型（含 Gemini Helium、Gemini 4、Claude 5.5 及上游动态发现模型）。用法：/agy-models list [--force] ｜ /agy-models available [--force] ｜ /agy-models set <模型id...> ｜ /agy-models enable <id> ｜ /agy-models disable <id> ｜ /agy-models all ｜ /agy-models gemini
argument-hint: [list|available|set <模型id...>|enable <id>|disable <id>|all|gemini] [--force]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

查看或修改 Antigravity 启用的模型（`$ARGUMENTS` 按原值传入；没有参数时列出全部模型）。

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

- 用户给了参数：执行 `<CLI> models <参数1> <参数2> ...`（`$ARGUMENTS` 里的每个原始参数分别加双引号）。
- 用户没给参数：执行 `<CLI> models list`。

- `list`：用表格汇报每个模型的模型 id、来源（内置 / 上游发现）、启用状态、账号可用性、上下文、思考档位、**5小时额度**、**周额度**（拆成独立两列，不要合并为单一“额度剩余”列；不可用或无数据时填 `—`）。
- `available`：只列出当前账号实际可用的模型（同样分列展示 **5小时额度** 与 **周额度**），以及其中哪些已启用；setup 选择模型时使用。
- `list` / `available` 带 `--force` 可跳过缓存强制刷新上游模型目录与实时额度。
- `set`/`enable`/`disable`/`all`/`gemini` 修改后，提醒用户再运行 `/agy-sync` 把新的模型列表写入 ZCode。
- 有 `未知模型` 报错时，把 `list` 里的模型 id 展示给用户，让用户重新指定，不要自己猜模型 id。
