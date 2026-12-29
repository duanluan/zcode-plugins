---
description: 把当前激活账号启用的 Antigravity 模型写入 ZCode 供应商配置（Google Antigravity，google-generative-ai 协议），写入前自动备份。示例：/agy-sync
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

同步 Antigravity 供应商配置到 ZCode。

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

下文用 `<CLI>` 代替对应平台的完整调用前缀；执行时把 `<CLI>` 替换成实际前缀。

执行 `<CLI> sync`。

- 成功时把输出里的供应商名、地址、模型列表和备份路径告诉用户，并提醒：**如果 ZCode 模型列表里没有马上出现 `Google Antigravity`，完全退出并重新打开 ZCode 后再选模型**。
- 如果提示没有可写入的启用模型：先执行 `<CLI> models available` 把当前账号实际可用模型给用户看，让用户用 `/agy-models set <模型id...>` 选好（或让用户直接说 id，执行 `<CLI> models set <id...>`），再重新执行 `<CLI> sync`。不要自己替用户挑模型。
- 如果报同名 Provider 不是本插件创建的、拒绝覆盖：告诉用户冲突的 Provider id，不要手动改 ZCode 配置文件，让用户决定是否删除那个同名供应商后再同步。
- 失败时把错误原文汇报给用户。
