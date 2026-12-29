# 模型目录采用内置元数据表加未知上游模型动态透传的混合架构

- 状态：已采纳（2026-12-29）
- 影响范围：`ui-plugins/antigravity/lib/catalog.mjs`、`antigravity-client.mjs`、`gateway.mjs`、`provider-sync.mjs`

`antigravity` 插件采用**混合目录（hybrid catalog）**：内置表保存已知模型（含 `gemini-helium`、Gemini 4、Claude 5.5 等）的精确上下文窗口、输出上限、思考档位与运行时映射；对上游 `v1internal:fetchAvailableModels` 返回但不在内置表内的非内部、未禁用模型，不再静默丢弃，而是保留原上游 `runtimeId` 并按上游字段推导保守默认规则，默认停用展示在模型列表中，允许用户手动启用、同步到 ZCode 并直接透传调用。

## Considered Options

- **纯静态白名单（旧方案）**：每次 Google 上线新模型（如 `2026-12-18` 上线的 `gemini-helium` 仅晚于插件初版两天）都会被静默过滤，且网关和 CLI 一律拒认，必须改代码发版才能用。
- **完全抛弃内置表、100% 由上游动态生成**：上游 `fetchAvailableModels` 不稳定提供 ZCode `provider_config.json` 所需的精确 `contextWindow`、`maxTokens`、`supportsPdf` 与细粒度思考档位（如 `xhigh`），纯动态推导会让主力已知模型能力降级。

## Consequences

- 已知模型保持精确的能力规则与思考档位映射；上游新发模型无需等待插件发版即可通过 `/agy-models` 发现、启用、同步并调用。
- 未知上游模型默认停用，避免上游突然放出实验或临时模型直接污染 ZCode 模型选择器。
- 网关 `getModel()` 与 `/agy-models`、`/agy-sync` 需共同消费“内置表 + 当前激活账号缓存的动态发现表”的合并视图，并在已知模型与动态模型冲突时以内置表为准。
