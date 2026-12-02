# RalphFlow dsh

## 模型文本

写或改 Flow/Graph 工作流的 `do`、`check`，或模型可见的工具描述、错误、提示、通知，或 `skills/ralphflow-create/*.md`、本文件之前，先读 [`skills/ralphflow-create/matt/writing-for-agents.md`](skills/ralphflow-create/matt/writing-for-agents.md)。它是唯一权威副本。

交付前按该参考的上下文指针、步骤完成条件、信息层级、引导词、正表述、单一事实来源逐条核对。

新增或修改资产时，入口只留一步一句话，做法进资产资源。

## Agent skills

### Issue tracker

Issue 落在 GitHub Issues（`534529531/ralph-flow-dsh`），用 `gh` CLI 读写。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个 triage 角色各用同名 GitHub 标签。见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文：根目录 `GLOSSARY.md` + `docs/adr/`。见 `docs/agents/domain.md`。
