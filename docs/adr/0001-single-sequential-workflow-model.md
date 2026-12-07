---
status: accepted
---

# 移除 Graph DAG 模型，收敛为单一串行/嵌套工作流模型

在 v3.0 中彻底移除 Graph（DAG 并行工作流引擎、节点产物、worktree 集成、专用工具与命令以及 Flow/Graph 双类路由），RalphFlow 回归单一的顺序状态机工作流模型。再复杂的工程流程在宏观上都可以拆成串行步骤或子工作流嵌套，局部的条件分支与并发需求直接交给步骤内的自然语言提示词与宿主能力即可；在插件里硬编码第二套 DAG 调度器既几乎无人使用，又迫使人类与 AI 长期维护两套引擎、两套契约与两套 UI，持续制造复杂度与漂移。

## Considered Options

- **保留 Flow + Graph 双轨并维持兼容**：继续承担两套引擎、门面路由、worktree 隔离与 DAG 查看器的维护成本，不符合保持简练的目标。
- **把 Graph 标记为 deprecated 但保留运行时**：代码和契约的双轨负担仍在，无法根除两套逻辑的维护成本。
- **彻底移除 Graph，并作为 v3.0.0 破坏性收敛（采纳）**：拆掉门面与第二引擎，统一领域语言，仅在读盘时安全跳过旧的 `kind: "graph"` 残留状态防止崩溃。

## Consequences

- `GLOSSARY.md`、公开契约、命令面、工具面和右侧栏查看器都收敛为单一工作流模型，不再区分 Flow 与 Graph。
- 内置资产仅保留 `loop` 与 `spec`；`graphs/codewiki` 与 `workflows/create-graph` 移除，`ralphflow-create` 仅服务普通工作流编写。
- 未来不应在 RalphFlow 内重新引入 DAG 编排器；若确需编排层次，应优先使用已有子工作流嵌套（`workflow:`）或在步骤提示词内利用宿主子代理并发。
