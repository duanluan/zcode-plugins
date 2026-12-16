# Sub Agent

[← 返回插件总览](../../README.md#-插件一览)

会话里指定子智能体用什么模型——供应商名称、供应商顺序、模糊/精确匹配、思考等级——一条命令启动子智能体。思考等级在模型不支持时自动适配。

## 背景

ZCode 的子智能体用哪个模型，只能写在它的定义文件（`~/.zcode/agents/` 下）里，而且模型和思考等级必须成对、等级必须是该模型支持的，写错子智能体直接拒绝启动。本插件把“用哪家的哪个模型、思考开到哪一档”先算准，再写定义文件，写出来的保证能启动。

## 命令

| 命令 | 作用 |
|---|---|
| `/subagent` | 按供应商顺序找模型、思考等级自动适配、启动子智能体 |
| `/subagent-list` | 列出当前能用的供应商和模型，每个模型带思考等级，按 `/subagent` 实际查找的先后排 |
| `/subagent-cleanup` | 列出已经无法使用的子智能体定义（模型下架或改名、供应商停用、思考等级不受支持），确认后删除 |
| `/subagent-help` | 用法说明：怎么指定模型、供应商、思考等级，有哪些命令 |
| **`/subagent-setup`（装后必做）** | 定默认值：供应商顺序、匹配方式、匹配到多个时怎么办、思考等级、系统提示词、要不要注入 AGENTS.md；选几家供应商提前生成子智能体定义；清理失效的定义文件 |

装完先跑一次 `/subagent-setup`。不跑也能用，只是全走默认：模糊匹配、供应商顺序随 ZCode 的供应商设置变化、匹配到多个时按顺序用、思考等级用各模型的默认档、系统提示词同 general-purpose。

不要求装 node，Linux、macOS、Windows 都一样：插件自带一个启动器，找不到 node 时改用 ZCode 自带的运行时。

自然语言也能触发（技能 subagent）：“用 OpenKodo 的 deepseek 跑个子智能体，思考开 max，帮我整理……”。

## 用法示例

```
/subagent provider_order=OpenKodo,XiaomiMiMo model=mimo-v2.6-pro rule=exact thought=max 帮我整理 docs 里的接口清单
```

解析过程：按顺序找模型（OpenKodo 名下没有 mimo，换 XiaomiMiMo 找到）→ 思考等级适配（要 max，该模型只有 disabled/enabled，用 enabled）→ 生成 `~/.zcode/agents/zsub-xiaomimimo-mimo-v2-6-pro-enabled.md` → 请你再发一条消息，子智能体启动。

参数：`model=`（必给；写成 `供应商名称/模型名` 时只在这家供应商里找）、`provider=` / `provider_order=`（供应商名称，逗号分隔）、`rule=exact|contains`（精确或模糊匹配，默认模糊）、`thought=disabled|enabled|minimal|low|medium|high|xhigh|max`、`agents_md=on|off`（要不要注入 AGENTS.md），其余文字是要子智能体做的事。

## 行为规则

- **匹配**：拿你写的模型名去比各模型的名字——模糊匹配是名字里带关键字就算，精确匹配是完全一致才算，都不区分大小写。供应商也按名称匹配，方式相同。
- **顺序**：本次请求里写的优先，其次 `/subagent-setup` 配的默认顺序（供应商改名导致名称对不上时，按内部标识认回来并提示），都没写时跟随 ZCode 的供应商设置，那份顺序里没列的供应商排在最后一起找。
- **思考等级适配**：取不高于你要的最高一档（要 max、模型最高只到 high 就用 high）；你要的比模型最低档还低就用最低档；要关闭而模型不支持关闭也用最低档。发生适配时会在结果里注明。
- **匹配到多个**：默认按顺序用，不停下来问——多家供应商都有就按供应商顺序取第一家；同一家里有好几个，名字和你写的一模一样的优先，否则用排在最前的，结果里会写明用了哪个（想换另一个，写它的完整模型名）。在 `/subagent-setup` 里可以改成“停下来”：只要匹配到不止一个，就把各家匹配到的模型都列出来让你选。
- **停下来问你的三种情况**：按顺序都没找到（报错并给出相近的模型）、供应商名完全认不出（列出现有名称让你重说）、模型没有可配的思考等级。
- **按需生成**：第一次用某个“模型×思考等级”组合时才创建它的定义文件（规范化后重名会自动加序号），之后直接复用；不自动删，失效的（模型改名等）用 `/subagent-cleanup` 清理，你确认后才删。改系统提示词只影响之后新生成的文件。想第一次就一步到位，在 `/subagent-setup` 里挑几家供应商提前生成：这些供应商名下每个模型的每一档都会先生成好（语音模型除外）。
- **名字**：生成的子智能体名字只用英文字母、数字和连字符，50 个字符以内（ZCode 设置界面的规则）。格式是 `zsub-供应商-模型-等级`，模型名里的点和斜杠换成连字符；放不下时把模型名那段截短（供应商名也很长时两段一起截短），末尾加一段编号。加这条规则之前生成的老名字（带点或太长），下次用到时自动改成新名字，内容只变名字那一行。
- **第一次用要多发一条消息**：定义文件要到下一轮对话才生效，所以第一次用新组合时需要你再发一条消息，子智能体才启动；之后一步到位。在 `/subagent-setup` 里提前生成过的模型不用多发这条消息。
- **AGENTS.md**：生成的子智能体默认和你一样读 AGENTS.md。在 `/subagent-setup` 里可以改成“不注入”，`/subagent` 里也能用 `agents_md=on|off` 按次指定。同一个“模型 × 思考等级”按注入、不注入各有一份定义，不注入的那份名字里带 `noagentsmd`（两者能同时存在）；提前生成只生成和 setup 默认值一致的那一份。
- **语音模型**：名字里带 `asr`、`tts` 的模型不适合当子智能体的模型，提前生成时跳过；在 `/subagent` 里点名要用时照常创建。

## 配置

`~/.zcode/subagent.json`，用 `/subagent-setup` 生成，也可以手改：

```json
{
  "providerOrder": [],
  "rule": "contains",
  "multiMatch": "order",
  "thoughtLevel": "",
  "promptTemplate": "",
  "injectAgentsMd": true
}
```

`providerOrder` 留空表示不写顺序（跟随 ZCode 的供应商设置）；要指定就写成 `[{"name":"OpenKodo","id":"new-provider-4"}]`。`multiMatch` 是匹配到多个时怎么办：`order` 按顺序用（默认），`ask` 停下来让你挑。`thoughtLevel` 留空用各模型的默认档；`promptTemplate` 留空同 general-purpose 的系统提示词。`injectAgentsMd` 是子智能体要不要读 AGENTS.md：`true`（默认，不写也是它）读，`false` 不读。它只是 `/subagent` 没写 `agents_md=` 时用的默认值，改它不用动已经生成的定义。

## 开发

- 解析与适配逻辑全在 `lib/resolve.mjs`（零依赖），命令文档只描述怎么调用它。
- 调用一律经插件自带的启动器：`lib/runtime.cmd`（Linux、macOS、Git Bash，用 `sh` 调）或 `lib/runtime-win.cmd`（Windows 的 cmd），先找 node，找不到就用 ZCode 自带的运行时。
- 测试：`node test/resolve.test.mjs`（思考等级适配的用例对照 zcode-pro）。
- 构建安装（仓库根）：`pnpm build && scripts/install-plugin-local.sh subagent`，然后开新会话验证。
- 设计决策见 [ADR-0011](../../docs/adr/0011-on-demand-subagent-definitions.md)（为什么按需生成、第一次为什么要多一条消息），术语见 [CONTEXT.md](../../CONTEXT.md)。
