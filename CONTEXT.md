# zcode-plugins 术语表

ZCode 插件集（zcode-vision、headroom、rtk、open-code-review、subagent、antigravity）的领域词汇。只收本项目特有概念，通用编程词汇不收。

## UI 插件（通用，ZCode ≥ 3.15.1 桌面本地工作区）

**交互页面（page）**：
插件提供的 HTML 页面，作为 `ui://` 资源由插件的 MCP 服务返回，在 ZCode 桌面端会话里渲染；经 `@modelcontextprotocol/ext-apps` 页面 SDK 与宿主通信。
_Avoid_: 面板组件、webview

**侧栏面板（surface）**：
清单 `ui.surfaces` 声明的、会话侧栏里的常驻页面入口（如 rtk 输出查看器、headroom 压缩记录）。
_Avoid_: 侧边栏、dock

**内嵌卡片（inline card）**：
附着在 MCP 工具结果上、随对话流展示的页面（如 vision_ask 的图片卡片），由工具 `_meta.ui.resourceUri` 指定。
_Avoid_: 消息卡片、气泡

**UI 服务（UI server）**：
插件里为页面提供 `ui://` 资源与页面工具的 MCP 服务端（如 rtk-ui、headroom-ui、ocr-ui）。
_Avoid_: UI 后台、页面服务进程

**页面工具（app-only tool）**：
只给交互页面调用、不进模型工具列表的工具，声明 `_meta.ui.visibility: ["app"]`。
_Avoid_: 内部工具、私有工具

**评审条目（finding）**：
ocr 评审结果的一条结构化意见（文件、行号、严重级、摘要、详情），由 ocr_render_review 工具写入、评审面板展示。
_Avoid_: 评审点、问题项

## 网页搜索（web-search）

**引擎（engine）**：
一个具体的搜索来源（Bing、DuckDuckGo Lite 等），接收查询、返回标题、链接与摘要。
_Avoid_: 渠道、搜索源

**免 key 引擎（keyless engine）**：
不需要 API key、直接请求公开页面的引擎，如 Bing、DuckDuckGo 的 html 与 lite 版本。
_Avoid_: 免费引擎（“免费”容易与额度免费混在一起）

**引擎回退（engine fallback）**：
一个引擎失败时依次换下一个，直到拿到结果或全部失败；失败分为额度、鉴权、反爬、网络、响应异常几类，反爬会让整个引擎家族按出口 IP 冷却一段时间。
_Avoid_: 轮询、故障转移

**自有搜索工具（own search tool）**：
插件通过 MCP 提供、名字形如 `mcp__plugin_web-search_search__web_search` 的搜索工具，与内置 WebSearch 并存。
_Avoid_: 替代搜索（内置工具无法被替代，见 ADR-0009）

**薄启动器（thin launcher）**：
插件里读取配置文件、设置环境变量、再拉起上游 MCP 服务进程的脚本。上游只认环境变量，这一层负责把配置文件翻译过去。
_Avoid_: 代理、桥（bridge 在 headroom 语境另有含义）

**工具搜索（tool search）**：
ZCode 官方设置 `toolSearchMode`，控制 MCP 工具是先只发送名称与描述、用到时再取完整 schema，还是一次性发全。开关是全局的，新建会话才生效。
_Avoid_: 延迟加载（指机制时可用，指这个设置时用“工具搜索”）

## 视觉识别（zcode-vision）

**视觉代理（vision agent）**：
主模型不支持图片输入时代它“看图”、并把识别文字注入对话的组件。
_Avoid_: 识图器、图像模块

**识别代理条目（proxy）**：
一条识别端点配置：名称、模型、接口地址、API Key、请求格式、识别提示词。
_Avoid_: 通道、节点、源

**执行链（chain）**：
识别代理条目的执行顺序与编排模式：fallback=依次尝试到成功，pipeline=逐级加工。
_Avoid_: 流水线（专指 pipeline 模式时不避）

**跟随供应商（useProvider）**：
识别代理条目不自填连接信息，改为引用某个供应商（特殊值 session=当前会话供应商）解析出接口地址、API Key 与请求格式。
_Avoid_: 跟随模式、代理跟随

