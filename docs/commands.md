# 快捷入口参考

启动类入口（`/ralphflow-start`、`/ralphflow-<工作流>`）是**技能**；其余是**命令**。人敲的形态不变，但机制不同：技能落成一条**普通用户消息** + 宿主注入技能正文（所以新会话第一句敲它们**会有标题**）；命令落成 `command/run`（`dsh-session-title` 只认 `source.kind === "user"` 的 `user/message`，命令永远拿不到标题）。逐条归类见 [`v2/skills-vs-commands.md`](v2/skills-vs-commands.md)。

## 命令

| 命令 | 参数 | 功能 |
|------|------|------|
| `/ralphflow-continue` | `[实例ID]` | 放行审查门 · 恢复暂停 · 接管实例 |
| `/ralphflow-status` | `[实例ID]` | 查看本会话的实例、指定实例详情，或全部活跃实例概览 |
| `/ralphflow-list` | — | 列出可用工作流 + 活跃实例（只答"现在有什么在跑"） |
| `/ralphflow-cancel` | `[实例ID] [原因]` | 取消实例（先归档报告，再销毁实例目录） |
| `/ralphflow-reset` | — | 重做当前步（换干净上下文 + 重投 DO，失败计数保留） |
| `/ralphflow-rewind` | `<步骤> <原因>` | 回退到更早步骤并换方向；运行中回退会先中止当前回合，在回合边界换上下文后重投目标步 DO |
| `/ralphflow-doctor` | `[工作流名或工作区路径]` | 诊断全部，或只诊断一个工作流资产 |

**命令语义 = 触发词。** `/ralphflow-*` **一律**由模型自然语言回复（含用法错误），**零程序化卡片返回**——参数不全时由模型说明用法并追问，与 opencode / claude 版一致。

**机械命令是例外**：`/ralphflow-reset`、`/ralphflow-rewind` 的机械动作由命令处理器**直接驱动引擎**完成（不要求模型记得去调），结果仍交回模型自然语言回复；**都不注册同名工具**——不给模型可调用的修复入口。

**暂停没有命令**：点发送键旁的方块停止当前回合即可（`paused(user_stop)`）；恢复用 `/ralphflow-continue`，结束用 `/ralphflow-cancel`。

## 启动技能（自动注册）

### `/ralphflow-start`（通用入口，两面可见）

```
/ralphflow-start loop "实现用户认证"
```

- **人敲**：`/ralphflow-start <工作流> <任务描述>` → 普通用户消息 → 宿主注入技能正文（调 `ralphflow_start`，参数从那条消息里取）。
- **模型自然触发**：技能的**描述**就是触发词（原文见 [`v2/skills-vs-commands.md`](v2/skills-vs-commands.md) 表 B）——用户点名 ralphflow、或要求「做完由独立验证者验收才算完成」时，模型据此加载同一条正文。触发词只写在那一条描述里（工具描述与系统提示词都不复述）。

### `/ralphflow-<工作流>`（每个可启动工作流一个，只给人看）

```
/ralphflow-loop "用 JWT 和 refresh token 实现用户认证模块"
/ralphflow-spec "添加 OAuth2 用户认证功能"
/ralphflow-<你的自定义工作流> "任务描述"
```

机制说明：

- **自动注册**：引擎创建时、以及新会话创建时，枚举**工作区 → 全局 → 内置**三层的**工作流资产**各注册一个技能（如 `/ralphflow-loop`、`/ralphflow-spec`）。
- **只给人看**：`modelInvocable: false` —— 模型目录里 ralphflow 相关的条目只有 `ralphflow-start` 一条（同义描述重复 = 一个触发分支写两遍）。
- **同名先到先得**：与已登记的技能撞名时跳过（不影响 `/ralphflow-start <工作流> <任务>` 启动它）。
- **名字必须是小写 kebab**：技能名必须匹配 `[a-z0-9]+(-[a-z0-9]+)*`。工作流名里带大写/下划线/空格时**注册不了快捷技能**——这时会**如实告诉你原因与改法**（投一条可见播报：改成小写 kebab 名，如目录 `my-flow/workflow.yaml`），**不静默跳过**；在那之前它仍可用 `/ralphflow-start <工作流> <任务>` 启动。
- **无效定义不注册**：启动必然失败的工作流不会出现，用 `/ralphflow-doctor` 查看原因。

