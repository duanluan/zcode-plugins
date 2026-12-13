---
description: 让子智能体用你指定的模型做事：/subagent model=<模型名> [provider=<供应商名称>] [provider_order=<名称,名称>] [rule=exact|contains] [thought=<思考等级>] [agents_md=on|off] <要做的任务>。没写的项用默认值，默认值用 /subagent-setup 定。
allowed-tools: ListModels, Read, Write, Agent, Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*)
---

按用户指定的供应商、模型、匹配规则、思考等级生成子智能体定义文件，然后启动子智能体执行任务。

## 参数（key=value 写在命令后；缺省的项用 setup 配置的默认值）

- `model=` 模型名，必给。可写全名 `LithosAI/deepseek-ai/DeepSeek-V4.1-Flash`（第一段是供应商显示名时锁定该供应商、模型名按精确匹配）。
- `provider_order=` 按序尝试的供应商显示名，逗号分隔（如 `OpenKodo,LithosAI`）。
- `provider=` 只用一家供应商（等价于单元素顺序；与 provider_order 同给时排在最前）。
- `rule=` `contains`（默认）或 `exact`：模型名与供应商显示名的匹配规则，都不区分大小写。
- `thought=` 期望思考等级：`disabled` / `enabled` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`。
- `agents_md=` 要不要给子智能体注入 AGENTS.md：`on`（注入）或 `off`（不注入）。不写时用 setup 配的默认值。
- 其余文本：要子智能体执行的任务。

供应商只用显示名（OpenKodo、XiaomiMiMo 这种），不要写 provider id。

## 步骤

**先看配置**：读 `~/.zcode/subagent.json`。文件不存在就先提示一句“装后必做：跑一次 /subagent-setup 定默认值（顺序、匹配、思考等级、提示词、匹配到多个时怎么办、要不要注入 AGENTS.md）”；用户想直接跑就继续，全部用默认值，不阻塞。

1. 把参数整理成单行 JSON spec：`{"model":"...","providers":["OpenKodo","LithosAI"],"rule":"exact","thought":"max"}`（providers 按 provider= 在前、provider_order= 在后的顺序拼接）。`agents_md=on` 写成 `"injectAgentsMd":true`，`agents_md=off` 写成 `"injectAgentsMd":false`（只能写 true 或 false）；没写 agents_md 就不带这个键。
2. 找插件目录，再拿暂存目录。每次执行命令都是独立的 shell，变量不保留，所以每开一个会话都先找一次插件目录，输出的路径照抄进后面的命令。脚本经插件自带的启动器调，没装 node 也能跑。先按甲执行；甲的第一句报“不是内部或外部命令”或“is not recognized”（没装 Git 的 Windows，命令在 cmd 里执行，认不出 ls）就改用乙：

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

   下文用 `<脚本调用>` 代指这句开头（路径换成上面记下的那个）：甲是 `sh "<插件目录>/runtime.cmd" "<插件目录>/resolve.mjs"`，乙是 `"<插件目录>\lib\runtime-win.cmd" "<插件目录>\lib\resolve.mjs"`，后面接子命令和参数。

3. 调 ListModels，把输出**原样**写成文本文件，用 Write 工具存到上一步输出的暂存目录下的 `models.txt`。这个文件和下一步的 `spec.json` 上一次运行后还在，Write 工具要求先读过才能写：写之前各自先用 Read 工具读一次。
4. 把第 1 步整理的 spec 用 Write 工具存到同一目录下的 `spec.json`（存成文件就不用在命令里给 JSON 加转义），再解析（`<暂存目录>` 换成第 2 步输出的路径）：

   ```
   <脚本调用> resolve --models-file "<暂存目录>/models.txt" --spec-file "<暂存目录>/spec.json"
   ```

5. 按输出的 `status` 分支：
   - `need_choice` 且 `selectable: false`：供应商名完全认不出。把 `candidates`（现有供应商名称）给用户，请用户用完整的供应商名称重说。
   - 其余 `need_choice`：配置里“匹配到多个时”选的是“停下来”才会出现。把 `candidates` 列给用户挑（每条带供应商名称 `providerName` 和模型名 `modelId`，两样都报）。是模型（`kind: "model"`）就带 `--pick <n>`（候选的序号）用同样的命令重跑；是供应商（`kind: "provider"`）就把 spec 里那个名称换成用户选的那一家重跑。
   - 默认（“按顺序用”）下匹配到多个不会停，照常往下走：多家供应商都有时按供应商顺序取第一家；同一家里有好几个时，名字和用户写的一模一样的优先，否则用排在最前的。
   - `not_found` / `no_thinking` / `bad_input`：把 `message` 报给用户就停住，输出里的 `warnings` 也逐条附上（比如“配置里的某家找不到，已跳过”）。**不猜、不换模型、不静默回落**。
   - `ok`：`fileAction` 是 `create`（新建）或 `rename`（把老名字的定义改成新名字，老名字在 `renamedFrom` 里）时，在命令末尾加 `--write` 再跑一次写入定义文件；`fileAction=reuse` 表示已有文件，不用写。
6. 向用户报解析摘要（输出里的 `summary` 可直接用）。输出里的 `warnings` 不论哪种结果都逐条附上，比如供应商已改名的提示、同一家里匹配到几个模型以及用了哪个。
7. 启动时机：
   - 本次**才新建或改名**的定义文件（第 5 步的 `fileAction` 是 `create` 或 `rename`）：本回合调 Agent 会报“Agent type not found”（定义文件每回合开始才重新扫描，实测如此）。回复里请用户再发一条消息（如“跑”），用户回复后直接进第 8 步，不必重新解析。
   - **复用**已有定义且给了任务文本：直接进第 8 步。
   - 没给任务文本：只报告“已就绪：subagent_type=<name>”，不起跑。
8. 用 Agent 工具启动：`subagent_type=<name>`（输出的 name 字段），`prompt=<任务文本>`。报告结果时带上适配情况（输出里的 `adaptedNote`，如“期望 max，该模型支持 disabled,enabled，已适配为 enabled”）。

## 注意

- 一次只起一个子智能体；要多个就多次调用本命令。
- 定义的名字由 resolve.mjs 生成，只用英文字母、数字和连字符，50 个字符以内（ZCode 设置界面的规则）：模型名里的点换成连字符，放不下时把模型名那段截短（供应商名也很长时两段一起截短）、末尾加一段编号。不要自己拼名字，也不要手改文件名。
- 注入和不注入 AGENTS.md 是同一个“模型 × 思考等级”下的两份定义，不注入的那份名字里带 `-noagentsmd`。用哪份以输出的 `name` 为准。
- 调脚本一律用说明里的启动器，不要自己改成 `node …`：启动器找不到 node 时会改用 ZCode 自带的运行时，直接写 node 在没装的机器上会报找不到命令。
- 匹配、适配、命名都在 resolve.mjs 里算，不要在对话里手算；写文件也不用 Write 工具，`--write` 负责原子写入与撞名处理。
- frontmatter 的 model 与 thoughtLevel 必须成对、等级必须在该模型支持列表里，写错子智能体会拒绝启动——所以适配必须以 resolve 的输出为准。
- 存量定义文件不自动删；模型改名留下的失效文件用 /subagent-setup 的清理选项处理。
