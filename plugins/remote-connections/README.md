# remote-connections

远程连接管理：保存 SSH 登录信息，会话里的 AI 用 `remote_exec` 工具在已保存的机器上执行命令，密码由本机程序交给 ssh、不进对话。

## 能做什么

- **执行**：`remote_exec`（别名，命令）——命令原样交给对方机器的默认 shell，返回输出和退出码。小文件传输可把内容放 stdin。
- **查机器**：`remote_list`——列出别名、地址、登录方式、系统类型、说明（不含密码）。
- **管理**：`/remote` 打开管理面板，增删改条目、录密码、测试连接、开关功能。密码在面板里填，经 callServerTool 直接进服务进程，不经过对话。
- **执行确认**：跟会话权限绑定（PreToolUse 钩子）——完全访问不确认；自主模式只对有风险的命令确认（远端命令文本钩子自己扫）；变更前确认由 ZCode 正常询问、“始终允许”能攒住。条目上的“严格执行前确认”打开后不看权限、每次执行都问。钩子未登记时拒绝执行。
- **清单注入**：SessionStart 钩子把机器清单注入会话；zcode-pro 在场且开着它的远程连接注入时让位（时间戳 5 分钟内有效），注入方可在面板里指定（自动/pro/插件/关）。

## 存储

- `~/.zcode/remote-connections.json`——条目与设置，密码/私钥口令是 AES-256-GCM 密文
- `~/.zcode/remote-connections.key`——解密密钥（随机生成，只有本人能读写）
- `~/.zcode/remote-connections.log`——执行记录（时间、别名、命令、退出码）
- `~/.zcode/remote-connections-known-hosts`——主机指纹（独立 known_hosts，accept-new 自动记录）

与 zcode-pro 设置页“远程连接”共用同一份存储。详细设计见 zcode-pro 仓库 `docs/adr/0014`~`0016`。

## 已知限制

- 无交互终端：sudo 要密码、vim 这类命令用不了。
- Windows 本机（当客户端）：Win11 自带 ssh 可能忽略 SSH_ASKPASS（Win32-OpenSSH#2115），密码登录可能不可用，可改用私钥登录或 Git Bash 的 ssh。
- 无人值守的会话（定时、闲时任务）没人点确认框：让这类会话跑在完全访问模式（不弹确认），或把该条目的“严格执行前确认”关掉。