## 使用示例

```
# 最快：直接用工作流快捷技能
/ralphflow-loop "实现用户认证"

# 通用入口（工作流名不合技能名语法时也走它）
/ralphflow-start loop "实现用户认证"

# 查看状态（本会话；无活跃实例时给全部活跃实例概览）
/ralphflow-status

# 暂停后恢复、批准审查门，或接管指定实例（支持唯一前缀）
/ralphflow-continue
/ralphflow-continue loop-mudrr90d

# 上下文脏了只想重做当前步
/ralphflow-reset

# 后期才发现早期步骤方向错了：回退并说明新方向
/ralphflow-rewind propose "第二步技术文档里 API 假设错了，得重设计"

# 取消并归档报告
/ralphflow-cancel

# 诊断每个工作流定义与实例
/ralphflow-doctor
```

---

## 工具（由模型调用）

斜杠命令驱动这些下划线命名的工具；模型也可以直接调用它们（命令是触发词，工具才是动作）。

| 工具 | 参数 | 功能 |
|------|------|------|
| `ralphflow_start` | `workflow`（必填）、`task`（必填） | 创建实例并返回第一步 DO |
| `ralphflow_submit` | `summary`（可选）、`unfinished`（必填） | DO 交卷（只处理当前属主会话）。`unfinished` 为空 = 没有剩余事项，依次执行已配置的程序验证和独立验证；非空 = 报进度（记 `submit_incomplete` 后不启动验证） |
| `ralphflow_continue` | `instance`（可选，可前缀） | 放行审查门 / 恢复暂停 / 接管；必要时重新委派验证 |
| `ralphflow_status` | `instance`（可选） | 单实例详情或活跃实例概览 |
| `ralphflow_list` | — | 可用工作流 + 活跃实例 |
| `ralphflow_cancel` | `instance`（可选）、`reason`（可选） | 取消实例并归档报告 |
| `ralphflow_doctor` | `workflow`（可选，名字或工作区路径） | 只读诊断报告 |

> `ralphflow_submit` 的 `summary` **只用于审查门改稿重交去重**（内容与上次完全相同则不重复验证）。它**不流向验证者**——验证者只判"结果是否满足检查依据"，不判"执行者自称做了什么"。
>
> `unfinished` 是**机械闸门**：模型自述的未完成项非空时，引擎不委派验证者、不消耗返工预算，只把清单还回去让它继续。这条信息也**不流向验证者**（自述不参与独立判定）。

---

## 实例模型

- 每次 `ralphflow_start` 在工作区 `.dsh/ralph-flow/instances/<实例ID>/` 下创建一个实例。
- 一个会话最多驱动一个实例；同一工作区的多个会话各驱动各的，互不干扰。
- 实例完成或取消时先归档报告，再销毁实例目录；报告与产出永久保留。
- 属主是实例状态里的 `owner_session` 字段。**接管的两条口径**：
  - `/ralphflow-continue` **只在无属主**（`owner_session` 为空）时自动接管——恰好一个无属主实例就直接接管；有属主（或不止一个无属主、无法判定）→ 列出候选（含属主会话）并要求 `/ralphflow-continue <实例ID>` **显式指定**（显式点名仍可接管有属主的实例）。
  - `/ralphflow-status` 无参且本会话没有活跃实例时，给**全部活跃实例的概览**（每行带属主会话，本会话的标出来），而不是随便挑最后一个实例讲成自己的；实例详情也显示属主会话。
