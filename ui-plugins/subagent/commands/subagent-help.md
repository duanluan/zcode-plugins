---
description: Sub Agent 用法说明：怎么指定子智能体用哪家的哪个模型、思考开到哪一档，有哪些命令。
---

把下面两条分隔线之间的内容原样显示给用户：不改写、不缩写、不另加解释，显示之前不要去读文件或执行命令。用户在命令后面另外写了问题的，显示完只回答那一点。

---

## 怎么指定子智能体用的模型

平时直接说人话就行，例如：

- “用 OpenKodo 的 deepseek 跑个子智能体，帮我整理 docs 里的接口清单”
- “让子智能体用 XiaomiMiMo 的模型，思考开 max，审一下这段代码”
- “先试 OpenKodo，没有再试 LithosAI，找个名字带 flash 的模型跑个子智能体，把测试跑一遍”

想写得更准就用 `/subagent`，参数写在前面，要它做的事写在后面：

```
/subagent provider_order=OpenKodo,XiaomiMiMo model=mimo-v2.6-pro thought=max 帮我整理 docs 里的接口清单
```

| 想指定什么 | 参数 | 怎么写 | 不写时 |
|---|---|---|---|
| 用哪个模型 | `model=` | 模型名，如 `model=mimo-v2.6-pro`。写成 `供应商名称/模型名`（如 `model=OpenKodo/deepseek`）就只在这家供应商里找 | 必须写 |
| 用哪家供应商 | `provider=` | 一家供应商的名称，如 `provider=OpenKodo` | 不限供应商 |
| 按什么顺序找供应商 | `provider_order=` | 几家供应商的名称，逗号分隔，如 `provider_order=OpenKodo,XiaomiMiMo`；前一家没有这个模型就换下一家 | 按 `/subagent-setup` 设的默认顺序；没设就按 ZCode 的供应商设置 |
| 模型名怎么算对上 | `rule=` | `contains`（名字里带着就算，默认）或 `exact`（名字完全一致才算） | 按 `/subagent-setup` 设的默认规则；没设就按名字里带着算 |
| 思考开到哪一档 | `thought=` | `disabled`、`enabled`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 之一 | 按 `/subagent-setup` 设的默认等级；没设就用该模型自己的默认档 |
| 要不要注入 AGENTS.md | `agents_md=` | `on`（注入，子智能体也读 AGENTS.md）或 `off`（不注入） | 按 `/subagent-setup` 设的默认值；没设就注入 |

不知道有哪些供应商和模型可选，先敲 `/subagent-list` 看一眼。模型名、供应商名都不区分大小写。

## 五个命令

| 命令 | 做什么 |
|---|---|
| `/subagent` | 启动子智能体，参数见上表 |
| `/subagent-list` | 列出现在能用的供应商、模型和每个模型支持的思考等级 |
| `/subagent-setup` | 设默认值（供应商顺序、默认的思考等级、匹配规则、匹配到多个时怎么办、系统提示词、要不要注入 AGENTS.md），也能提前生成子智能体定义 |
| `/subagent-cleanup` | 列出已经无法使用的子智能体定义，你确认后删除 |
| `/subagent-help` | 显示这份说明 |

## 用之前知道的几点

- 思考等级模型不支持时会自动换成它支持的最接近的一档，并告诉你换成了哪一档。
- 某个“模型 × 思考等级”第一次用时会多一步：子智能体定义建好后，要你再发一条消息它才启动；之后再用就一步到位。想省掉这一步，在 `/subagent-setup` 里选几家常用的供应商提前生成。
- 注入和不注入 AGENTS.md 是两份不同的子智能体，不注入的那份名字里带 `noagentsmd`、说明里写着“不注入 AGENTS.md”，所以可用列表里同一个“模型 × 思考等级”可能出现两行。第一次用其中一份时，同样要多发一条消息。
- 子智能体的名字只能用英文字母、数字和连字符（ZCode 的规定），所以模型名里的点在名字里是连字符，例如 `zsub-xiaomimimo-mimo-v2-6-flash-enabled`；名字放不下时中间会截短，末尾加一段编号。
- 提前生成时不包含语音模型（名字里带 `asr`、`tts` 的）。要在 `/subagent` 里用它们，照常写 `model=` 就行。
- 匹配到好几个模型时默认不停下来：几家供应商都有就按供应商顺序用第一家，同一家里有好几个就优先用名字和你写的一模一样的，否则用排在最前的；都会告诉你用了哪个。想换另一个，把它的完整模型名写进 `model=`。想每次都让自己挑，在 `/subagent-setup` 里把“匹配到多个”改成“停下来”。
- 一次只启动一个子智能体；要几个就分几次说。

---
