# Google Antigravity 供应商（antigravity）

> **已停用（2026-12-30）**：本插件已从插件市场下架，不再提供安装与维护。Google Antigravity 服务条款禁止通过第三方软件、代理或包装工具访问其服务，官方会对这类接入停用账号（403 `violation of Terms of Service`）；本插件属于这类第三方本机网关，继续使用有账号被停用的风险。[zcode-pro](https://github.com/duanluan/zcode-pro) 下个版本会推出无风险的 ACP 方式调用 Antigravity；在此之前如需使用 Gemini，请改用官方 Google Antigravity 客户端，或在第三方工具中配置 Google AI Studio / Vertex AI 的 API key。
>
> **已安装用户的清理步骤**：先运行 `/agy unsync`（移除 ZCode 里的 `Google Antigravity` 供应商配置）、`/agy stop`（停止本机网关）与 `/agy logout`（可选，退出当前账号；多账号可直接删除 `~/.zcode/antigravity-accounts.json`），再在 ZCode 插件管理中卸载本插件。以下正文仅作为历史存档保留。

[← 返回插件总览](../../README.md#-插件一览)

**装后必做：`/agy-setup`**——登录 Google 账号、选择当前账号可用的模型、把模型写入 ZCode 供应商配置，并发一条真实小请求验证。

## 这个插件解决什么问题

Google Antigravity（Cloud Code Assist）使用 Google OAuth 授权，请求格式也和 ZCode 直接调用 Gemini 的格式不同。本插件在本机启动一个小**供应商网关**，把两边接起来：

- ZCode 的模型选择里出现自定义供应商 **Google Antigravity**
- ZCode 用 `google-generative-ai` 协议访问本机网关（默认地址 `http://127.0.0.1:18080/v1beta`）
- 本机网关使用当前**激活账号**的 Google 登录凭据访问 Google Cloud Code Assist，整理请求并转换响应
- 网关只监听 `127.0.0.1`，请求需要插件生成的本机 API Key

插件还负责：

- **多账号档案隔离与手动切换**（`/agy-account`）：可保存多个 Google 账号档案（凭据、项目 id、启用模型、目录缓存、冷却状态彼此独立），ZCode 始终只保留一个供应商跟随当前激活账号，绝不做自动轮换刷量；老版本 `~/.zcode/antigravity-oauth.json` 会自动平滑迁移到 `~/.zcode/antigravity-accounts.json`（权限 0600）
- **混合目录**：内置已知模型精确元数据（默认启用 `gemini-helium`、`gemini-4-carbon`、`gemini-4-neon`、`gemini-4-hydrogen`；也内置 Claude Opus / Sonnet 5.5 等），同时自动发现上游新增的非内部模型并默认停用展示在 `/agy-models`，按需启用即可同步调用，无需等待插件发版
- **克制化流量治理与分层冷却熔断**：模型目录拉取采用主备顺序回退（不双端点并发齐发）；遇到 429 限流/额度耗尽按“账号 × 模型”落盘冷却，遇到账号级 403 停用或 `invalid_grant` 按“账号”熔断；支持自备 OAuth 客户端与客户端版本标识配置
- **把启用的模型写入 ZCode 供应商配置**：新版写入 `~/.zcode/v2/provider_config.json`，旧版 `~/.zcode/v2/config.json` 存在时同步写入；写入前自动备份，只修改本插件创建的供应商条目；`/agy unsync` 只删除本插件写入的条目
- **代理管理与分层体检**：用 `/agy-proxy` 单独管理访问 Google 的 HTTP 代理，用 `/agy doctor` 做从配置、代理、凭据到上游连通的一键端到端体检

> 风险提示（历史存档）：本插件不是 Google 官方支持的接入方式，而是通过本机网关以自己的请求访问 Google Antigravity（Cloud Code Assist）。Google Antigravity 服务条款禁止通过第三方软件、代理或包装工具访问其服务，且会对反向代理、非官方客户端及异常请求特征实施限流、功能限制或停用账号，因此本插件已于 2026-12-30 停用下架。

## 快速开始

1. 在 ZCode 插件市场安装并启用 **Antigravity**，打开一个新会话。
2. 运行 `/agy-setup`。
3. 向导会先查看当前状态与代理：
   - 已有配置、环境变量或自动探测到本地代理时直接使用；若未检测到可用代理（且未手动 `/agy-proxy off`），会先询问是否设置 HTTP 代理或直接直连。
   - 未登录时打开浏览器进行 Google 授权；打不开浏览器时，把命令输出的授权链接复制到浏览器打开。
   - 已经登录时会询问保持当前账号还是登录/新增账号（按返回邮箱自动匹配更新或新建档案，不误覆盖其他号）。
4. 登录完成后，向导会列出当前账号实际可用的模型（含内置已知模型与上游动态发现模型），让你选择要启用的模型，然后写入 ZCode 供应商配置并发送一条小请求验证。
5. 如果 ZCode 的模型列表里没有马上出现 `Google Antigravity`，完全退出并重新打开 ZCode，再在模型选择里选择它下面的模型。

登录或请求遇到网络错误时，先跑 `/agy doctor` 或 `/agy-proxy status`；需要指定代理时运行 `/agy-proxy http://127.0.0.1:7897`（换成实际地址）。

## 命令

| 命令 | 作用 |
|---|---|
| **/agy-setup** | 首次向导：查看状态 → 登录 → 选择账号可用模型 → 同步供应商配置 → 发真实小请求验证 |
| /agy-login | 登录 / 重新登录。支持 `--account <别名>` 指定档案、`--logout` 退出、`--no-browser`、`--wait <秒>`（默认 90 秒）；未带 `--account` 时按返回邮箱自动匹配更新或新建档案 |
| /agy-account | 管理多账号档案：`list`、`add [别名]`、`use <别名>`（切号后自动重同步 ZCode 供应商）、`rename <旧> <新>`、`remove <别名>` |
| /agy-status | 查看激活账号、多账号数量、本地网关、冷却熔断、供应商配置与额度。支持 `--no-quota`、`--json`（已强制脱敏 `apiKey`、`clientSecret` 与代理密码） |
| /agy-sync | 把当前激活账号的启用模型写入 ZCode 供应商配置，需要时自动启动本地网关 |
| /agy-models | 查看或修改当前账号启用模型：`list`、`available`、`set <模型id...>`、`enable <id>`、`disable <id>`、`all`、`gemini`（支持 `--force` 强刷上游目录） |
| /agy-proxy | 查看或设置访问 Google 的 HTTP 代理：`status`、`<http://代理地址>`、`off`（关闭代理，强制直连） |
| /agy-help | 查看插件命令与用法说明 |
| /agy | 通用入口，参数原样传给子命令：`status`、`login`、`logout`、`account`、`cooldown`、`sync`、`unsync`、`models`、`quota`、`proxy`、`test`、`doctor`、`start`、`stop`、`restart` |

常用例子：

```text
/agy-account list                     # 查看全部账号档案与当前激活账号
/agy-account add work                 # 登录并保存一个名为 work 的账号档案
/agy-account use work                 # 手动切换到 work 账号并自动重同步 ZCode
/agy-models available                 # 当前账号可用模型（含内置与上游动态发现）
/agy-models set gemini-helium gemini-4-neon claude-opus-5-5
/agy-sync                             # 改完启用模型后同步到 ZCode
/agy cooldown status                  # 查看当前活跃冷却熔断
/agy cooldown clear                   # 手动清除当前账号冷却
/agy doctor                           # 端到端分层体检（--offline 跳过联网探测）
/agy test gemini-4-neon --tools       # 发送两轮真实工具调用回环验证
/agy unsync                           # 从 ZCode 配置中删除本插件供应商
```

改完启用模型后需要运行 `/agy-sync` 才会写进 ZCode。删除供应商配置请用 `/agy unsync`。`/agy logout` 只退出当前激活账号，不会删除 ZCode 里已经写入的供应商配置。

## 模型

默认启用的四个模型：

| ZCode 模型 id | 显示名 | Antigravity 运行时模型 id | 思考档位 |
|---|---|---|---|
| `gemini-helium` | Gemini Helium | `gemini-helium-xhigh` | low / medium / high / xhigh |
| `gemini-4-carbon` | Gemini 4 Carbon | `gemini-4-carbon-high` | low / medium / high |
| `gemini-4-neon` | Gemini 4 Neon | `gemini-4-neon-xhigh` | low / medium / high / xhigh |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen | `gemini-4-hydrogen-xhigh` | low / medium / high / xhigh |

上下文按官方与 ZCode 规则写为 1048576，最大输出 65536，输入支持文本 / 图片 / 音频 / 视频 / PDF。

插件还内置了 Gemini 4 Argon、Gemini 3.8 / 3.7 / 3.6 / 3.5 Flash、Gemini 3.1 Pro、Gemini 3 Flash、Gemini 3.1 Flash Image、Nano Banana 3、Claude Opus / Sonnet 4.6、Claude Opus / Sonnet 5.5（已支持在 `google-generative-ai` 下选择思考档位并自动映射为 `thinkingBudget`）、GPT-OSS 120B 等模型；对于 Google 后续新发布但尚未写入内置表的非内部模型，网关会自动以 `[上游发现]` 标记列在 `/agy-models` 中（默认停用），手动 `enable` 并 `/agy-sync` 即可直接使用。

## 工作原理

```text
ZCode
  │  google-generative-ai
  │  /v1beta/models/{model}:streamGenerateContent
  ▼
本机网关 127.0.0.1:18080
  │  当前激活账号 Google OAuth 凭据 + 分层冷却熔断
  ▼
Google Cloud Code Assist（主备顺序回退）
  /v1internal:streamGenerateContent
```

网关提供的接口：

| 接口 | 用途 |
|---|---|
| `POST /v1beta/models/{model}:streamGenerateContent`、`:generateContent` | ZCode 新版供应商使用的 Gemini 原生协议 |
| `GET /v1beta/models`、`GET /v1/models` | 返回当前激活账号启用的模型列表 |
| `POST /v1/messages`、`POST /v1/messages/count_tokens` | Anthropic 协议，供旧版 `config.json` 的 legacy 供应商使用 |
| `GET /health` | 健康检查 |
| `/admin/*` | 插件命令内部使用：状态、登录、多账号档案、冷却、混合目录、额度 |

请求转换在网关里完成：

- 把 Gemini `generateContent` 请求整理成 Antigravity 内部请求体，包括角色归一化（工具回传 `functionResponse` 统一使用 `role: 'user'` 并合并相邻同角色消息，避免触发 `Role 'function' is not supported`）、工具名清洗与还原、思考签名清理、工具 schema 清理，以及 Claude 模型的 `thinkingLevel` → `thinkingBudget` 映射
- 把上游返回的 `{response: ...}` 包装拆开，还原成 ZCode 能识别的 Gemini 响应块，流式响应按 SSE 逐块返回
- 旧版 legacy 入口把 Anthropic Messages 请求转换成 Antigravity 内部格式，并把响应转换回 Anthropic Messages 格式

### 网关生命周期

- 默认监听 `127.0.0.1:18080`；端口被占用时自动在后续端口中找空闲端口，并更新插件配置与已写入的 ZCode 供应商地址
- SessionStart 钩子在已存在任意账号档案且 `autoStart` 未设为 `false` 时自动确保网关运行；未初始化、未登录或启动失败时不阻塞会话启动
- 网关是脱离终端运行的本机进程，日志带 ISO 时间戳与错误分类写入 `~/.zcode/antigravity-gateway.log`；日志不记录提示词、模型回复与密钥
- `/agy start`、`/agy stop`、`/agy restart` 可以手动管理网关；`/agy doctor` 执行端到端分层体检（`--offline` 跳过联网探测）

### 自备 OAuth 与客户端标识配置

在 `~/.zcode/antigravity.json`（权限 0600）中可选配置以下字段覆盖内置默认（优先级：`环境变量 > 配置文件 > 内置默认`）：

```json
{
  "oauthClient": {
    "clientId": "你的-client-id.apps.googleusercontent.com",
    "clientSecret": "你的-client-secret"
  },
  "clientIdentity": {
    "cliVersion": "1.5.32",
    "buildCl": "1045645575",
    "userAgent": ""
  }
}
```

也可继续使用环境变量 `ANTIGRAVITY_OAUTH_CLIENT_ID`、`ANTIGRAVITY_OAUTH_CLIENT_SECRET`、`ANTIGRAVITY_CLI_VERSION`、`ANTIGRAVITY_CLI_BUILD_CL`、`ANTIGRAVITY_USER_AGENT`。

### 访问 Google 的代理

网关访问 Google 时按以下顺序决定代理：

1. `~/.zcode/antigravity.json` 里保存的 `proxy`（用 `/agy-proxy <地址>` 设置）
2. 环境变量 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy` / `ALL_PROXY` / `all_proxy`
3. 自动探测本机常见代理端口：`127.0.0.1:7897`、`7890`、`10809`、`10808`、`1087`、`6152`、`2080`、`1080`
4. 以上都没有时直连

- `/agy-proxy status` 查看当前生效代理和已保存配置
- `/agy-proxy http://127.0.0.1:7897` 保存代理地址并启用代理（可以省略 `http://`），只支持 HTTP / HTTPS 代理，不支持 SOCKS；正在运行的网关会自动重启
- `/agy-proxy off` 清除已保存的代理并改为直连
- 自动模式下运行中的网关会在请求和登录回调前自动刷新本机代理状态（例如先开 ZCode、后开代理），遇到代理变更无需手动重启；执行命令时若检测到运行中网关与当前代理配置不一致也会自动重载

**和 zcode-pro 代理链的关系**：zcode-pro 的代理链（包括链里的 custom 代理节点）不会让本插件的 Google 请求走它。要让 Google 访问经过代理，请直接使用 `/agy-proxy <代理地址>`；需要直连时用 `/agy-proxy off`。

## 文件与数据

| 路径 | 说明 |
|---|---|
| `~/.zcode/antigravity.json` | 插件配置：端口、本机网关 API Key、供应商 id / 名称、激活账号别名、代理、可选 `oauthClient` / `clientIdentity` |
| `~/.zcode/antigravity-accounts.json` | 多账号档案存储（各账号 OAuth 凭据、邮箱、项目 id、独立启用模型清单），权限 0600 |
| `~/.zcode/antigravity-caches/<别名>.json` | 各账号隔离的混合目录缓存，权限 0600 |
| `~/.zcode/antigravity-cooldowns.json` | 分层冷却熔断持久化记录，权限 0600 |
| `~/.zcode/antigravity-gateway.json` | 网关运行状态（pid、端口、启动时间、版本） |
| `~/.zcode/antigravity-gateway.log` | 网关带时间戳脱敏日志 |
| `~/.zcode/antigravity-backups/` | 写入 ZCode 配置及账号迁移前的自动备份 |
| `~/.zcode/v2/provider_config.json` | 新版 ZCode 的供应商配置，写入 `api.type = google-generative-ai` 的 Google Antigravity 条目与模型规则 |
| `~/.zcode/v2/config.json` | 旧版配置；文件存在时同步写入 legacy 供应商条目（Anthropic 格式） |

Windows 下 `~` 对应 `%USERPROFILE%`。

## 平台与运行环境

- ZCode 桌面版，Windows / macOS / Linux 均可使用；插件零第三方依赖，不要求预装 Node.js
- 命令入口与会话启动钩子都经插件自带的启动器执行，依次寻找 `PATH` 中的 Node.js、常见安装位置和 ZCode 自带运行时；找不到运行时时钩子静默放行，不阻塞会话
- 登录需要浏览器完成 Google 授权；浏览器无法自动打开时复制命令打印的授权链接手动打开

## 安全说明

- 网关和 OAuth 回调只监听 `127.0.0.1`
- 网关请求需要本机随机生成的 API Key（写入 ZCode 供应商配置），支持 `x-goog-api-key`、`x-api-key`、`Authorization: Bearer` 或查询参数 `key`
- 不保存提示词或模型回复；`/agy status --json` 与日志强制脱敏 `apiKey`、`oauthClient.clientSecret` 与代理密码
- 写入 ZCode 配置前自动备份；遇到同名但不是本插件创建的供应商会拒绝覆盖并报错
- 多账号仅支持手动切换，绝不做自动轮换刷量；默认使用开源项目 dsh-antigravity（MIT）公开的 OAuth 桌面客户端参数，支持通过配置文件或环境变量替换为自备参数

## 排错

- 遇到任何异常先跑 `/agy doctor`：按配置 → 代理端口 → 账号档案 → 冷却熔断 → 网关版本/端口 → 上游连通 → ZCode 同步逐层定位
- 模型列表里没有 `Google Antigravity` 或新启用模型：运行 `/agy-sync` 后完全退出并重新打开 ZCode
- 代理连接失败：先看 `/agy doctor` 与 `/agy-proxy status`，确认代理端口在监听或用 `/agy-proxy off` 切直连
- 报 `User location is not supported`（地区不受支持）但 `/agy doctor` 全绿：因为登录检查与模型目录接口不触发 Gemini 推理层的地区校验。检查代理分流规则里 `daily-cloudcode-pa.googleapis.com` / `cloudcode-pa.googleapis.com` 实际走的节点，换一个干净的美/日/新节点，并在 `https://policies.google.com/terms` 核对 Google 账号关联国家；如启用了 Claude 模型，可用 `/agy test claude-sonnet-5-5` 交叉验证
- 报冷却熔断：运行 `/agy cooldown status` 看剩余冷却时间；确认恢复后可用 `/agy cooldown clear` 手动解除
- 升级后仍走旧网关：运行 `/agy restart` 重启本地网关进程

## 参考与许可

协议与模型映射参考了 [Hhz0823/ZCode-Antigravity](https://github.com/Hhz0823/ZCode-Antigravity)（含其固定版本 CLIProxyAPI 的转换逻辑）与 [LiZhenNet/dsh-antigravity](https://github.com/LiZhenNet/dsh-antigravity)（MIT）。
