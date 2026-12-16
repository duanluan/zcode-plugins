---
description: 查看 Antigravity 插件的命令与用法说明。示例：/agy-help
argument-hint: [无参数]
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

输出 Antigravity 插件的命令帮助。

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

执行 `<CLI> help`，把命令输出原样汇报给用户；不要省略错误信息。