**供应商（provider）**：
ZCode 里配置的模型服务来源，带接口地址、API Key 与模型清单。
_Avoid_: 厂商（厂商指公司主体，不指配置条目）

**请求格式（format）**：
识别端点的 API 协议形状：anthropic（Anthropic Messages）或 openai（OpenAI Chat Completions）。
_Avoid_: 协议、接口类型（api.type 是配置字段名，不是术语）

**视觉模型（vision model）**：
支持图片输入的模型，界面以“视觉”徽标标示。
_Avoid_: 看图模型

**首选视觉模型（preferred vision model）**：
跟随供应商时优先选用的该供应商视觉小模型，由插件内置的“供应商 → 视觉模型”映射表给出；映射未命中时用识别代理条目自己的模型。
_Avoid_: 优先模型、小模型

**赠送额度级（trust-build）**：
执行链里排在最前、专门优先消耗 ZCode 每日赠送额度的识别代理条目；失败或额度用尽时自动转到链里后面的条目。
_Avoid_: 免费级

## 子智能体模型（subagent）

**子智能体定义文件**：
`~/.zcode/agents/` 下的 Markdown 文件：frontmatter 写名字、描述、模型与思考等级，正文是子智能体的系统提示词。ZCode 每个回合开始重新扫描这个目录，本回合新建的文件下一回合才可用（实测结论；在发消息时的钩子里提前建好也一样，同一回合调 Agent 仍报找不到，2026-12-13 实测）。
_Avoid_: agent 文件、定义 md

**供应商显示名（display name）**：
供应商在模型清单里的展示名（如 OpenKodo、XiaomiMiMo）。用户配置和请求里只用显示名称呼供应商；provider id（如 new-provider-4）只出现在生成的子智能体定义文件里。
_Avoid_: 厂商名、供应商名（区分不了两种叫法时用全称）

**思考等级（thoughtLevel）**：
子智能体定义文件里决定子智能体思考强弱的字段，取值必须落在该模型支持的等级列表里（如 disabled、low、high、max）。与 zcode-vision 识别代理条目的 thinking（换算成请求里思考预算的档位）不是一回事。
_Avoid_: 思考档位（指 zcode-vision 的 thinking 字段或 antigravity 的思考档位时用）、推理等级（reasoningLevel 是内部字段名）

**思考等级适配**：
期望的思考等级不被模型支持时，按强弱序（off<enabled<minimal<low<medium<high<xhigh<max）取不高于期望的最高支持等级；全都高于期望时取最弱的一档；模型没有可配等级时报告并停住，不猜值。
_Avoid_: 降级、回落

**模型匹配规则（rule）**：
拿用户给的模型串比模型名段（供应商标识后面整段）的方式：精确=全等、包含=子串，都不区分大小写；模型串带供应商前缀时按全名精确匹配，不再按顺序尝试。
_Avoid_: 查找规则

**匹配到多个时的处理（multiMatch）**：
模型名或供应商名匹配到多个时的做法，由 setup 配置：按顺序用（order，默认）不停下来问——多家供应商都有时按供应商顺序取第一家，同一家里有好几个时名字一模一样的优先、否则用排在最前的；停下来（ask）则把按供应商顺序排好的全部匹配列出来让用户挑。
_Avoid_: 歧义处理、冲突策略

**供应商顺序**：
按序尝试的供应商（显示名）列表：本次请求指定的优先，其次 setup 配置的默认顺序，都没有时用 ZCode 自己的 providerOrder，那份顺序里没列的供应商按模型清单顺序排在最后。存配置时显示名和 provider id 各存一份，供应商改名导致显示名认不出时按 id 兜底，并提示更新配置。
_Avoid_: 厂商顺序、优先级列表

**按需生成**：
第一次用某个“模型×思考等级”组合时才创建对应的子智能体定义文件，之后同参数复用同名文件。
_Avoid_: 随用随建、懒生成

**提前生成**：
在 /subagent-setup 里让用户挑供应商，给选中供应商名下每个模型的每一档思考等级各提前生成一个子智能体定义文件（已有的同组合不重写，语音模型不计入）。/subagent 用到这些组合时文件已经存在，一条消息直接启动；没选的供应商仍走按需生成。
_Avoid_: 预生成、全量生成、批量生成

