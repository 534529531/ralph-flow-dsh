# RalphFlow dsh

## 模型文本

写或改工作流资产的 `do`、`check`，或模型可见的工具描述、错误、提示、通知，或 `skills/ralphflow-create/*.md`、本文件之前，先读 [`skills/ralphflow-create/matt/writing-for-agents.md`](skills/ralphflow-create/matt/writing-for-agents.md)。它是唯一权威副本。

交付前按该参考的上下文指针、步骤完成条件、信息层级、引导词、正表述、单一事实来源逐条核对。

新增或修改资产时，入口只留一步一句话，做法进资产资源。

## 发布版本号

发布 RalphFlow 时，按本次变更中最高的适用级别选择 `bump`。在 `package.json` 的 `engines.dsh` 中声明宿主兼容范围。

- `patch`（补丁版本）用于修复缺陷，包括已支持的 dsh 版本上的兼容性问题。
- `minor`（次版本）用于新增功能或适配新版 dsh。即使适配时停止支持旧版 dsh，也保持主版本不变。
- `major`（主版本）仅用于 RalphFlow 自身的工作流格式或核心机制发生不兼容变更。

## Agent skills

### Issue tracker

Issue 落在 GitHub Issues（`534529531/ralph-flow-dsh`），用 `gh` CLI 读写。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个 triage 角色各用同名 GitHub 标签。见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文：根目录 `GLOSSARY.md` + `docs/adr/`。见 `docs/agents/domain.md`。
