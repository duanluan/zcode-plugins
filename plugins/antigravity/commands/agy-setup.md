---
description: Antigravity 首次向导：检查代理、登录 Google 账号、提示选择当前账号可用的模型、把模型写入 ZCode 供应商配置、发一条真实小请求验证整条调用路径。示例：/agy-setup
allowed-tools: Bash(ls:*), Bash(tail:*), Bash(sh:*), Bash(for /d:*), AskUserQuestion
---

安装后首次使用运行本向导；需要重新登录或重新写入供应商配置时也可再跑。不要读取插件源码，按下面步骤调用命令行入口即可。

## 先准备命令调用前缀

每次执行命令都是独立的 shell，变量不保留；所有调用都通过插件自带的启动器执行（启动器会找 node，找不到时使用 ZCode 自带运行时，不要直接写 `node`）。

1. 定位插件目录并确定调用前缀。甲（Linux、macOS、装了 Git 的 Windows）先执行一次，记下输出的插件目录（结尾是 `antigravity/<版本号>`；有多行时选版本号最大的一行，不要带 `/lib`）：

```sh
ls -d ~/.zcode/cli/plugins/cache/*/antigravity/*
```

甲的调用前缀：`sh "<插件目录>/hooks/runtime.cmd" "<插件目录>/lib/cli.mjs"`

如果甲的第一条命令报 `ls` 不是内部或外部命令 / `is not recognized`（没装 Git 的 Windows，命令在 cmd 中执行），改用乙：先用下面的命令定位插件目录（有多行时选版本号最大的一行）：

```bat
for /d %M in ("%USERPROFILE%\.zcode\cli\plugins\cache\*") do @for /d %V in ("%M\antigravity\*") do @echo %V
```

乙的调用前缀：`"<插件目录>\hooks\runtime-win.cmd" "<插件目录>\lib\cli.mjs"`

下文用 `<CLI>` 代替对应平台的完整调用前缀；执行时把 `<CLI>` 替换成实际前缀。找不到插件目录时停下，告诉用户插件还没装好。

## 步骤

1. 先看状态与代理，执行 `<CLI> status --no-quota`。

   根据输出里的 `- 代理：` 行处理：
   - 显示已生效代理（来源为“配置”“环境变量”或“自动探测到本地代理”）：如果输出同时提示运行中网关生效代理与当前配置/探测不一致，先执行 `<CLI> restart` 重载网关再继续；否则直接使用该代理继续第 2 步。若来源是环境变量或自动探测，顺带提示用户后续随时可用 `/agy-proxy <地址>` 固定或 `/agy-proxy off` 切直连。
   - 显示 `直连（已关闭代理）`：说明用户主动关闭过代理，尊重该设置，直接继续第 2 步。
   - 显示 `直连（未配置、环境变量为空、未探测到本地代理）`：在登录前用提问工具询问用户（说明当前未检测到本机代理；若访问 Google 需要代理，可现在设置 HTTP / HTTPS 代理地址，例如 `http://127.0.0.1:7897`，不支持 SOCKS；选项：直接尝试直连 / 配置 HTTP 代理）。
     - 用户选择配置 HTTP 代理并给出地址后，执行 `<CLI> proxy "<地址>"`（地址无效时把报错原样告诉用户请其重填），设置成功后再继续第 2 步。
     - 用户选择直接尝试直连则直接继续第 2 步。绝不要自行猜测或替用户填写代理地址。

2. 登录。先看第 1 步输出里的 `- 激活账号：`：
   - 显示 `未登录`：直接执行下面的登录命令。
   - 显示已有登录账号：用提问工具询问用户是否重新登录或新增账号（选项：保持当前账号 / 登录或新增账号）；用户选择保持当前账号时直接跳到第 3 步，否则执行下面的登录命令（按授权邮箱自动匹配更新或新建档案，不会误覆盖已有其他账号）。

   执行 `<CLI> login --wait 90`。

