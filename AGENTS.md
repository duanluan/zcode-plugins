# zcode-plugins 开发规则

## 源码在 ui-plugins/，产物在 plugins/，改完必须构建并安装到本地

仓库结构对齐上游 zai-org/zcode-plugins：`ui-plugins/<名>/` 是插件源码（含页面源码），`plugins/<名>/` 是构建产物（安装与市场分发的就是它，不手改）。改完插件源码（新命令、技能、钩子、页面、配置等）后，必须构建、安装到本地 ZCode 并验证，才算开发完成：

```bash
pnpm build                                      # 组装全部插件：ui-plugins/* → plugins/*（含三处版本号校验）
scripts/install-plugin-local.sh <插件名>          # 同步指定插件
scripts/install-plugin-local.sh --all            # 同步 plugins/ 下全部插件
```

然后**开新会话**验证功能可用（当前会话可能还缓存着旧的命令/技能/工具清单）。

- 机制：ZCode 加载的是已安装目录 `~/.zcode/cli/plugins/cache/duanluan-zcode-plugins/<插件名>/<版本>/` 的拷贝，改源码不会自动生效；脚本用 rsync 把 `plugins/<插件名>/` 镜像同步到该目录，不改源码版本号、不发市场。升版后重跑脚本即可：自动建新版本目录并把本地安装记录指过去。
- 版本号三处必须一致：根 `marketplace.json` 条目、`ui-plugins/<名>/.zcode-plugin/plugin.json`、`ui-plugins/<名>/package.json`，不一致 `pnpm build` 直接失败。
- 停用下架某个插件时，在 `ui-plugins/<名>/` 下放置 `.disabled` 标记文件并从根 `marketplace.json` 移除对应条目；`pnpm build` 会校验该条目已移除、跳过构建并删除 `plugins/<名>/`（源码保留在 `ui-plugins/<名>/` 归档）。
- 脚本报“本地还没装过该插件”时：先在 ZCode 插件市场装一次该插件（版本不一致没关系）。
- 本地安装只对本机生效。正式发布走：推送 GitHub → 插件市场源面板刷新 → 重装插件（见 README 安装节，由用户操作）。发布后本地那份会被市场版本覆盖，要保留开发中的改动就重新跑一次脚本。
- **只更新某个插件时，提交里只带这个插件的 `build-info.json`**：`pnpm build` 会按构建时间重写全部插件的 `build-info.json`，其他插件的时间戳变化没有实际意义，留在工作区不要提交。

## 插件配置里禁止 `${VAR:-}` 这类花括号默认值写法

ZCode 加载插件 `.mcp.json`/`hooks.json` 时会先对 `${...}` 做模板展开（实现在 `/opt/ZCode/resources/glm/zcode.cjs`）：只认精确名（如 `${ZCODE_PLUGIN_ROOT}`）；变量名带 `:-` 等后缀且以 `ZCODE_` 开头时直接抛“Missing environment variable”，**整个服务器/钩子条目被丢弃**（headroom 桥曾因此整体消失：进程不启动、工具报 Tool not found）。需要 shell 展开的变量一律写 `$VAR`（无花括号），模板正则匹配不到、会原样传给 sh 自己展开。

## 子智能体定义首次创建后，同一回合不能直接用它提问

ZCode 在每个回合开始时读一次 `~/.zcode/agents/` 下的子智能体定义：回合开始之后才建的定义，这一回合调 Agent 报“Agent type not found”，要等用户再发一条消息才可用。限制只在回合这一层，不在会话这一层（一个回合是从用户发出一条消息，到模型把这一轮做完为止）：定义建好以后，在同一个会话里再发一条消息就能启动，不用新开会话。在发消息时的 UserPromptSubmit 钩子里提前建也不行：2026-12-13 实测，钩子在钩子阶段把文件建好了（文件修改时间 16:19:19.053，钩子阶段 16:19:18.924 到 16:19:19.066），同一回合调 Agent 仍报找不到；`turn.started` 事件在钩子阶段之前就已发出，ZCode 具体在哪一步定下这一回合可用的类型没有查到底。“创建后就提问”这条路已经做过并撤掉，不要再做；想一步启动只能靠 `/subagent-setup` 里的提前生成。用户再提出“创建后直接提问”时，先说明这一条。详见 `docs/adr/0011-on-demand-subagent-definitions.md`。