- 崩溃恢复不会隐式推进：属主心跳过期 → 标中断（`host_restarted`）、清掉在飞委派，等 `/ralphflow-continue`；心跳还新鲜 → 等一个刷新窗口复查（区分另一个活着的 host 与快速重启），绝不误伤（见[工作原理 → 崩溃恢复与属主心跳](how-it-works.md#崩溃恢复与属主心跳)）。

---

## 日志与复盘

每个活跃实例在 `instances/<实例ID>/execution.log` 追加**一行一个 JSON 对象**的 JSONL 日志：

```jsonl
{"ts":"2026-10-04T10:30:01.000Z","level":"info","event":"step_start","instId":"loop-mudrr90d-xd5d","step":"loop"}
{"ts":"2026-10-04T10:31:12.000Z","level":"info","event":"do_submitted","instId":"loop-mudrr90d-xd5d","step":"loop"}
{"ts":"2026-10-04T10:33:40.000Z","level":"info","event":"verdict_passed","instId":"loop-mudrr90d-xd5d","step":"loop"}
```

**报告给人看，日志给机器（`grep` / `jq`）看。** 日志完整记录生命周期事件，以及**验证者提示词原文与判定原文（不截断）**——想知道"验证者到底看到了什么、凭什么这么判"，读它。

结束/取消时，日志随报告归档到 `reports/<实例ID>-execution.log`，报告里因此多一行 `- 执行日志：…` 指路。

- 单文件上限 **10 MB**、保留 **3** 份轮转（`.log.1` … `.log.3`）。
- 阈值可用环境变量 `RALPHFLOW_LOG_MAX_BYTES` 注入小值（便于测试轮转）。
- 写日志失败（目录只读、磁盘满）**只记一条 warning**，绝不影响工作流推进。

### 事件一览

| 事件 | 说明 |
|------|------|
| `start` / `complete` / `cancelled` / `destroy` | 实例生命周期 |
| `step_start` | 进入某步骤的 DO 阶段 |
| `do_submitted` | 主会话调用 `ralphflow_submit` 交卷 |
| `program_passed` / `program_failed` / `program_infra` | 程序验证通过、未通过或执行故障 |
| `verify_start` | 引擎委派独立验证者 |
| `verdict_passed` / `verdict_failed` / `verdict_infra` | 单验证者判定落地 |
| `voter_verdict` | 投票的一票判定落地 |
| `voting_infra_retry` | 基础设施故障后自动重试（只重跑故障票） |
| `advance` / `gate_opened` / `gate_released` / `gate_reopened` | 推进与审查门 |
| `check_skipped` | 本步无检查依据，跳过对抗性验证（**绝不写成检查通过**） |
| `rework_rewind` | 判定失败，按 `on_fail` 返工 |
| `pause` / `resume` | 暂停（`user_stop` / `max_failures` / `check_infra` / `no_submit`）与恢复 |
| `submit_reminder` / `submit_activity` / `reminder_exhausted` | 回合收尾提醒（空回合 / 有动作）与连续空回合达上限后的暂停 |
| `manual_reset` / `manual_reset_dropped` | 手动重置生效 / 未生效（绝不静默作废） |
| `rewind` | 用户回退到更早的步骤（含 `from → to：reason`）；运行中回退先中止当前回合，再在回合边界换上下文并重投目标步 DO |
| `rewind_dropped` | 回退的换上下文 / 目标步 DO 未落地（实例已结束、暂停或已推进；绝不静默） |
| `reset_surface` / `reset_surface_skipped` / `reset_skipped_first_step` | 上下文重置落地 / 放弃 / 首步结构上无法重置 |
| `adopted` / `interrupted` / `orphan_delegation_recovered` | 接管实例 / 属主心跳失联标中断 / 验证失败后按孤儿兜底重派 |
| `verifier_prompt` / `verifier_result` | 验证者提示词与判定的原文快照 |
| `verifier_progress` | 验证子会话的真实推进边界（`step_start` / `tool_call` / `tool_result` / `step_end`）；只记精简元数据，见下 |

> 另有诊断级事件（`state_write_failed`、`report_archive_failed`、`instance_dir_not_removed`、`deliver_failed`、`reset_surface_failed` 等）只写插件日志端口，用于排查，不改变推进判定。完整清单见[设计文档](v2/design.md)。

### verifier_progress（验证期进展）

独立验证者运行期间，验证子会话每跨过一个**真实推进边界**，执行日志就追加一条 `verifier_progress`：

```jsonl
{"ts":"2026-12-06T01:23:45.000Z","level":"info","event":"verifier_progress","instId":"loop-mudrr90d-xd5d","step":"loop","checkIndex":0,"childId":"child-ab12","kind":"tool_call","turn":3,"stepNumber":12,"tool":"bash"}
{"ts":"2026-12-06T01:23:46.000Z","level":"info","event":"verifier_progress","instId":"loop-mudrr90d-xd5d","step":"loop","checkIndex":0,"childId":"child-ab12","kind":"tool_result","turn":3,"stepNumber":12,"isError":false}
```

它服务两类读者：无头宿主拿它当验证期的**真实活性信号**——事件由验证子会话的 `session/event` 驱动，不是定时器心跳，验证者真卡死时不会产生假活；排障人员拿它定位验证耗时停在哪个步骤或工具。

| 字段 | 出现条件 | 说明 |
|------|----------|------|
| `step` | 始终 | 步骤标识 |
| `checkIndex` | 始终 | 本步骤内的检查序号（多验证者投票时即票号） |
| `childId` | 始终 | 验证子会话标识，用于把进展归属到唯一一次验证 |
| `kind` | 始终 | `step_start` / `tool_call` / `tool_result` / `step_end` |
| `turn` | 事件带数字时 | 验证子会话的回合序号 |
| `stepNumber` | 事件带数字时 | 验证子会话内的步骤序号 |
| `tool` | 仅 `tool_call` | 工具名 |
| `isError` | 仅 `tool_result` | 工具结果的布尔错误位 |
| `node` / `attempt` | **已移除** | v3.0 移除 Graph 后不再出现；现行事件只有工作流步骤轨迹 |

**只记录精简元数据**：不落盘工具输出与推理正文，也不记录工具入参全文、思考正文或提示词文本；`tool_result` 只留 `isError` 布尔位。白名单外的事件（如 `assistant/attempt`）一律不写，避免验证输出把日志瞬间撑到轮转。写入沿用既有执行日志不变量：写失败只告警、不改变判定，`state.json` 不因它新增字段；轮转后继续写入新文件，归档时与保留份一起拼回完整轨迹（见[工作原理 → 日志](how-it-works.md#日志)）。

### 查看日志

```bash
# 某个实例的日志（替换 <实例ID>）
cat .dsh/ralph-flow/instances/<实例ID>/execution.log

# 只看判定事件
grep '"event":"verdict' .dsh/ralph-flow/instances/<实例ID>/execution.log

# 归档日志（实例已结束）
cat .dsh/ralph-flow/reports/<实例ID>-execution.log

# 最近 10 条
tail -10 .dsh/ralph-flow/instances/<实例ID>/execution.log
```

---

## 最终报告

工作流完成或取消时，报告归档到**项目根**的 `.dsh/ralph-flow/reports/<实例ID>.md`（**永久保留**，历史的唯一入口）。

报告头部字段：

```
# ralphflow 报告 · <工作流名>
- 实例：<实例ID>
- 状态：**完成** | **取消**
- 任务：<任务原文>
- 开始 / 结束 / 总耗时
- 失败轮数
- 产出目录：.dsh/ralph-flow/artifacts/<产出目录名>/
- 执行日志：.dsh/ralph-flow/reports/<实例ID>-execution.log   ← 有日志时才出现
```

正文三节：`## 步骤耗时与重试`（每步耗时与重试次数，从轨迹现算）、`## 轨迹`（生命周期事件）、`## 判定`（验证者判定的理由）。

**归档是永久的，实例是临时的。** 完成/取消时：报告归档 → 从实例列表除名 → 销毁实例目录。报告归档失败时**不销毁**实例目录（宁可留一个可见残留，也不静默丢掉轨迹），`/ralphflow-doctor` 会报出来。

### 结构化终态 JSON（无头宿主读取）

工作流进入终态（完成 / 取消）或暂停态时，`reports/<实例ID>.json` 同时落一份机器可读记录（每个实例一份，与 Markdown 报告同目录）。无头宿主据此裁定真实终态，不必解析中文报告：

```json
{
  "schemaVersion": 1,
  "instanceId": "loop-...-ab12",
  "workflow": "loop",
  "status": "done",
  "pauseReason": null,
  "reportPath": "/run/ralph-afk/ralph-flow/reports/loop-...-ab12.md",
  "updatedAt": "2026-12-02T07:17:35.810Z"
}
```

| 字段 | 含义 |
|---|---|
| `schemaVersion` | 契约版本，当前 `1` |
| `instanceId` / `workflow` | 实例 ID 与工作流名 |
| `status` | `done`（完成）/ `cancelled`（取消）/ `paused`（暂停） |
| `pauseReason` | 仅 `paused` 有值，与引擎真实暂停原因一致（`max_failures` / `check_infra` / `no_submit` / `user_stop` / `host_restarted` …）；其余为 `null` |
| `reportPath` | 已归档 Markdown 报告的绝对路径；尚未归档的暂停态为 `null` |
| `updatedAt` | 这份记录最后一次写入的 ISO 时间戳 |

- **只写终态与暂停态**：运行中不产生该文件；恢复运行后旧的 `paused` 记录被移除；暂停后再次完成/取消时，同一文件更新为最新状态。
- **报告归档失败仍写真实终态**：`status` 与引擎一致，`reportPath` 为 `null`（报告确实没归档），绝不让上一份 `paused` 记录冒充当前状态；实例目录按既有不变量保留供人工抢救。
- **原子写**：同目录临时文件 + rename，读者看不到半写文件。
- **落点跟随运行态**：默认 `<项目根>/.dsh/ralph-flow/reports/`；设置 `RALPH_FLOW_STATE_DIR` 时只写该外部目录。

---

## 目录结构

运行时数据落在**项目根**（与 dsh 原生 Skill 同一条规则：从会话的当前目录向上最近的含 `.git` 的祖先目录；没有 `.git` 就用该目录本身）：

```
<项目根>/.dsh/ralph-flow/
├── workflows/<名字>/workflow.yaml  # 工作流资产（内置 loop/spec 不在此）
├── instances/                      # 活跃实例
│   └── <实例ID>/
│       ├── state.json              # 状态（勿手改）
│       └── execution.log           # JSONL 执行日志
├── reports/                        # 完成/取消后归档（永久）
│   ├── <实例ID>.md
│   ├── <实例ID>.json               # 结构化终态记录（暂停时也写）
│   └── <实例ID>-execution.log
└── artifacts/                      # 每实例隔离的产出（永久；只有空目录随实例销毁）
    └── <产出目录名>/
```

用户级工作流目录（`$DSH_HOME` 支持 `~`，空值视为未设置，缺省 `~/.dsh`）：

```
$DSH_HOME/ralph-flow/workflows/     # 所有项目可用（<名字>/workflow.yaml）
```

**实例状态字段**（`state.json`，由插件管理，勿手改）：`active`、`workflow_name`、`current_step`、`user_task`、`fail_counts`（每步一份）、`paused`、`pause_reason`、`do_submitted`、`owner_session`、`last_submit_summary`、`artifacts_dir_name`、`delegations`、`verdicts`、`history`、`started_at`、`updated_at`。

**一个项目根一个引擎**：引擎的根就是项目根，所以列表、历史、`doctor`、自定义工作流查找全都落在同一个地方；同一仓库的任意子目录会话共享这套状态。不同项目根之间互相独立、互不可见，**没有全局索引**。

**运行态外部化**（`RALPH_FLOW_STATE_DIR=<目录>` 或插件配置 `stateDir`）：`instances/`、`reports/`、`artifacts/` 整体搬到该目录，项目根下不建 `.dsh/ralph-flow/`；报告里的产出目录与执行日志记为绝对路径。未设置时完全沿用上面的项目根布局。

---

## 环境变量

| 变量 | 作用 | 缺省 |
|------|------|------|
| `DSH_HOME` | 用户级目录的根（`$DSH_HOME/ralph-flow/workflows/`，与原生 Skill 同一套解析） | `~/.dsh` |
| `RALPH_FLOW_STATE_DIR` | 外部状态目录：`instances/`、`reports/`、`artifacts/` 落这个目录，项目根下不建 `.dsh/ralph-flow/`。插件配置 `stateDir` 优先；支持 `~`，相对路径按项目根解析 | 未设置（项目根布局） |
| `RALPH_FLOW_HEADLESS` | 无头模式：工作流发现与加载只认用户级与内置；带顶层 `manual_step` 的工作流加载期拒绝。插件配置 `ignoreWorkspaceWorkflows: true` 与之等效；空值 / `0` / `false` / `no` / `off` = 关闭 | 未设置 |
| `RALPHFLOW_LOG_MAX_BYTES` | 执行日志单文件轮转阈值（正整数） | 10 MB |
