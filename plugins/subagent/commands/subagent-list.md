---
description: 列出当前能用的供应商和模型，每个模型带思考等级，供应商按 /subagent 实际查找的先后排。
allowed-tools: ListModels, Read, Write, Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

列出当前能用的供应商和模型：一家一个编号，下面一行一个模型，带上它支持的思考等级和默认档，并标出当前会话在用的。供应商的先后就是 `/subagent` 不点名供应商时查找的先后：在 `/subagent-setup` 里写了顺序按写的来，没写按 ZCode 的供应商设置，ZCode 设置的顺序里没有的排在最后。

## 步骤

1. 找插件目录，再拿暂存目录。每次执行命令都是独立的 shell，变量不保留，所以每开一个会话都先找一次插件目录，输出的路径照抄进后面的命令。脚本经插件自带的启动器调，没装 node 也能跑。先按甲执行；甲的第一句报“不是内部或外部命令”或“is not recognized”（没装 Git 的 Windows，命令在 cmd 里执行，认不出 ls）就改用乙：

   甲（Linux、macOS、装了 Git 的 Windows）：两句分开执行。第一句输出插件目录（结尾是 `subagent/<版本号>/lib`），第二句输出暂存目录，两个路径都记下。

   ```sh
   ls -d ~/.zcode/cli/plugins/cache/*/subagent/*/lib | tail -n 1
   ```

   ```sh
   sh "<插件目录>/runtime.cmd" "<插件目录>/resolve.mjs" scratch
   ```

   乙（没装 Git 的 Windows）：也是两句分开执行。第一句输出插件目录（结尾是 `subagent\<版本号>`），下面的 `<插件目录>` 都换成它。第二句直接这样写，不要在外面再套 `cmd /c`，套了引号会被 cmd 去掉。

   ```bat
   for /d %M in ("%USERPROFILE%\.zcode\cli\plugins\cache\*") do @for /d %V in ("%M\subagent\*") do @echo %V
   ```

   ```bat
   "<插件目录>\lib\runtime-win.cmd" "<插件目录>\lib\resolve.mjs" scratch
   ```

   下文用 `<脚本调用>` 代指这句开头（路径换成上面记下的那个）：甲是 `sh "<插件目录>/runtime.cmd" "<插件目录>/resolve.mjs"`，乙是 `"<插件目录>\lib\runtime-win.cmd" "<插件目录>\lib\resolve.mjs"`。

2. 调 ListModels，把输出**原样**写成文本文件，用 Write 工具存到暂存目录下的 `models.txt`。这个文件上一次运行后还在，Write 工具要求先读过才能写：写之前先用 Read 工具读一次。

3. 列出来（`<暂存目录>` 换成第 1 步输出的路径）：

   ```
   <脚本调用> list --models-file "<暂存目录>/models.txt"
   ```

4. 把输出原样返回给用户。输出是 JSON（模型清单读不到，或里面一条模型都没解析出来）时，把其中的 `message` 报给用户。
