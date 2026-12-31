# zcode-plugins

ZCode 插件市场，市场名 `duanluan-zcode-plugins`。围绕模型接入、token 效率与代码质量：ZCode Vision 让纯文本模型也能读懂图片，Headroom 在请求层压缩对话历史，rtk 在源头压缩命令输出，OpenCodeReview 提供 Git 变更的行级代码评审，Web Search 补上第三方模型供应商缺失的网页搜索能力，Sub Agent 让子智能体用指定的供应商、模型和思考等级，Remote Connections 保存 SSH 登录信息、让会话里的 AI 直接在已保存的机器上执行命令（密码加密存本机、不进对话）。

## ✨ 插件一览

| 插件 | 版本 | 作用 | 命令（**加粗 = 装后必做**） |
|---|---|---|---|
| [ZCode Vision](plugins/zcode-vision/README.md) | 1.8.0 | 纯文本模型也能读图（默认跟随会话供应商与其当前模型；识别结果默认纯文本展示，可开启卡片） | **/vision-setup**、/vision-proxy、/vision-chain、/vision |
| [Headroom](plugins/headroom/README.md) | 1.3.8 | 请求层压缩，省对话 token；任意供应商可接入（/hr-join），CPU/省电自动切换压缩设备 | **/hr-setup**、/hr-join、/hr-status、/hr-proxy、/hr |
| [rtk](plugins/rtk/README.md) | 1.4.4 | 命令输出源头压缩 60-90%，压缩记录面板可查被省略的输出 | **/rtk-setup**、/rtk-status、/rtk |
| [OpenCodeReview](plugins/open-code-review/README.md) | 1.2.2 | Git 变更行级 AI 评审，结果面板可勾选处理 | **/ocr-setup**、/ocr-delegate-review、/ocr-review、/ocr-scan、/ocr |
| [Web Search](plugins/web-search/README.md) | 1.0.0 | 多引擎网页搜索与整页抓取，补上不支持原生搜索的供应商（43 个引擎，19 个免 key） | **/web-search-setup**、/web-search-config、/web-search-test、/web-search-doctor、/web-search |
| [Sub Agent](plugins/subagent/README.md) | 1.0.0 | 给子智能体指定用哪家的哪个模型和哪一档思考等级（供应商顺序、模糊/精确匹配，思考等级模型不支持时自动适配），启动子智能体 | **/subagent-setup**、/subagent、/subagent-list、/subagent-cleanup、/subagent-help |
| [Remote Connections](plugins/remote-connections/README.md) | 1.0.0 | 保存 SSH 登录信息（加密存本机），会话里的 AI 用 remote_exec 在已保存的机器上执行命令，密码不进对话；执行确认跟会话权限走 | **/remote** |

点击插件名进入该插件的完整文档。

> **已停用插件**：[Antigravity](ui-plugins/antigravity/README.md) 已于 2026-12-30 停用并从插件市场下架。Google Antigravity 服务条款禁止通过第三方软件、代理或包装工具访问其服务，官方会对这类接入停用账号（403 `violation of Terms of Service`）；本插件属于这类第三方本机网关，继续使用有风险。[zcode-pro](https://github.com/duanluan/zcode-pro) 下个版本会推出无风险的 ACP 方式调用 Antigravity；在此之前如需使用 Gemini，请改用官方 Google Antigravity 客户端，或在第三方工具中配置 Google AI Studio / Vertex AI 的 API key。

| 插件 | 界面 | 显示内容 | 出现时机 |
|---|---|---|---|
| Headroom | 侧栏面板 | “压缩记录”：压缩路由状态、节省总览，按哈希取回压缩前原文 | 装好后常驻会话侧栏 |
| rtk | 侧栏面板 | “输出记录”：最近被压缩的命令输出，点开看被省略的完整内容 | 装好后常驻会话侧栏 |
| ZCode Vision | 内嵌卡片 | 识图卡片：被识别的图片与问答，可在图上框选区域追问 | 调 `vision_ask` 时出现（默认关闭，纯插件安装时按纯文本展示） |
| OpenCodeReview | 内嵌卡片 | 评审面板：按严重级分组，勾选已处理，把未处理项交回对话 | 调 `ocr_render_review` 时出现 |
| Remote Connections | 内嵌卡片 | 远程连接管理：连接列表、录密码、测试连接、开关功能 | 调 `/remote` 时出现 |

交互页面需 ZCode ≥ 3.15.1 桌面端，旧版客户端自动退回纯文本。多数命令的菜单简介里带用法示例；大部分参数原样传给底层命令行工具。

## 📦 安装

前置：Git ≥ 2.41。

1. ZCode → 插件市场 → 右上角“添加”→ 添加插件市场，填写 `duanluan/zcode-plugins`
2. 找到 **duanluan-zcode-plugins** 市场，安装需要的插件并启用
3. 先跑上表加粗的装后必做命令（headroom 的供应商接入由 /hr-setup 自动完成，界面手建只是回退，[见其文档](plugins/headroom/README.md)）

更新插件：市场源面板（搜索框上方齿轮）刷新 → 重装对应插件 → 新会话生效。

## ⚙️ 图形化设置

插件的图形化设置页面在 [zcode-pro](https://github.com/duanluan/zcode-pro) 的设置窗口里：右键点击 ZCode 侧边栏底部的设置按钮（齿轮）即可打开，可视化管理 Vision、Headroom、rtk 三个插件的设置，以及一键检查并更新本市场插件。不装 zcode-pro 也能用各插件的命令和配置文件完成同样的设置。

ZCode Pro 是 ZCode 桌面版的增强包：壁纸引擎（图片/视频/网页）、皮肤主题、会话快捷切换、状态栏统计等三十余项界面与功能增强。不修改客户端文件，用 ZCode Pro 快捷方式或终端命令 zcode-pro 启动即可生效，从原 ZCode 入口启动就是不带增强的原版。

## 💬 交流与反馈

- QQ 群：**428403354**（[点击加入](https://qm.qq.com/q/WXuISJK3ug)）
- 微信群：添加微信 **ai4only** 邀请进群

<p>
  <img src="assets/qq-group.png" width="200" alt="QQ 群二维码" />
  &nbsp;&nbsp;
  <img src="assets/wechat-ai4only.png" width="200" alt="微信二维码（ai4only）" />
</p>
