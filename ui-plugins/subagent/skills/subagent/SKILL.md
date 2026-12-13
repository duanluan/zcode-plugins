---
name: subagent
description: 用指定的供应商、模型、思考等级跑子智能体。当用户说“用 X 模型跑个子智能体 / 让子智能体用某某供应商 / 换个模型跑 / 思考开到 max 跑 / 按顺序找个模型跑”这类要求时使用。会话里需要给子智能体指定模型来源（供应商、供应商顺序、匹配规则、思考等级）时用本技能。
---

# subagent —— 子智能体模型路由

把用户对“子智能体用什么模型”的要求解析成 ZCode 的子智能体定义文件（frontmatter 里的 model 与 thoughtLevel），再用 Agent 工具启动子智能体执行任务。

## 从自然语言里提取参数

| 用户说法 | 参数 |
|---|---|
| “用 OpenKodo”“换个供应商” | `provider=`（显示名） |
| “先试 A 再试 B”“按这个顺序” | `provider_order=A,B` |
| “叫 deepseek 的模型”“v4.1-flash” | `model=`（默认 `rule=contains` 模糊匹配） |
| “精确叫 X 的那个” | `model=X`，加 `rule=exact` |
| “思考开 max / 用低档 / 关思考” | `thought=max / low / disabled` |
| “不注入 AGENTS.md / 别带 AGENTS.md”“要带 AGENTS.md” | `agents_md=off / on` |
| 要子智能体做的事 | 任务文本 |

供应商只认显示名（OpenKodo、XiaomiMiMo 这种），不认 provider id；匹配都不区分大小写。

## 怎么执行

按本插件 `commands/subagent.md` 的步骤执行，先定位并读取它（命令怎么开头、Windows 的两种情况都写在里面）：`ls -d ~/.zcode/cli/plugins/cache/*/subagent/*/commands/subagent.md | tail -n 1`；命令在 cmd 里执行时（没装 Git 的 Windows）改用 `dir /s /b "%USERPROFILE%\.zcode\cli\plugins\cache\*subagent.md"`。核心规则：

1. 解析脚本（resolve.mjs，经插件自带的启动器调用，没装 node 也能跑）负责匹配、顺序尝试、思考等级适配、命名与复用，不要在对话里手算。
2. 思考等级按强弱序自动适配：要 max 而模型最高只到 high 就用 high；要 disabled 而模型不支持关闭就用它最弱的一档，并在报告里注明适配。
3. 匹配到多个时看配置，默认按顺序用、不停下来问：多家供应商都有时按供应商顺序取第一家；同一家里有好几个时，名字和用户写的一模一样的优先，否则用排在最前的，并在报告里写明用了哪个。配置成“停下来”时，只要匹配到不止一个就把全部匹配（带供应商名称）列出来让用户挑，用户选好后按命令说明重跑。
4. 三种情况停下报告，不自作主张：按顺序都没找到（报错并给出相近的模型）、供应商名完全认不出（列出现有名称请用户重说）、模型没有可配的思考等级。
5. 以解析输出的 `fileAction` 为准：`reuse` 是已有定义，直接启动；`create` 和 `rename` 是本回合才新建或改名的，下一回合才可见，请用户再发一条消息触发启动。
6. 一次只起一个子智能体。

配置默认值（供应商顺序、匹配方式、思考等级、系统提示词、匹配到多个时怎么办）用 /subagent-setup。

列出当前能用的供应商、模型和思考等级（按实际查找的先后）用 /subagent-list。

清理已经无法使用的子智能体定义（模型下架或改名、供应商停用、思考等级不受支持）用 /subagent-cleanup。

用户问这个插件怎么用、参数怎么写、有哪些命令时用 /subagent-help。