**定义的名字（name）**：
生成的子智能体定义文件的名字：zsub-<供应商>-<模型>-<等级>[-noagentsmd]。只用英文字母、数字和连字符，3 到 50 个字符（ZCode 设置界面的规则）；模型名里的点、斜杠换成连字符；放不下时把模型名那段截短，供应商名长到连模型名的最低长度都放不下时两段一起截短，末尾加一段由供应商 id、模型 id、等级、是否注入算出的 6 位编号，等级和 noagentsmd 留着。所以不注入的那份是“名字里带 noagentsmd”，不一定在末尾。加规则之前的老名字（带点或太长）用到时改成新名字，内容只换 name 那一行。
_Avoid_: slug、文件名（指 name 时）

**语音模型**：
模型名里带 asr、tts 这些段的模型（如 mimo-v2.5-asr）。不适合当子智能体的模型，提前生成时跳过；在 /subagent 里点名要用时照常按需生成。判定看模型名，模型清单里没有“是不是语音模型”这一项。
_Avoid_: 音频模型、多模态模型

**注入 AGENTS.md（injectAgentsMd）**：
子智能体要不要读 AGENTS.md 里的规则。子智能体定义文件里这一项不写等于注入（ZCode 的默认）。setup 配的是默认值，/subagent 里用 `agents_md=on|off` 按次指定。同一个“模型×思考等级”按注入、不注入各有一份定义文件，不注入的那份名字里带 noagentsmd；提前生成只生成和默认值一致的那一份。
_Avoid_: 上下文注入、规则注入

**运行时启动器（runtime launcher）**：
插件自带的一对小脚本：`runtime.cmd` 给 Linux、macOS 和 Git Bash（要用 sh 调，直接执行会被当成批处理），`runtime-win.cmd` 给 Windows 的 cmd。负责找可用的 JS 运行时来跑插件脚本——PATH 里的 node → 常见安装位置 → ZCode 自带的运行时（ELECTRON_RUN_AS_NODE），所以不要求用户预装 node。rtk、headroom、zcode-vision 的钩子用的是同一对脚本的副本；subagent 的副本多了 Git Bash 下按 Windows 安装位置和注册表找 ZCode 的步骤。
_Avoid_: 代理、垫片

## Google Antigravity（antigravity）

**供应商网关（provider gateway）**：
本插件在本机提供的 HTTP 服务，把 Google Antigravity 适配为 ZCode 自定义供应商，供主会话直接作为对话模型使用；与通过 MCP 操控外部桌面应用的子代理桥分属不同插件形态。
_Avoid_: 反代服务器、子代理桥

**账号档案（account profile）**：
单个 Google 账号的独立状态单元，包含其登录凭据、项目标识、启用模型清单、上游模型目录缓存与冷却状态；不同档案之间严格隔离，仅支持手动切换，不做自动轮换。
_Avoid_: 账号池、号池

**激活账号（active account）**：
当前绑定到唯一 ZCode 供应商并用于发出上游请求的账号档案；切换激活账号时自动按新档案的启用模型清单重同步 ZCode 供应商配置。
_Avoid_: 当前号、默认账号

**混合目录（hybrid catalog）**：
由内置已知模型元数据表与上游动态发现的未知非内部模型共同组成的模型清单，兼顾精确能力元数据与上游新模型免发版可用。
_Avoid_: 静态白名单、硬编码目录

**运行时模型 id（runtime model id）**：
发送给 Google Antigravity 上游接口的实际模型标识（如 `gemini-helium-xhigh`），由客户端模型 id 与思考档位解析得到，区别于写入 ZCode 配置的客户端模型 id（如 `gemini-helium`）。
_Avoid_: 内部模型名、真实模型名

**冷却熔断（cooldown）**：
上游返回限流、额度耗尽或账号拒绝后落盘记录的冷却截止时间（429 按账号×模型级冷却，账号级 403 或凭据失效按整个账号熔断）；冷却期内在本地直接返回错误、不再连续重试上游。
_Avoid_: 降级、拉黑
