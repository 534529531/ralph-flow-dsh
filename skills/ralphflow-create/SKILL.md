---
name: ralphflow-create
description: 创建或修改 RalphFlow 工作流资产：用户想把流程做成工作流、设计多步骤流程，或修改现有工作流资产时使用。
---

# RalphFlow 创建

只有一条创建路径：问清目标与验收条件 → 读工作流写作指南 → 写出工作流资产 → 用 doctor 校验 → 把路径与用法交给用户。

1. 问清目标、验收条件、触发条件、输入、产出和结束条件；只问会改变步骤或验收的决定。
2. 读 `workflow-authoring.md`，按它的字段与写法起草；写步骤的 DO/CHECK 前读 `matt/writing-for-agents.md`。
3. 把资产写到项目根的 `.dsh/ralph-flow/workflows/<slug>/workflow.yaml`（项目根 = 从当前目录向上最近的含 `.git` 的祖先目录；没有就用当前目录）。资产目录里可以放 DO/CHECK 引用的契约、模板等资源，这些资源的相对路径按该目录解析；要写出的交付物按 `output` 与产出目录的落点。
4. 用 `ralphflow_doctor` 校验，修到全部通过。
5. 把路径和用法交给用户；生成的工作流资产只在用户明确要求时启动。

完成条件：doctor 通过，文件存在，没有启动实例。