- 命令会打开浏览器并在终端打印 Google 授权链接。如果出现 `等待授权超时`，说明用户还没在浏览器完成授权：告诉用户“请在浏览器完成 Google 授权，完成后回复我继续”，等用户回复后再执行一次 `<CLI> status --no-quota`，显示登录账号后继续第 3 步，不要自己反复重跑 `login`。
- 登录失败（命令非零退出并打印错误）时把错误原文告诉用户：如果错误是 `fetch failed`、连接超时或代理相关错误，先询问用户是否设置或更换本机 HTTP 代理地址（例如 `http://127.0.0.1:7897`，若此前命中了不可用的自动探测/旧代理也可切为 `off` 直连），按用户回复执行 `<CLI> proxy "<地址或off>"`（即使用户确认保持当前自动探测到的代理地址，也执行一次 `<CLI> proxy "<地址>"` 或 `<CLI> restart` 确保网关已加载该代理），再重新执行一次 `<CLI> login --wait 90`；其他错误直接停住，不要自行填写代理地址。
- 若提示找不到浏览器或无法打开，让用户手动复制命令输出的链接。
- 成功后命令会提示下一步。

3. 查看并选择当前账号可用的模型，执行 `<CLI> models available`。

- 把输出里的可用模型列表展示给用户，并明确区分“当前已启用”和“可用但未启用”的模型（包含模型 id、上下文、思考档位、5小时额度与周额度）。
- 用提问工具让用户选择要启用的可用模型（可多选）；如果用户让你决定或没有额外要求，保留当前已启用的可用模型，不要自己替用户加模型。至少保留一个可用模型。
- 根据用户选择执行 `<CLI> models set <模型id...>`，把选中的模型 id 逐个用双引号括起来作为独立参数，然后继续下一步。如果当前没有可用模型，把列表和错误告诉用户并停住。

4. 写入 ZCode 供应商配置，执行 `<CLI> sync`。

- 成功会打印供应商名 `Google Antigravity`、本地地址 `http://127.0.0.1:<端口>/v1beta`、已写入的模型。
- 如果报“没有可写入的启用模型”，先执行 `<CLI> models available` 或 `<CLI> models list` 把模型和可用性列给用户看，让用户决定启用哪些（用提问工具让用户选，或让用户直接说模型 id），再执行 `<CLI> models set <模型id...>`，然后重新执行 `<CLI> sync`。不要自己替用户挑模型。

5. 验证整条调用路径（发一条很小的真实请求），执行 `<CLI> test`。

- 输出 `模型 <id> 调用成功` 即完成。失败时执行 `<CLI> doctor`，把 doctor 的全部输出和失败原因原样告诉用户，停住不要继续改配置。
- 若失败原因包含 `User location is not supported` / `地区不受支持`：`doctor` 全绿属正常现象（`loadCodeAssist` 与模型目录不触发 Gemini 推理层的地区校验），向用户说明排查顺序——检查代理分流规则里 `daily-cloudcode-pa.googleapis.com` / `cloudcode-pa.googleapis.com` 实际走的节点、尝试换一个干净的美/日/新节点，并核对 Google 账号服务条款关联国家（`https://policies.google.com/terms`）；如已启用 Claude 模型，也可建议用户稍后跑 `/agy test claude-sonnet-5-5` 交叉验证。

6. 收尾告诉用户：
   - 供应商 `Google Antigravity` 已写入，已启用的模型以第 3 步用户选择为准。**如果 ZCode 模型列表里没有马上出现它**，完全退出并重新打开 ZCode，然后在模型选择里选 `Google Antigravity` 下的已启用模型。
   - 常用命令：`/agy-status` 看状态与额度；`/agy-account` 管理与切换多账号；`/agy-models list` 或 `/agy-models available` 看可用及上游发现模型（改完运行 `/agy-sync`）；`/agy-proxy` 配置代理；`/agy cooldown status` 查看冷却；`/agy doctor` 端到端体检；`/agy test --tools` 测试多轮工具回环；`/agy-help` 查看全部用法；`/agy unsync` 从 ZCode 配置里删除本插件供应商。
   - 凭据保存在 `~/.zcode/antigravity-accounts.json`（仅当前用户可读，老用户原 `~/.zcode/antigravity-oauth.json` 会自动平滑迁移），本地网关只监听 `127.0.0.1`；写入前会在 `~/.zcode/antigravity-backups/` 留备份。
   - 这是非官方集成，存在 Antigravity 防反向代理检测导致的账号限流、功能限制或封禁风险，账号使用与风险由用户自行承担。
