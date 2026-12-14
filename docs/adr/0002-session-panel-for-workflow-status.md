---
status: accepted
---

# 工作流状态入口迁入宿主 Session Panel（替代自建顶栏状态胶囊）

适配 `dsh 0.3` 时，彻底移除自建的顶栏 `conversation.session.header.actions` 状态胶囊与 `DocumentPortal` 浮层，改由宿主原生 `dsh-client-ui-session-panel`（`ctx.sessionPanelActivities`）以**工作流活动**条目承载当前实例的实时状态与详情；暂停与审查门的输入区提示仍保留在 `conversation.input.dock`。这样既与宿主 `0.3` 统一的活动面板体验对齐、消除自建门户与裁切定位的维护负担，又能在行内展开只读实时详情的同时，通过行尾入口直接打开右侧栏查看器。

## Considered Options

- **继续停留在 `conversation.session.header.actions` 自建胶囊与浮层**：可保留面板收起时的终态顶栏文字，但与 `dsh 0.3` 新增的顶栏 Session Island 并列造成双入口，且持续背负自建 `DocumentPortal`、几何定位与外部点击关闭的维护成本。
- **保留顶栏胶囊同时接入 Session Panel（双入口）**：两处展示同一实例状态，制造视觉噪音和双倍状态同步面。
- **活动行点击直接跳转查看器（`action: "goto"`），取消行内展开详情**：交互更轻，但会丢失面板内就地查看实时验证投票、最近轨迹与可复制报告路径的能力。
- **彻底迁入 `sessionPanelActivities`（行内展开只读详情 + 行尾跳查看器，不接 `onStop`）（采纳）**：统一归口宿主活动面板，删掉自建顶栏胶囊与门户代码，维持展示面只读边界。

## Consequences

- **收起态终态不在顶栏常驻**：宿主 Session Island 按约定只投影活跃状态（`running` / `attention`）；面板收起时，已完成/已取消/失败的实例终态留在面板已结束区与 Chat 终态播报中，不再常驻顶栏。
- **刻意不接入 `onStop`**：尽管 `sessionPanelActivities` 支持活跃行停止按钮，本插件明确不传入 `onStop`，延续 `GLOSSARY.md` 对展示面不承载控制动作的约定（启动、暂停、取消、放行仍走对话与斜杠命令）。
- **输入区提示继续独立保留**：Session Panel 不替代 `conversation.input.dock`，暂停或等待审查门放行的操作提示继续由输入区 dock 承载。
- **不接入 `dsh-client-ui-session-status` 会话列表角标**：`dsh 0.3.0-rc.1` 的工作区会话列表仅硬编码渲染 3 种内置 `pendingInteraction`（`approval` / `plan-review` / `question`），且挂任意 `pendingInteraction` 会禁用 `Escape` 停止快捷键，因此不伪造或扩展该角标。
- **原门户与定位测试退役**：围绕旧顶栏胶囊与 `DocumentPortal` 的几何/门户/关闭测试随实现一并退役，替换为面向 Session Panel 契约与查看器跳转的测试。
