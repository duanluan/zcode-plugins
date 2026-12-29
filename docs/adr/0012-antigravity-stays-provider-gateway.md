# `antigravity` 保持跨平台供应商网关定位，不改用 `geminidock`

- 状态：已采纳（2026-12-29）
- 影响范围：`ui-plugins/antigravity`

`antigravity` 插件保持为面向 Windows / macOS / Linux 全平台的本地**供应商网关（provider gateway）**，向 ZCode 暴露 `google-generative-ai` 自定义供应商以供主会话直接使用，不替换为或内嵌 `hejingzhouai/geminidock`。

## Considered Options

- **整体改用 `geminidock`**：`geminidock` 通过 macOS 辅助功能 API（Swift `AXUIElement`）操控 `/Applications/Gemini.app` 任务模式，属于仅支持 Apple Silicon（`arm64`）与 macOS 15+ 的**桌面子代理桥**，无法运行在 Linux、Windows 或 Intel Mac 上；同时它只能经 MCP 派发离线任务书（通过 `result.md` 回收结果），不能充当 ZCode 主会话的流式对话模型供应商，也不支持调节思考档位（effort）。
- **插件内双轨并存（网关 + macOS 专属 `geminidock`）**：把“模型供应商协议适配”和“桌面 App UI 自动化派活”揉进同一插件会模糊职责边界，且引入平台分支与 TCC 权限排错负担。若后续需要零反代桌面子代理桥，应另立独立插件承接。

## Consequences

- `antigravity` 继续保持零第三方依赖与 Windows / macOS / Linux 全平台可用，并保留 ZCode 原生工具链与思考档位控制能力。
- 本插件仍属于非官方网关接入，不能靠更换为 `geminidock` 消除协议风控；风控治理转由克制化流量策略（主备顺序回退、分层冷却熔断、支持自备 OAuth 与版本参数覆盖、明确风险边界）承担。
