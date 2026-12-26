/**
 * Ralph Flow for dsh v2 — 引擎（原生 Service，无移植状态机）
 *
 * 中心定理见 docs/v2/design.md §0：
 *   T1 裁判权在独立会话 —— 判定只由 verify.port 返回（独立子代理），主会话无写入路径。
 *   T2 推进权在机械程序 —— 本文件是唯一决策点，continue 一律 fail-closed 读 verdicts。
 *
 * 状态模型：无相位（ADR-0004）。所有"阶段"都由原始事实派生：
 *   交卷了吗（do_submitted）/ 判定落地了吗（verdicts）/ 有在飞委派吗（delegations）/ 暂停了吗（paused）
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { runProgram, type ProgramResult } from "./program.js";
import { normalizeUnfinished } from "./unfinished.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  RALPH_FLOW_DIR,
  assetSearchDirs,
  displayPath,
  headlessModeEnabled,
  resolveRalphFlowLayout,
  userRalphFlowDir,
  type RuntimeOptions,
} from "./paths.js";
import {
  FLOW_ENTRY_FILE,
  assetCandidates,
  assetEntryAt,
  assetReferenceSection,
  assetRootOf,
  discoverAssetsIn,
  placementSection,
} from "./asset-path.js";
import { pauseLabel, type PauseReason } from "./pause.js";
import {
  type ArchiveStatus,
  TERMINAL_RECORD_SCHEMA_VERSION,
  type TerminalRecord,
  type TerminalRecordStatus,
  removeTerminalRecord,
  writeTerminalRecord,
} from "./terminal.js";
import { OWNER_HEARTBEAT_REFRESH_MS, ownerAlive, ownerRecheckMs, runtimeId, stampOwner } from "./owner.js";
import type { ViewerAsset, WorkflowStatus } from "./status-contract.js";
import type { WorkflowUiRef } from "./message-source.js";
import {
  MAX_VOTERS,
  decideVotingOutcome,
  formatVotingFailureReason,
  formatVotingInfraReason,
  formatVotingPassReason,
  voterProgressLine,
  voterStatusLabel,
  type VoterVerdict,
  type VoterDisplayStatus,
} from "./voting.js";
// 纯函数层（聚合优先级与三份文案）的唯一实现在 voting.ts；这里只把常量与展示标签转出去，
// 让 `lib/engine.js` 仍是「引擎 + 方言」的单一入口（verify.ts / 测试都从它取类型）。
export { MAX_VOTERS };
export { formatVotingFailureReason, formatVotingPassReason, formatVotingInfraReason, voterProgressLine, voterStatusLabel };

/**
 * 项目内的运行时根目录名。定义在 `paths.ts`（运行态布局的唯一解析点），这里只转出，
 * 让 `lib/engine.js` 仍是路径常量与引擎的既有入口。
 */
export { RALPH_FLOW_DIR };
/** 每实例产出目录的目录名（§1.7，与 opencode 同名） */
const ARTIFACTS_DIRNAME = "artifacts";

/**
 * 执行日志（JSONL）轮转参数 —— 照 opencode：单文件上限 **10 MB**、保留 **3** 份
 * （`execution.log.1` / `.2` / `.3`，最旧的删除）。见 docs/v2/execution-log-brief.md §3.3。
 *
 * 上限可注入（`EnginePorts.logMaxBytes` 或环境变量 `RALPHFLOW_LOG_MAX_BYTES`）：
 * 轮转只有把阈值压到 1 KB 才可能在测试里跑出来，硬编码常量等于这条验收不可测。
 */
export const MAX_LOG_SIZE_BYTES = 10 * 1024 * 1024;
export const MAX_LOG_ROTATIONS = 3;

// ─── 方言类型（与 opencode/claude 版共享的 YAML 方言）────────────────────────

/**
 * 验证模型的引用形态（与 opencode/claude 完全一致）：
 * - 字符串 `"provider/model"`（如 `deepseek/deepseek-chat`）
 * - 对象 `{ providerID, modelID }`（两者都必须是非空字符串）
 * **裸模型名**（如 `"sonnet"`）无法解析到 provider → 回退到默认模型（doctor 告警）。
 */
export type ModelRef = string | { providerID?: string; modelID?: string };

/**
 * 归一化模型引用（照抄 opencode `resolveCheckModel` 的语义，保证三端同一份资产同解）：
 * - 对象：`providerID` 与 `modelID` 都是非空字符串才有效，否则 `undefined`（回退）
 * - 字符串：必须在第一个 `/` 处切开且 provider 非空；**裸名 → `undefined`**
 */
export function resolveCheckModel(model: ModelRef | undefined | null): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  if (typeof model === "object") {
    const pid = model.providerID;
    const mid = model.modelID;
    if (typeof pid === "string" && pid.trim() && typeof mid === "string" && mid.trim()) {
      return { providerID: pid.trim(), modelID: mid.trim() };
    }
    return undefined;
  }
  if (typeof model !== "string") return undefined;
  const idx = model.indexOf("/");
  if (idx > 0) {
    const pid = model.slice(0, idx).trim();
    const mid = model.slice(idx + 1).trim();
    if (pid && mid) return { providerID: pid, modelID: mid };
  }
  return undefined;
}

/** 保留原始形态（字符串或对象），供 `loadWorkflow` 解析；非法类型 → undefined */
function parseModelRef(v: unknown): ModelRef | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") return v as { providerID?: string; modelID?: string };
  return undefined;
}

/** 模型引用的人类可读描述（用于告警文案） */
function describeModelRef(v: ModelRef): string {
  if (typeof v === "string") return `字符串 "${v}"`;
  return `对象 {providerID: ${JSON.stringify(v.providerID)}, modelID: ${JSON.stringify(v.modelID)}}`;
}

/** YAML 值的人类可读类型（用于「必须是对象」这类告警，把写错的东西原样说清） */
function describeValueKind(v: unknown): string {
  if (Array.isArray(v)) return `列表 [${v.length} 项]`;
  if (v === null) return "空值 null";
  if (typeof v === "string") return `字符串 ${JSON.stringify(v)}`;
  if (typeof v === "boolean") return `布尔值 ${v}`;
  if (typeof v === "number") return `数字 ${v}`;
  return typeof v;
}

/**
 * `check_voting` 条目的加载期校验（照抄 opencode §3.4 的硬错误规则；措辞按本仓库风格）。
 *
 * 返回**硬错误**清单（调用方据此整份拒收定义）；可容忍的写法写进 `warnings` 并忽略：
 *   · 条目的 `model` 形态合法但解析不出 provider（裸模型名 / 对象缺字段）→ 告警 + 回退
 *     （与 `check_model` / `adversarial_check.model` **同一条口径**：本仓库对「想覆盖却配错」
 *     一律告警并回退，绝不静默，也不因为一个可回退的字段拒收整份工作流）；
 *   · 条目的 `timeout_ms` / `system_prompt` → 与 `adversarial_check` 下同名键同口径：
 *     本版本从公开契约中删除/未支持，告警并忽略（dsh 不设验证超时；验证者职责是内部定义）；
 *   · 其它未知键 → 通用告警并忽略。
 */
function validateVotingEntries(stepId: string, raw: unknown, warnings: string[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`步骤 \`${stepId}\` 的 \`check_voting\` 必须是 1-${MAX_VOTERS} 个验证者的数组（当前是${describeValueKind(raw)}）：至少要有 1 条检查依据。`);
    return problems;
  }
  if (raw.length > MAX_VOTERS) {
    problems.push(`步骤 \`${stepId}\` 的 \`check_voting\` 有 ${raw.length} 个验证者，超过上限 ${MAX_VOTERS}。`);
    return problems;
  }
  raw.forEach((e: any, i: number) => {
    const at = `\`check_voting[${i}]\``;
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      problems.push(`步骤 \`${stepId}\` 的 ${at} 不是映射（应为 {check, model?}）。`);
      return;
    }
    if (typeof e.check !== "string" || e.check.trim() === "") {
      problems.push(`步骤 \`${stepId}\` 的 ${at} 缺少非空的 \`check\`（该票专属的检查依据，必填）。`);
    }
    for (const k of Object.keys(e)) {
      if (k === "check" || k === "model") continue;
      if (k === "timeout_ms") {
        warnings.push(`步骤 \`${stepId}\` 的 ${at}.timeout_ms 本版本未支持（验证超时交给宿主 dsh 的原生看门狗），已忽略。`);
      } else if (k === "system_prompt") {
        warnings.push(`步骤 \`${stepId}\` 的 ${at}.system_prompt 已从公开契约中删除（验证者职责是 Ralphflow 的内部定义），已忽略。`);
      } else {
        warnings.push(`步骤 \`${stepId}\` 的 ${at}.${k} 本版本未支持，已忽略。`);
      }
    }
    if (e.model !== undefined && e.model !== null) {
      const parsed = parseModelRef(e.model);
      if (!parsed) {
        problems.push(`步骤 \`${stepId}\` 的 ${at}.model 类型非法（应为 "provider/model" 字符串或 {providerID, modelID} 对象）。`);
      } else if (!resolveCheckModel(parsed)) {
        warnings.push(`步骤 \`${stepId}\` 的 ${at}.model 是${describeModelRef(parsed)}，解析不出 provider/model，该票的 \`model\` 被忽略并回退（优先全局 \`adversarial_check.model\`，未设则用发起会话当前模型）（需要 "provider/model" 或 {providerID, modelID} 两个非空字符串）。`);
      }
    }
  });
  return problems;
}

/**
 * 六个**必填**步骤字段（与 opencode / claude 的加载期校验**代码**逐字同严）。
 *
 * 那边缺一个就 `skipStep` —— 该步被**静默丢弃**（作者的资产在别端会丢步，或整份定义因
 * 「没有任何有效步骤」被拒收）。本仓库对「会让资产不再表示它所说的话」的配置一律**硬错误**
 * （悬空 `on_pass`、成环、步骤级 `manual_step` 都是同一口径），所以这里不再静默丢步。
 *
 * 两个容易踩的点：
 *   · **空串算缺** —— `desc: ""` 与没写没有区别（opencode 的 `!step.desc` 同样把空串当缺）；
 *   · **子工作流调用点同样必填这六个** —— 在 opencode/claude 的加载器里这六项排在 `workflow`
 *     分支**之前**，调用点一个都少不了。
 */
export const REQUIRED_STEP_FIELDS = ["desc", "input", "output", "on_pass", "on_fail", "max_fail_count"] as const;

/**
 * 六个必填字段的加载期校验（返回硬错误清单；空数组 = 全齐）。
 *
 * `label` 是报错里的主语（`步骤` / `调用点`）；调用点额外带一句实话：它没有 DO/CHECK 阶段，
 * `input`/`output`/`max_fail_count` 只作为**委托声明**被保留与校验，`on_fail` 只做引用校验
 * （子步骤失败不会回到它 —— 子步骤耗尽预算是**暂停等人**）。
 */
function validateRequiredStepFields(
  label: "步骤" | "调用点",
  stepId: string,
  s: Record<string, unknown>,
): string[] {
  const at = `${label} \`${stepId}\``;
  const callNote = label === "调用点" ? "（调用点没有 DO/CHECK 阶段：这一项只作为委托声明被保留与校验）" : "";
  const problems: string[] = [];
  const need = (field: string, what: string, note = "") => {
    const v = s[field];
    if (typeof v === "string" && v.trim() !== "") return;
    const cur = v === undefined || v === null ? "缺失" : `当前是 ${describeValueKind(v)}`;
    problems.push(`${at} 缺少 \`${field}\`（必填：${what}；${cur}，空串同样不接受）。${note}`);
  };
  need("desc", "一句话步骤说明（会进 DO/CHECK 提示词）");
  need("input", "输入说明（进 CHECK 提示词）", callNote);
  need("output", "交付物说明（进 DO 的「交付物」与 CHECK）", callNote);
  need("on_pass", "通过后去哪：步骤 id 或 `done`");
  need(
    "on_fail",
    "失败重试去哪：步骤 id（不允许 `done`）",
    label === "调用点" ? "（调用点上的 `on_fail` 只做引用校验：子步骤失败不会回到它 —— 子步骤耗尽预算是暂停等人）" : "",
  );
  const mfc = s.max_fail_count;
  if (typeof mfc !== "number" || !Number.isInteger(mfc) || mfc < 1) {
    const cur = mfc === undefined || mfc === null ? "缺失" : `当前是 ${describeValueKind(mfc)}`;
    problems.push(`${at} 缺少 \`max_fail_count\`（必填：≥1 的整数失败预算；${cur}）。${callNote}`);
  }
  return problems;
}

export interface StepDef {
  id: string;
  /**
   * 一句话步骤说明（会进 DO/CHECK 提示词）。**加载期必填**（`REQUIRED_STEP_FIELDS`）：
   * 缺失/非字符串/空串 = 整份定义被拒（见 `validateRequiredStepFields`）。
   */
  desc?: string;
  do?: string;
  /**
   * **本步生效的任务**（DO/CHECK 提示词「## 任务」段的内容）。
   *
   * 普通步骤不写它 → 提示词回落 `InstanceState.user_task`（发起会话的任务描述），行为与
   * 改造前逐字一致。它只在**子工作流调用点带 `do`** 时被填上：调用点的 `do` 语义是
   * 「这段子工作流要做什么」，**加载期静态展开**时下沉到该调用点展开出的每个子步骤
   * （见 `prefixSubWorkflowSteps` / `loadWorkflow`）。嵌套按**最内层优先、外层继承**组合：
   * 内层调用点写了 `do` 就覆盖外层，没写就继承外层下沉下来的值 —— 与 `adversarial_check.model`
   * 的逐层继承形态一致。
   *
   * **定义期字段，不落状态**（宪法 §10.4）：它是工作流定义的属性，由 `loadWorkflow` 现算，
   * `InstanceState` 里没有对应字段；`StepDef` 本身也只活在内存里（state 只记 `workflow_name`）。
   *
   * **内部字段**（作者不可写：`KNOWN_STEP_KEYS` 不含它，加载解析也不从 YAML 读它）——
   * 与 {@link StepDef.reset_from_auto} 同一口径：载体是「调用点上的 `do`」，不是步骤上的 `task`。
   */
  task?: string;
  /**
   * **子工作流调用点**：用 `workflow:` 代替 `do:`，整步委托给另一个工作流（对齐 opencode 的
   * 「子工作流步骤」）。本实现的落地方式是**加载期静态展开**（见 {@link MAX_EXPANDED_STEPS} 与
   * `loadWorkflow`）：调用点被就地替换成子工作流的步骤，每个子步骤 id 加 `调用点id/` 前缀，
   * 子工作流的出口接到调用点的 `on_pass`。
   *
   * 这是**加载期字段**：`loadWorkflow` 返回的 `steps` 里绝不会留下它（调用点已被展开掉）。
   *
   * 调用点**接受并校验**的键 = `id` / `desc` / `do` / `input` / `output` / `workflow` / `on_pass` /
   * `on_fail` / `max_fail_count` / `reset`（外加工作流级 `manual_step` 列表里的调用点 id =
   * 整段子工作流跑完后停门）。其中六个必填字段与普通步骤**同一条硬规则** ——
   * opencode/claude 的加载器把这六项排在 `workflow` 分支之前，调用点一个都少不了。
   * `reset: true` 在调用点上**生效**：进入子工作流 = 首个展开后子步骤的重置（下沉时打
   * {@link StepDef.reset_from_call} 来源标记）。调用点上的 `do` 也**生效**：下沉到子步骤的
   * {@link StepDef.task}（这段子工作流要做什么），不写就继承父级任务。
   * 其余键（`check`/`check_voting`/`check_model`/`inputs`/未识别键）一律**加载期告警并指路**。
   */
  workflow?: string;
  check_command?: string[];
  /** 秒，默认 600。 */
  check_command_timeout?: number;
  check?: string;
  /**
   * 多验证者投票（对齐 opencode 2.8.0 的 `check_voting`）：1–5 个验证者**并行**检查，
   * 每票只查自己那一条检查依据，**全过才放行**。与 `check` **互斥**（同写 = 加载期硬错误）；
   * 两者都不写 = 本步免验证（跳过对抗性验证）。
   *
   * 条目只有两个字段被兑现：`check`（必填）与 `model`（可选，该票专用模型）。
   * `timeout_ms` / `system_prompt` 与 `adversarial_check` 下同名键同一口径：
   * 本版本从公开契约中删除/未支持，加载期告警并忽略（见 `loadWorkflow`）。
   */
  check_voting?: CheckVotingEntry[];
  /** 输入说明（进 CHECK 提示词）。**加载期必填**（缺失/非字符串/空串 = 整份拒收）。 */
  input?: string;
  /** 交付物说明（进 DO 的「交付物」与 CHECK）。**加载期必填**。 */
  output?: string;
  /** 通过后去哪（步骤 id 或 `done`）。**加载期必填**（不再有「缺省 = 顺序下一步」）。 */
  on_pass?: string;
  /** 失败重试去哪（步骤 id，不允许 `done`）。**加载期必填**（不再有「缺省 = 自身」）。 */
  on_fail?: string;
  /** 失败预算（≥1 的整数）。**加载期必填**（不再有「缺省 3」）。 */
  max_fail_count?: number;
  /**
   * 步骤级验证模型覆盖（对齐 opencode/claude 2.8.0）。
   * **仅单 `check` 场景生效**；与 `check_voting` 同写、或没有 `check` → 加载期硬错误。
   */
  check_model?: ModelRef;
  /**
   * **重置门**（`reset: true`，对齐 opencode 方言）：进入本步前，把属主会话可见面的
   * `nodes[1]` 到末尾整段替换成一条 ralphflow 自己写的**交接稿**，使模型收到的
   * messages = 系统提示 + 交接稿 + 本步 DO。
   *
   * 载体与硬约束见 `src/reset.ts` 与 `docs/v2/reset-feasibility.md`。要点：
   *   · 替换只能发生在**步骤边界的空闲窗口**（`agent.runMaintenance`，phase ≠ idle 即放弃）；
   *   · **工作流首步无法重置**：首步 DO 是 `ralphflow_start` 工具的返回值，替换会落在工具
   *     调用内部 → 孤儿 tool/result → 静默损坏会话。首步标了 `reset: true` 时启动回执会
   *     **如实说明**，重置从第二步起生效（本字段仍是合法键，不是告警忽略）。
   *   · 这只是「换入干净上下文」的载体；`/ralphflow-reset` 命令是**同一根接线的手动入口**
   *     （`resetCurrent`，只换上下文、不赦免失败），两者不是一回事。
   */
  reset?: boolean;
  /**
   * **内部来源标记**（作者不可写：`KNOWN_STEP_KEYS` 不含它，加载解析也不从 YAML 读它）：
   * 本步的 `reset: true` 不是作者在这一步上手写的，而是**子工作流的 `auto_reset: true`**
   * 在加载期静态展开时下沉而来的（见 `prefixSubWorkflowSteps`）。
   *
   * 为什么必须有它：展开后「子工作流」这个对象已经不存在了，`resetCauseOf` 只看得到合成出来的
   * `reset: true`，会把 `auto_reset` 带出的重置**说成**「本步标了 `reset: true`」——正是任务书
   * 点名禁止的错话（作者没标）。这个标记把来源保留下来，让 `resetCauseOf` 回到 `"auto"` 支。
   *
   * 纯措辞用途：对行为零影响（`stepWantsReset` 仍为真，替换照做）。
   */
  reset_from_auto?: true;
  /**
   * **内部来源标记**（作者不可写，同 {@link StepDef.reset_from_auto}）：本步的 `reset: true`
   * 来自**子工作流调用点上的 `reset: true`**（加载期静态展开时下沉到**首个展开后子步骤**）。
   *
   * 值是**调用点的 id** —— 措辞要能说出「哪个调用点标的」（`resetSourceText` 的 `"call"` 支），
   * 而不是含糊地说「本步标了 `reset: true`」（作者没在这一步上标）。
   *
   * 纯措辞用途：对行为零影响（`stepWantsReset` 仍为真，替换照做）。
   */
  reset_from_call?: string;
  /**
   * **内部字段**（作者不可写；加载解析不从 YAML 读它，`KNOWN_STEP_KEYS` 不含它）：
   * 本步引用资源的入口文件。**子工作流静态展开时**由 `prefixSubWorkflowSteps` 填成子工作流
   * 自己的 `workflow.yaml`；普通步骤留空，按所在工作流的 `assetPath` 解析。
   *
   * 展开后「子工作流」对象已不存在，只有步骤；不把子资产路径带下来，DO/CHECK 会错用父级
   * 参考根，子工作流目录里的 `notes.md` / `format.md` 这类资源不可达。
   */
  assetPath?: string;
}

/** 投票条目（`check_voting[i]`）：一条检查依据 +（可选）该票专用模型 */
export interface CheckVotingEntry {
  /** 该验证者**专属**的检查依据（只查这一条；非空字符串，加载期硬校验） */
  check: string;
  /**
   * 该票专用模型；不填 → 继承全局 `adversarial_check.model`，再往后是「发起会话当前模型」。
   * 形态与 {@link ModelRef} 相同：`"provider/model"` 字符串或 `{providerID, modelID}` 对象。
   */
  model?: ModelRef;
}

/**
 * `adversarial_check` 是**可选**对象，**唯一允许的字段是 `model`**。
 *
 * 验证者身份与职责是 Ralphflow 的**内部定义**（`verify.ts` 的 `VERIFIER_PERSONA`），
 * 不是工作流资产的一项配置：同一个职责不该在「Agent 名称 / 工作流提示词 / 步骤检查依据」
 * 三处重复表达。因此 `agent` / `system_prompt` / `timeout_ms` 已从公开契约中删除——
 * 它们出现在 YAML 里时 **加载期与 doctor 都告警并忽略**（warn+ignore，与未知键同一条口径，
 * 见 design §8 Q13），绝不拒收、不静默、不改作别的含义。
 */
export interface AdversarialConfig {
  /**
   * 可选：验证模型。不写 → 验证者沿用**发起会话的当前模型**（宿主
   * `resolveChildAgentOptions` 继承父级 provider/model）；写了 → 用该模型。
   * 两形态：`"provider/model"` 字符串或 `{providerID, modelID}` 对象。
   */
  model?: ModelRef;
}

/**
 * 本步是否配置了**单** `check` —— **纯函数谓词，只读 `StepDef`**（design §12.1 精修）。
 *
 * 「本步是否需要独立验证」的判据是 {@link stepHasVerification}（`check` **或** `check_voting`）：
 * 判据来自**工作流定义**（作者所有），执行者在运行期无法影响它。因此
 * 「无对抗性检查的步骤跳过验证」是**作者声明的机械推进**，不是执行者绕过裁判。
 *
 * **零新状态字段**（宪法 §10.4）：某步有没有检查是工作流定义的属性、不是运行事实，
 * 需要时现算即可 —— 绝不往 `InstanceState` 里加 `skipped_steps[]` 之类的派生量。
 */
export function stepHasCheck(step: Pick<StepDef, "check">): boolean {
  return typeof step.check === "string" && step.check.trim() !== "";
}

/**
 * 本步是否配置了**任何**对抗性检查：单 `check` 或多验证者投票（`check_voting`）。
 *
 * 这是「本步是否需要独立验证」的**唯一判据**：单 `check` 与 `check_voting` 任一存在
 * 就委派验证者；两者都不写 → 跳过对抗性验证（manual 步骤 = 纯人工审查）。
 */
export function stepHasVerification(step: Pick<StepDef, "check" | "check_voting">): boolean {
  return stepHasCheck(step) || voterCountOf(step) > 0;
}

/** 校验通过的投票票数（0 = 不是投票步）；上限 {@link MAX_VOTERS} 照抄 opencode */
export function voterCountOf(step: Pick<StepDef, "check_voting">): number {
  return Array.isArray(step.check_voting) ? Math.min(step.check_voting.length, MAX_VOTERS) : 0;
}

/** 本步预期落地几张判定票：投票步 = 票数；单 `check` 步 = 1；免验证步 = 0 */
export function expectedVerdicts(step: Pick<StepDef, "check" | "check_voting">): number {
  const voters = voterCountOf(step);
  if (voters > 0) return voters;
  return stepHasCheck(step) ? 1 : 0;
}

/**
 * 重置门的**触发来源**（纯函数，只读工作流定义 + 步骤定义 + 计数）：
 *   · `"step"` —— 作者在**这一步**上显式写了 `reset: true`；
 *   · `"auto"` —— 工作流级 `auto_reset: true`（等价于每一步都标 reset，作者并没有标这一步）；
 *   · `"call"` —— 子工作流**调用点**上写了 `reset: true`（进入子工作流 = 首个展开后子步骤的重置）；
 *   · `"every"` —— 本步的按轮门（引擎默认、固定每 {@link ROUND_RESET_THRESHOLD} 次自报未完成）
 *     又到期了。
 *
 * 四者的机械动作相同（换一次干净上下文），但**触发条件与措辞都不同**，分开是必须的：
 * 把 `auto`/`call` 说成「本步标了 `reset: true`」是**说错话**（作者没在这一步上标），
 * `every` 也不是「进入本步前」而是「同一轮循环又攒够 3 次自报未完成」——
 * 启动回执 / 播报 / 推进回执一律按来源分述（见各处 `resetSourceText` / `describeResetCause`）。
 *
 * 同时标了步骤级 `reset: true` 与工作流级 `auto_reset: true` 时按 `"step"` 计：作者确实
 * 在这一步上标了，那么这句话本身是真的。**静态门与按轮门不是优先级关系**（互不遮蔽）：
 * 静态门管「进入本步前换一次」，按轮门管「本步攒够 3 次自报未完成再换」，同一次投递里
 * 静态门先赢，按轮门的到期阈值由调用方记为已用（上下文已干净，不重复换）。
 *
 * **子工作流**的 `auto_reset` 在加载期静态展开时下沉为子步骤的 `reset: true`（见
 * `prefixSubWorkflowSteps`），但会同时打上 {@link StepDef.reset_from_auto} 标记 ——
 * 于是这里的来源仍是 `"auto"`，不会被误判成作者标了这一步。调用点上的 `reset: true`
 * 同理下沉到**首个展开后子步骤**并打 {@link StepDef.reset_from_call} 标记（记着调用点 id）。
 */
export type ResetCause = "step" | "auto" | "call" | "every";

/**
 * 按轮重置的**固定阈值**：模型每自报未完成 3 次，引擎在下一轮 DO 投递前换一次干净上下文。
 *
 * 这是引擎默认行为，**不可配置**：作者不写任何字段就生效，也没有 YAML 键能改频率或按步关闭
 * （旧频率字段已从方言删除；再写它只会拿到「未知步骤键」的通用告警并被忽略）。
 * 要「每次进入都换」用静态门 `reset: true` / `auto_reset: true`。
 *
 * 现场依据：模型报「没做完」超过三次，多半是上下文脏了而不是任务变了 —— 换一次干净上下文就能
 * 接着做很久。所以这是**默认行为**，与「没输出 `<promise>done</promise>` 默认催 5 遍」同一口径：
 * 作者不必写任何东西，长循环步天然有机械出口。
 *
 * 与静态门**不互相遮蔽**（两个维度，各管各的）：
 *   · **静态门**管「进入本步前换」（重试/返工时由它换）；
 *   · **按轮门**管「本步攒够 3 次自报未完成再换」（长循环里由它换）；
 *   · **同一次 DO 投递最多替换一次**：静态门已经换了，就把本次到期的按轮阈值记为已用
 *     （上下文已经干净，不重复换）；静态门没触发时按轮门照常补上。
 *   于是同一步可以同时拥有两种触发：返工时静态门换、长循环里按轮门换。
 *
 * 三条硬语义（与 `fail_counts` 那条线**完全分开**）：
 *   · **唯一计数来源 = 模型自报未完成**（`submit_incomplete`）。CHECK 判定失败**不计入**，
 *     它走 `fail_counts` / `max_fail_count`，两条线互不干扰；
 *   · **不赦免失败**：`fail_counts` / `max_fail_count` 的语义与判定顺序一个字节都不动；
 *   · 该步**验证通过时计数清零**；计数与「已换过的阈值」都持久化在 `state.json`，
 *     跨 pause/resume 存活（见 `InstanceState.incomplete_counts` / `round_reset_marks`）。
 *
 * 计数到阈值后若替换失败（面不平衡 / 不在空闲窗口），阈值**不消耗** —— 下一轮投递照常重试。
 * 首步的**初次进入**结构上仍然无法替换（DO 是 `ralphflow_start` 的返回值）；第 3 次自报
 * 未完成之后的下一轮投递正常触发。
 */
export const ROUND_RESET_THRESHOLD = 3;

/**
 * 按轮重置的计数快照（**纯值，不落盘形态**）：本步累计「模型自报未完成」次数 +
 * 已换过的阈值序号。
 *
 * `applied` 的存在理由：同一阈值**只换一次**。第 3 次自报未完成换过一次上下文后，第 4、5 次
 * 投递时 `floor(count / 3)` 仍是 1 —— 若只看 `count % 3 === 0` 就会在同一阈值上反复清空上下文
 * （模型每轮都被打断，工作永远做不完）。`applied` 只在**替换成功**后 +1，所以换失败时下一轮
 * 会自然重试（失败不占阈值）。
 */
export interface RoundResetCounter {
  /** 本步累计「模型自报未完成」次数（唯一来源 = `submit_incomplete`） */
  count: number;
  /** 本步已换过的阈值序号 = 最近一次成功替换时的 `floor(count / 3)` */
  applied: number;
}

/**
 * 一次 DO 投递的重置判定（**唯一判据点**：静态门 + 按轮门两个维度一起算）。
 *
 * `trigger` 就是这次投递要执行的替换来源（`undefined` = 不换）。**同一次投递最多替换一次**：
 * 静态门（`step` / `auto` / `call`）优先，按轮门（`every`）在静态门没有触发时补上。
 *
 * `everySeq` 是本次到期的按轮阈值序号（0 = 没到期）。静态门赢了的时候它也可能是正数 ——
 * 调用方在**替换成功之后**把它记为已用（`round_reset_marks`）：上下文已经干净，下一轮不该为
 * 同一个阈值再换一次。替换失败则**不记**（阈值不消耗，下一轮自然重试）。
 */
export interface ResetDecision {
  /** 本次投递实际使用的来源；`undefined` = 不替换 */
  trigger?: ResetCause;
  /** 本次到期的按轮阈值序号（`floor(count / 3)`，0 = 没到期 / 没有计数快照） */
  everySeq: number;
}

/**
 * 本步这次 DO 投递要不要重置上下文、**为什么**，以及按轮门的到期阈值 —— 纯函数。
 *
 * 两个维度各答各的（**互不遮蔽**）：
 *   · **静态门**：`reset: true`（含子工作流 `auto_reset` / 调用点下沉，来源分别是 step/auto/call）
 *     ∨ 工作流级 `auto_reset: true` —— 进入本步前换一次；
 *   · **按轮门**：模型自报未完成次数攒够了一个没换过的阈值（固定每
 *     {@link ROUND_RESET_THRESHOLD} 次）—— 同一轮循环里换一次。
 *
 * `opts.skipStatic` 给「同一轮的再投递」用（回合收尾提醒 / 解除暂停）：那不是「进入本步」，
 * 静态门不重复触发，但按轮门照常生效。
 *
 * 没有计数快照（`every` 省略：纯静态判定）时按轮门永远不会到期 —— 于是
 * {@link stepWantsReset} 仍是纯粹的「作者声明了进入就换吗」。
 */
export function resetCauseOf(
  wf: Pick<WorkflowDef, "auto_reset">,
  step: Pick<StepDef, "reset" | "reset_from_auto" | "reset_from_call">,
  every?: RoundResetCounter,
  opts?: { skipStatic?: boolean },
): ResetDecision {
  // ── 维度一：静态门（进入本步前换）──
  // 子工作流 auto_reset 下沉出来的 `reset: true` 不是作者在本步标的 → 仍记 `"auto"`。
  let staticCause: ResetCause | undefined;
  if (step.reset === true) {
    staticCause = step.reset_from_auto === true
      ? "auto"
      : (typeof step.reset_from_call === "string" && step.reset_from_call !== "" ? "call" : "step");
  } else if (wf.auto_reset === true) {
    staticCause = "auto";
  }
  // ── 维度二：按轮门（本步攒够自报未完成再换）──
  const everySeq = every ? Math.floor(every.count / ROUND_RESET_THRESHOLD) : 0;
  const everyDue = everySeq > (every?.applied ?? 0);
  if (staticCause !== undefined && opts?.skipStatic !== true) {
    // 静态门先赢：**同一次投递只替换一次**。到期的按轮阈值一并交回（`everySeq`），
    // 调用方在替换成功后把它记为已用 —— 否则下一轮会为同一个阈值再清一次。
    return { trigger: staticCause, everySeq: everyDue ? everySeq : 0 };
  }
  if (everyDue) return { trigger: "every", everySeq };
  return { everySeq: 0 };
}

/**
 * 本步是否声明了**静态**重置门（步骤级 `reset` ∨ 工作流级 `auto_reset`）。
 *
 * 这是「作者声明『进入就换』」的静态谓词：启动回执、措辞、迁移标记都用它。
 *
 * ⚠️ 这不是运行期的触发判据：真正决定「这次投递要不要换上下文」的只有一个地方 ——
 * `deliverStepDo` 调 {@link resetCauseOf} 并传入按轮计数快照。这里不带计数，
 * 所以按轮门恒不到期（它答的是「作者有没有声明进入就换」，不是「这一轮该不该换」）。
 */
export function stepWantsReset(
  wf: Pick<WorkflowDef, "auto_reset">,
  step: Pick<StepDef, "reset">,
): boolean {
  return resetCauseOf(wf, step).trigger !== undefined;
}

/**
 * 本步**生效的任务**（DO 与 CHECK 提示词「## 任务」段的内容）—— 纯函数，只读 `StepDef` 与任务描述。
 *
 * 判据：{@link StepDef.task}（子工作流调用点的 `do` 在加载期下沉而来）优先；
 * 没有（普通步骤、或调用点没写 `do`）就回落 `InstanceState.user_task`（发起会话的任务描述）。
 *
 * 为什么 DO 与 CHECK 必须用**同一个**函数：两边提示词的「## 任务」在改造前是同一句
 * `user_task`，验证者据此核对产出。若只给 DO 换上调用点的 `do`、CHECK 仍拿父级任务，执行者
 * 与验证者就会对着**两个不同的任务**干活 —— 那正是「资产不再表示它所说的话」。所以下沉出来的
 * `task` 在**两个消费点**上一起生效，而不是只改 DO。
 *
 * **零新状态字段**（宪法 §10.4）：`task` 是工作流定义的属性，现算即可，不落 `InstanceState`。
 */
export function effectiveTaskOf(step: Pick<StepDef, "task">, userTask: string): string {
  return step.task !== undefined && step.task !== "" ? step.task : userTask;
}

/**
 * 子工作流展开后的步骤 id 分隔符（`<调用点 id>/<子步骤 id>`，多层继续叠加）。
 *
 * 之所以是硬约束：调用点 id 与子工作流里的步骤 id **都不允许含**这个字符 —— 否则
 * `a` + `b/c` 与 `a/b` + `c` 会展开出同一个 id，展开就不再是一一对应。两处都由
 * `loadWorkflow` 在**加载期硬错误**（绝不等到运行期才炸）。
 */
export const SUBWORKFLOW_ID_SEP = "/";

/**
 * 这个 id 是**子工作流调用点**（而不是展开后的步骤）吗？
 *
 * 加载期静态展开把调用点**就地替换**成 `调用点id/子步骤id`，调用点自身不再是步骤；而步骤 id
 * 含 {@link SUBWORKFLOW_ID_SEP} 是加载期硬错误。所以「某个步骤 id 以 `id/` 开头」就精确说明
 * `id` 是调用点 —— 据此给 `/ralphflow-rewind` 一句**准确**的拒绝理由（说得出它被展开成了什么），
 * 而不是笼统地说「没有这个步骤」。
 */
export function isSubWorkflowCallId(wf: Pick<WorkflowDef, "steps">, id: string): boolean {
  const prefix = `${id}${SUBWORKFLOW_ID_SEP}`;
  return wf.steps.some((s) => s.id.startsWith(prefix));
}

/**
 * 展开后步骤总数上限（**加载期**计数，超了立刻中止展开）。
 *
 * ralphflow 面向长程工作流：2000 是「够长程」与「一次误配不会把引擎拖死」之间的取舍。
 * 计数贯穿整条调用链（子工作流被多个调用点引用时**每个调用点各算一次**，因为它会被
 * 就地展开成多份步骤）。
 *
 * 它**只管步数、不管深度**：一条每层只有调用点（自身零步骤）的链，步数可以是 1 而层数上千
 * —— 那种情况由 {@link MAX_SUBWORKFLOW_DEPTH} 拦（展开器是递归的，步数上限兜不住调用深度）。
 */
export const MAX_EXPANDED_STEPS = 2000;

/**
 * 子工作流**嵌套深度**上限（调用链层数，含最外层工作流；**加载期硬错误**）。
 *
 * 为什么必须有它：展开器是**递归**的（每层 `loadWorkflow` 一帧），而 {@link MAX_EXPANDED_STEPS}
 * 只数步骤 —— 实测「1900 个互相串联的工作流文件、每个自身零步骤」时步数只有 1，步数上限
 * 完全不触发，递归却深到把宿主 JS 调用栈打爆（`RangeError: Maximum call stack size exceeded`
 * 冒泡出 `loadWorkflow`，调用方拿到的是崩溃而不是硬错误）。本上限在**展开任何一层之前**就
 * 拒绝过深的链，保证加载器只会返回「说人话的硬错误」。
 *
 * 取值 32：opencode 的运行时深度上限是 5 层，这里比它宽松得多；而真实复用链（2–3 层）
 * 离 32 极远，所以既不会误伤正常组合，又远低于任何宿主栈上限。
 */
export const MAX_SUBWORKFLOW_DEPTH = 32;

/** 上限报错的统一标签（跨层识别用：子层报过就不再重复报） */
const CAP_TAG = "展开后步骤总数超过上限";

/** 成环报错的统一标签（跨层识别用：直接透传检测到的那一条，不再套「无法加载」） */
const CYCLE_TAG = "子工作流成环";

/** 嵌套过深报错的统一标签（同上） */
const DEPTH_TAG = "子工作流嵌套过深";

/**
 * 把调用链渲染成人话（过长时首尾保留、中间折叠）：报错里给出**可辨认**的路径，
 * 而不是把 33 个名字一股脑铺开。
 */
function formatCallChain(chain: string[], max = 6): string {
  if (chain.length <= max) return chain.join(" → ");
  const head = chain.slice(0, 3);
  const tail = chain.slice(-2);
  return `${head.join(" → ")} → …（省略 ${chain.length - head.length - tail.length} 层）→ ${tail.join(" → ")}`;
}

/**
 * 子工作流**加载期静态展开**的递归上下文（相对 opencode 的运行时状态栈方案，本实现把
 * 嵌套彻底消化在 `loadWorkflow` 里：展开后的 `steps` 就是实例看到的全部步骤，
 * `current_step` 仍是单字符串 —— **零新增 InstanceState 字段**）。
 */
export interface SubWorkflowLoadCtx {
  /** 从最外层到**当前**工作流（含）的名字链：成环检测 + 报错里说清调用路径 */
  chain: string[];
  /** 调用链上生效的验证模型（`adversarial_check.model` 逐字段继承的父级值） */
  inheritedModel?: ModelRef;
  /**
   * 调用链上生效的**任务**（调用点 `do` 逐层继承的父级值）：外层调用点写了 `do`，内层调用点
   * 没写时，子步骤的 {@link StepDef.task} 就继承它。形态与 {@link SubWorkflowLoadCtx.inheritedModel}
   * 一致 —— **最内层优先、外层继承**。
   */
  inheritedTask?: string;
  /** 展开计数器（整条链共享一个对象，任一层的超限都会被立刻读到） */
  counter: { count: number };
}

/** 子工作流「跑完回父级」的出口占位符：展开时先占位，兄弟步骤都展开完再回填调用点的有效 on_pass */
const SUBWORKFLOW_EXIT = "\u0000subworkflow-exit";

/** 调用点 desc 与子步骤 desc 的组合（调用点被展开掉后，它的 desc 只能这样留痕） */
function composeDesc(callDesc: string | undefined, subDesc: string | undefined): string | undefined {
  const a = callDesc?.trim();
  const b = subDesc?.trim();
  if (a && b) return `${a} · ${b}`;
  return a || b || undefined;
}

/**
 * 前缀化一个子工作流的步骤：id 加调用点前缀、`on_pass`/`on_fail` 重指到展开后的 id、
 * 子工作流出口（`on_pass: done` 或末步的顺序出口）先用 {@link SUBWORKFLOW_EXIT} 占位。
 *
 * 三条重指规则（与 opencode 的「子工作流跑完回父级继续」等价，只是时机从运行期挪到加载期）：
 *   1. `on_pass` 指向子工作流内的步骤 → 前缀化；
 *   2. `on_pass: done` → 占位（= 子工作流跑完，交回调用点的 on_pass）；
 *   3. 末步没有 `on_pass`（顺序出口）→ 占位；非末步没有 `on_pass` → 顺序下一步。
 *
 * 三层「下沉」在这里完成（展开后「子工作流」这个对象就不存在了，不下沉 = 静默失效）：
 *   · 调用点 `desc` → 每个子步骤 `desc` 的前缀（{@link composeDesc}）；
 *   · 子工作流 `auto_reset` → **每个**子步骤 `reset: true` + `reset_from_auto`；
 *   · 调用点 `reset: true` → **首个展开后子步骤** 的 `reset: true` + `reset_from_call`
 *     （进入子工作流 = 进入它的第一个步骤；来源标记记着调用点 id，措辞才说得出是谁标的）；
 *   · 调用点 `do` → 每个子步骤的 {@link StepDef.task}（**最内层优先**：内层调用点已经下沉出
 *     `task` 的子步骤不被覆盖，于是外层值只作继承、由更内层的那句说了算）；
 *   · 子资产入口 → 每个子步骤的 {@link StepDef.assetPath}（**保留更内层已带的路径**，否则父级
 *     参考根会盖掉子工作流自己的目录）。
 *
 * `callTask` 是**调用点这一层**生效的任务：调用点自己写了 `do` 就是它，没写就是外层继承下来的
 * 值（`loadWorkflow` 的 `ctx.inheritedTask`）；两者都没有 = `undefined`（提示词回落父级任务）。
 */
function prefixSubWorkflowSteps(
  sub: WorkflowDef,
  callId: string,
  callDesc: string | undefined,
  callReset: boolean,
  callTask: string | undefined,
): StepDef[] {
  const pre = callId + SUBWORKFLOW_ID_SEP;
  return sub.steps.map((s, i) => {
    const next = i + 1 < sub.steps.length ? sub.steps[i + 1]!.id : undefined;
    const onPass = s.on_pass !== undefined
      ? (s.on_pass === "done" ? SUBWORKFLOW_EXIT : pre + s.on_pass)
      : (next !== undefined ? pre + next : SUBWORKFLOW_EXIT);
    const step: StepDef = {
      ...s,
      id: pre + s.id,
      desc: composeDesc(callDesc, s.desc),
      on_pass: onPass,
      // 缺省 on_fail = 自身（展开后就是带前缀的那个 id，语义不变）
      on_fail: s.on_fail ? pre + s.on_fail : undefined,
      // 子工作流的入口路径 = 它自己的参考根。嵌套时 s.assetPath 已有值（更内层），保留它。
      assetPath: s.assetPath ?? sub.assetPath,
    };
    // 调用点的 `do` 下沉：这段子工作流「要做什么」= 提示词「## 任务」的内容。
    // **最内层优先、外层继承**：`s.task` 已经有值 = 更内层的调用点已经下沉过了（那次展开
    // 更具体），外层不许覆盖；没有值才填这一层的值。`undefined` = 这一层也没写 → 不填，
    // 提示词回落 `InstanceState.user_task`（向后兼容：不写 `do` 照旧继承父级任务）。
    if (callTask !== undefined && s.task === undefined) step.task = callTask;
    // 子工作流自己的 `auto_reset` 在加载期静态展开里会**丢宿主**（展开后只剩普通步骤，
    // 「子工作流」这个对象不存在了），所以在这里下沉成步骤级 `reset: true` —— 语义完全等价
    // （auto_reset = 给所有步骤标 reset）。不下沉的话子工作流里的 `auto_reset` 会静默失效。
    //
    // ⚠️ 用**合成** `reset: true` 承载来源是不够的：那会让 `resetCauseOf` 把 auto_reset 带出的
    // 重置说成「本步标了 `reset: true`」（作者没标 —— 任务书点名禁止的错话）。所以同时打上
    // `reset_from_auto` 标记，来源才不会在展开这一步被抹掉。
    // 子步骤自己写了 `reset: true` 时不打标记：作者确实标了这一步，措辞按 `"step"`。
    if (sub.auto_reset === true && s.reset !== true) {
      step.reset = true;
      step.reset_from_auto = true;
      return step;
    }
    // 调用点上的 `reset: true`：语义按**本实现的静态展开模型**定 ——
    // 进入子工作流就是进入它**首个展开后子步骤**，所以重置落在 i === 0 那一步。
    // 子工作流自己的 `auto_reset` 已经覆盖了全部子步骤（含首步）时不重复打标记：
    // 那句话本身是真的（作者确实标了整个子工作流），优先按 `"auto"` 说。
    if (i === 0 && callReset && s.reset !== true) {
      step.reset = true;
      step.reset_from_call = callId;
    }
    return step;
  });
}

/**
 * 把生效的验证模型下沉到各步（**只在子工作流里做**，见 `loadWorkflow` 的调用点）。
 *
 * 对齐 opencode 的「`adversarial_check` 沿子工作流调用链逐字段继承」：子工作流里填了且
 * 有效的 `model` 覆盖父工作流；没填（或填了但解析不出 provider/model）就回退到父级值。
 * 静态展开后父级的 `adversarial_check.model` 是**整份定义**的兜底，不会区分层次，所以
 * 子层必须在展开时把它固化到具体步骤上：单 `check` 步 → `check_model`（本步自己的有效
 * `check_model` 优先），投票步 → 缺 `model` 的票（票自己的 `model` 优先 —— `check_model`
 * 与 `check_voting` 同写是硬错误，所以投票步只能走票条目）。
 */
function sinkVerificationModel(steps: StepDef[], model: ModelRef | undefined): void {
  if (!resolveCheckModel(model)) return;
  for (const s of steps) {
    if (Array.isArray(s.check_voting) && s.check_voting.length > 0) {
      for (const entry of s.check_voting) {
        if (!resolveCheckModel(entry.model)) entry.model = model;
      }
      continue;
    }
    if (stepHasCheck(s) && !resolveCheckModel(s.check_model)) s.check_model = model;
  }
}

/**
 * 调用点上**不生效**的键：一律**加载期告警并指路**（不静默、不硬错误 —— 作者的本意多半是把
 * 配置写到错误的层级，指路比拒收有用）。
 *
 * 调用点**接受并校验**的键是 `id` / `desc` / `do` / `input` / `output` / `workflow` / `on_pass` /
 * `on_fail` / `max_fail_count` / `reset`（前六个必填、`reset` 可选且**生效**：进入子工作流 =
 * 首个展开后子步骤的重置；`do` 可选且**生效**：这段子工作流要做什么，下沉到子步骤的 `task`）。
 * 剩下这些键在调用点上没有归属，逐键说清「不生效 + 该写到哪儿」。
 */
function callPointKeyWarning(callId: string, key: string, subName: string): string {
  const head = (what: string) => `调用点 \`${callId}\` 的 \`${key}\` 不生效：${what}`;
  switch (key) {
    case "check_command":
    case "check_command_timeout":
      return head(`请把程序验证配置写在子工作流 ${subName} 内需要验收的普通步骤上。`);
    case "check":
    case "check_voting":
    case "check_model":
      return head(`调用点没有 DO 阶段、不跑独立验证；验证配置属于具体步骤，请写到子工作流内需要验证的步骤上（子工作流的 \`adversarial_check.model\` 会自动下沉到它各步）。`);
    case "inputs":
      return head(`本实现的子工作流不接收参数：\`inputs\` 一律告警忽略。要在调用点上说明**这段子工作流要做什么**，请写调用点的 \`do\` —— 它在加载期静态展开时下沉到子工作流每个步骤的「## 任务」，不写就继承父级任务描述。`);
    default:
      return head(`调用点只认 \`id\` / \`desc\` / \`do\` / \`input\` / \`output\` / \`workflow\` / \`on_pass\` / \`on_fail\` / \`max_fail_count\` / \`reset\`（外加工作流级 \`manual_step\` 列表里的调用点 id = 整段子工作流跑完后停门），其余键一律忽略。`);
  }
}

export interface WorkflowDef {
  name: string;
  /**
   * 资产的入口文件路径（目录形态是 `<name>/workflow.yaml`，单文件形态是 `<name>.yaml`）。
   *
   * 参考根由它推导（{@link assetRootOf} → 所在目录）；**只解析资产资源的相对引用**，要写出
   * 的交付物仍按 `output` / 产出目录的落点。步骤若有自己的 `assetPath`（子工作流展开），以步骤为准
   * （见 {@link assetPathOfStep}）。路径缺失（历史定义、测试桩）时提示词不带「资产目录」一节。
   */
  assetPath?: string;
  description?: string;
  /**
   * 审查门步骤（方言形态：**顶层** id 列表，与 `steps` 同级）。
   *
   * 这是审查门的**唯一**写法：步骤级 `manual_step` 键已从方言中删除，
   * 出现即加载期硬错误（`loadWorkflow`；opencode 只认列表，步骤级写法在那边
   * 会被当作「不认识的步骤键」忽略 → 人工审查门静默消失）。
   */
  manual_step?: string[];
  adversarial_check?: AdversarialConfig;
  /**
   * 工作流级重置门（`auto_reset: true`，对齐 opencode 方言）：等价于给**所有**步骤标
   * `reset: true` —— 任何方式进入都触发（含 on_fail 回本步的失败重试），不设第二种豁免。
   *
   * 缺省 false。与步骤级 `reset` 的语义**完全一致**，区别只在**措辞来源**：
   * `auto_reset` 带出的重置绝不能被说成「本步标了 `reset: true`」（作者没标）。
   * 靠 {@link resetCauseOf} 区分来源，凡是要对人说的话都按来源分两支。
   *
   * 子工作流的 `auto_reset` 在**加载期静态展开**时会下沉成子步骤的 `reset: true`
   * （展开后只剩步骤，没有「子工作流」这个对象了；见 `prefixSubWorkflowSteps`），
   * 并同时打上来源标记 `reset_from_auto`，以免被措辞误判成作者标了那一步的 `reset`。
   */
  auto_reset?: boolean;
  steps: StepDef[];
  warnings: string[];
}

export type VerdictStatus = "passed" | "failed" | "infra";

export interface Verdict {
  check_index: number;
  status: VerdictStatus;
  reason: string;
  agent_id?: string;
  step_id: string;
  ts: string;
}

export interface Delegation {
  run_id: string;
  agent_id?: string;
  check_index: number;
  /**
   * 本笔委派属于第几轮投票（`1` = 首轮；`2` = 某票 infra 后的**自动重试轮**）。
   *
   * 这是**原始事实**（这一笔委派到底是第几次跑），不是派生量：聚合时要靠它区分
   * 「首轮 infra → 自动重试一次」与「重试仍 infra → 暂停」（照抄 opencode 的重试预算，
   * 见 `check-voting.ts` §4.4）。单 `check` 与投票均写该字段；兼容旧状态（省略 = 首轮）。
   */
  attempt?: number;
  ts: string;
  // 判活不在委派上：属主心跳是**实例级**的（见 `owner.ts` 与 `InstanceState.owner_*`）。
  // 一笔委派是否还有属主，看的是实例心跳 —— 同一个运行时既驱动 DO 也等判定。
}

// 属主判活见 `owner.ts`：心跳是**实例级**的，委派不再单独记一份。
// 这样 DO 阶段（没有委派）与验证阶段共用同一个事实，恢复逻辑也只有一条。

/**
 * 回合收尾检查的阈值。只在「这一轮没干活」时才算数 —— 模型每轮都在动手就是在推进，
 * 不该被次数掐断（opencode 版同形：`MAX_DO_REINJECT` 只在 `!hasToolUse` 时生效）。
 *
 * `STALL` 只累计**连续空回合**：一次提醒之后模型一个工具都没调用，又停了一次。连续这么多次，
 * 多半是在等人或卡住了，先暂停让用户处理。有动作的回合把连续计数清零；没有累计总预算 —
 * 干活的循环不设天花板，单次停顿也不会因为「历史提醒多」而被立刻暂停。
 */
export const SUBMIT_REMINDER_STALL_LIMIT = 2;

export interface HistoryEntry {
  ts: string;
  step?: string;
  event: string;
  detail?: string;
}

/**
 * §1.4 每步耗时与重试次数：**全部从 `history` 的 `ts` 与 `fail_counts` 派生**
 * （不新增落盘字段）。纯函数，便于用合成 history 直接验证。
 *
 * 耗时区间 = 属于某步的**第一条**历史事件 → 下一条属于其它步骤的事件（或 `endTs`）；
 * 同一被反复进入的步骤（返工/回退）累计总时长。
 *
 * 区间起点必须是该步的**首条**事件：取末条事件时，最后一步只剩 `complete` 与
 * `endTs` 之间几毫秒，报告会显示 `耗时 0s`。
 *
 * 重试次数 = `max(fail_counts[step], 该步 verdict_failed 与 program_failed 合计条数)`：
 * 通过时 `clearFailCount` 会把该步计数清零、恢复暂停时也会清零，所以单看
 * `fail_counts` 会把「先失败几次再通过」记成 0 轮 —— 必须同时从 history 兜底。
 */
export function stepStats(
  history: HistoryEntry[],
  failCounts: Record<string, number> | undefined,
  endTs: number,
): Array<{ step: string; ms: number; retries: number }> {
  const acc = new Map<string, { ms: number; order: number; failed: number }>();
  let order = 0;
  let current: string | undefined;
  let firstTs: number | undefined;
  const ensure = (step: string) => {
    let v = acc.get(step);
    if (!v) { v = { ms: 0, order: order++, failed: 0 }; acc.set(step, v); }
    return v;
  };
  /** 结算当前步：区间起点是它的**首条**事件 */
  const close = (until: number) => {
    if (current !== undefined && firstTs !== undefined) ensure(current).ms += Math.max(0, until - firstTs);
  };
  for (const h of history) {
    const step = h.step;
    if (!step) continue;
    const t = new Date(h.ts).getTime();
    if (!Number.isFinite(t)) continue;
    if (step !== current) { close(t); current = step; firstTs = t; }
    if (h.event === "verdict_failed" || h.event === "program_failed") ensure(step).failed += 1;
  }
  close(endTs);
  return [...acc.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([step, v]) => ({ step, ms: v.ms, retries: Math.max(failCounts?.[step] ?? 0, v.failed) }));
}

export interface InstanceState {
  active: boolean;
  workflow_name: string;
  current_step: string;
  user_task: string;
  /**
   * **每步**失败轮数（原始事实，落盘）。
   * 为什么必须按步记：`max_fail_count` 是**步骤级**属性，而 `on_fail` 可回退到更早步骤
   * （内置 spec.yaml 的 verify→implement 就是）。单一标量会让被回退到的步骤继承前一步的
   * 失败数 → 它自己第一次失败就触发上限（提前暂停）；反过来若回退时清零，成环的 on_fail
   * 又永远累积不到上限 → 无限 ping-pong。按步记同时解决两者。
   */
  fail_counts: Record<string, number>;
  /**
   * **每步「模型自报未完成」次数**（原始事实，落盘）。
   *
   * 唯一计数来源 = 模型在 `ralphflow_submit` 的 `unfinished` 里列出未完成项（onSubmit 的
   * `submit_incomplete` 分支）。**CHECK 判定失败不计入** —— 它走 {@link fail_counts} /
   * `max_fail_count`，两条线互不干扰（前者是「任务还没做完」，后者是「产出没通过验证」）。
   *
   * 用途只有一个：按轮重置门的阈值计数（**固定每 3 次自报未完成换一次上下文**，不可配置）。
   * 该步**验证通过时清零**、进入该步（推进/回退）时也清零 —— 每次进入从 0 起算。
   * 跨 pause/resume 存活（落盘，不是派生量）。
   */
  incomplete_counts: Record<string, number>;
  /**
   * **每步已换过的按轮阈值序号**（原始事实，落盘）。
   *
   * 值 = 最近一次**成功**替换时的 `floor(incomplete_counts[step] / 3)`。同一阈值只换
   * 一次：第 3 次自报未完成换过之后，第 4、5 次投递不再换；换失败不记（下一轮自然重试）。
   * 静态门（`reset` / `auto_reset` / 调用点）或手动 / 回退替换成功时，若此时恰有一个按轮阈值
   * 到期，也一并记在这里 —— 同一次投递最多替换一次，上下文已经干净，不该为同一个阈值再换。
   */
  round_reset_marks: Record<string, number>;
  /**
   * 当前步的失败轮数。**派生量，不落盘**（宪法 §10.4）：
   * 由 `readState` 从 `fail_counts[current_step]` 算出，仅作读取便利；`writeState` 会剔除它。
   */
  fail_count: number;
  paused: boolean;
  pause_reason?: PauseReason;
  /** 本轮 DO 是否已交卷（引擎观测到的事实） */
  do_submitted: boolean;
  /** 当轮程序执行事实，独立于验证者票数。 */
  program?: { runId: string; status: "running" | ProgramResult["kind"]; argv: string[] };
  owner_session?: string;
  /**
   * 属主运行时与心跳（原始事实，落盘）。心跳只在「有运行时在推进」时刷新：
   * DO 中或验证中；暂停/审查门不刷新（它们本来就该被任何 host 接管）。
   * 判活规则见 `owner.ts`；缺字段 = 旧状态，按已死处理。
   */
  owner_runtime?: string;
  owner_heartbeat_at?: number;
  /** 交卷时的助手回复摘要（验证者 prompt 用） */
  last_submit_summary?: string;
  /**
   * 本实例产出目录的**目录名**（`artifacts/<artifacts_dir_name>/`）。
   *
   * **不是派生量**（宪法 §10.4 的例外有据）：将来子工作流会改写 `user_task`，
   * 名字一旦落盘就无法事后重算；且它必须与实例目录同生共死地隔离。
   * 启动时由 {@link makeArtifactsDirName} 固定。
   *
   * 缺该字段（老 `state.json`）→ 读取时回退 `instId`（向后兼容，老产出目录名不变）。
   */
  artifacts_dir_name?: string;
  delegations: Delegation[];
  verdicts: Verdict[];
  history: HistoryEntry[];
  started_at: string;
  updated_at: string;
}

export interface InstanceInfo {
  id: string;
  state: InstanceState;
}

/**
 * 一条**已归档运行**的历史条目（从 `reports/*.md` 的头部字段解析而来）。
 *
 * 解析失败的报告**也列出来**（`parsed: false`、`statusLabel: "无法解析"`），
 * 绝不静默丢弃——用户至少能看到「这里有个报告，我没读懂」。
 */
export interface HistoryInfo {
  id: string;
  parsed: boolean;
  statusLabel: string;
  task?: string;
  startedAt?: string;
  endedAt?: string;
  /** 工作区相对报告路径（正斜杠） */
  relPath: string;
  /** 报告里登记的产出目录名（用于「孤儿产出」诊断；老报告可能没有） */
  artifactsDirName?: string;
  /** 报告标题里的工作流名（可选，仅用于展示） */
  workflow?: string;
}

export interface WorkflowEntry {
  name: string;
  desc: string;
  invalid: boolean;
  problems: string[];
  warnings: string[];
  /** 步骤数（加载成功时的 steps.length；失败为 0）。统一资产清单用。 */
  steps?: number;
}

export interface ToolResult {
  ok: boolean;
  text: string;
  /** 本次调用启动的验证，包含排队和自动重试。无头宿主等本轮结束后再退出。 */
  verification?: Promise<void>;
}

/** reset 门的投递物：交接稿（模型可见）+ 给用户看的可见告知（随后被遮蔽，只留给 Chat 视图）。 */
export interface ResetRequest {
  /** 交接稿正文：替换后**系统提示之外唯一**的模型可见内容。 */
  handoff: string;
  /** 可见告知：append 来源（Chat 显示），随后被同一次替换遮蔽（模型看不到）。 */
  notice: { summary: string; text: string };
  /**
   * 动手前的**最后一道复查**（在 maintenance job 内、紧邻 append 之前同步调用）：
   * 实例在「等空闲窗口」这段时间里可能已被取消/收摊，那就**不做替换**。
   *
   * 必须是「重新读盘」的实现，不能闭包一个内存快照 —— 取消/完成走的是另一条 `readState`
   * （每次 JSON.parse 新对象）并会销毁实例目录，快照永远看不到（实测踩过：护栏成了空操作）。
   */
  canProceed?: () => boolean;
}

/**
 * reset 门的执行结果。**失败绝不抛**：引擎据此如实播报并**照常投递 DO**——
 * 「没换成」不能演变成「本步无法执行」。
 */
export interface ResetOutcome {
  ok: boolean;
  /** 失败原因（ok=false 时给出；引擎翻成人话写进播报，绝不静默） */
  reason?: "no_session" | "no_maintenance" | "surface_too_short" | "unbalanced" | "balance_error" | "aborted" | "not_idle" | "instance_gone" | "maintenance_failed";
  /** 诊断补充（宿主异常原文） */
  detail?: string;
  /** 被遮蔽的节点数（ok=true 时给出） */
  shadowed?: number;
  /** 交接稿节点 seq（ok=true 时给出） */
  handoffSeq?: number;
  /** 可见告知节点 seq（ok=true 时给出） */
  noticeSeq?: number;
}

/**
 * 引擎对外的端口：向属主会话投递**指令 / 播报**（两类，各自一个端口）/ 委派独立验证者（T1 的唯一入口）。
 *
 * **为什么要分成两个端口**（判据 1）：投递只有两种意图，载体必须跟着意图走 ——
 *   · {@link EnginePorts.deliverDirective}（指令）= 唤醒：DO 提示词、命令要模型转达的话、
 *     交卷提醒。载体是 `agent.steer`：空闲开新一轮、运行中在下一个 step 边界取走。
 *   · {@link EnginePorts.deliverNotice}（播报）= 只记录：验证进度、判定、暂停/审查门/完成/取消
 *     告知。载体是**直接 append 到会话可见面**：不进收件箱 ⇒ 不唤醒空闲驱动器、也不把正在
 *     收尾的回合续上；立刻可见 ⇒ 用户时间线上马上多一行；仍在会话里 ⇒ 模型下一回合看得到，
 *     且仍被 reset 的整段替换遮蔽。
 * 端口名就是分类，调用点一眼看得出选了哪一类（见 `docs/v2/delivery-classification.md` 与
 * `scripts/delivery-classification-test.mjs` 的静态审计）。
 */
export interface EnginePorts {
  /**
   * **指令**投递给主会话（插件消息 + 唤醒）。用于「要模型干活」的一切投递。
   * `summary` 是给**用户看**的一行摘要：本包客户端按 `source.form === "notice"` + `summary`
   * 渲染成不展开就能读的 notice 行；省略则不匹配播报节点，交给宿主 0.3 默认的
   * 上下文行或回合触发行呈现。
   *
   * `opts.dedupe === false` 表示**引擎自驱的投递**（DO / 推进 / 重置告知等）不去重：
   * 去重本是给「用户连按命令」的护栏，用在状态迁移上会把真实迁移吞掉（实测：手动 reset
   * 重投的 DO 与几秒前同一步的 DO 逐字相同 → 被去重 → 模型拿不到任何指令）。
   * 引擎的一律传 `{dedupe:false}`。
   */
  deliverDirective: (sessionId: string, text: string, summary?: string, opts?: { dedupe?: boolean }) => boolean;
  /**
   * **新一轮**（round）投递：与 {@link EnginePorts.deliverDirective} 同属「指令」类，但载体是
   * 宿主的 `agent.followup` —— 本回合**正常收尾**，这条消息成为**下一回合的第一条**。
   *
   * 只给「引擎自己开下一轮」的那一个调用点用（回合收尾的提醒：`deliverStepDo` 的
   * `opts.round`）。用 `steer` 投它会把这个正在收尾的回合续上，于是「一轮」与「一个回合」
   * 错位（实测 84 轮挤在 4 个回合里，模型把「回合」当成工作预算，自己宣告到了上限）。
   *
   * 缺省（未装配）时退回 `deliverDirective` —— 语义仍然正确，只是回合边界不如宿主原生。
   */
  deliverRound?: (sessionId: string, text: string, summary?: string, opts?: { dedupe?: boolean }) => boolean;
  /**
   * **播报**投递给主会话（给人看的记录，**不唤醒**）。载体是 `session.append(…, {surfaceOp:"append"})`：
   * 立刻成为可见面节点（用户时间线上马上多一行），且完全不碰驱动器（空闲的保持空闲，
   * 正在收尾的回合不被续上）。要求：**必须**传 `summary`，否则客户端退化成 opaque 注入行。
   */
  deliverNotice: (sessionId: string, text: string, summary?: string, opts?: { dedupe?: boolean; uiRef?: WorkflowUiRef }) => boolean;
  /**
   * **中止属主会话当前回合**：`/ralphflow-rewind` 的第一件事 —— 旧回合还在按旧任务书
   * 干活，不先停掉它，它的 `ralphflow_submit` 就会落到已经回退后的 `current_step` 上。
   *
   * 实现就是宿主「停止按钮」的同款调用（见 `src/index.ts`）：
   * `ctx.agents.get(sessionId)?.cancel({ kind: "user" }, { keepInbox: true })`。
   * `cancel` 在 `phase.kind === "idle"` 时是 no-op；`keepInbox: true` 保住空闲会话的收件箱。
   *
   * **可选且绝不阻断回退**：缺省（宿主没有这个能力）或抛错时，回退照常执行，只记一条
   * `interrupt_failed` 诊断日志 —— 用户换方向的入口不能因为中止失败而消失。
   */
  interrupt?: (sessionId: string) => void;
  /** Observe committed facts only; failures of this observer never affect the engine. */
  statusChanged?: () => void;
  /**
   * 本会话**最近一次工具调用**的时间（epoch ms）。回合收尾检查用它区分「在干活」和「空回合」：
   * 上次提醒之后有工具调用 = 有动作，不累计空回合，也就不会被 `SUBMIT_REMINDER_STALL_LIMIT` 暂停。
   *
   * 这是**进程内**的观察值，不落盘：宿主重启后第一条提醒会按空回合计（最多多催一次）。
   * 缺省（未装配）时一律按空回合处理 —— 与只按次数计数的老行为一致。
   */
  lastActionAt?: (sessionId: string) => number | undefined;
  /**
   * 引擎自己报一次「有动作」（进度记录 = 一次实质交卷），写回同一个观察值。
   *
   * 为什么模型侧要能写这条：宿主只在 `tool/call` 上报动作，而 `ralphflow_submit` 被**排除**在外
   * （否则连续空交卷会把空回合计数清零）。但「带未完成项的进度记录」不是空交卷 —— 模型确实
   * 交了一次本轮结论，回执也让它接着做。不记这一笔，紧接着的提醒就会说「上次提醒之后没有任何
   * 工具调用」，那是**假话**，而且会把这一轮算成空回合。
   */
  noteAction?: (sessionId: string, time: number) => void;
  /**
   * 把该会话**挂起的播报**在安全边界补齐（可见面尾部工具配对平衡时才落）。
   *
   * reset 门在整段替换**之前**先调一次：让先前因工具调用在飞而挂起的播报也被这次替换一并
   * 遮蔽掉 —— 否则它们会在交接稿之后落地，破坏「替换后表面 = 系统提示 + 交接稿 + DO」。
   * 缺省（未装配）时引擎照常工作（挂起的播报由插件自己的定时器补齐）。
   */
  flushNotices?: (sessionId: string) => void;
  /**
   * 重置门（步骤级 `reset: true` / 工作流级 `auto_reset: true` / 手动 `/ralphflow-reset`）的载体：
   * 把属主会话可见面 `nodes[1]` 到末尾整段替换成 `req.handoff`。**必须**在步骤边界的空闲窗口内
   * 完成（宿主侧用 `agent.runMaintenance` 钉死），失败就如实返回 `ok:false`（引擎照常投递 DO）。
   *
   * 缺省（未装配）时要重置的步骤**不重置**，但启动/推进回执会如实标注——绝不假装做过。
   */
  resetSurface?: (sessionId: string, req: ResetRequest) => Promise<ResetOutcome>;
  /** 委派独立验证者，返回判定（绝不接受主会话提供的判定） */
  verify: (req: VerifyRequest) => Promise<Verdict>;
  log?: (level: "info" | "warn" | "error", event: string, data?: unknown) => void;
  /**
   * 执行日志（JSONL）单文件上限（字节）。**测试注入口**（轮转只有注入小阈值才可验证）；
   * 缺省 10 MB，也可用环境变量 `RALPHFLOW_LOG_MAX_BYTES`（正整数）覆盖。
   * 它不是状态、不落盘到 `state.json`——只影响 append 前的轮转判据。
   */
  logMaxBytes?: number;
}

export interface VerifyRequest {
  instId: string;
  step: StepDef;
  workflow: WorkflowDef;
  userTask: string;
  ownerSession?: string;
  checkIndex: number;
  /**
   * 多验证者投票（`check_voting`）：本票的**专属检查依据**与序号。
   *
   * 有它 ⇒ 验证者提示词走**投票变体**（共享上下文 + 该票依据 + 「你是 N 个之一，只查自己
   * 这一条」约束，照抄 opencode `buildVotingCheckPrompt`）；没有它 ⇒ 单 `check` 步骤，
   * 检查依据取 `step.check`。**执行的判定只由 ports.verify 的返回决定**（T1），这里只传事实。
   */
  voter?: { index: number; count: number; check: string };
  /**
   * 本实例产出目录的**展示路径**（§1.7，正斜杠）。
   * 默认是工作区相对路径（验证者继承父会话工作区，按它就能读到 DO 的产出）；外部状态目录下
   * 运行态不在工作区里，给绝对路径。CHECK 提示词据此注入「产出目录」。
   */
  artifactsRelDir: string;
  /**
   * 已归一化的验证模型（优先级：步骤 `check_model` > 全局 `adversarial_check.model`）。
   * 归一化在**引擎**里做（`resolveCheckModel`），验证者只消费结果——与 opencode 的
   * `resolveVerifierModel` 同构，保证三端同一份资产解析出同一个模型。
   * `undefined` = **不传 `agentOptions`**，由宿主 `resolveChildAgentOptions` 让子代理
   * 继承**父级** provider/model——即发起会话的当前模型（不是 provider/部署默认）。
   */
  model?: { providerID: string; modelID: string };
  /**
   * 资产入口文件路径（子工作流展开后的步骤用它自己的入口）。参考根 = 它所在目录；CHECK
   * 提示词据此注入与 DO **同一段**「资产目录」，判据才允许写成「按 `format.md` 的 schema」
   * 这种短指针 —— 验证者自己读得到。该根**只解析资产资源**；要写出的交付物仍按产出目录。
   */
  assetPath?: string;
  /**
   * 取消句柄（dsh 委派契约要求的 "caller's cancellation"；不是超时预算）
   *
   * 注意这里**没有** `submitSummary`：执行者的交卷自述**不进验证者视野**（T1）。
   * opencode 与 claude 版都从不把自述传给验证者，并在提示词里明令"不要依赖任何外部
   * 提供的实现总结"。验证者的职责是**只看结果是否满足检查依据，不管执行者怎么做的**。
   * 交卷自述仍留在 `state.last_submit_summary`，但只服务于审查门改稿重交去重
   * （见 `onSubmit`），不再流向验证者。
   */
  signal: AbortSignal;
  /**
   * 执行日志（JSONL）写入端口 —— **验证者取证证据的入口**（§3.2）：
   * `verify.ts` 用它记下**发给验证者的提示词原文**与**验证者返回的原始输出**，
   * 好让「验证者为什么判错」在事后复盘得动（截断的日志排查时等于没有）。
   *
   * 由引擎提供，实例 id 已绑定；**写失败绝不影响验证**（引擎侧只告警不抛，这里调用方也
   * 各自兜底）。它不携带任何判定语义 —— 判定仍只走 `ports.verify` 的返回值（T1）。
   */
  logEvent?: (level: "info" | "warn" | "error", event: string, extra?: Record<string, unknown>) => void;
}

// ─── 引擎 ────────────────────────────────────────────────────────────────────

/**
 * §1.2 doctor lint：对**已通过硬校验**的工作流做可达性 / 收尾 / 模板 / 无检查告警
 * （对齐 opencode 的 `lintWorkflow`，但按我们的推进规则计算：`on_pass` 缺省 = 顺序下一步）。
 *
 * 这些是「引擎只在运行时才暴露、甚至永远不暴露」的问题：
 *   · 不可达步骤静默不执行；
 *   · 没有可达步骤能到 `done` → 工作流永远不完成；
 *   · 未解析的 `{{...}}` 原样进入提示词；
 *   · 非 manual 步没写 check → 该步**跳过对抗性验证**、直接推进（必须让作者知道）。
 */
export function lintWorkflow(steps: StepDef[], manual: Set<string>, autoReset = false): string[] {
  const warnings: string[] = [];
  if (steps.length === 0) return warnings;
  const byId = new Map(steps.map((s) => [s.id, s]));
  /** 与 nextStepId 同规则：on_pass 缺省 = 顺序下一步（末步 = done） */
  const passTarget = (s: StepDef): string => {
    if (s.on_pass) return s.on_pass;
    const i = steps.findIndex((x) => x.id === s.id);
    return i >= 0 && i + 1 < steps.length ? steps[i + 1]!.id : "done";
  };
  // 可达性：入口是 steps[0]，边 = on_pass/on_fail（on_fail 缺省指自身，不新增节点）。
  const reachable = new Set<string>();
  const queue = [steps[0]!.id];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const s = byId.get(id);
    if (!s) continue;
    const pass = passTarget(s);
    if (pass !== "done") queue.push(pass);
    queue.push(s.on_fail ?? s.id);
  }
  const unreachable = steps.filter((s) => !reachable.has(s.id)).map((s) => s.id);
  if (unreachable.length > 0) {
    warnings.push(`步骤 ${unreachable.map((s) => `\`${s}\``).join("、")} 从入口（steps 的第一项）沿 on_pass/on_fail 不可达，永远不会执行。`);
  }
  if (!steps.some((s) => reachable.has(s.id) && passTarget(s) === "done")) {
    warnings.push("没有任何可达步骤的 `on_pass` 为 `done`，工作流永远无法正常完成（会一直循环）。");
  }
  // 未解析的模板变量：本版本**不解析任何** `{{...}}` 记号（产出目录会自动注入提示词，不需要记号）。
  for (const s of steps) {
    for (const field of ["desc", "do", "check", "input", "output"] as const) {
      const text = s[field];
      if (typeof text !== "string") continue;
      for (const m of text.matchAll(/\{\{[^{}]*\}\}/g)) {
        warnings.push(`步骤 \`${s.id}\` 的 ${field} 含模板变量 ${m[0]}，引擎不会解析（本版本不提供模板记号；产出目录本就会自动注入 DO/CHECK 提示词）。`);
      }
    }
  }
  // 缺少程序验证、独立验证和审查门的步骤，交卷后直接推进。
  //   · 非 manual 步 → DO 完成后直接进入下一步，不会被独立验证 —— 作者必须知道（告警）；
  //   · manual 步 → 纯人工审查是**刻意的默认**，不是问题（不告警）。
  for (const s of steps) {
    if (!s.check_command && !stepHasVerification(s) && !manual.has(s.id)) {
      warnings.push(`步骤 \`${s.id}\` 未配置对抗性检查（无 \`check\`/\`check_voting\`），DO 完成后直接进入下一步，不会被独立验证。`);
    }
  }
  // 投票配置的 lint（硬错误已在加载期拦截，这里只报已通过校验但仍可优化的写法）——
  // 照抄 opencode §3.5：单票且没配模型 = 等同单验证者，建议直接用 check 或配多视角。
  for (const s of steps) {
    const entries = s.check_voting;
    if (!Array.isArray(entries) || entries.length === 0) continue;
    if (entries.length === 1 && !entries[0]?.model) {
      warnings.push(`步骤 \`${s.id}\` 的 \`check_voting\` 只有 1 个验证者且未指定 \`model\`：等同单验证者，建议直接用 \`check\` 或配多视角/多模型。`);
    }
  }
  // `auto_reset` 成本提示（对齐 opencode）：纯线性流（所有步骤的有效 on_fail 都指自身）配
  // `auto_reset: true` 时，**每次失败重试**也会换干净上下文 —— 正确但 token 成本明显更高，
  // 作者应知情（这是信息级提示，不是「配置错了」）。on_fail 缺省即自身，按有效值判。
  if (autoReset && steps.length > 0 && steps.every((s) => (s.on_fail ?? s.id) === s.id)) {
    warnings.push("`auto_reset: true` 且所有步骤的 `on_fail` 都指向自身（纯线性流）：每次失败重试也会重置上下文，token 成本较高。");
  }
  // 静态门与按轮门**互不遮蔽**（静态门管「进入本步前换」，按轮门管「本步攒够 3 次自报未完成
  // 再换」）。同一步同时拥有两种触发是正常配置（返工由静态门换、长循环由按轮门换），不告警。
  return warnings;
}

/** 人类可读时长（报告用）：`45s` / `3m12s` / `1h05m` */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "未知";
  const total = Math.floor(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m${total % 60}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/**
 * 产出目录名 = 任务摘要 slug + 实例 id 尾段（照 opencode `makeArtifactsDirName` 语义）。
 *
 * 三条不可退让的细节：
 *   1. **按码点截断**（`Array.from`）：普通 `slice()` 会把代理对切成半个 UTF-16 单元，
 *      落成目录名时变成 U+FFFD —— 提示词里的名字与磁盘上的真实目录就指到两个地方。
 *      先截断再 trim `-`：截断本身可能暴露一个尾随 `-`。
 *   2. **剥掉路径分隔符与 `.`**：slug 可能来自任意用户任务，绝不能让 `..`、`/`、`\`
 *      把产出目录带出 `artifacts/`。
 *   3. 尾段只取 instId 最后一段：同一任务并发跑时 slug 相同、尾段不同 → 不互相覆盖。
 *
 * slug 为空（任务全是空白/被剥字符）→ 直接回退整个 `instId`（保证目录名非空且唯一）。
 */
export function makeArtifactsDirName(task: string, instId: string): string {
  const slug = Array.from(
    String(task || "").trim()
      .replace(/\s+/g, "-")
      .replace(/[\\/:*?"'`<>|.$&(){}[\];!#~^]/g, ""),
  ).slice(0, 30).join("").replace(/^-+|-+$/g, "");
  const suffix = String(instId).split("-").pop() || "0";
  return slug ? `${slug}-${suffix}` : String(instId);
}

/**
 * 内置工作流资产（不落盘，只存在于插件目录；lib/engine.js → ../workflows/<name>/workflow.yaml）。
 *
 * 取模块目录**必须**用 `fileURLToPath`：`new URL(import.meta.url).pathname` 不做百分号解码，
 * Windows 上还给出 `/C:/…`（盘符前多一个 `/`，`path.resolve` 之后盘符变成一个**字面目录名**）。
 * 两者都让 `statSync` 必然失败 → 内置工作流回落不到 → 全新安装时一个可用工作流都没有
 * （`listWorkflows` 无条件列出 `loop`/`spec`，于是表现为「(无描述)（定义无效）」）。
 *
 * 这条路径在纯 ASCII 的 Linux/macOS 上**静默正常**，所以只有 Windows、或安装路径带空格/非
 * ASCII 字符时才会暴露 —— 回归见 `scripts/builtin-workflow-path-test.mjs`。
 */
export function builtinWorkflowPath(name: string): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...assetCandidates(path.resolve(here, "..", "workflows"), name, FLOW_ENTRY_FILE),
    ...assetCandidates(path.resolve(here, "..", "..", "workflows"), name, FLOW_ENTRY_FILE),
  ];
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
}

/** 用户级工作流目录：`<DSH_HOME|~/.dsh>/ralph-flow/workflows` */
export function globalWorkflowsDirOf(): string {
  return userRalphFlowDir("workflows");
}

/**
 * 只读某个项目根（+ 用户级目录 + 内置）里**全部工作流的名字与描述** —— 不建引擎、不建任何目录。
 *
 * 动态快捷命令 `/ralphflow-<名字>` 在插件加载时登记，而引擎是按工作区**惰性**创建的
 * （首个工具调用才建）。只靠引擎的话，用户在新项目里第一次打开会话时，自己建的工作流
 * 还没有快捷命令。这个函数让登记可以在 `session/created` 时廉价完成（纯读目录）。
 *
 * **必须包含内置工作流**（`loop`/`spec`）——它们不落盘，只存在于插件目录，漏掉就会让
 * `/ralphflow-loop`、`/ralphflow-spec` 消失。项目根里的同名文件遮蔽内置（有意行为）。
 */
export function listWorkflowsIn(workspace: string, runtime: RuntimeOptions = {}): Array<{ name: string; desc: string }> {
  const found = new Map<string, string>(); // name → 入口文件路径（项目根优先，其次用户级，最后内置；无头时只剩后两者）
  // 无头运行的工作流来源隔离与引擎加载面同一条规则：只认用户级与内置。
  const headless = headlessModeEnabled(runtime.ignoreWorkspaceWorkflows);
  for (const dir of assetSearchDirs(workspace, headless)) {
    for (const [name, file] of discoverAssetsIn(dir, FLOW_ENTRY_FILE)) {
      if (!found.has(name)) found.set(name, file);
    }
  }
  for (const name of BUILTIN_WORKFLOWS) {
    if (found.has(name)) continue;
    const p = builtinWorkflowPath(name);
    if (p) found.set(name, p);
  }
  return [...found].map(([name, file]) => {
    let desc = "";
    try {
      const doc = yaml.load(fs.readFileSync(file, "utf-8")) as { description?: unknown } | null;
      if (doc && typeof doc === "object" && typeof doc.description === "string") desc = doc.description;
    } catch {}
    return { name, desc };
  });
}

export function createEngine(projectDir: string, ports: EnginePorts, runtime: RuntimeOptions = {}) {
  // 运行态布局只有一处解析（外部状态目录 / 无头模式都在这里落定）：所有实例共用同一份
  // 根，报告、产出、实例目录绝不会一半在项目根、一半在外部目录。
  const layout = resolveRalphFlowLayout(projectDir, runtime);
  const root = layout.root;
  const instancesDir = layout.instancesDir;
  const workflowsDir = layout.workflowsDir;
  const reportsDir = layout.reportsDir;
  const artifactsDir = layout.artifactsDir;
  /** 运行态在项目根之外：报告与提示词里的路径必须给绝对路径（工作区里读不到相对路径）。 */
  const externalState = layout.external;
  /** 无头运行：项目级资产不可信，人工审查门没人放行。 */
  const headless = layout.headless;
  /** 报告目录在人类可读文案里的写法（默认沿用工作区相对路径，外部化时给绝对路径）。 */
  const reportsDirLabel = displayPath(projectDir, reportsDir, externalState);
  /**
   * 实例 → 在飞取消信号集合（取消/重开/暂停时中止验证者，不白烧 token）。
   *
   * **一实例一个集合**而不是一个句柄：多验证者投票时同一实例会同时有 N 笔在飞委派，
   * 只存一个会把先发的那 N-1 笔漏掉（取消/重开时止不住，白烧 token 且留下孤儿）。
   */
  const aborts = new Map<string, Set<AbortController>>();
  function addAbort(instId: string, controller: AbortController): void {
    let set = aborts.get(instId);
    if (!set) { set = new Set(); aborts.set(instId, set); }
    set.add(controller);
  }
  function dropAbort(instId: string, controller: AbortController): void {
    const set = aborts.get(instId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) aborts.delete(instId);
  }
  /** 中止某实例下**所有**在飞验证者（一次只该由一个入口调用：取消 / 重开审查门） */
  function abortInstance(instId: string): number {
    const set = aborts.get(instId);
    if (!set) return 0;
    const n = set.size;
    for (const c of set) { try { c.abort(); } catch {} }
    aborts.delete(instId);
    return n;
  }

  // ─── 属主心跳（跨进程判活，见 owner.ts）────────────────────────────────────
  //
  // 只由**正在驱动实例**的运行时刷新：DO 中 / 验证中。暂停、审查门、等待人工处理不需要
  // 属主 —— 它们本来就该由任何 host 接管，也绝不能因为属主没了被误判成中断。
  /** 本进程正在驱动的实例（心跳的刷新范围）。 */
  const driving = new Set<string>();
  let drivingTimer: ReturnType<typeof setInterval> | undefined;

  /** 这个实例当前是否需要一个属主（决定心跳是否继续）。 */
  function needsOwner(s: InstanceState): boolean {
    return s.active && !s.paused && (!s.do_submitted || s.program?.status === "running" || s.delegations.length > 0);
  }

  /**
   * 开始/继续驱动一个实例。定时器每次**重读 state**：实例结束、暂停、到了审查门，或已被
   * 另一个运行时接管，就自行移除 —— 绝不在实例销毁后把目录写回来。
   */
  function startDriving(instId: string): void {
    driving.add(instId);
    if (drivingTimer) return;
    drivingTimer = setInterval(() => {
      for (const id of [...driving]) {
        // 心跳与判定落账写同一份 state.json；共用实例锁，避免读-改-写互相覆盖。
        void withStateLock(id, () => {
          try {
            const fresh = readState(id);
            if (!fresh || !needsOwner(fresh) || (fresh.owner_runtime && fresh.owner_runtime !== runtimeId())) {
              driving.delete(id);
              return;
            }
            fresh.owner_runtime = runtimeId();
            fresh.owner_heartbeat_at = Date.now();
            writeState(fresh, id);
          } catch (e) {
            log("warn", "owner_heartbeat_failed", { instId: id, error: msg(e) });
          }
        });
      }
    }, OWNER_HEARTBEAT_REFRESH_MS);
    (drivingTimer as unknown as { unref?: () => void }).unref?.();
  }

  // ─── 单根：一个引擎只服务一个项目根 ────────────────────────────────────────
  //
  // 这里曾有一个「全局实例索引」（`~/.dsh/ralphflow-instances-index.json`）把 instId
  // 映射到工作区，好让**一个**引擎服务多个工作区。那是 dsh 版独有的复杂度，也正是
  // 「写入看会话目录、读取看进程 cwd」这类缺陷的来源：引擎的 `projectDir` 曾是 dsh
  // 进程的 cwd，而实例资产落在会话目录，真实 GUI 里两者必然不同（实测 `dsh web`
  // 的 cwd = `/home/yj`，会话的项目根 = `/home/yj/ralph-flow-dsh`）—— 于是自定义工作流
  // 加载不到、历史列表永远是空的、doctor 看不见残留。
  //
  // 现在引擎**按项目根实例化**（见 `index.ts` 的 `engineFor`），这正是 opencode 版的
  // 形状（它的插件是「每个项目目录一个实例」，见其 `engine.ts:9`）。所有路径只有一根，
  // 索引、`workspaceOf()` 的回落、跨项目根联合扫描一并删除。

  /**
   * 每实例产出目录（§1.7）：`<项目根>/.dsh/ralph-flow/artifacts/<artifacts_dir_name>/`。
   *
   * 目录名来自 `state.artifacts_dir_name`（缺省回退 `instId`，兼容老 `state.json`）。
   * 注意：销毁流程必须**先**解析出这个路径，再删实例目录（不变量 3）。
   */
  function artifactsDirOf(instId: string): string {
    return path.join(artifactsDir, artifactsDirNameOf(instId));
  }

  /** 产出目录的目录名：`state.artifacts_dir_name`，缺省回退 `instId`（向后兼容） */
  function artifactsDirNameOf(instId: string): string {
    const s = readState(instId);
    const n = s?.artifacts_dir_name;
    return typeof n === "string" && n.trim() ? n : instId;
  }

  /**
   * 产出目录的**工作区相对路径**（正斜杠，可嵌进 DO/CHECK 提示词）。
   * 验证者继承父会话工作区，所以这个路径对它同样可读。
   *
   * 外部化时运行态不在工作区里：这里改给**绝对路径**，否则执行者与验证者都会按工作区
   * 解析出一个不存在的目录。
   */
  function artifactsDisplayDirOf(instId: string): string {
    return displayPath(projectDir, path.join(artifactsDir, artifactsDirNameOf(instId)), externalState);
  }

  /**
   * 报告的路径（完成/取消消息、历史列表、状态查询共用同一份事实）。
   * 默认是工作区相对路径；外部化时给绝对路径，报告在项目根之外也指得准。
   */
  function reportPathOf(instId: string): string {
    return displayPath(projectDir, path.join(reportsDir, `${instId}.md`), externalState);
  }

  // ─── 执行日志（JSONL，docs/v2/execution-log-brief.md）───────────────────────
  //
  // 与 `state.json` **同目录**的 append-only 文件事实：不是状态，不落任何 InstanceState
  // 字段（§3.5）。它是给机器（grep / jq）看的完整事件流，与人类可读的报告分工不重叠
  // （§1：报告不抄日志、日志不倒报告内容）。三条硬规则：
  //   · 轮转照 opencode（上限 10 MB / 保留 3 份），阈值可注入（测试压到 1 KB）；
  //   · 写日志的任何异常**只告警、绝不抛出**（§3.4）：不中断工作流、不改变推进判定；
  //   · 实例目录不存在（已销毁）时**直接返回**——绝不 mkdir 把实例目录复活成幽灵
  //     （与 `writeState` 的「销毁后不再写」同一纪律）。

  /** 单文件上限：显式端口 > 环境变量 > 缺省 10 MB（只有正数才算数） */
  function resolveLogMaxBytes(v: unknown): number {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
    const env = Number(process.env.RALPHFLOW_LOG_MAX_BYTES);
    if (Number.isFinite(env) && env > 0) return Math.floor(env);
    return MAX_LOG_SIZE_BYTES;
  }
  const logMaxBytes = resolveLogMaxBytes(ports.logMaxBytes);

  /** 运行期日志（随实例目录销毁） */
  const logFileOf = (instId: string): string => path.join(instanceDir(instId), "execution.log");
  /** 归档日志（随报告一起永久保留） */
  const archivedLogOf = (instId: string): string => path.join(reportsDir, `${instId}-execution.log`);

  /** 只写插件的 `log()` 端口（诊断），吞掉端口自身抛出的异常 */
  const logToPort = (level: "info" | "warn" | "error", event: string, data?: unknown) => {
    try { ports.log?.(level, event, data); } catch {}
  };

  /**
   * 轮转（照 opencode 在 append **之前**判）：当前文件达到上限 →
   * `.1`（`.1→.2`、`.2→.3`，`.3` 删除）。rename/rm 失败都在这里吞掉：
   * 真写不进去由 append 的 catch 统一兜（只告警），轮转本身绝不抛。
   */
  function rotateLogIfNeeded(file: string): void {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < logMaxBytes) return;
    try { fs.rmSync(`${file}.${MAX_LOG_ROTATIONS}`, { force: true }); } catch {}
    for (let i = MAX_LOG_ROTATIONS - 1; i >= 1; i--) {
      try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch {}
    }
    try { fs.renameSync(file, `${file}.1`); } catch {}
  }

  /**
   * 追加一行 `{ ts, level, event, instId, ...extra }` 到实例的执行日志。
   *
   * **绝不抛出**：目录只读 / 磁盘满 / 轮转失败一律只记一条 warning 到插件 `log()` 端口（§3.4），
   * 推进判定与验证判定完全不受影响。这里**有意不经过 `log()`**（那会再写一次执行日志，
   * 既无意义又可能自激）。
   */
  function logEvent(instId: string, level: "info" | "warn" | "error", event: string, extra?: unknown): void {
    try {
      if (!instId || !fs.existsSync(instanceDir(instId))) return;
      const file = logFileOf(instId);
      rotateLogIfNeeded(file);
      const payload: Record<string, unknown> = extra && typeof extra === "object" && !Array.isArray(extra)
        ? { ...(extra as Record<string, unknown>) }
        : extra === undefined ? {} : { data: extra };
      delete payload.instId; // 每行自带 instId，避免重复键
      const entry = { ts: new Date().toISOString(), level, event, instId, ...payload };
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf-8");
    } catch (e) {
      logToPort("warn", "execution_log_write_failed", { instId, event, error: msg(e) });
    }
  }

  /**
   * 诊断端口 + 执行日志**双写**：既有的 `log(level, event, {instId, ...})` 调用因此
   * 自动进入实例日志（§3.2 最后一条：`state_unlink_failed` / `instance_dir_remove_failed`
   * / `instance_dir_not_removed` 之类的既有告警都能在日志里复盘）。
   *
   * 只有 payload 里带**真实例 id** 的调用才写文件；`instId` 位置被塞了别的 id（例如
   * `deliver_failed` 传的是会话 id）时由 logEvent 的「实例目录必须存在」守卫挡掉。
   */
  const log = (level: "info" | "warn" | "error", event: string, data?: unknown) => {
    logToPort(level, event, data);
    const instId = data && typeof data === "object" ? (data as { instId?: unknown }).instId : undefined;
    if (typeof instId === "string" && instId) logEvent(instId, level, event, data);
  };

  /** 暂停入日志：原因与步骤都是可复盘的原始事实（不改变任何状态，只记录） */
  function logPause(instId: string, state: InstanceState, reason: string, extra?: Record<string, unknown>): void {
    logEvent(instId, "warn", "pause", { step: state.current_step, reason, ...extra });
  }

  /**
   * 归档执行日志副本到 `<reports>/<id>-execution.log`（§3.1）。
   *
   * 运行期日志会轮转，归档必须按时间序把**保留份 `.N` → 当前文件**拼回一份完整事件流；
   * 只拷当前文件会让轮转前的验证轨迹（例如 `verifier_progress`）在归档后消失。
   * 保留份不存在就跳过（首轮/未轮转是常态）；拼回的边界天然落在行尾 —— 每次 append 都以
   * `\n` 收尾，因此跨文件拼接不会制造半行。
   *
   * **失败只告警、不阻塞销毁**：报告才是主事实，日志是辅助证据，不能因为辅助证据写不出来
   * 就把实例卡住。「报告归档失败 → 不销毁」那条不变量一字不动，见 {@link destroyInstance}。
   */
  function archiveExecutionLog(instId: string): string | null {
    const src = logFileOf(instId);
    try {
      if (!fs.existsSync(src)) return null;
      fs.mkdirSync(reportsDir, { recursive: true });
      const dst = archivedLogOf(instId);
      const chunks: string[] = [];
      for (let i = MAX_LOG_ROTATIONS; i >= 1; i--) {
        const rotated = `${src}.${i}`;
        if (!fs.existsSync(rotated)) continue;
        chunks.push(fs.readFileSync(rotated, "utf-8"));
      }
      chunks.push(fs.readFileSync(src, "utf-8"));
      fs.writeFileSync(dst, chunks.join(""), "utf-8");
      return dst;
    } catch (e) {
      logToPort("warn", "execution_log_archive_failed", { instId, error: msg(e) });
      return null;
    }
  }

  function ensureLayout(): void {
    const dirs = [root, instancesDir, reportsDir, artifactsDir];
    // 项目资产目录只在默认布局下创建：外部化/无头运行时**绝不**在目标仓库里留下
    // `.dsh/ralph-flow/`（那是「零污染」契约，也是 git status 保持干净的前提）。
    if (!externalState && !headless) dirs.push(workflowsDir);
    for (const p of dirs) {
      try { fs.mkdirSync(p, { recursive: true }); } catch {}
    }
    // 内置工作流**有意不落盘**（对齐 opencode/claude 的 ensureProjectWorkflows）：
    // loadWorkflow 会回落到插件目录，所以内置始终解析到**随插件发布的最新版本**。
    // 工作区里的同名副本会遮蔽插件目录，并在插件升级后变成陈旧副本；
    // 用户要定制，就在本目录放同名文件（遮蔽是有意的，也是唯一的定制入口）。
  }

  // ─── 工作流加载与校验（坏文件 fail-fast 说人话）────────────────────────────

  const KNOWN_STEP_KEYS = new Set(["id", "desc", "do", "check", "check_command", "check_command_timeout", "check_voting", "check_model", "input", "output", "on_pass", "on_fail", "max_fail_count", "reset"]);
  /**
   * 调用点**接受**的键（其余走 {@link callPointKeyWarning} 逐键告警 + 指路）。
   * 前六个是必填（与普通步骤同一条硬规则，照抄 opencode/claude 的加载器顺序）；
   * `reset` 可选且**在调用点上生效**（进入子工作流 = 首个展开后子步骤的重置）；
   * `do` 可选且**在调用点上生效**（这段子工作流要做什么 → 下沉到子步骤的 `task`，
   * 不写就继承父级任务 —— 与 `reset` 一样是「零新概念：同一个键、同一个意思，只是层级不同」）。
   */
  const CALL_POINT_KEYS = new Set(["id", "desc", "do", "input", "output", "workflow", "on_pass", "on_fail", "max_fail_count", "reset"]);
  const KNOWN_WF_KEYS = new Set(["kind", "description", "manual_step", "adversarial_check", "auto_reset", "steps"]);
  /** 已移除 Graph 的顶层字段：出现即硬拒绝（顶层节点列表、节点依赖、并行调度）。 */
  const GRAPH_TOP_LEVEL_KEYS = ["nodes", "depends_on", "dependsOn", "dependencies", "parallel"] as const;
  /** 已移除 Graph 的步骤字段：节点依赖与并行执行（普通工作流没有这些语义）。 */
  const GRAPH_STEP_KEYS = ["depends_on", "dependsOn", "dependencies", "execution", "parallel"] as const;

  /**
   * 识别旧 Graph 定义字段（不看 `kind`）：顶层节点列表 / 节点依赖 / 并行调度键。
   * 返回第一条命中字段的人话位置；没有命中返回 undefined。
   */
  function graphDefinitionFieldOf(doc: Record<string, unknown>): string | undefined {
    for (const key of GRAPH_TOP_LEVEL_KEYS) {
      if (Object.prototype.hasOwnProperty.call(doc, key)) return `顶层 \`${key}\``;
    }
    if (!Array.isArray(doc.steps)) return undefined;
    for (const raw of doc.steps) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const step = raw as Record<string, unknown>;
      const id = typeof step.id === "string" && step.id.trim() !== "" ? step.id : "?";
      for (const key of GRAPH_STEP_KEYS) {
        if (Object.prototype.hasOwnProperty.call(step, key)) return `步骤 \`${id}\` 的 \`${key}\``;
      }
    }
    return undefined;
  }

  function knownWorkflowDirs(): string[] {
    // 单根：本项目根的工作流目录 + 用户级目录（内置工作流不落盘，由 builtinWorkflowPath 回落）。
    // 无头运行只认用户级与内置：受管业务仓库里放同名文件不能覆盖工厂内置 Flow。
    return assetSearchDirs(projectDir, headless);
  }

  /** 「工作流能放哪」的文案：无头模式不把作者引向被忽略的项目资产目录。 */
  function workflowPlacementText(name: string): string {
    const dir = knownWorkflowDirs()[0]!;
    return `${dir}/${name}/workflow.yaml（目录形态；单文件 ${dir}/${name}.yaml 也识别）`;
  }

  function workflowPaths(name: string): string[] {
    return knownWorkflowDirs().flatMap((dir) => assetCandidates(dir, name, FLOW_ENTRY_FILE));
  }

  function listWorkflows(): WorkflowEntry[] {
    const names = new Set<string>(BUILTIN_WORKFLOWS);
    for (const dir of knownWorkflowDirs()) {
      for (const name of discoverAssetsIn(dir, FLOW_ENTRY_FILE).keys()) names.add(name);
    }
    return [...names].sort().map((n) => {
      const { def, problems, warnings } = loadWorkflow(n);
      return { name: n, desc: def?.description ?? "", invalid: !def, problems, warnings, steps: def?.steps.length ?? 0 };
    });
  }

  /**
   * 加载一份工作流定义：YAML → 硬校验 → **子工作流加载期静态展开** → lint。
   *
   * 子工作流调用点（`workflow:` 代替 `do:`）在这里就被**就地展开**：调用点换成一串子步骤，
   * 每个子步骤 id 是 `调用点id/子步骤id`，子工作流的出口接到调用点的 `on_pass`。于是
   * 「嵌套」对运行期完全不可见：`current_step`、`fail_counts`、`advance`、审查门、验证者
   * 全按普通步骤走 —— **零新增 InstanceState 字段**（opencode 用运行期状态栈，本实现刻意不用）。
   *
   * 加载期硬错误（说得清楚、指得明白，绝不静默、绝不拖到运行期）：子工作流文件加载不出来、
   * 子工作流成环、**嵌套深度超 {@link MAX_SUBWORKFLOW_DEPTH}**（递归展开器的栈保护：过深的链
   * 一律在这里拿到硬错误，绝不冒泡 RangeError）、id 含 {@link SUBWORKFLOW_ID_SEP} 撞展开、
   * 展开后步骤总数超 {@link MAX_EXPANDED_STEPS}、展开后 id 撞名、调用点 workflow 名非法。
   *
   * `ctx` 只在**作为子工作流被展开**时传入（携带调用链、继承的验证模型、共享的展开计数器）；
   * 用户/工具直接加载某个工作流时不传，行为与改造前逐字一致（无调用点的工作流零差异）。
   *
   * `sourceFile` 只在**按路径诊断**时传入：路径入口必须读取所给文件的真实内容，不能拿
   * `name` 再按「项目级 → 用户级 → 内置」解析一遍 —— 同名资产会遮蔽目标，旧 Graph 路径
   * 也会被误报成「未找到工作流」而拿不到 v3.0 移除硬错误。
   */
  function loadWorkflow(name: string, ctx?: SubWorkflowLoadCtx, sourceFile?: string): { def: WorkflowDef | null; problems: string[]; warnings: string[] } {
    const problems: string[] = [];
    const warnings: string[] = [];
    /** 展开计数器：整条调用链共享，任一层的超限都立刻被读到（超了就地中止，绝不先展开完再说） */
    const counter = ctx?.counter ?? { count: 0 };
    /** 从最外层到**当前**工作流的名字链：成环检测 + 报错里说清调用路径 */
    const chain = [...(ctx?.chain ?? []), name];
    // 嵌套过深：**展开任何一层之前**就拒绝。展开器是递归的，没有这道闸，一条每层零步骤的
    // 长链（步数上限看不见）会把宿主 JS 调用栈打爆，抛 RangeError 给调用方 —— 那是崩溃，
    // 不是加载期硬错误（见 MAX_SUBWORKFLOW_DEPTH 的实测记录）。
    if (chain.length > MAX_SUBWORKFLOW_DEPTH) {
      problems.push(
        `${DEPTH_TAG}（加载期硬错误）：调用链已到第 ${chain.length} 层，超过上限 ${MAX_SUBWORKFLOW_DEPTH} 层。`
        + `调用链：${formatCallChain(chain)}。`
        + `请把链拆浅 —— 复用同一个子工作流（而不是逐层生成/复制工作流文件），或把深层流程直接内联到父工作流里。`
        + `展开器是递归的：宿主 JS 调用栈装不下无界递归，所以在**展开任何一层之前**就拒绝，绝不把 RangeError 抛给调用方。`,
      );
      return { def: null, problems, warnings };
    }
    const capProblem = (): string =>
      `${CAP_TAG} ${MAX_EXPANDED_STEPS}（加载期硬错误，展开已立刻中止）：工作流 \`${name}\` 展开到第 ${counter.count} 步时超限。`
      + `子工作流按调用点**就地展开**（同一个子工作流被多个调用点引用会重复展开），请缩减调用点数量或子工作流规模。`;
    let raw: string | undefined;
    let usedPath: string | undefined;
    let externalLink = false;
    if (sourceFile !== undefined) {
      // 路径入口的唯一目标就是**这个文件**：直接读它，不参与按名字的来源解析。
      try {
        raw = fs.readFileSync(sourceFile, "utf-8");
        usedPath = sourceFile;
      } catch (e) {
        problems.push(`${sourceFile} 无法读取：${e instanceof Error ? e.message : String(e)}`);
        return { def: null, problems, warnings };
      }
    } else {
      if (headless && (/[\\/]/.test(name) || name === ".." || name === ".")) {
        return { def: null, problems: ["无头运行请填写用户级或内置工作流的名字，路径仅用于诊断。"], warnings };
      }
      for (const p of workflowPaths(name)) {
        try {
          if (!fs.statSync(p).isFile()) continue;
          const file = headless ? fs.realpathSync(p) : p;
          externalLink = headless && !insideDir(file, fs.realpathSync(globalWorkflowsDirOf()));
          raw = fs.readFileSync(file, "utf-8");
          usedPath = p;
          break;
        } catch {}
      }
      if (raw === undefined) {
        const p = builtinWorkflowPath(name);
        if (p) { try { raw = fs.readFileSync(p, "utf-8"); usedPath = p; } catch {} }
      }
      if (raw === undefined) {
        problems.push(`未找到工作流 "${name}"。把资产放到 ${workflowPlacementText("<name>")} 即可被加载。`);
        return { def: null, problems, warnings };
      }
    }
    raw = raw.replace(/^\uFEFF/, "");
    let doc: any;
    try {
      doc = yaml.load(raw);
    } catch (e) {
      problems.push(`${usedPath} YAML 解析失败：${e instanceof Error ? e.message : String(e)}`);
      return { def: null, problems, warnings };
    }
    if (!doc || typeof doc !== "object") {
      problems.push(`${usedPath} 内容不是一个 YAML 映射（应以 description/steps 开头）。`);
      return { def: null, problems, warnings };
    }
    for (const k of Object.keys(doc)) {
      // 旧 Graph 字段下面有专用硬错误，不能先被「未知键已忽略」抢先误导。
      if ((GRAPH_TOP_LEVEL_KEYS as readonly string[]).includes(k)) continue;
      if (!KNOWN_WF_KEYS.has(k)) warnings.push(`顶层键 \`${k}\` 本版本未支持，已忽略。`);
    }
    // ── 旧 Graph 定义：v3.0 已移除，必须给出明确的硬错误（不是晦涩的 YAML / 必填字段报错）──
    const graphField = graphDefinitionFieldOf(doc as Record<string, unknown>);
    if (doc.kind === "graph" || graphField !== undefined) {
      const what = doc.kind === "graph" ? "顶层 `kind: graph`" : graphField!;
      problems.push(
        `${usedPath} 是旧 Graph 定义（${what}）：Graph 已在 v3.0 移除，不再有 Graph 运行时，也不再识别 Graph 资产目录。`
        + `请把它改写成工作流资产（\`workflows/<名字>/workflow.yaml\`，步骤用 \`on_pass\` / \`on_fail\` 串行编排），或直接删除该文件。`,
      );
      return { def: null, problems, warnings };
    }
    // ── 遗留 `kind` 字段：flow 放行且只给一条温和告警；其它值硬错误并指路 ──────────
    if (doc.kind === "flow") {
      warnings.push(`${usedPath} 的顶层 \`kind: flow\` 已无需声明：v3.0 起工作流是唯一资产类型，这个字段可以删去。`);
    } else if (doc.kind !== undefined && doc.kind !== null) {
      problems.push(
        `${usedPath} 的 \`kind\` 是 ${describeValueKind(doc.kind)}：v3.0 起工作流资产不再用 \`kind\` 区分类型（Graph 已在 v3.0 移除），`
        + `请删去 \`kind\` 或改写成工作流资产；旧 Graph 定义请直接删除该文件。`,
      );
      return { def: null, problems, warnings };
    }
    const stepsRaw = doc.steps;
    if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
      problems.push(`${usedPath} 缺少非空的 steps 列表。`);
      return { def: null, problems, warnings };
    }
    // ── adversarial_check 容错（design §8 Q13 口径：自己不兑现的键一律 warn+ignore）──
    // 公开契约只允许 `model` 一个字段。其余字段（agent / system_prompt / timeout_ms）
    // 与「整个值不是对象」都在**加载期**告警并忽略：不拒收、不静默、不改作别的含义。
    // 告警必须在这里出现，不能拖到验证阶段。
    //
    // 解析提前到步骤之前：**展开子工作流时要拿它当「逐字段继承」的父级模型**
    // （opencode 的 `adversarial_check` 沿调用链继承，见 sinkVerificationModel）。
    const acRaw: unknown = doc.adversarial_check;
    // `undefined` / `null`（YAML 里只写了键名、没写值）= 没写，按缺省处理（与 manual_step 同口径）；
    // 其余非对象（true / "foo" / [...]）一律告警忽略。
    const acIsMap = acRaw !== undefined && acRaw !== null && typeof acRaw === "object" && !Array.isArray(acRaw);
    if (acRaw !== undefined && acRaw !== null && !acIsMap) {
      warnings.push(`\`adversarial_check\` 必须是对象（当前是${describeValueKind(acRaw)}），已忽略。本版本只支持 \`model\` 一个字段。`);
    }
    if (acIsMap) {
      for (const k of Object.keys(acRaw as Record<string, unknown>)) {
        if (k === "model") continue;
        if (k === "agent") {
          warnings.push("`adversarial_check.agent` 已从公开契约中删除（验证者子代理由 Ralphflow 按能力自动选择），已忽略。");
        } else if (k === "system_prompt") {
          warnings.push("`adversarial_check.system_prompt` 已从公开契约中删除（验证者职责是 Ralphflow 的内部定义），已忽略。");
        } else if (k === "timeout_ms") {
          warnings.push("`adversarial_check.timeout_ms` 本版本未支持（验证超时交给宿主 dsh 的原生看门狗），已忽略。");
        } else {
          warnings.push(`\`adversarial_check.${k}\` 本版本未支持，已忽略。`);
        }
      }
    }
    // 全局验证模型（adversarial_check.model）：字符串 "provider/model" 与对象 {providerID, modelID}
    // 两种形态都支持（对齐 opencode/claude）。解析不出的（裸名 / 对象缺字段 / 类型非法）→
    // 告警并回退到发起会话当前模型，绝不静默忽略——否则用户以为换了验证模型，实际没换。
    const acModelRaw = acIsMap ? (acRaw as { model?: unknown }).model : undefined;
    const globalModel = parseModelRef(acModelRaw);
    if (acModelRaw !== undefined && acModelRaw !== null && globalModel === undefined) {
      warnings.push(`\`adversarial_check.model\` 类型非法（当前是${describeValueKind(acModelRaw)}），已忽略并回退到发起会话当前模型（需要 "provider/model" 字符串或 {providerID, modelID} 对象）。`);
    } else if (globalModel !== undefined && !resolveCheckModel(globalModel)) {
      warnings.push(`\`adversarial_check.model\` 是${describeModelRef(globalModel)}，解析不出 provider/model，该配置被忽略并回退到发起会话当前模型（需要 "provider/model" 或 {providerID, modelID} 两个非空字符串）。`);
    }
    /** 本文件自己填了且**有效**的验证模型（无效 = 没填，逐字段继承时回退父级） */
    const fileModel = resolveCheckModel(globalModel) ? globalModel : undefined;
    /** 本层（含祖先链）生效的验证模型：子工作流填了有效 model 就覆盖父级，否则回退父级 */
    const effectiveModel = fileModel ?? ctx?.inheritedModel;

    // ── auto_reset（工作流级重置门，对齐 opencode）────────────────────────────
    // 语义 = 给**所有**步骤标 `reset: true`（任何方式进入都触发，含同步骤重试）。
    // 给了就必须是布尔（与步骤级 `reset` 同一口径）：`auto_reset: "true"` 这类字符串若静默
    // 当成 false，作者会以为每步都换了干净上下文、实际没换 —— 本仓库对「想开却配错」一律
    // 不静默（硬错误），与 `check` 非字符串、步骤级 `reset` 非布尔完全一致。
    // `undefined` / `null`（只写了键名）= 没写，按缺省处理（与 manual_step 同口径）。
    if (doc.auto_reset !== undefined && doc.auto_reset !== null && typeof doc.auto_reset !== "boolean") {
      problems.push(`顶层 \`auto_reset\` 必须是布尔值（当前是 ${describeValueKind(doc.auto_reset)}）：\`auto_reset: true\` 表示进入**每个**步骤前重置上下文（等价于给所有步骤标 \`reset: true\`）。写成字符串（如 "true"）不会被当成真值，请改成布尔。`);
    }
    const autoReset = typeof doc.auto_reset === "boolean" ? doc.auto_reset : undefined;

    // ── 步骤解析 ───────────────────────────────────────────────────────────────
    /** 每个步骤：`call = true` 表示它是子工作流调用点（`workflow:` 代替 `do:`），展开时才消费 */
    const entries: Array<{ step: StepDef; call: boolean }> = [];
    const ids = new Set<string>();
    stepsRaw.forEach((s: any, i: number) => {
      if (!s || typeof s !== "object") { problems.push(`第 ${i + 1} 个步骤不是映射。`); return; }
      if (!s.id || typeof s.id !== "string") { problems.push(`第 ${i + 1} 个步骤缺少 id。`); return; }
      if (ids.has(s.id)) { problems.push(`步骤 id 重复：\`${s.id}\`。`); return; }
      ids.add(s.id);
      // 子工作流调用点：出现 `workflow` 键即是（值非法另报硬错误）。
      const isCall = Object.prototype.hasOwnProperty.call(s, "workflow");
      // 被当作子工作流展开的文件里，步骤 id 不能含展开分隔符：`a` + `b/c` 与 `a/b` + `c`
      // 会展开出同一个 id（展开不再一一对应）。**加载期硬错误**，不留到撞名时才炸。
      if (ctx && s.id.includes(SUBWORKFLOW_ID_SEP)) {
        problems.push(`步骤 \`${s.id}\` 的 id 含 \`${SUBWORKFLOW_ID_SEP}\`：本工作流被当作子工作流展开时，这一步的 id 会变成 \`调用点id${SUBWORKFLOW_ID_SEP}${s.id}\`，含分隔符会与展开结果撞名。请改成不含 \`${SUBWORKFLOW_ID_SEP}\` 的 id。`);
      }
      for (const k of Object.keys(s)) {
        // 步骤级 `manual_step` 有专用硬错误（下面），不走「未知键 = 警告忽略」：
        // 这里的偏差会让人工审查门**静默消失**，必须 fail-fast。
        if (k === "manual_step") continue;
        // 调用点的键有专用告警（下面，逐键指路），不走通用「未知键」文案。
        if (isCall) continue;
        if (!KNOWN_STEP_KEYS.has(k)) warnings.push(`步骤 \`${s.id}\` 的键 \`${k}\` 本版本未支持，已忽略。`);
      }
      // ── 步骤级 `manual_step` 是加载期硬错误（人工门只认工作流级列表）──────────
      // opencode/pi 只认**工作流级列表**；步骤级写法在那边只是「不认识的步骤键」→
      // 警告忽略 → **人工审查门静默消失**。静默跳过审查门比报错严重得多，故这里
      // 不论值是什么（true/false/null）都硬错误，并在文案里直接给出正确写法。
      // 键存在与否用 hasOwnProperty 判（`manual_step:` 空值也算写了）。
      if (Object.prototype.hasOwnProperty.call(s, "manual_step")) {
        problems.push(
          `步骤 \`${s.id}\` 写了步骤级 \`manual_step\`：这个键不是本版本的写法，不论值是什么（true/false/空值）都无效。`
          + `正确写法是把该步 id 列进工作流级 \`manual_step:\` 列表（顶层，与 \`steps\` 同级），即 \`manual_step: [${s.id}]\`（或写成 \`manual_step:\` 下的列表项 \`- ${s.id}\`）。`
          + `步骤级写法在 opencode 那边只是「不认识的步骤键」，会被忽略——人工审查门静默消失，因此这里硬错误而不是告警忽略。`,
        );
      }
      // ── 六个必填步骤字段（与 opencode/claude 的加载期校验**代码**逐字同严）────────
      // 缺失/非字符串/空串一律**硬错误**（整份拒收）：在别端这些缺字段的资产会被静默丢步、
      // 甚至整份拒收 —— 那正是「资产不再表示它所说的话」的静默，本仓库一律 fail-fast。
      // 位置照抄参照实现：这六项排在 `workflow` 分支**之前**，所以**调用点同样必填**。
      problems.push(...validateRequiredStepFields(isCall ? "调用点" : "步骤", s.id, s));
      // ── 子工作流调用点 ───────────────────────────────────────────────────────
      if (isCall) {
        const subName = typeof s.workflow === "string" ? s.workflow.trim() : "";
        if (subName === "") {
          problems.push(`步骤 \`${s.id}\` 写了 \`workflow\` 但没有给出要调用的工作流名（必须是非空字符串，例如 \`workflow: analyze\`）。调用点以 \`workflow:\` 声明委托（此时 \`do\` 可省略；写了就是这段子工作流的任务）。`);
        } else if (/[\\/]/.test(subName)) {
          problems.push(`步骤 \`${s.id}\` 的 \`workflow: ${subName}\` 含路径分隔符：\`workflow\` 只能是工作流**名**（对应目录 \`${knownWorkflowDirs()[0]!}/<名字>/workflow.yaml\`${headless ? "、内置同名资产" : "、全局目录或内置同名资产"}），不能是路径。`);
        }
        if (s.id.includes(SUBWORKFLOW_ID_SEP)) {
          problems.push(`调用点 \`${s.id}\` 的 id 含 \`${SUBWORKFLOW_ID_SEP}\`：展开后步骤 id 是 \`调用点id${SUBWORKFLOW_ID_SEP}子步骤id\`，调用点 id 含分隔符会与展开结果撞名。请把 id 改成不含 \`${SUBWORKFLOW_ID_SEP}\` 的名字。`);
        }
        // 调用点上的 `reset`（与步骤级同一口径：给了就必须是布尔）。
        // 与步骤级 `reset` 不同，这里**生效**：进入子工作流 = 首个展开后子步骤的重置
        // （加载期下沉 + 打 `reset_from_call` 来源标记，见 prefixSubWorkflowSteps）。
        if (s.reset !== undefined && s.reset !== null && typeof s.reset !== "boolean") {
          problems.push(`调用点 \`${s.id}\` 的 \`reset\` 必须是布尔值（当前是 ${describeValueKind(s.reset)}）：\`reset: true\` 表示**进入这个子工作流时**（即首个展开后子步骤）重置上下文。写成字符串（如 "true"）不会被当成真值，请改成布尔。`);
        }
        // 调用点上的 `do`（可选）：语义 = 「这段子工作流要做什么」，即子工作流的任务。
        // 与步骤级 `do`（必填）不同，这里**可省略** —— 不写就照旧继承父级任务（向后兼容）。
        // 类型口径与 `reset` 一致：`undefined`/`null`（只写了键名）= 没写；其它非字符串 = 硬错误
        // （`do: 123` 几乎一定是笔误，静默当成「没写、继承父级任务」会让作者以为传下去了）。
        if (s.do !== undefined && s.do !== null && typeof s.do !== "string") {
          problems.push(`调用点 \`${s.id}\` 的 \`do\` 必须是字符串（当前是 ${describeValueKind(s.do)}）：这里写的是「这段子工作流要做什么」，会下沉到子工作流每个步骤的「## 任务」。不写就继承父级任务描述；写成非字符串不会被当成任务，请改成字符串。`);
        }
        // 其余键一律**告警且指路**：不生效、不静默、也不硬错误（作者多半只是写错了层级）。
        for (const k of Object.keys(s)) {
          if (k === "manual_step" || CALL_POINT_KEYS.has(k)) continue;
          warnings.push(callPointKeyWarning(s.id, k, subName || "(未命名)"));
        }
        entries.push({
          call: true,
          step: {
            id: s.id,
            desc: typeof s.desc === "string" ? s.desc : undefined,
            workflow: subName || undefined,
            on_pass: typeof s.on_pass === "string" ? s.on_pass : undefined,
            // on_fail / max_fail_count / input / output 在调用点上不参与运行（调用点会被展开掉），
            // 但它们是**必填项**：校验过就在这里原样带进定义，好让展开后的引用校验（悬空 on_fail）也能覆盖调用点。
            on_fail: typeof s.on_fail === "string" ? s.on_fail : undefined,
            max_fail_count: typeof s.max_fail_count === "number" ? s.max_fail_count : undefined,
            // 调用点的 reset 由展开器消费（下沉到首个展开后子步骤）
            reset: typeof s.reset === "boolean" ? s.reset : undefined,
            // 调用点的 do 同样由展开器消费（下沉到子步骤的 task）；空串/纯空白 = 没写
            do: typeof s.do === "string" && s.do.trim() !== "" ? s.do.trim() : undefined,
          },
        });
        return;
      }
      // ── §1.1 加载期硬校验：写错了却没有任何信号 = 缺陷（要么硬错误，要么 doctor 告警）
      // do 缺失：没有可执行的指令，整步无意义 → 硬错误（不再静默接受空步）。
      if (typeof s.do !== "string" || s.do.trim() === "") {
        problems.push(`步骤 \`${s.id}\` 缺少 \`do\`（必填：主会话执行的指令；缺失、非字符串或空串都不接受）。要把这一步委托给另一个工作流，用 \`workflow: <工作流名>\` 代替 \`do:\`。`);
      }
      const command = s.check_command;
      if (command !== undefined && (!Array.isArray(command) || !command.length
        || command.some((arg: unknown) => typeof arg !== "string" || arg.includes("\0")) || !command[0].trim())) {
        problems.push(`步骤 ${s.id} 的 check_command 需要非空字符串数组。第一项填程序名，其余项逐个填写参数，例如 ["npm", "test"]。`);
      }
      const timeout = s.check_command_timeout;
      if (timeout !== undefined && (!command || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483)) {
        problems.push(`步骤 ${s.id} 的 check_command_timeout 需与 check_command 同写，填写 1 至 2147483 之间的整数秒，例如 600。`);
      }
      // ── 对抗性检查：`check`（单验证者）与 `check_voting`（多验证者投票）二选一，都不写 = 免独立验证 ──
      // 校验顺序照抄 opencode：**互斥优先于类型检查**——即使 check 类型写错，只要两字段都在就报
      // 互斥，不让配置错误被「check 非字符串」这类次要报错掩盖。
      const hasCheckKey = s.check !== undefined && s.check !== null;
      const hasVotingKey = s.check_voting !== undefined && s.check_voting !== null;
      if (hasCheckKey && hasVotingKey) {
        problems.push(`步骤 \`${s.id}\` 的 \`check\` 与 \`check_voting\` 互斥，不能同时写（二选一）：单验证者用 \`check\`，多验证者投票用 \`check_voting\`。`);
      } else if (hasVotingKey) {
        problems.push(...validateVotingEntries(s.id, s.check_voting, warnings));
      } else if (hasCheckKey && typeof s.check !== "string") {
        // check 存在但非字符串（如 `check: true`）：几乎一定是漏写正文。
        // 硬错误，不静默当成「本步不做检查」——避免把「想要 check」误读成「不想 check」
        // （照 opencode：非字符串会被视为未配置检查并跳过验证；本意是跳过请直接删掉该字段）。
        problems.push(`步骤 \`${s.id}\` 的 \`check\` 必须是字符串（当前是 ${typeof s.check}）：非字符串会被视为未配置检查并跳过验证；若你本意是跳过请直接删掉该字段。`);
      }
      // max_fail_count 的「必填 + ≥1 整数」已由 validateRequiredStepFields 统一硬校验（上面），
      // 这里不再重复报一遍（0/负数/小数/缺失都会拿到同一条说得清的硬错误）。
      // reset（重置门，对齐 opencode 方言）：给了就必须是布尔。`reset: "true"` 这类字符串几乎
      // 一定是笔误——静默当成「不重置」会让作者以为上下文被清了、实际没清（本仓库对「想开却配错」
      // 一律不静默：类型错误 = 硬错误，与 `check` 非字符串同一口径）。
      if (s.reset !== undefined && s.reset !== null && typeof s.reset !== "boolean") {
        problems.push(`步骤 \`${s.id}\` 的 \`reset\` 必须是布尔值（当前是 ${describeValueKind(s.reset)}）：\`reset: true\` 表示进入本步前重置上下文。写成字符串（如 "true"）不会被当成真值，请改成布尔。`);
      }
      // check_model（步骤级验证模型覆盖，对齐 opencode/claude 2.8.0）：仅单 check 场景有意义。
      // 两条硬错误照抄 opencode：与 check_voting 同写、或没有可用的 check —— 都几乎一定是配置笔误，
      // 静默忽略会让用户以为「这步换了便宜模型验」，实际没换。
      const checkModelRaw = s.check_model;
      if (checkModelRaw !== undefined && checkModelRaw !== null) {
        if (hasVotingKey) {
          problems.push(`步骤 \`${s.id}\` 同时写了 \`check_voting\` 与 \`check_model\`：\`check_model\` 仅单 \`check\` 场景生效，此处无意义（多验证者时各票用自己条目里的 \`model\`）。`);
        } else if (typeof s.check !== "string" || s.check.trim() === "") {
          problems.push(`步骤 \`${s.id}\` 写了 \`check_model\` 但没有可用的 \`check\`：\`check_model\` 仅当步骤提供 \`check\` 时才生效，请补上 \`check\` 或删掉 \`check_model\`。`);
        }
        const parsed = parseModelRef(checkModelRaw);
        if (!parsed) {
          problems.push(`步骤 \`${s.id}\` 的 \`check_model\` 类型非法（应为 "provider/model" 字符串或 {providerID, modelID} 对象）。`);
        } else if (!resolveCheckModel(parsed)) {
          // 形态合法但解析不出 provider（裸模型名 / 对象缺字段）→ 告警并回退，与 opencode 一致
          warnings.push(`步骤 \`${s.id}\` 的 \`check_model\` 是${describeModelRef(parsed)}，解析不出 provider/model，该配置被忽略并回退（优先全局 \`adversarial_check.model\`，未设则用发起会话当前模型）（需要 "provider/model" 或 {providerID, modelID} 两个非空字符串）。`);
        }
      }
      entries.push({
        call: false,
        step: {
          id: s.id,
          desc: typeof s.desc === "string" ? s.desc : undefined,
          do: typeof s.do === "string" ? s.do : undefined,
          check_command: command,
          check_command_timeout: timeout,
          check: typeof s.check === "string" ? s.check : undefined,
          input: typeof s.input === "string" ? s.input : undefined,
          output: typeof s.output === "string" ? s.output : undefined,
          on_pass: typeof s.on_pass === "string" ? s.on_pass : undefined,
          on_fail: typeof s.on_fail === "string" ? s.on_fail : undefined,
          max_fail_count: typeof s.max_fail_count === "number" ? s.max_fail_count : undefined,
          check_model: parseModelRef(checkModelRaw),
          // 重置门：只有布尔才带进定义（非布尔已在上面硬错误，走不到这里）
          reset: typeof s.reset === "boolean" ? s.reset : undefined,
          // 只有通过上面校验的投票步才会走到这里（有 problems 时整份定义已被拒收）；
          // 非法条目里的坏值不带进定义，避免运行期拿到半成品配置。
          check_voting: Array.isArray(s.check_voting) && !hasCheckKey
            ? (s.check_voting as any[])
              .filter((e) => e && typeof e === "object" && typeof e.check === "string" && e.check.trim() !== "")
              .slice(0, MAX_VOTERS)
              .map((e) => ({ check: String(e.check).trim(), model: parseModelRef(e.model) }))
            : undefined,
        },
      });
    });
    if (problems.length > 0) return { def: null, problems, warnings };

    // ─── 子工作流：加载期静态展开 ──────────────────────────────────────────────
    //
    // 「嵌套」在这里被彻底消化：调用点就地换成一串**普通步骤**（id 加调用点前缀），子工作流的
    // 出口接到调用点的 `on_pass`。运行期因此不需要任何栈 / 父子指针 —— `current_step` 仍是
    // 单字符串，`fail_counts` 仍按步记账，零新增 InstanceState 字段。
    //
    // 四条刻意差异里的两条落在这段：
    //   · opencode 把成环 / 子文件加载不出来留到运行期才炸（doctor 只告警）——这里**加载期硬错误**；
    //   · 它用「运行时嵌套深度 5」兜住失控递归 —— 这里用**展开步骤总数上限**兜住
    //     （{@link MAX_EXPANDED_STEPS}，展开过程中计数，超了立刻中止）。
    // 另两条：子步骤耗尽 max_fail_count → 暂停等人（applyRoundOutcome 的既有行为，这里不接线到父级
    // on_fail）；调用点接受 `id`/`desc`/`do`/`input`/`output`/`workflow`/`on_pass`/`on_fail`/`max_fail_count`/
    // `reset`（前六个必填、`reset` 与 `do` 生效：前者下沉到首个展开后子步骤、后者下沉到子步骤的 `task`），
    // manual_step 标调用点 = 整段跑完停门。
    const steps: StepDef[] = [];
    /** 原始调用点 id → 展开后的入口步骤 id（指向调用点的 on_pass/on_fail 接到入口） */
    const callEntry = new Map<string, string>();
    /** 待回填出口的展开区间：出口 = 调用点的有效 on_pass，只有后面的兄弟都展开完才知道 */
    const pending: Array<{ call: StepDef; start: number; end: number }> = [];
    /** 子工作流自带的人工审查门（前缀化后并入父级的 manual_step） */
    const subGates: string[] = [];
    let capHit = false;
    for (const e of entries) {
      if (!e.call) {
        if (++counter.count > MAX_EXPANDED_STEPS) { capHit = true; break; }
        steps.push(e.step);
        continue;
      }
      const call = e.step;
      const subName = call.workflow!; // 上面已硬校验非空（有 problems 时走不到这里）
      // 这一层生效的任务：调用点自己写了 `do` 就是它（**最内层优先**），没写就继承外层调用点
      // 下沉下来的值（`ctx.inheritedTask`）。两者都没有 = undefined → 子步骤的 `task` 不填，
      // 提示词回落 `InstanceState.user_task`（向后兼容：不写 `do` 照旧继承父级任务）。
      const callTask = call.do !== undefined && call.do !== "" ? call.do : ctx?.inheritedTask;
      // 成环（含自调用）：加载期硬错误，并给出环上的完整路径
      const at = chain.indexOf(subName);
      if (at >= 0) {
        problems.push(`${CYCLE_TAG}（加载期硬错误）：${[...chain.slice(at), subName].join(" → ")}。环上的调用点会被无限展开，请打破环。`);
        break;
      }
      // `inheritedTask: callTask` 让子工作流**内部的**调用点在没写 `do` 时继承这一层的任务
      // （这样两层都只写了外层 `do` 时，内层展开出的子步骤仍拿到外层的任务）。
      const sub = loadWorkflow(subName, { chain, inheritedModel: effectiveModel, inheritedTask: callTask, counter });
      if (sub.problems.some((p) => p.includes(CAP_TAG))) { capHit = true; break; }
      // 成环 / 嵌套过深的路径由检测到的那一层给出（已含完整调用链）——直接透传，
      // 不再套一层「无法加载」（否则每往上一层都套一遍，最终变成一坨嵌套报错）
      const fatal = sub.problems.filter((p) => p.includes(CYCLE_TAG) || p.includes(DEPTH_TAG));
      if (fatal.length > 0) {
        problems.push(...fatal);
        break;
      }
      if (!sub.def) {
        problems.push([
          `步骤 \`${call.id}\` 引用的子工作流 \`${subName}\` 无法加载（加载期硬错误，不再拖到运行到该步时才炸）：`,
          ...sub.problems.map((p) => `  - ${p}`),
          `调用链：${chain.join(" → ")} → ${subName}`,
        ].join("\n"));
        break;
      }
      // 子工作流自己的告警一并带上来（医生也会在子工作流名下报一遍；这里保证父级上下文里不静默）
      for (const w of sub.warnings) warnings.push(`子工作流 \`${subName}\`：${w}`);
      const expanded = prefixSubWorkflowSteps(sub.def, call.id, call.desc, call.reset === true, callTask);
      callEntry.set(call.id, expanded[0]!.id); // sub.def.steps 非空（空 steps 在加载期已硬错误）
      const start = steps.length;
      steps.push(...expanded);
      pending.push({ call, start, end: steps.length });
      for (const g of sub.def.manual_step ?? []) subGates.push(`${call.id}${SUBWORKFLOW_ID_SEP}${g}`);
    }
    if (capHit) problems.push(capProblem());
    if (problems.length > 0) return { def: null, problems, warnings };

    // ── 回填出口：调用点的有效 on_pass（显式 on_pass 优先；缺省 = 紧随其后的展开步骤；末步 = done）──
    /** 调用点 id → 它的出口步骤 id（= 子工作流「跑完回父级」的那些步骤） */
    const callExits = new Map<string, string[]>();
    for (const p of pending) {
      const explicit = p.call.on_pass && p.call.on_pass.trim() !== "" ? p.call.on_pass : undefined;
      const rawExit = explicit ?? (p.end < steps.length ? steps[p.end]!.id : "done");
      // 出口本身可能指向另一个调用点 → 接到那个调用点的入口步骤
      const exit = callEntry.get(rawExit) ?? rawExit;
      const exits: string[] = [];
      for (let i = p.start; i < p.end; i++) {
        const st = steps[i]!;
        if (st.on_pass === SUBWORKFLOW_EXIT) { st.on_pass = exit; exits.push(st.id); }
      }
      callExits.set(p.call.id, exits);
    }
    // 指向调用点的引用（普通步骤的 on_pass/on_fail、调用点的出口）→ 接到展开后的入口步骤
    //（语义：写到调用点上的连线 = 进入该子工作流；on_fail 回退到调用点 = 从子工作流入口重跑）
    for (const st of steps) {
      if (st.on_pass && callEntry.has(st.on_pass)) st.on_pass = callEntry.get(st.on_pass)!;
      if (st.on_fail && callEntry.has(st.on_fail)) st.on_fail = callEntry.get(st.on_fail)!;
    }

    // 展开后 id 去重：调用点 id / 被展开的子步骤 id 含 `/` 已在上面硬错误；这里兜住
    // 「子工作流展开出来的 id 与另一个步骤撞名」——静默重复 id 会让 current_step 指到错的那一步。
    const finalIds = new Set<string>();
    const dupIds: string[] = [];
    for (const s of steps) {
      if (finalIds.has(s.id)) { if (!dupIds.includes(s.id)) dupIds.push(s.id); continue; }
      finalIds.add(s.id);
    }
    if (dupIds.length > 0) {
      problems.push(`子工作流展开后步骤 id 撞名：${dupIds.map((d) => `\`${d}\``).join("、")}。展开后的 id 形如 \`调用点id${SUBWORKFLOW_ID_SEP}子步骤id\`，请重命名撞名的步骤。`);
    }
    // 引用校验（在**展开后**的 id 集合上做）：on_pass 必须指向存在的步骤或 done；
    // on_fail 必须指向存在的步骤（`on_fail: done` 非法 —— 失败不能「结束工作流」，见 design §4）。
    for (const s of steps) {
      for (const [key, target] of [["on_pass", s.on_pass], ["on_fail", s.on_fail]] as const) {
        if (target === undefined) continue;
        if (target === "done") {
          if (key === "on_fail") problems.push(`步骤 \`${s.id}\` 的 on_fail 指向 \`done\`；失败重试目标必须是存在的步骤 id（不允许 done）。`);
          continue;
        }
        if (!finalIds.has(target)) problems.push(`步骤 \`${s.id}\` 的 ${key} 指向不存在的步骤 \`${target}\`。`);
      }
    }
    // 调用点的连线**也要校验**：它已被展开掉、不在 `steps` 里，但悬空 on_pass/on_fail 同样是
    // 配置错误（作者以为连上了、实际没有）。目标若是另一个调用点，按展开后的入口步骤算。
    for (const p of pending) {
      for (const [key, target] of [["on_pass", p.call.on_pass], ["on_fail", p.call.on_fail]] as const) {
        if (target === undefined) continue;
        if (target === "done") {
          if (key === "on_fail") problems.push(`调用点 \`${p.call.id}\` 的 on_fail 指向 \`done\`；失败重试目标必须是存在的步骤 id（不允许 done）。`);
          continue;
        }
        const resolved = callEntry.get(target) ?? target;
        if (!finalIds.has(resolved)) problems.push(`调用点 \`${p.call.id}\` 的 ${key} 指向不存在的步骤 \`${target}\`。`);
      }
    }
    if (problems.length > 0) return { def: null, problems, warnings };
    // manual_step 方言：**只有工作流级（顶层）一种写法**，列表与逗号字符串都接受（对齐 opencode）。
    // 步骤级 `manual_step` 由上面的加载期硬错误拦下（审查门不能静默消失）。
    const manual: string[] = [];
    if (Array.isArray(doc.manual_step)) {
      manual.push(...doc.manual_step
        .filter((x: unknown): x is string => typeof x === "string" && x.trim() !== "")
        .map((x: string) => x.trim()));
    } else if (typeof doc.manual_step === "string") {
      manual.push(...(doc.manual_step as string).split(",").map((x: string) => x.trim()).filter(Boolean));
    } else if (doc.manual_step !== undefined && doc.manual_step !== null) {
      warnings.push("顶层 manual_step 既不是列表也不是字符串，已忽略。");
    }
    // 审查门映射（与 opencode 的**刻意差异**）：opencode 禁止把 manual_step 标在子工作流
    // 调用点上（硬错误）；这里允许，语义是**整段子工作流跑完后停门** —— 映射到子工作流的
    // 出口步骤（谁把控制权交回父级，谁就是门）。子工作流自己的 manual_step 前缀化后原样生效。
    const manualSet = new Set<string>(subGates);
    for (const m of manual) {
      if (!callEntry.has(m)) { manualSet.add(m); continue; }
      const exits = callExits.get(m) ?? [];
      if (exits.length === 0) {
        problems.push(`manual_step 里的调用点 \`${m}\` 展开后没有任何「跑完回父级」的出口步骤（子工作流内部不会回到调用点的 on_pass），审查门永远不会触发。请把 manual_step 标到子工作流内最后一个普通步骤上，或修好子工作流的出口。`);
        continue;
      }
      for (const x of exits) manualSet.add(x);
    }
    if (problems.length > 0) return { def: null, problems, warnings };
    // manual_step 引用不存在的步骤 → 硬错误：用户以为有审查门，实际会一路自动跑过去，
    // 这个偏差没有任何其它信号（create.ts 早已自称是硬规则，此前只是没实现）。
    const unknownManual = [...manualSet].filter((id) => !finalIds.has(id));
    if (unknownManual.length > 0) {
      problems.push(`manual_step 引用了不存在的步骤：${unknownManual.map((m) => `\`${m}\``).join("、")}（审查门会静默失效，必须修正拼写或删掉）。`);
      return { def: null, problems, warnings };
    }
    // ── 无头运行：人工审查门没人放行 ────────────────────────────────────────────
    // 无头会话里没有人类可以执行 `/ralphflow-continue`，实例会停在一个永远等不到确认的
    // 审查门上（画面上看起来像「卡住」，没有任何错误）。因此加载期就拒绝整份定义，
    // 让启动失败得响亮而不是运行到一半静默停摆。
    // 用户级入口链接到目录外时，保留旧资产的加载行为，但不能借此执行项目提供的命令。
    if (externalLink && steps.some(step => step.check_command)) {
      return { def: null, problems: [`无头运行要求含程序验证的用户级工作流入口位于用户工作流目录内，请检查 ${usedPath} 的链接目标。`], warnings };
    }
    if (headless && manualSet.size > 0) {
      problems.push(
        `工作流 \`${name}\` 声明了人工审查门（\`manual_step\`：${[...manualSet].map((m) => `\`${m}\``).join("、")}），但本次是无头运行：没有会话能执行 \`/ralphflow-continue\` 放行它。`
        + `无头运行只接受没有审查门的工作流：请删掉顶层 \`manual_step\`，让每一步按验证结果自动推进；需要人工审查的工作流放到交互式会话里运行。`,
      );
      return { def: null, problems, warnings };
    }
    // 子工作流里的 `adversarial_check.model` 下沉到它各步的 `check_model`（对齐 opencode 的
    // 逐字段继承）：**只在子层加载时**做，且只填「自己没填或填了但无效」的步骤 ——
    // 父级的 `adversarial_check` 是整份定义的兜底、不区分层次，帮不了子层。
    if (ctx) sinkVerificationModel(steps, effectiveModel);
    // §1.2 doctor 覆盖的 lint：引擎只在运行时（或永远不）暴露的问题，加载成功后补告警。
    warnings.push(...lintWorkflow(steps, manualSet, autoReset));
    const def: WorkflowDef = {
      name,
      assetPath: usedPath,
      description: typeof doc.description === "string" ? doc.description : "",
      manual_step: [...manualSet],
      // 只保留公开契约里的 `model`；其余字段已在上面告警忽略，绝不带进定义。
      adversarial_check: acIsMap ? { model: globalModel } : undefined,
      // 工作流级重置门：只有布尔才带进定义（非布尔已在上面硬错误，走不到这里）
      auto_reset: autoReset,
      steps,
      warnings,
    };
    return { def, problems, warnings };
  }

  // ─── 状态 I/O（原子写）─────────────────────────────────────────────────────

  function instanceDir(instId: string): string { return path.join(instancesDir, instId); }
  function statePath(instId: string): string { return path.join(instanceDir(instId), "state.json"); }

  const stateIds = new WeakMap<InstanceState, string>();
  const statusErrors = new Map<string, string>();
  function publishStatus(): void {
    try { ports.statusChanged?.(); } catch {}
  }

  function readState(instId: string): InstanceState | null {
    try {
      const s = JSON.parse(fs.readFileSync(statePath(instId), "utf-8"));
      if (!s || typeof s !== "object") return null;
      // v3.0 已移除 Graph：旧工作区可能残留 `kind: "graph"` 的 state.json。
      // 这里在**读盘边界**安全跳过（返回 null），活跃实例列表、状态查询、崩溃恢复与
      // 无头运行因此都不会把旧 Graph 实例当成实例，也不会崩溃。
      if (s.kind === "graph") return null;
      s.delegations ??= [];
      s.verdicts ??= [];
      s.history ??= [];
      // 向后兼容读取：老 state.json 只有标量 fail_count（无 fail_counts）。
      // 归入当前步的计数，避免升级后「失败轮数」凭空归零。
      s.fail_counts ??= {};
      s.incomplete_counts ??= {};
      if (typeof s.fail_counts[s.current_step] !== "number" && typeof s.fail_count === "number" && s.fail_count > 0) {
        s.fail_counts[s.current_step] = s.fail_count;
      }
      // 派生当前步失败轮数（不落盘）
      s.fail_count = typeof s.fail_counts[s.current_step] === "number" ? s.fail_counts[s.current_step] : 0;
      stateIds.set(s, instId);
      return s as InstanceState;
    } catch { return null; }
  }

  function writeState(state: InstanceState, instId: string): void {
    stateIds.set(state, instId);
    state.updated_at = new Date().toISOString();
    // 落盘前剔除派生量 fail_count（宪法 §10.4：状态不存派生量）。
    // 每次读取都由 fail_counts[current_step] 重算，故不可能出现两个写入者不一致。
    const { fail_count: _derivedFailCount, ...persisted } = state;
    void _derivedFailCount;
    try {
      const dir = instanceDir(instId);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `.state.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), "utf-8");
      fs.renameSync(tmp, statePath(instId));
      statusErrors.delete(instId);
      // 终态记录与 state 同一次写：state 是唯一事实源，记录只由它推导。
      // 放在 rename 之后 —— 只有真正落盘的状态才能成为机器事实。sync 自身永不抛出。
      syncTerminalRecord(state, instId);
    } catch (e) {
      statusErrors.set(instId, "状态写盘失败，当前显示最后确认值。请检查工作区权限或磁盘空间。");
      log("error", "state_write_failed", { instId, error: msg(e) });
    }
    publishStatus();
  }

  // ─── 结构化终态记录（reports/<instId>.json，契约见 terminal.ts）──────────────
  //
  // 两个写入点：暂停态由 `writeState` 统一同步（所有暂停入口都汇聚到它，不会漏），
  // 终态由 `destroyInstance` 在报告归档后写（只有那时才有 reportPath）。
  // 恢复运行后移除旧记录，避免一份过期的 `paused` 继续冒充真实状态。

  /** 把 `state` 的暂停事实投影成记录；`done` / `cancelled` 由 {@link destroyInstance} 调用。 */
  function writeTerminalRecordFor(
    state: InstanceState,
    instId: string,
    status: TerminalRecordStatus,
    reportPath: string | null,
  ): void {
    const record: TerminalRecord = {
      schemaVersion: TERMINAL_RECORD_SCHEMA_VERSION,
      instanceId: instId,
      workflow: state.workflow_name,
      status,
      // 引擎的每条暂停路径都会写原因；手改过的老 state 缺字段时如实写 null，不编造原因。
      pauseReason: status === "paused" ? (state.pause_reason ?? null) : null,
      reportPath,
      updatedAt: new Date().toISOString(),
    };
    try {
      writeTerminalRecord(reportsDir, instId, record);
    } catch (e) {
      // 终态记录是派生事实：写失败只告警，绝不阻塞状态推进或实例销毁。
      log("warn", "terminal_record_write_failed", { instId, status, error: msg(e) });
    }
  }

  /** 暂停中 → 落一份 `paused`；其它（运行中 / 恢复后 / 残留）→ 移除旧记录。 */
  function syncTerminalRecord(state: InstanceState, instId: string): void {
    if (state.active && state.paused) {
      if (!state.pause_reason) {
        // 契约要求 `paused` 必带原因；引擎所有暂停路径都写了原因，缺字段只可能来自手改的
        // 老状态。与其写一份不合契约的记录，不如不写（宿主 fail-closed）并留下告警。
        log("warn", "terminal_record_pause_reason_missing", { instId });
        removeTerminalRecordBestEffort(instId);
        return;
      }
      writeTerminalRecordFor(state, instId, "paused", null);
      return;
    }
    removeTerminalRecordBestEffort(instId);
  }

  function removeTerminalRecordBestEffort(instId: string): void {
    try {
      removeTerminalRecord(reportsDir, instId);
    } catch (e) {
      // 删不掉就说出来：一份过期的 paused 会让机器宿主误判真实终态。
      log("warn", "terminal_record_remove_failed", { instId, error: msg(e) });
    }
  }

  /** 某步当前的失败轮数（按步计数；缺省 0） */
  function failCountOf(state: InstanceState, stepId?: string): number {
    const id = stepId ?? state.current_step;
    const n = state.fail_counts?.[id];
    return typeof n === "number" ? n : 0;
  }

  /** 记一次失败并返回该步累计次数 */
  function bumpFailCount(state: InstanceState, stepId: string): number {
    state.fail_counts ??= {};
    const n = failCountOf(state, stepId) + 1;
    state.fail_counts[stepId] = n;
    state.fail_count = failCountOf(state); // 保持读取便利字段同步
    return n;
  }

  /** 某步验证通过 → 该步失败史已了结，清零（下次再进来是干净的重试） */
  function clearFailCount(state: InstanceState, stepId: string): void {
    state.fail_counts ??= {};
    state.fail_counts[stepId] = 0;
    state.fail_count = failCountOf(state);
  }

  /** 某步当前的「模型自报未完成」次数（按步计数；缺省 0） */
  function incompleteCountOf(state: InstanceState, stepId?: string): number {
    const id = stepId ?? state.current_step;
    const n = state.incomplete_counts?.[id];
    return typeof n === "number" ? n : 0;
  }

  /**
   * 记一次「模型自报未完成」并返回该步累计次数。
   *
   * **唯一调用点**：onSubmit 的 `submit_incomplete` 分支。CHECK 判定失败绝不走这里 ——
   * 那一条线是 {@link bumpFailCount}（`fail_counts` / `max_fail_count`），两条线互不干扰。
   */
  function bumpIncompleteCount(state: InstanceState, stepId: string): number {
    state.incomplete_counts ??= {};
    const n = incompleteCountOf(state, stepId) + 1;
    state.incomplete_counts[stepId] = n;
    return n;
  }

  /**
   * 该步的按轮计数清零（**验证通过**与**进入该步**两处调用）。
   *
   * 同时清 `round_reset_marks`：阈值序号是 `floor(count / 3)` 的记账，计数归零后它必须一起
   * 归零，否则下次进入该步时「已换过第 1 个阈值」的旧账会挡住新的一轮。
   */
  function clearIncompleteCount(state: InstanceState, stepId: string): void {
    state.incomplete_counts ??= {};
    state.round_reset_marks ??= {};
    state.incomplete_counts[stepId] = 0;
    state.round_reset_marks[stepId] = 0;
  }

  /**
   * 本步的按轮计数快照（给 {@link resetCauseOf} 用）。
   *
   * 阈值是常量 {@link ROUND_RESET_THRESHOLD}：任何步骤都按同一个频率做按轮重置，没有按步开关。
   */
  function roundResetCounterOf(
    state: InstanceState,
    step: Pick<StepDef, "id">,
  ): RoundResetCounter {
    return {
      count: incompleteCountOf(state, step.id),
      applied: state.round_reset_marks?.[step.id] ?? 0,
    };
  }

  /**
   * 记下「第 seq 个阈值已经换过」——**只在替换成功之后**调用（`deliverStepDo` 的 ok 分支）。
   *
   * 为什么重新读盘而不是写手里的 state：替换是异步的（等空闲窗口），这段时间里实例可能已经
   * 推进/取消；拿闭包快照写盘会把过期状态盖回去。读不到 / 已换步 / 已收摊就**不记**
   * （代价只是下一轮多重试一次替换，绝不会丢事实）。
   */
  function markRoundResetApplied(instId: string, stepId: string, seq: number): void {
    try {
      const cur = readState(instId);
      if (!cur || cur.active !== true || cur.current_step !== stepId) return;
      cur.round_reset_marks ??= {};
      const prev = cur.round_reset_marks[stepId] ?? 0;
      if (seq <= prev) return;
      cur.round_reset_marks[stepId] = seq;
      writeState(cur, instId);
    } catch (e) {
      log("warn", "round_reset_mark_failed", { instId, step: stepId, seq, error: msg(e) });
    }
  }

  function pushHistory(state: InstanceState, event: string, detail?: string, step?: string): void {
    state.history.push({ ts: new Date().toISOString(), event, detail, step: step ?? state.current_step });
    if (state.history.length > 200) state.history.splice(0, state.history.length - 200);
  }

  /**
   * **只返回活跃实例**（`state.active === true`）：实例是临时的，结束即销毁并从列表消失。
   * 已结束的运行从 `reports/` 读出来（{@link listHistory}），不再靠 `state.json` 当历史索引。
   */
  function listInstances(): InstanceInfo[] {
    // 单根：直接扫本工作区的 instances/，不再靠全局索引（索引会让「目录里明明有」的实例
    // 在列表与 doctor 里都消失——那正是自定义工作流与历史列表失效的同一个根因）。
    try {
      const ids = fs.readdirSync(instancesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
      return ids
        .map((id) => ({ id, state: readState(id) }))
        .filter((x): x is InstanceInfo => !!x.state && x.state.active === true)
        .sort((a, b) => (a.state.started_at < b.state.started_at ? -1 : 1));
    } catch { return []; }
  }

  /**
   * 解析一份归档报告的头部字段（`- 实例：` / `- 状态：` / `- 任务：` / `- 开始：` / `- 结束：`）。
   *
   * **不新增派生索引文件**（宪法 §10.4）：报告本身就是唯一的历史事实源，列表每次现读现解析。
   * 头部字段缺失/格式不对 → `parsed:false`，条目仍会列出（标注「无法解析」），不静默丢弃。
   */
  function parseReportHeader(relPath: string, fileId: string, text: string): HistoryInfo {
    const field = (label: string): string | undefined => {
      const m = new RegExp(`^- ${label}：\\s*(.*)$`, "m").exec(text);
      return m ? m[1]!.trim() : undefined;
    };
    const strip = (v: string | undefined) => v?.replace(/^`+|`+$/g, "").trim();
    const rawId = strip(field("实例"));
    const statusRaw = field("状态") ?? "";
    const task = field("任务");
    const startedAt = field("开始");
    const endedAt = field("结束");
    const artifactsRel = strip(field("产出目录"));
    // 产出目录可能是工作区相对路径或绝对路径：只看最后一段目录名。
    const artifactsDirName = artifactsRel ? path.basename(artifactsRel.replace(/[\\/]+$/, "")) : undefined;
    const workflow = /^#\s*ralphflow 报告 ·\s*(.+)$/m.exec(text)?.[1]?.trim();
    const statusLabel = statusRaw.includes("完成") ? "完成" : statusRaw.includes("取消") ? "取消" : undefined;
    return {
      id: rawId || fileId,
      parsed: !!(rawId && statusLabel && endedAt),
      statusLabel: statusLabel ?? "无法解析",
      task,
      startedAt,
      endedAt,
      relPath,
      artifactsDirName: artifactsDirName || undefined,
      workflow,
    };
  }

  /**
   * 已归档运行（扫 `reports/*.md`，按「结束」时间倒序）。
   *
   * 这是 instance 生命周期改造的**历史入口**：opencode 版没有任何列出已结束实例的入口，
   * 报告只写不读，消息一丢就再也找不回来；dsh 这里要比它好（边界 3）。
   */
  function listHistory(): HistoryInfo[] {
    let names: string[] = [];
    try { names = fs.readdirSync(reportsDir).filter((f) => f.endsWith(".md")); } catch { return []; }
    const out = names.map((f) => {
      const id = f.replace(/\.md$/, "");
      let text = "";
      try { text = fs.readFileSync(path.join(reportsDir, f), "utf-8"); } catch {}
      return parseReportHeader(reportPathOf(id), id, text);
    });
    const key = (h: HistoryInfo) => {
      const t = h.endedAt ? new Date(h.endedAt).getTime() : NaN;
      return Number.isFinite(t) ? t : -Infinity;
    };
    return out.sort((a, b) => key(b) - key(a));
  }

  /** 按 id（支持唯一前缀）在历史报告里找一条 */
  function findHistory(ref: string): HistoryInfo | undefined {
    const all = listHistory();
    return all.find((h) => h.id === ref) ?? all.find((h) => h.id.startsWith(ref));
  }

  function newInstId(workflow: string): string {
    const slug = workflow.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 16) || "run";
    return `${slug}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  // ─── 派生事实与规则（T2 的中心）────────────────────────────────────────────

  function stepOf(wf: WorkflowDef, id: string): StepDef | undefined {
    return wf.steps.find((s) => s.id === id);
  }

  function isGate(wf: WorkflowDef, step: StepDef): boolean {
    // 审查门只有一个来源：工作流级（顶层）`manual_step` 列表。步骤级写法已在加载期硬错误。
    return (wf.manual_step ?? []).includes(step.id);
  }

  function nextStepId(wf: WorkflowDef, step: StepDef): string {
    if (step.on_pass) return step.on_pass;
    const i = wf.steps.findIndex((s) => s.id === step.id);
    return i >= 0 && i + 1 < wf.steps.length ? wf.steps[i + 1]!.id : "done";
  }

  function failStepId(wf: WorkflowDef, step: StepDef): string {
    return step.on_fail ?? step.id;
  }

  /**
   * 判定齐了且全 passed。
   *
   * **「齐」= 票数够**：单 `check` 要 1 张；`check_voting` 要 N 张（每票一个 `check_index`）。
   * 只数 passed 不看票数会让「3 票里 1 票通过、另外 2 票还没回来」被误判成通过 ——
   * 于是这里按步骤定义现算期望票数（零新状态字段），fail-closed。
   */
  function allPassed(state: InstanceState, step?: StepDef): boolean {
    const need = step ? expectedVerdicts(step) : 1;
    if (need <= 0 || state.verdicts.length < need) return false;
    return state.verdicts.every((v) => v.status === "passed");
  }

  /**
   * 判定是否属于「当前这一步」（design §5 第 3 条的归属校验）。
   * 判定可以携带空 step_id（外部/历史数据），此时按匹配处理，不误伤。
   */
  function verdictBelongsToStep(v: Verdict, stepId: string): boolean {
    return !v.step_id || v.step_id === stepId;
  }

  /**
   * 当前步是否已停下等放行的审查门。
   *
   * 无对抗性检查的步骤（`!stepHasVerification`：既无 `check` 也无 `check_voting`）
   * **不叠加机器验证**：交卷/放行后直接停在门，是**纯人工审查** —— 判据来自工作流定义
   * （design §12.1 精修后的机械判据）。
   */
  function atOpenGate(wf: WorkflowDef, state: InstanceState, step: StepDef): boolean {
    return isGate(wf, step) && checksPassed(state, step);
  }

  function checksPassed(state: InstanceState, step: StepDef): boolean {
    if (state.program?.status === "running") return false;
    if (step.check_command && state.program?.status !== "passed") return false;
    return !stepHasVerification(step) || allPassedVerified(state, step);
  }

  /**
   * 判定齐（票数够）、全 passed，且**判定确实属于当前步**（design §5 第 3 条的归属校验）。
   * 归属用 step_id 判定；缺少 step_id 的判定按当前步处理，避免历史数据被误判为不通过。
   * 错位判定（step_id 指向别的步骤）一律不算通过 —— fail-closed。
   */
  function allPassedVerified(state: InstanceState, step: StepDef): boolean {
    if (!allPassed(state, step)) return false;
    return state.verdicts.every((v) => verdictBelongsToStep(v, step.id));
  }

  /** 判定里是否有「不属于当前步」的条目（用于给用户说清拒绝原因） */
  function foreignVerdicts(state: InstanceState, step: StepDef): Verdict[] {
    return state.verdicts.filter((v) => v.step_id && v.step_id !== step.id);
  }

  /**
   * 门上重开一轮 DO（轻量打回，无程序化 return）：
   * 用户说「改一下」→ 主会话修改、重新交卷、重新验证、再次回到门（design §5 末段）。
   * 只清本轮交卷事实与判定，不动 fail_count（打回不是失败，不烧账）。
   *
   * 注意：若还有在飞委派，必须**真正中止**它再清记账，否则委派变孤儿——
   * 它的判定回来时 `current_step` 守卫会丢弃（可诊断但白烧 token），
   * 而 `delegations` 被清空又会让 continue 误以为「没有验证在跑」。
   */
  function reopenGate(state: InstanceState, instId: string, step: StepDef, reason: string): void {
    if (state.program?.status === "running" || state.delegations.length > 0) {
      // 只中止本实例的验证者（投票时是**全部** N 笔）；引擎随后重新委派，语义等价于「上一轮作废」
      abortInstance(instId);
      log("info", "gate_reopen_abort_inflight", { instId, count: state.delegations.length });
    }
    state.do_submitted = false;
    delete state.program;
    state.verdicts = [];
    state.delegations = [];
    state.last_submit_summary = undefined;
    pushHistory(state, "gate_reopened", reason, step.id);
    logEvent(instId, "info", "gate_reopened", { step: step.id, reason });
    writeState(state, instId);
  }

  function programInstructions(wf: WorkflowDef, step: StepDef): string {
    const stages = ["程序验证"];
    if (stepHasVerification(step)) stages.push("独立验证");
    if (isGate(wf, step)) stages.push("审查门");
    return `完成本步后调用 \`ralphflow_submit\` 交卷。验收顺序为 ${stages.join(" → ")}，全部通过后推进。`;
  }

  // ─── 交卷与验证（三时刻①②）────────────────────────────────────────────────

  /**
   * 本步引用资源的入口文件：子工作流展开时步骤自己带路径（子资产目录），普通步骤落在所在
   * 工作流上。DO 与 CHECK（单票/投票）都从这里取**同一个值** —— 执行者与验证者拿到同一个
   * 参考根，子工作流的资源才不会错用调用点的目录。
   */
  function assetPathOfStep(wf: WorkflowDef, step: StepDef): string | undefined {
    return step.assetPath ?? wf.assetPath;
  }

  /**
   * DO prompt：宣告本步任务（交卷 = 调用 ralphflow_submit 工具，dsh 原生方式）。
   *
   * 落点按**概念**划：过程记录进 `artifacts/<dir>/`，交付物落工作目录或 `output` 写明的
   * 路径。文案只有一份（`placementSection`），DO 与 CHECK 共用；`## 交付物` 只放 `output`
   * 原文，落点由「## 落点」一节说，两节拼装后自洽。
   *
   * 「## 任务」= {@link effectiveTaskOf}：子工作流调用点写了 `do` 时，这里给的是**那段子工作流
   * 要做什么**（加载期下沉到 `step.task`）；否则仍是发起会话的任务描述（向后兼容）。
   *
   * `rewind` = 用户执行了 `/ralphflow-rewind`（从 `from` 退回本步，带着 `reason`）。它**自成一段**
   * 写进 DO 提示词，而不是只写进交接稿 —— 交接稿是「换上下文成功」才有的东西，而原因是
   * 换方向这件事本身的一部分：替换失败时 DO 照样带着原因落地（没有 `keep_session` 这类逃生口）。
   * 那一段同时点明**下游旧产出仍在盘上、基于旧方向**（回退不删除、不作废任何已有产出）。
   *
   * `continuation` = 上一轮进度交卷留下的清单。提醒与 continue 都把它作为**本轮清单**注入，
   * 并在「交卷方式」里把完成条件写成「清单做完或被阻塞」—— 这样 start / continue / 提醒
   * 三个入口拿到的是同一份任务书，轮长不再由入口决定（旧版提醒只有回顾短卡，实测同一模型
   * 在完整 DO 下做 93/140 次工具调用，在短卡下只做 3 次）。
   */
  function doPrompt(
    instId: string,
    wf: WorkflowDef,
    state: InstanceState,
    step: StepDef,
    rework?: string,
    rewind?: { from: string; reason: string },
    continuation?: { count: number; items: string[] },
  ): string {
    const idx = wf.steps.findIndex((s) => s.id === step.id) + 1;
    const rel = artifactsDisplayDirOf(instId);
    const hasCheck = stepHasVerification(step);
    const voters = voterCountOf(step);
    const assetRef = assetReferenceSection(assetRootOf(assetPathOfStep(wf, step)));
    // 本步是不是审查门：无检查依据 + 门 = 纯人工审查，交卷后停在门等用户放行（不是「自动进入下一步」）。
    const parts = [
      `[ralphflow] 工作流 \`${wf.name}\` · 步骤 ${idx}/${wf.steps.length}：**${step.id}**${step.desc ? ` — ${step.desc}` : ""}`,
      "",
      `## 任务`,
      effectiveTaskOf(step, state.user_task),
      "",
      `## 输入`,
      String(step.input).trim(),
      "读本步声明的输入；重置后从这里恢复需求与决定。输入里的完成声明是记录，以产出与证据为准。",
      "",
      ...(assetRef ? [assetRef, ""] : []),
      ...(step.check_command ? [
        `## 程序验证（供自查）`,
        `交卷后，引擎在项目根执行程序验证：${JSON.stringify(step.check_command)}。`,
        "",
      ] : []),
      ...(hasCheck ? [
        "## 本步验收依据（供自查）",
        ...(voters > 0 ? step.check_voting!.map((v, i) => `${i + 1}. ${v.check.trim()}`) : [step.check!.trim()]),
        "",
      ] : []),
      `## 本步要做什么`,
      (step.do || step.desc || step.id).trim(),
      "",
      placementSection(rel),
    ];
    if (step.output) {
      parts.push(
        "",
        `## 交付物`,
        String(step.output).trim(),
      );
    }
    if (continuation && continuation.items.length > 0) {
      parts.push(
        "",
        `## 本轮清单（上一轮记下的 ${continuation.count} 项未完成）`,
        ...continuation.items.map((item, index) => `${index + 1}. ${item}`),
        "",
        "本轮的目标是把这份清单做完；以清单完成作为本轮的完成条件。",
      );
    }
    if (rework) {
      parts.push(
        "", "## 上一轮验证未通过（反馈）", rework.trim(),
        "反馈用于定位与安排修复；完成条件仍是当前步的完整要求。修复这些问题后，继续核对其它要求与实际产出，全部满足后再交卷。",
      );
    }
    if (rewind) {
      // 回退原因**自成一段**：不依赖交接稿、不依赖历史 —— 接手这一步的模型一定能看到它。
      const at = wf.steps.findIndex((s) => s.id === step.id);
      const downstream = wf.steps.slice(at + 1).map((s) => `\`${s.id}\``);
      parts.push(
        "",
        `## 用户回退了这一步（\`/ralphflow-rewind\`：从 \`${rewind.from}\` 回到 \`${step.id}\`）`,
        "",
        "用户给出的回退原因（原文）：",
        "",
        rewind.reason,
        "",
        "请按这个原因**换方向重做本步**。",
        "",
        downstream.length > 0
          ? `⚠️ **下游旧产出仍在盘上、且基于旧方向**：${downstream.join("、")} 的既有产出仍在盘上、可能已过时，与本步的新方向不一致。交卷时请写清哪些下游旧产出需要随之重做或作废，供后续步骤与独立验证者判断。`
          : "⚠️ **本步是工作流顺序上的最后一步**：它自己的既有产出仍在盘上、基于旧方向，重做时以新方向为准；交卷时请说明旧产出里哪些已不再适用。",
      );
    }
    parts.push(
      "",
      "## 交卷",
      `完成条件逐条满足、每条都有可复核的证据（文件位置、命令与结果），把 \`unfinished\` 留空，调用 \`ralphflow_submit\`。`,
      "确实被阻塞时（只算缺用户决定、缺外部输入、环境不可用），把还没完成的事项写进 `unfinished`；引擎会把清单还给你接着做。",
      "需要用户决定时调用 `ask_user_question`；把用户决定、验证方法与结果写进本步过程记录，计划与完成分开写。",
      "先向用户简短说明本步交付与自查结果，再交卷；交卷后引擎接手，用 `/ralphflow-status` 看进度。",
    );
    return parts.join("\n");
  }

  /**
   * 记「本步跳过对抗性验证」到轨迹（**只记一次**：门上改稿重交 / 放行推进不重复记）。
   *
   * 用词是硬要求：只能写「跳过对抗性验证」，**绝不**写「检查通过」——
   * 没有验证者就没有判定，省 token 不能以伪造事实为代价。
   * 「是否已记过」从 `history` 现算（零新状态字段，宪法 §10.4）。
   */
  function noteCheckSkipped(instId: string, state: InstanceState, step: StepDef): void {
    if (state.history.some((h) => h.event === "check_skipped" && h.step === step.id)) return;
    pushHistory(state, "check_skipped", `步骤 \`${step.id}\` 未配置 \`check\` / \`check_voting\`，跳过对抗性验证`, step.id);
    log("info", "check_skipped", { instId, step: step.id, reason: "no_check" });
  }

  /**
   * 无检查依据（`check` / `check_voting` 都不写）的步骤：**不委派验证者**，按工作流定义声明直接推进或停在审查门。
   *
   * 判据是 `stepHasVerification(step)`（只读 `StepDef`，见 design §12.1 精修）：这不是
   * 「执行者跳过验证」，而是**作者已声明本步免验证**的机械推进。
   *
   * **两个分支都不写 `verdicts[]`** —— 没有验证者就没有判定（也不写 `delegations[]`）。
   * 诚实标注：轨迹与通知一律写「跳过对抗性验证」，**绝不**写「检查通过」。
   *
   * 返回是否停在了审查门（供调用方组织交卷回执文案）。
   */
  function skipVerification(instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef): boolean {
    noteCheckSkipped(instId, state, step);
    // 免验证步的「通过」= 交卷这一刻（没有验证者可等）：按轮重置的计数在这里清零。
    clearIncompleteCount(state, step.id);
    writeState(state, instId);
    if (isGate(wf, step)) {
      // 停在审查门的两种打开方式都要留痕：这里是「无检查依据的纯人工审查」
      logEvent(instId, "info", "gate_opened", { step: step.id, kind: "manual_no_check" });
      notify(
        state,
        `🙋 步骤 \`${step.id}\` 未配置对抗性检查（无 \`check\`/\`check_voting\`），已**跳过对抗性验证**，停在审查门等你放行（纯人工审查，不叠加机器验证）。\n\n确认无误运行 \`/ralphflow-continue\` 进入下一步；需要修改就直接说明，改完重新交卷仍会停在这里。`,
        `🙋 步骤 ${step.id} 已跳过对抗性验证，停在审查门等你放行`,
      );
      return true;
    }
    notify(
      state,
      `⏭ 步骤 \`${step.id}\` 未配置对抗性检查（无 \`check\`/\`check_voting\`），已**跳过对抗性验证**，直接进入下一步。`,
      `⏭ 步骤 ${step.id} 已跳过对抗性验证（未配置 check / check_voting），直接推进`,
    );
    advance(instId, state, wf, step);
    return false;
  }

  async function launchProgram(instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef): Promise<void> {
    const argv = step.check_command!;
    const runId = randomUUID();
    const startedAt = Date.now();
    state.program = { runId, status: "running", argv };
    stampOwner(state);
    startDriving(instId);
    pushHistory(state, "program_start", JSON.stringify(argv), step.id);
    writeState(state, instId);
    const currentRun = () => {
      const fresh = readState(instId);
      if (!fresh?.active || fresh.paused || !fresh.do_submitted || fresh.current_step !== step.id
        || fresh.program?.runId !== runId || fresh.program.status !== "running") return;
      return fresh;
    };

    // 其他宿主也能按实例 ID 取消或改稿。观察原子替换的状态文件，取消只作用于这一轮进程。
    const controller = new AbortController();
    const checkRun = () => { if (!currentRun()) controller.abort(); };
    const file = statePath(instId);
    fs.watchFile(file, { persistent: false, interval: 100 }, checkRun);
    addAbort(instId, controller);
    let result: ProgramResult;
    try {
      if (!currentRun()) return;
      result = await runProgram(argv, projectDir, controller.signal, step.check_command_timeout);
    } finally {
      fs.unwatchFile(file, checkRun);
      dropAbort(instId, controller);
    }
    const fresh = currentRun();
    if (controller.signal.aborted || !fresh?.program) return;
    fresh.program.status = result.kind;
    pushHistory(fresh, `program_${result.kind}`, result.reason.slice(0, 300), step.id);
    logEvent(instId, "info", `program_${result.kind}`, { step: step.id, ms: Date.now() - startedAt });
    if (result.kind === "passed" && stepHasVerification(step) && !allPassedVerified(fresh, step)) {
      if (voterCountOf(step)) await resumeVotingRound(instId, fresh, wf, step).verification;
      else await launchVerification(instId, fresh, wf, step);
      return;
    }
    applyRoundOutcome(instId, fresh, wf, step, result, startedAt);
  }

  /** 同一轮保留已通过的票。新交卷没有判定，自然发起全部投票。 */
  function resumeVotingRound(instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef) {
    const passed = state.verdicts.filter(v => verdictBelongsToStep(v, step.id) && v.status === "passed");
    const pending = voterIndices(step).filter(i => !passed.some(v => v.check_index === i));
    if (pending.length) {
      return { pending: pending.length, verification: launchVotingRound(instId, state, wf, step, pending, 1) };
    }
    const votes = passed.map(v => ({ index: v.check_index, status: v.status, reason: v.reason }));
    const reason = formatVotingPassReason(votes, step.check_voting ?? [], voterCountOf(step));
    applyRoundOutcome(instId, state, wf, step, { kind: "passed", reason }, Date.now());
    return { pending: 0, verification: Promise.resolve() };
  }

  /** 发起本步的验证；单 check 与投票均只允许一次基础设施自动重试。 */
  async function launchVerification(instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef, attempt = 1): Promise<void> {
    if (voterCountOf(step) > 0) {
      // 全新一轮（DO 重新交卷 / 孤儿恢复后重投）⇒ 上一轮的票一律作废、N 票**全部**重投
      //（跨轮语义：工作已经变了，上一轮通过的票也不再复用 —— 见 opencode §4.7）。
      state.verdicts = state.verdicts.filter((v) => !verdictBelongsToStep(v, step.id));
      await launchVotingRound(instId, state, wf, step, voterIndices(step), 1);
      return;
    }
    const checkIndex = state.verdicts.length;
    const runId = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const controller = new AbortController();
    addAbort(instId, controller);
    /** 验证耗时（§3.2：判定事件必须带耗时）——起算点是委派发起，不是判定落账 */
    const startedAt = Date.now();
    state.delegations.push({
      run_id: runId, check_index: checkIndex, attempt, ts: new Date().toISOString(),
    });
    // 验证中也需要属主：实例心跳继续刷，别的 host 才知道这笔判定还有人在等。
    stampOwner(state);
    startDriving(instId);
    pushHistory(state, "verify_start", `check_index=${checkIndex},attempt=${attempt}`, step.id);
    writeState(state, instId);
    log("info", "verify_start", { instId, step: step.id, checkIndex, attempt });
    // 阶段播报：验证是**异步**的（委派独立子代理，不阻塞主会话回合）。
    // 这段静默窗口必须讲清三件事：正在发生什么 / 要不要你操作 / 去哪看进度。
    //
    // **绝不给时长预估**：实测 3m53s / 7m29s / 8m34s，而且委派**没有超时上界**
    // （见 verify.ts：生命周期跟随宿主原生能力）—— 猜一个「通常 1–5 分钟」就是编。
    // 能诚实说的只有「它在读文件、跑命令取证，你（用户）看得到」。
    notify(state, attempt > 1 ? [
      `🔍 步骤 \`${step.id}\` 验证发生基础设施故障，正在**自动重新验证一次**（不计返工次数）。`,
      "无需操作；重试仍故障会暂停，等你修复后继续。",
    ].join("\n") : [
      `🔍 步骤 \`${step.id}\` 已交卷，独立验证者（独立会话，看不到本对话）正在取证判定。`,
      "",
      `**这一步你是异步等待的，不需要做任何操作** —— 验证者跑完会自动唤醒本会话并继续工作流。它现在正在读文件、跑命令取证，你在会话里看得到它在做什么。`,
      "",
      `期间你可以：`,
      `- 直接在此会话补充信息或纠正方向（会被模型看到）`,
      `- 用 \`/ralphflow-status\` 随时查看进度与最近轨迹`,
      `- 想中止就 \`/ralphflow-cancel\``,
    ].join("\n"), attempt > 1
      ? `🔍 步骤 ${step.id} 基础设施故障，自动重试中（不计失败）`
      : `🔍 步骤 ${step.id} 已交卷，独立验证者正在取证（无需操作）`);

    let verdict: Verdict;
    try {
      verdict = await ports.verify({
        instId, step, workflow: wf, userTask: effectiveTaskOf(step, state.user_task),
        assetPath: assetPathOfStep(wf, step),
        ownerSession: state.owner_session, checkIndex, artifactsRelDir: artifactsDisplayDirOf(instId),
        // 验证模型优先级链（对齐 opencode resolveVerifierModel）：
        //   步骤 check_model  >  全局 adversarial_check.model  >  发起会话当前模型
        //（没有覆盖时不传 agentOptions，由宿主 resolveChildAgentOptions 继承父级）
        // 归一化在此一次性完成，verify.ts 只消费结果。
        model: resolveCheckModel(step.check_model ?? wf.adversarial_check?.model),
        signal: controller.signal,
        // 验证者提示词原文由 verify.ts 经这个端口写进执行日志（§3.2 可复盘证据；
        // 端口自身绝不抛，写不进去也不影响验证与推进）。
        logEvent: (level, event, extra) => logEvent(instId, level, event, extra),
      });
    } catch (e) {
      verdict = { check_index: checkIndex, status: "infra", reason: `验证未跑成：${msg(e)}`, step_id: step.id, ts: new Date().toISOString() };
    }
    // 归一化验证端口的返回：判定是外部输入，形状不可信。
    // fail-closed —— 形状不对一律当 infra，绝不当成「通过」；
    // 同时补齐字段，避免下游对 undefined 取属性把整条 async 链抛成未处理拒绝。
    verdict = normalizeVerdict(verdict, step.id, checkIndex);

    // 落判定：只信 ports.verify 的返回（T1）。
    //
    // 必须校验「这一笔判定是否仍属于当轮有效委派」。仅看 active/current_step 不够：
    //   · reopenGate 中止在飞委派后清了记账，但被中止那一笔在 dsh driver 里会以
    //     stopReason=aborted **正常 resolve**，经 verify.ts 变成 infra 照常返回；
    //   · restore() 的孤儿恢复同样清记账，而验证者进程其实还活着。
    // 这两种「迟到判定」若被接收，会写出假 check_infra 并吞掉当轮真正的通过判定。
    // 判据：delegations 里仍登记着本 runId（被清掉/被替换 = 本笔已作废）。
    const fresh = readState(instId);
    const ownsRun = !!fresh && fresh.delegations.some((d) => d.run_id === runId);
    if (!fresh || !fresh.active || fresh.paused || fresh.current_step !== step.id || !ownsRun) {
      const why = !fresh ? "instance_state_missing"
        : !fresh.active ? "instance_inactive"
        : fresh.paused ? "instance_paused"
        : fresh.current_step !== step.id ? "step_changed"
        : "run_superseded";
      log("warn", "verdict_discarded", { instId, reason: why, status: verdict.status, step: step.id, runId });
      dropAbort(instId, controller); // 取消句柄同样作废，避免集合里堆积死句柄
      return;
    }
    fresh.delegations = fresh.delegations.filter((d) => d.run_id !== runId);
    fresh.verdicts.push(verdict);
    dropAbort(instId, controller);
    const retryInfra = verdict.status === "infra" && attempt < 2;
    pushHistory(fresh, retryInfra ? "verify_infra_retry" : `verdict_${verdict.status}`, verdict.reason.slice(0, 300), step.id);
    // 判定入执行日志：`reason` **全文不截断**（§3.2），并带耗时；与报告里的判定字符串同源同值。
    log("info", "verdict", { instId, step: step.id, checkIndex, status: verdict.status, reason: verdict.reason, ms: Date.now() - startedAt });
    if (retryInfra) {
      // 与投票恢复一致：故障不烧工作失败预算，只自动重跑一次。
      // 移除这次故障判定，让只读状态显示新委派正在运行，而非已经返回故障。
      fresh.verdicts = fresh.verdicts.filter((v) => v !== verdict);
      writeState(fresh, instId);
      await launchVerification(instId, fresh, wf, step, attempt + 1);
      return;
    }
    // 单 check 就是「一轮一票」：整体结论 = 这张票的判定，直接套用共享的结论应用段
    //（自动重试耗尽后，暂停 / 返工 / 审查门 / 推进走同一条路径）。
    applyRoundOutcome(instId, fresh, wf, step, { kind: verdict.status, reason: verdict.reason }, startedAt);
  }

  // ─── 多验证者投票（check_voting）─────────────────────────────────────────────
  //
  // 语义照抄 opencode `src/check-voting.ts`，载体按 dsh 的无相位模型落地：
  //   · N 票**并发**：每票 = 一笔独立委派 + 一个独立取消句柄 + 一份心跳 + 一份专属提示词；
  //   · **全部终态才聚合**：任何单票完成都不碰状态机（多票同时落账会互相覆盖读-改-写）；
  //   · 聚合优先级 `failed > infra > 全过`（`decideVotingOutcome`）——工作问题绝不被故障遮蔽；
  //   · infra **自动重试一次**，只重跑故障票（已通过的保留）；重试仍 infra 且无 failed →
  //     `check_infra` 暂停（不计返工次数），`/ralphflow-continue` 只重跑未通过的票；
  //   · 跨轮（DO 返工后重新交卷）**全部重投**：上一轮的票一律不复用（工作已经变了）。
  //
  // 进度不另立文件：每票状态就是 `state.json` 的 `verdicts[]`（终态）+ `delegations[]`（在飞）
  // ——单根事实源，`/ralphflow-status` 由此现算（见 renderInstance）。

  /**
   * 每实例一把「判定落账」串行锁：让「读 state → 落票 → 判断本轮是否到齐 → 聚合」成为
   * **按构造的临界区**。当前实现里这几步都是同步块（单线程下本就原子），锁是防回归护栏：
   * 任何一处将来引入 await，多票并发就会互相覆盖（丢票 = 本轮永远等不齐）。
   */
  const settleChains = new Map<string, Promise<unknown>>();
  function withStateLock<T>(instId: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = settleChains.get(instId) ?? Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    settleChains.set(instId, run.then(() => undefined, () => undefined));
    return run;
  }

  /** 投票步的票号列表（0 起，与 `Verdict.check_index` 同值） */
  function voterIndices(step: StepDef): number[] {
    return Array.from({ length: voterCountOf(step) }, (_, i) => i);
  }

  /** 一票：委派 → 归一化 → 落账（单票失败不影响别的票：每票独立 catch） */
  async function runVote(
    instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef,
    runId: string, index: number, count: number, attempt: number,
    controller: AbortController, startedAt: number,
  ): Promise<void> {
    const entry = step.check_voting![index]!;
    let verdict: Verdict;
    try {
      verdict = await ports.verify({
        instId, step, workflow: wf, userTask: effectiveTaskOf(step, state.user_task),
        assetPath: assetPathOfStep(wf, step),
        ownerSession: state.owner_session, checkIndex: index,
        // 该票的专属检查依据 + 序号：verify.ts 据此生成「你是 N 个之一」的投票提示词。
        voter: { index: index + 1, count, check: entry.check },
        artifactsRelDir: artifactsDisplayDirOf(instId),
        // 模型优先级链（对齐 opencode）：**该票 `model`** > 全局 `adversarial_check.model` >
        // 发起会话当前模型。（`check_voting` 与步骤 `check_model` 同写是加载期硬错误，
        // 所以这条链上没有 check_model 那一级。）
        model: resolveCheckModel(entry.model ?? wf.adversarial_check?.model),
        // 每票一个独立取消句柄：取消 / 重开审查门时 N 票一起中止（见 abortInstance）。
        signal: controller.signal,
        logEvent: (level, event, extra) => logEvent(instId, level, event, extra),
      });
    } catch (e) {
      verdict = { check_index: index, status: "infra", reason: `验证未跑成：${msg(e)}`, step_id: step.id, ts: new Date().toISOString() };
    }
    dropAbort(instId, controller); // 判定已回（无论成败）：这笔的取消句柄使命结束
    // 归一化（fail-closed）+ **强制票号**：这一票是哪一号由引擎说了算，端口返回的 check_index 不可信。
    verdict = { ...normalizeVerdict(verdict, step.id, index), check_index: index };
    const settled = await settleVote(instId, runId, verdict, step, index, count, attempt, startedAt);
    // 本票是**最后一张**到终态的票 → 由它触发一次聚合（实例锁 + 该判据保证只有一笔能进来）。
    if (settled.roundComplete) await aggregateVotingRound(instId, wf, step, attempt, count, startedAt);
  }

  /**
   * 单票判定落账（**锁内**读-改-写）+ 实时进度播报。
   *
   * 归属校验与单 check 路径同一判据：`delegations` 里仍登记着本 runId（被清掉/被替换 =
   * 本笔已作废，例如审查门重开 / 取消 / 孤儿恢复）。作废的判定一律丢弃，不写状态机。
   */
  async function settleVote(
    instId: string, runId: string, verdict: Verdict, step: StepDef,
    index: number, count: number, attempt: number, startedAt: number,
  ): Promise<{ roundComplete: boolean }> {
    return withStateLock(instId, () => {
      const fresh = readState(instId);
      const ownsRun = !!fresh && fresh.delegations.some((d) => d.run_id === runId);
      if (!fresh || !fresh.active || fresh.paused || fresh.current_step !== step.id || !ownsRun) {
        const why = !fresh ? "instance_state_missing"
          : !fresh.active ? "instance_inactive"
          : fresh.paused ? "instance_paused"
          : fresh.current_step !== step.id ? "step_changed"
          : "run_superseded";
        log("warn", "verdict_discarded", { instId, reason: why, status: verdict.status, step: step.id, runId, voter: index + 1 });
        return { roundComplete: false };
      }
      fresh.delegations = fresh.delegations.filter((d) => d.run_id !== runId);
      fresh.verdicts.push(verdict);
      // 每票一条轨迹。**刻意不用 `verdict_*` 事件名**：报告里的「失败轮数」按 `verdict_failed`
      // 计数，逐票记会把「一轮里 2 票失败」错记成 2 轮 —— 轮级结论由聚合那一步写 `verdict_*`。
      pushHistory(fresh, "voter_verdict", `验证者 ${index + 1}/${count} [${verdict.status}] ${verdict.reason.slice(0, 200)}`, step.id);
      writeState(fresh, instId);
      // 每票实时进度（对齐 opencode 的 onVoteProgress）：长投票不再无声。
      const line = voterProgressLine({ index, status: verdict.status, reason: verdict.reason }, step.check_voting![index], count, attempt > 1);
      notify(fresh, `🔍 ${line.text}`, line.summary);
      // 判定入执行日志：`reason` **全文不截断**（§3.2），带票号、轮次与耗时。
      log("info", "voter_verdict", {
        instId, step: step.id, voter: index + 1, count, attempt,
        status: verdict.status, reason: verdict.reason, ms: Date.now() - startedAt,
      });
      // 全部票都到终态了 → 由**这一笔**（且只有这一笔：每笔只摘掉自己那笔委派，
      // 只有摘掉最后一笔的那一次会看到空集）触发一次聚合。
      return { roundComplete: fresh.delegations.length === 0 };
    });
  }

  /**
   * 一轮投票结束后的聚合（**锁内**，只跑一次）：
   * `failed > infra > 全过`；infra 首轮自动重试一次，重试仍 infra → 暂停（不计失败）。
   */
  async function aggregateVotingRound(
    instId: string, wf: WorkflowDef, step: StepDef, attempt: number, count: number, startedAt: number,
  ): Promise<void> {
    // 在锁内登记重试，释放锁后再等待。重试的每张票也要用同一把锁落账。
    const retryRound = await withStateLock(instId, () => {
      const fresh = readState(instId);
      // 状态可能已被取消 / 暂停 / 推进（并发的人工动作）——最后一笔判定回来时再校验一次。
      if (!fresh || !fresh.active || fresh.paused || fresh.current_step !== step.id || fresh.delegations.length > 0) return;
      const verdicts = fresh.verdicts.filter((v) => verdictBelongsToStep(v, step.id));
      const asVotes: VoterVerdict[] = verdicts.map((v) => ({ index: v.check_index, status: v.status, reason: v.reason }));
      const entries = step.check_voting ?? [];
      const kind = decideVotingOutcome(asVotes);
      if (kind === "failed") {
        // 工作问题不被故障遮蔽：即使同时有 infra 票，也直接判失败反馈 DO
        //（infra 票在下一轮 DO 修复后自然重投）—— 见 opencode §4.3 决策表优先级 2。
        const reason = formatVotingFailureReason(asVotes, entries, count);
        pushHistory(fresh, "verdict_failed", reason.slice(0, 300), step.id);
        applyRoundOutcome(instId, fresh, wf, step, { kind: "failed", reason }, startedAt);
        return;
      }
      if (kind === "infra") {
        const infraVotes = asVotes.filter((v) => v.status === "infra");
        if (attempt < 2) {
          // ── 自动重试一次：只重跑故障票，已通过的保留（照抄 opencode §4.4）──
          const retry = infraVotes.map((v) => v.index).sort((a, b) => a - b);
          fresh.verdicts = fresh.verdicts.filter((v) => !(verdictBelongsToStep(v, step.id) && v.status === "infra"));
          pushHistory(fresh, "voting_infra_retry", `voters=${retry.map((i) => i + 1).join(",")}/${count}`, step.id);
          log("warn", "voting_infra_retry", { instId, step: step.id, voters: retry, attempt });
          writeState(fresh, instId);
          notify(fresh, `🔍 步骤 \`${step.id}\` 有 ${retry.length}/${count} 张票基础设施故障（不计失败），正在**自动重试**这些票；已通过的票不会重跑。`, `🔍 ${retry.length} 张验证票故障，自动重试中（已通过的保留）`);
          return { verification: launchVotingRound(instId, fresh, wf, step, retry, attempt + 1) };
        }
        // 重试仍失败 → 基础设施故障暂停（不计返工次数）；continue 只重跑未通过的票。
        const reason = formatVotingInfraReason(asVotes, entries, count);
        pushHistory(fresh, "verdict_infra", reason.slice(0, 300), step.id);
        applyRoundOutcome(instId, fresh, wf, step, { kind: "infra", reason }, startedAt);
        return;
      }
      const reason = formatVotingPassReason(asVotes, entries, count);
      pushHistory(fresh, "verdict_passed", reason.slice(0, 300), step.id);
      applyRoundOutcome(instId, fresh, wf, step, { kind: "passed", reason }, startedAt);
    });
    if (retryRound) await retryRound.verification;
  }

  /**
   * 发起一轮投票（`indices` = 本轮要跑的票号；`attempt` 1 = 首轮 / 2 = infra 自动重试轮）。
   * 本函数只负责**发起**与等待；聚合与状态机由 {@link aggregateVotingRound} 负责。
   */
  async function launchVotingRound(
    instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef,
    indices: number[], attempt: number,
  ): Promise<void> {
    const count = voterCountOf(step);
    const startedAt = Date.now();
    const stamp = new Date().toISOString();
    const runs = indices.map((index) => {
      const controller = new AbortController();
      addAbort(instId, controller);
      const runId = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${index}`;
      state.delegations.push({
        run_id: runId, check_index: index, attempt, ts: stamp,
      });
      return { runId, index, controller };
    });
    // 投票也是「验证中」：属主心跳继续，别让别的 host 把这一轮当孤儿。
    stampOwner(state);
    startDriving(instId);
    pushHistory(state, "verify_start", `voters=${indices.map((i) => i + 1).join(",")}/${count}${attempt > 1 ? "（infra 自动重试）" : ""}`, step.id);
    writeState(state, instId);
    log("info", "verify_start", { instId, step: step.id, voters: indices, count, attempt });
    // 阶段播报：与单 check 同一套「正在发生什么 / 要不要你操作 / 去哪看进度」，
    // 只把「一个验证者」换成「N 个验证者并行」这层事实。**依旧绝不给时长预估**。
    if (attempt > 1) {
      notify(state, [
        `🔍 步骤 \`${step.id}\` 的 ${indices.length} 张故障票正在**自动重试**（已通过的票不重跑）。`,
        "",
        `**不需要你做任何操作** —— 重试结果会自动汇总。`,
      ].join("\n"), `🔍 步骤 ${step.id} 的故障票自动重试中（无需操作）`);
    } else {
      const basisLines = indices.map((i) => `- ${i + 1}/${count} ${(step.check_voting![i]?.check ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 60) ?? ""}`);
      notify(state, [
        `🔍 步骤 \`${step.id}\` 已交卷，${indices.length} 个独立验证者（独立会话，看不到本对话）正在**并行**取证判定，各查一条检查依据，**全过才放行**。`,
        "",
        `**本轮检查依据**（供你了解，不用回复）：`,
        ...basisLines,
        "",
        `**这一步你是异步等待的，不需要做任何操作** —— 验证者跑完会自动唤醒本会话并继续工作流。它们现在正在读文件、跑命令取证，你在会话里看得到它们在做什么。`,
        "",
        `期间你可以：`,
        `- 直接在此会话补充信息或纠正方向（会被模型看到）`,
        `- 用 \`/ralphflow-status\` 随时查看每张票的进度与最近轨迹`,
        `- 想中止就 \`/ralphflow-cancel\``,
      ].join("\n"), `🔍 步骤 ${step.id} 已交卷，${indices.length} 个独立验证者并行取证（无需操作）`);
    }
    // N 票并发：每票独立等待、独立落账、独立 catch（一票失败不影响别的票）。
    await Promise.all(runs.map((r) => runVote(instId, state, wf, step, r.runId, r.index, count, attempt, r.controller, startedAt)));
  }

  /**
   * 把一个**已聚合的**验证结论应用到状态机（T2：推进只由这里按判定算出）。
   *
   * 单 `check` 与多验证者投票共用这一段：调用方只提供 `{kind, reason}`（单 check 就是那张票的
   * 判定；投票是聚合后的整体结论与聚合文案），暂停 / 返工 / 审查门 / 推进的规则逐字沿用，
   * 保证「有 check 的步骤」的行为不因投票支持而改变。
   */
  function applyRoundOutcome(
    instId: string,
    state: InstanceState,
    wf: WorkflowDef,
    step: StepDef,
    outcome: { kind: VerdictStatus; reason: string },
    startedAt: number,
  ): void {
    const reason = outcome.reason;
    if (outcome.kind === "infra") {
      state.paused = true;
      state.pause_reason = "check_infra";
      logPause(instId, state, "check_infra", { status: outcome.kind, ms: Date.now() - startedAt });
      writeState(state, instId);
      notify(state, `⏸ 验证未跑成（基础设施问题，不计失败）：${reason}\n\n修复后运行 \`/ralphflow-continue\` 重新验证。`, `⏸ 验证未跑成（基础设施问题），已暂停步骤 ${step.id}`);
      return;
    }
    if (outcome.kind === "failed") {
      const failedTimes = bumpFailCount(state, step.id);
      const max = step.max_fail_count ?? 3;
      if (failedTimes >= max) {
        state.paused = true;
        state.pause_reason = "max_failures";
        logPause(instId, state, "max_failures", { failedTimes, max });
        writeState(state, instId);
        notify(state, `⏸ 步骤 \`${step.id}\` 连续 ${failedTimes} 轮未通过（上限 ${max}），已暂停等你定夺。\n\n${state.program?.status === "failed" ? "程序验证反馈" : "验证者的意见"}：\n${reason}\n\n处理后可运行 \`/ralphflow-continue\` 重新验证，或 \`/ralphflow-cancel\` 结束。`, `⏸ 步骤 ${step.id} 连续 ${failedTimes} 轮未通过，已暂停等你定夺`);
        return;
      }
      // 返工：按 **on_fail** 回退（design §4「按 on_fail 回退」）。on_fail 缺省指自身。
      const targetId = failStepId(wf, step);
      const target = stepOf(wf, targetId);
      if (!target) {
        // on_fail 指向 "done" 或不存在的步骤 —— 坏定义，绝不静默跳步
        state.paused = true;
        state.pause_reason = "check_infra";
        pushHistory(state, "rework_target_invalid", `on_fail=${targetId}`, step.id);
        logPause(instId, state, "check_infra", { detail: "rework_target_invalid", target: targetId });
        writeState(state, instId);
        notify(state, `⏸ 步骤 \`${step.id}\` 的 \`on_fail\` 指向 \`${targetId}\`，不是可回退的步骤，已暂停（引擎拒绝跳步）。`, `⏸ 步骤 ${step.id} 的 on_fail 定义无效，已暂停`);
        return;
      }
      state.do_submitted = false;
      delete state.program;
      state.verdicts = [];
      state.delegations = [];
      // 返工理由一律进轨迹（**两条路径都写**）：交接稿的「最近 3 轮未完成的原因」从这里取，
      // 换干净上下文后模型才不会重复试已被验证者排除的路。同步骤返工以前什么都不写，
      // 于是 reset 后的交接稿看不到「上一轮为什么没过」—— 补这一条就是为了那条通道。
      pushHistory(state, "rework", reason.slice(0, 300), step.id);
      if (target.id !== step.id) {
        state.current_step = target.id;
        pushHistory(state, "rework_rewind", `${step.id} → ${target.id}`, target.id);
        log("info", "rework_rewind", { instId, from: step.id, to: target.id });
      }
      writeState(state, instId);
      deliverStepDo(state, instId, wf, target, `🔄 步骤 ${target.id} 验证未通过，自动返工（${step.id} 第 ${failedTimes} 次）`, reason);
      return;
    }
    // 全 passed（且判定属于当前步）
    clearFailCount(state, step.id);
    // 该步验证通过 = 这一轮循环了结：按轮重置的自报未完成计数一并清零（下次进来从 0 起算）。
    clearIncompleteCount(state, step.id);
    if (atOpenGate(wf, state, step)) {
      // 审查门打开（有 check：验证通过后停门等放行）
      logEvent(instId, "info", "gate_opened", { step: step.id, kind: "verified", ms: Date.now() - startedAt });
      writeState(state, instId);
      notify(state, `🙋 步骤 \`${step.id}\` 已通过${stepHasVerification(step) ? "独立验证" : "程序验证"}，停在审查门等你放行。\n\n确认无误运行 \`/ralphflow-continue\` 进入下一步；需要修改就直接说明，改完重新交卷会再次验证。`, `🙋 步骤 ${step.id} 已通过验证，停在审查门等你放行`);
      return;
    }
    writeState(state, instId);
    advance(instId, state, wf, step);
  }

  /** 推进（T2）：只有这里改 current_step */
  function advance(instId: string, state: InstanceState, wf: WorkflowDef, step: StepDef): void {
    // 暂停中绝不推进（防御性护栏）：暂停是「等用户」的状态，
    // 任何推进都会给模型投递 DO 提示，而暂停时 ralphflow_submit 会被拒绝 → 模型白干。
    // 正常路径下调用方已保证非暂停；这里只作兜底，不掩盖真实缺陷。
    if (state.paused) {
      log("warn", "advance_refused_paused", { instId, step: step.id, reason: state.pause_reason });
      return;
    }
    const target = nextStepId(wf, step);
    logEvent(instId, "info", "advance", { from: step.id, to: target });
    if (target === "done") { complete(instId, state, wf); return; }
    const next = stepOf(wf, target);
    if (!next) {
      // 加载期已校验，这里只作兜底（坏定义不得静默跳步）
      state.paused = true;
      state.pause_reason = "check_infra";
      pushHistory(state, "advance_target_missing", target);
      logPause(instId, state, "check_infra", { detail: "advance_target_missing", target });
      writeState(state, instId);
      notify(state, `⏸ 工作流定义里 on_pass 指向的步骤 \`${target}\` 不存在，已暂停（引擎拒绝跳步）。`, `⏸ 工作流定义错误（on_pass 指向 ${target} 不存在），已暂停`);
      return;
    }
    state.current_step = next.id;
    state.do_submitted = false;
    delete state.program;
    state.verdicts = [];
    state.delegations = [];
    state.last_submit_summary = undefined;
    // 不在这里清 fail_counts：通过时已 `clearFailCount`（该步失败史了结）。
    // 若用 on_fail 回退到一个「失败过但尚未通过」的步骤，它自己的计数应保留 ——
    // 这既避免把前一步的失败算到它头上，也让成环的 on_fail 仍能触及 max_fail_count。
    //
    // 按轮重置的计数不同：它是「同一轮循环里模型自报了几次没做完」，进入本步就是新一轮，
    // 必须从 0 起算（否则上一步留下的旧账会让新步第一次投递就换上下文）。
    clearIncompleteCount(state, next.id);
    pushHistory(state, "step_start", next.desc ?? "", next.id);
    logEvent(instId, "info", "step_start", { step: next.id });
    writeState(state, instId);
    // 播报必须诚实：下一步没有检查依据时不得宣称「会自动进入独立验证」（有检查依据的分支逐字不变）
    // reset 门（`reset: true`）在**这里**生效：先整段替换可见面，再投递本步 DO。
    deliverStepDo(state, instId, wf, next, next.check_command
      ? `▶️ 步骤 ${next.id} 开始执行，交卷后先执行程序验证。`
      : stepHasVerification(next)
      ? (voterCountOf(next) > 0
        ? `▶️ 步骤 ${next.id} 开始执行${next.desc ? `：${next.desc}` : ""}（完成后会自动进入 ${voterCountOf(next)} 个验证者的并行验证）`
        : `▶️ 步骤 ${next.id} 开始执行${next.desc ? `：${next.desc}` : ""}（完成后会自动进入独立验证）`)
      : `▶️ 步骤 ${next.id} 开始执行${next.desc ? `：${next.desc}` : ""}（未配置 check / check_voting：完成后跳过对抗性验证）`);
  }

  function complete(instId: string, state: InstanceState, wf: WorkflowDef): void {
    pushHistory(state, "complete", `workflow=${wf.name}`);
    state.active = false;
    state.paused = false;
    state.pause_reason = undefined;
    state.do_submitted = false;
    delete state.program;
    // 执行日志：必须在销毁实例目录**之前**落（destroyInstance 会归档日志副本并发 destroy 事件）
    logEvent(instId, "info", "complete", { workflow: wf.name });
    // 报告用**内存里的 state** 渲染（含刚落账的 complete 事件），落盘再删纯属浪费；
    // 销毁顺序与失败分支都在 destroyInstance 里（不变量 2/3）。
    const destroyed = destroyInstance(instId, "done", state);
    if (destroyed) {
      const rel = reportPathOf(instId);
      // 诚实播报：只有**复查确认**实例目录真没了，才说「已销毁」；否则如实说残留并指向 doctor。
      if (destroyed.instanceDirRemoved) {
        notify(
          state,
          `✅ 工作流 \`${wf.name}\` 完成，报告已归档到 \`${rel}\`。\n\n实例目录已销毁、产出目录保留；报告与产出是永久的，需要时按上面这个路径翻。`,
          `✅ 工作流 ${wf.name} 完成（报告 ${rel}）`,
        );
      } else {
        notify(
          state,
          `✅ 工作流 \`${wf.name}\` 完成，报告已归档到 \`${rel}\`。\n\n⚠️ 但**实例目录未能删除**（残留 \`${destroyed.instanceDir}\`），未销毁：请检查该目录是否被占用/权限是否可写；\`/ralphflow-doctor\` 会把它报出来，确认无需保留后可手动删除。产出目录保留。`,
          `⚠️ 工作流 ${wf.name} 完成，但实例目录未销毁（残留，见 doctor）`,
        );
      }
    }
  }

  /**
   * **指令**投递（要模型干活）：DO / 推进 / 重置后的 DO / 解除暂停的 DO。
   * 引擎自驱投递一律不去重（`{dedupe:false}`）：每一次都对应一次真实状态迁移，
   * 被命令去重护栏吞掉会让工作流停在「上下文已被替换、DO 却没到」的中间态。
   */
  function deliverDirective(state: InstanceState, text: string, summary?: string): void {
    if (!state.owner_session) return;
    const ok = ports.deliverDirective(state.owner_session, text, summary, { dedupe: false });
    if (!ok) log("warn", "deliver_directive_failed", { instId: state.owner_session });
  }

  /**
   * **播报**投递（给人看的记录，不唤醒；原样文本，前缀由调用方给）。
   * **必须**给 summary —— 它是用户在时间线上不展开就能读到的那一行；不传就等于用户看不到。
   */
  function deliverNotice(state: InstanceState, text: string, summary: string): void {
    if (!state.owner_session) return;
    const instId = stateIds.get(state);
    const ended = state.history.some((h) => h.event === "cancelled") ? "cancelled" : "done";
    const uiRef: WorkflowUiRef | undefined = !state.active && instId && fs.existsSync(path.join(reportsDir, `${instId}.md`))
      ? { v: 1, runId: instId, reportRef: reportPathOf(instId), ended } : undefined;
    const ok = ports.deliverNotice(state.owner_session, text, summary, { dedupe: false, ...(uiRef ? { uiRef } : {}) });
    if (!ok) log("warn", "deliver_notice_failed", { instId: state.owner_session });
  }

  /** 用户可见播报：统一加 `[ralphflow] ` 前缀（= {@link deliverNotice} 的常规入口）。 */
  function notify(state: InstanceState, text: string, summary: string): void {
    deliverNotice(state, `[ralphflow] ${text}`, summary);
  }

  // ─── reset 门（步骤级 `reset: true` / 工作流级 `auto_reset: true` / 手动 `/ralphflow-reset`）──

  /**
   * 触发来源（比 {@link ResetCause} 多两支 `"manual"` / `"rewind"`）：手动重置与
   * `/ralphflow-rewind` 在**行为**上都与自动门完全同构（同一根 `deliverStepDo` 接线，
   * 且**无论该步有没有标 `reset` 都强制替换**），只有**由谁发起**不同 ——
   * 而措辞必须按来源分（播报要说得出「用户执行了 `/ralphflow-rewind`」）。
   */
  type ResetTrigger = ResetCause | "manual" | "rewind";

  /**
   * 「为什么这次要重置」→ 一句**对人说的话**。这是本项目「绝不把 auto_reset / 调用点 reset
   * 说成作者标了这一步的 `reset: true`」的唯一落点：所有播报都必须经过它，不允许各写各的。
   *
   * `"call"` 支需要**调用点 id**（`step.reset_from_call`）才说得出「哪个调用点标的」——
   * 传不进 step 时退回不带 id 的说法，绝不编一个 id 出来。
   */
  function resetSourceText(
    trigger: ResetTrigger,
    step?: Pick<StepDef, "reset_from_call">,
    every?: RoundResetCounter,
  ): string {
    switch (trigger) {
      case "step": return "本步标了 `reset: true`";
      case "auto": return "本工作流标了 `auto_reset: true`（等价于每一步都标 reset）";
      case "call": {
        const at = step?.reset_from_call;
        return at
          ? `调用点 \`${at}\` 上标了 \`reset: true\`（进入子工作流 = 首个展开后子步骤的重置）`
          : "子工作流调用点上标了 `reset: true`（进入子工作流 = 首个展开后子步骤的重置）";
      }
      // 按轮门的措辞必须说清「为什么是现在」：不是进入本步，而是模型自报未完成攒够了阈值。
      // 阈值是引擎固定的默认行为，**没有作者配置**——一律说「引擎默认每 3 次」。
      case "every": {
        const rounds = every?.count ?? 0;
        return `引擎默认每 ${ROUND_RESET_THRESHOLD} 次自报未完成换一次上下文：模型已自报未完成 ${rounds} 次，第 ${Math.max(1, Math.floor(rounds / ROUND_RESET_THRESHOLD))} 个阈值到了`;
      }
      case "manual": return "用户执行了 `/ralphflow-reset`";
      // 回退是**用户手里的换方向入口**：它不只是换上下文，还会把状态机拨回更早的步骤
      // 并带上原因。措辞必须说出是哪个命令做的，否则用户会以为这是自动门的机械动作。
      case "rewind": return "用户执行了 `/ralphflow-rewind`";
    }
  }

  /** {@link resetSourceText} 的短版（推进回执里的一句提示，不重复长解释） */
  function resetSourceShort(trigger: ResetTrigger, step?: Pick<StepDef, "reset_from_call">): string {
    switch (trigger) {
      case "step": return "标了 `reset: true`";
      case "auto": return "工作流级 `auto_reset: true`";
      case "call": return step?.reset_from_call ? `调用点 \`${step.reset_from_call}\` 标了 \`reset: true\`` : "调用点标了 `reset: true`";
      case "every": return `引擎默认每 ${ROUND_RESET_THRESHOLD} 次自报未完成已攒够阈值`;
      case "manual": return "用户执行了 `/ralphflow-reset`";
      case "rewind": return "用户执行了 `/ralphflow-rewind`";
    }
  }

  /** 失败原因 → 用户能读懂的一行（播报用；绝不把宿主异常原文塞给用户） */
  function resetFailureText(outcome: ResetOutcome): string {
    switch (outcome.reason) {
      case "not_idle": return "不在步骤边界的空闲窗口（替换必须发生在工具调用之外）";
      case "instance_gone": return "实例已被取消/结束（等空闲窗口期间收摊了）";
      case "unbalanced": return "会话可见面在工具配对处不平衡（有未回答的工具调用）";
      case "balance_error": return "会话可见面已损坏（工具配对自检失败）";
      case "surface_too_short": return "可见面没有可替换的对话";
      case "no_session": return "拿不到属主会话";
      case "no_maintenance": return "宿主没有空闲互斥入口（agent.runMaintenance）";
      case "aborted": return "被中止";
      default: return "宿主拒绝了这次替换";
    }
  }

  /**
   * 手动重置 / 回退在空闲窗口复查时发现「实例已不在可投递状态」→ 一句给用户的实话。
   *
   * 为什么必须告知（分配置护栏 ③ 的边界）：两者都是**异步**落地的（要等空闲窗口），而
   * 命令处理器当场就返回了 `{kind:"success"}`（零程序化卡片）。若被丢弃时静默 return，
   * 用户在最需要这个手动逃生口的时刻（模型在飞、回合以 `ralphflow_submit` 收尾）会
   * 「按了命令、什么都没发生」——命令说受理、结果无声作废（验证者 2/4 实测）。
   *
   * 具体原因**重新读盘**再分述（`stillLive()` 只回一个布尔，说不出是哪一条）：读不到就退回
   * 通用说法，绝不编造。
   */
  function resetDropReason(instId: string, stepId: string): string {
    let why = "实例状态在这段空闲窗口里发生了变化";
    try {
      const cur = readState(instId);
      if (!cur) why = "实例已结束并归档（实例目录已销毁）";
      else if (cur.active !== true) why = "实例已结束或被取消";
      else if (cur.current_step !== stepId) why = `工作流已推进到步骤 \`${cur.current_step}\``;
      else if (cur.paused === true) why = `实例已暂停（${pauseLabel(cur.pause_reason)}）`;
      else if (cur.do_submitted === true) why = `步骤 \`${stepId}\` 已经交卷（独立验证者正在取证，或已停在审查门）`;
    } catch { /* 读不到就退回通用说法 */ }
    return why;
  }

  /** `/ralphflow-reset` 的丢弃告知（与回退同形；措辞必须说得出是哪条命令）。 */
  function manualResetDropNote(instId: string, stepId: string): { text: string; summary: string } {
    const why = resetDropReason(instId, stepId);
    return {
      text: `[ralphflow] 你执行了 \`/ralphflow-reset\`，但**这次重置没有生效**：${why}。\n\n重置只换干净上下文（返工计数原样保留），且只能落在**当前步 DO 阶段的空闲窗口**里 —— 否则会打断在飞验证、把已有判定变成孤儿。用 \`/ralphflow-status\` 看进度；等本步返工、或进入下一步的 DO 之后，再执行一次 \`/ralphflow-reset\`。`,
      summary: `⚠️ /ralphflow-reset 未生效：${why}`,
    };
  }

  /**
   * `/ralphflow-rewind` 的丢弃告知：状态机已经拨到目标步，但换上下文 / 目标步 DO 没落地
   * （实例被取消、被暂停、或已推进到别的步骤）。绝不能静默 —— 用户会以为模型已经拿到
   * 新任务书，实际它仍在按旧方向跑。
   */
  function rewindDropNote(instId: string, stepId: string): { text: string; summary: string } {
    const why = resetDropReason(instId, stepId);
    return {
      text: `[ralphflow] 你执行了 \`/ralphflow-rewind\`，但**这次回退的换上下文与目标步 DO 没有落地**：${why}。\n\n用 \`/ralphflow-status\` 看当前进度；实例仍在运行时，等它回到 DO 阶段后再执行一次 \`/ralphflow-rewind\`；需要恢复暂停用 \`/ralphflow-continue\`。`,
      summary: `⚠️ /ralphflow-rewind 的换上下文与 DO 重投未落地：${why}`,
    };
  }

  /**
   * 交接稿的「最近 3 轮未完成的原因」段 —— 换干净上下文**之前**的那几轮为什么没做完。
   *
   * 数据只从已有的 `state.history` 取（`submit_incomplete` = 模型自报的未完成清单；
   * `rework` = 验证未通过时的返工理由），**不新增任何状态字段**；一条都没有时整段省略
   * （首次进入的步骤不该凭空多出一段空标题）。
   *
   * 为什么必须给：上下文一换，模型就再也看不到「上一轮试过什么、为什么被否」。只给任务书
   * 会让它重复走已被排除的路 —— 这正是「reset 后还是做不完」的常见原因。detail 截断到
   * 约 200 字符：交接稿会被自动压缩，写长了等于没写。
   */
  function recentUnfinishedSection(state: InstanceState, stepId: string): string[] {
    const picked = state.history.filter(
      (h) => h.step === stepId && (h.event === "submit_incomplete" || h.event === "rework"),
    );
    if (picked.length === 0) return [];
    const lines = picked.slice(-3).map((h) => {
      const detail = String(h.detail ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
      const body = h.event === "submit_incomplete" ? (detail || "（未留下未完成清单）") : `返工 · ${detail || "（验证者未给出理由）"}`;
      return `- ${h.ts}：${body}`;
    });
    return ["", "## 本步骤最近 3 轮未完成的原因", ...lines];
  }

  /**
   * 组装 reset 门的投递物：**交接稿**（模型可见，写小——会被 dsh 自动压缩总结掉）+
   * **可见告知**（append 来源，Chat 显示；随后被同一次替换遮蔽，模型看不到）。
   *
   * 交接稿只写**能现算**的四项（决定①：不含「已完成勾选」，因此不新增任何状态字段）：
   * 工作流名 / 第几步 / 产出目录 / 交互契约；若该步有「最近 3 轮未完成」的记录，再附一段
   * {@link recentUnfinishedSection}（同样是现算的 history，不落新字段）。任务描述不必写 ——
   * 紧随其后的 DO 提示词自带「## 任务」；**回退原因同样不进交接稿**（它在 DO 里自成一段：
   * 换上下文失败时 DO 照样带着原因落地，交接稿写不写都不改变这一点）。
   *
   * `rewind` 只用于**可见告知**的措辞（说清是从哪一步退回本步的）。
   * `every` 只用于按轮门的措辞（第几次自报未完成触发的）。
   */
  function resetRequestFor(
    state: InstanceState,
    instId: string,
    wf: WorkflowDef,
    step: StepDef,
    trigger: ResetTrigger,
    rewind?: { from: string },
    every?: RoundResetCounter,
  ): ResetRequest {
    const idx = wf.steps.findIndex((s) => s.id === step.id) + 1;
    const rel = artifactsDisplayDirOf(instId);
    const hasCheck = stepHasVerification(step);
    const voters = voterCountOf(step);
    const contract = step.check_command
      ? programInstructions(wf, step)
      : hasCheck
      ? (voters > 0
        ? `本步完成后调用 \`ralphflow_submit\` 交卷；交卷后 ${voters} 个独立验证者并行取证判定，全过才放行。`
        : "本步完成后调用 `ralphflow_submit` 交卷；交卷后由独立验证者取证判定。")
      : (isGate(wf, step)
        ? "本步完成后调用 `ralphflow_submit` 交卷；本步不配置对抗性检查（跳过对抗性验证），交卷后停在审查门等用户放行。"
        : "本步完成后调用 `ralphflow_submit` 交卷；本步不配置对抗性检查（跳过对抗性验证）。");
    const handoff = [
      "[ralphflow 交接稿] 上下文已在步骤边界重置：此前对话已移出模型上下文。",
      "",
      `- 工作流：\`${wf.name}\`（第 ${idx}/${wf.steps.length} 步）`,
      `- 当前步骤：\`${step.id}\`${step.desc ? ` — ${step.desc}` : ""}`,
      `- 产出目录：\`${rel}/\``,
      `- 交互契约：${contract}`,
      // 「最近 3 轮未完成的原因」插在交互契约之后、收尾句之前：一条记录都没有时整段省略，
      // 于是首次进入的步骤交接稿与改造前**逐字相同**（回归基线）。
      ...recentUnfinishedSection(state, step.id),
      "",
      "请只依据本稿与紧随其后的本步 DO 提示行事（原始记录仍留在会话日志里，可复盘）。",
    ].join("\n");
    return {
      handoff,
      // 可见告知按来源分述：手动重置 / 回退要让用户看到「这是你那句话的结果」，而自动门 /
      // 调用点门是「进入本步前的机械动作」。**来源必须写进告知**（任务书硬要求：回执措辞
      // 说清来源）——只写「本步开始前做了重置」会让作者以为自己在这一步标了 `reset: true`。
      // 三者对**模型**的交接稿逐字相同（来源不进模型上下文，交接稿只写现算的四项）。
      notice: trigger === "manual"
        ? {
          summary: `♻️ 已按 /ralphflow-reset 重置上下文，重投步骤 ${step.id} 的 DO`,
          text: `[ralphflow] 用户执行了 \`/ralphflow-reset\`：当前步（\`${step.id}\`）的上下文已整段替换为一条交接稿，本步 DO 随即重投。此前对话已移出模型上下文；**返工计数原样保留**（重置只换干净上下文，不赦免失败）。本行是给用户看的可见告知——替换节点在 Chat 里不显示，模型上下文里也没有这条告知。`,
        }
        : trigger === "rewind"
          ? {
            summary: `↩️ 已按 /ralphflow-rewind 回退到步骤 ${step.id}，重投其 DO`,
            text: `[ralphflow] 用户执行了 \`/ralphflow-rewind\`：工作流已${rewind?.from ? `从步骤 \`${rewind.from}\` ` : ""}回退到 \`${step.id}\`，**暂停与失败计数已清**、本轮判定与在飞验证已作废。属主会话上下文已整段替换为一条交接稿，本步 DO 随即重投——**用户给出的回退原因写在 DO 里**（自成一段；换上下文失败时 DO 照样带着原因落地）。⚠️ 下游旧产出仍在盘上、基于旧方向，不会自动作废。本行是给用户看的可见告知——替换节点在 Chat 里不显示，模型上下文里也没有这条告知。`,
          }
          : trigger === "every"
            ? {
              summary: `♻️ 步骤 ${step.id} 按轮重置上下文（模型已自报未完成 ${every?.count ?? 0} 次）`,
              // 这条告知必须说清「为什么是现在」：不是进入本步，而是同一轮循环里模型自报
              // 未完成攒够了阈值。也绝不能写成「本步标了 reset: true」（作者没标）。
              // 阈值是引擎固定的默认行为，措辞统一由 resetSourceText 给「引擎默认每 3 次」。
              text: `[ralphflow] ${resetSourceText(trigger, step, every)}：在下一轮任务书投递前换了一次干净上下文，整段替换为一条交接稿（工作流 / 步骤 / 产出目录 / 交互契约，以及最近 3 轮未完成的原因）。**返工计数与失败预算原样保留**（重置只换干净上下文，不赦免失败）。本行是给用户看的可见告知——替换节点在 Chat 里不显示，模型上下文里也没有这条告知。`,
            }
            : {
              summary: `♻️ 步骤 ${step.id} 开始前已重置上下文（${resetSourceShort(trigger, step)}）`,
              // 这条告知是给用户看的：替换消息本身在 Chat 里不显示，不告知就成了
              // 「用户看到的 ≠ 模型看到的」且是静默的（决定②）。
              text: `[ralphflow] 本步（\`${step.id}\`）开始前做了上下文重置（来源：${resetSourceText(trigger, step)}）：此前对话已移出模型上下文，整段替换为一条交接稿（工作流 / 步骤 / 产出目录 / 交互契约）。本行是给用户看的可见告知——替换节点在 Chat 里不显示，模型上下文里也没有这条告知。`,
            },
    };
  }

  /**
   * 「本步 DO 还没送达」的实例（**纯内存**，不落盘、不是 InstanceState 字段）。
   *
   * `reset: true` 的步骤：推进若发生在**工具调用内部**（审查门放行 / 无 check 步骤交卷），
   * 替换要等驱动器收工（`whenIdle`）才做得成，所以 DO 会**晚一拍**才进收件箱。
   * 这期间宿主的 `agent/turn-stopping` 会照常发问，而它看到的是「收件箱空 + 本步未交卷」——
   * 若不拦，插件会对一个**模型还不知道存在**的步骤连催两轮，然后把实例暂停
   * （实测：`pause_reason=no_submit`，DO 反而落在已暂停的实例上）。
   */
  const pendingDoDelivery = new Set<string>();
  /**
   * 上面那批里**由回退发起**的一段（`trigger === "rewind"`）。
   *
   * 只有回退会把 `current_step` 换掉：旧回合手里的任务书指向**上一步**，它在这段窗口里交的
   * 卷绝不能记到目标步上 —— `onSubmit` 据此拒收。手动重置不在此列：`current_step` 没变，
   * 同一个步骤的旧交卷仍然算数（交卷赢、异步重置被丢弃并如实告知），这是 reset-surface
   * 用例 17 钉住的既有语义。
   */
  const pendingRewindDelivery = new Set<string>();

  /**
   * 投递某一步的 DO。**要重置上下文的步骤先做整段替换、再投递 DO**（顺序不可颠倒：
   * DO 若先落地就会被自己这次替换一并遮蔽掉）。
   *
   * 触发来源五类，全走这一根接线（**这是重置判定的唯一判据点**，不再有第二条重置路径）：
   *   · 步骤级 `reset: true` / 工作流级 `auto_reset: true`（advance 与返工都经这里）；
   *   · 按轮门（`"every"`：模型自报未完成每攒够 3 次 → 换一次，同一阈值只换一次，固定不可配置）；
   *   · 手动 `/ralphflow-reset`（`opts.manual`：**无论该步有没有标 reset 都强制重置**）；
   *   · 用户 `/ralphflow-rewind`（`opts.rewind`：同样强制重置，并把**回退原因**带进 DO ——
   *     原因写进 DO 而不是只写交接稿：换上下文失败时 DO 照样带着原因落地）。
   *
   * `opts.round`：这次投递是**新的一轮**（回合收尾的提醒）→ 用 `deliverRound`（followup）
   * 而不是 `steer`。载体差别是宿主语义：`steer` 会把正在收尾的回合续上（「一轮 ≠ 一个回合」），
   * `followup` 让本回合正常结束、提醒成为下一回合的第一条消息。
   *
   * `opts.composeDo`：把 DO 正文包成调用方要投递的文本（提醒的前缀行、免验证说明等）。
   *
   * 替换是异步的（宿主的 `runMaintenance` 返回 Promise），所以这里用 promise 链保证顺序；
   * **失败绝不吞掉 DO** —— 照常投递，并把失败原因如实写进用户可见的播报行。
   *
   * 所有播报的「为什么重置」都经 {@link resetSourceText} 按来源分述 —— `auto_reset` 带出的
   * 重置绝不被说成「本步标了 `reset: true`」（作者没标）。
   *
   * 返回**将要投递的文本**（调用方需要回执原文时用；投递本身是脱手的）。
   */
  function deliverStepDo(
    state: InstanceState,
    instId: string,
    wf: WorkflowDef,
    step: StepDef,
    summary: string,
    rework?: string,
    opts?: {
      manual?: boolean;
      rewind?: { from: string; reason: string };
      /**
       * **只写进 DO 正文**的回退说明（`opts.rewind` 的弱化版：不改变触发来源）。
       *
       * 提醒 / 续跑重投时要让模型看到「这一步是被回退过来的、原因是什么」（那一段在
       * `doPrompt` 里自成一段），但那两条路径**不是回退动作** —— 用 `opts.rewind` 会连带
       * 强制重置（等于每次提醒都清空上下文）。两者必须分开。
       */
      rewindNote?: { from: string; reason: string };
      /**
       * 本次投递**不是进入本步，而是本步的又一轮**（回合收尾的提醒 / 解除暂停后继续）：
       * 静态重置门（`reset` / `auto_reset` / 调用点）不重复触发，只有按轮门的计数阈值生效。
       * 理由：静态门的语义是「进入本步前换一次」，按每轮提醒重来会把单步循环
       * 变成「每轮清空一次上下文」。
       */
      sameVisit?: boolean;
      round?: boolean;
      composeDo?: (doText: string) => string;
    },
  ): string {
    // 新的 DO 开始 = 实例重新需要属主（可能刚从审查门/暂停回来，心跳曾被定时器丢弃）。
    startDriving(instId);
    // 本轮清单（上一轮记下的未完成项）从 history 现算：它跨 reset 存活，正是换干净上下文后
    // 最该接着做的东西。没有（新步/已交卷）时 doPrompt 不写这一段。
    const baseDo = doPrompt(instId, wf, state, step, rework, opts?.rewind ?? opts?.rewindNote, lastCheckpointOf(state, step.id) ?? undefined);
    const text = opts?.composeDo ? opts.composeDo(baseDo) : baseDo;
    const sid = state.owner_session;
    // 按轮门的计数快照（固定每 3 次自报未完成换一次）。
    const every = roundResetCounterOf(state, step);
    // **唯一判据点**：静态门 + 按轮门一起算。`sameVisit` 说明这次不是「进入本步」（回合收尾
    // 提醒 / 解除暂停后继续）→ 静态门不重复触发，但按轮门照常生效。手动 / 回退是强制替换，
    // 来源由命令决定，覆盖判定的 trigger；它们同样会把本次到期的按轮阈值记为已用。
    const decision = resetCauseOf(wf, step, every, { skipStatic: opts?.sameVisit === true });
    const trigger: ResetTrigger | undefined = opts?.rewind
      ? "rewind"
      : opts?.manual
        ? "manual"
        : decision.trigger;
    // 本次到期的按轮阈值序号：**只有真要替换时**才记账（不替换就绝不能消耗阈值）。
    // 静态门 / 手动 / 回退赢的时候它也 > 0 —— 同一次投递最多替换一次，上下文已经干净，
    // 下一轮不该为同一个阈值再换一次。
    const everySeq = trigger === undefined ? 0 : decision.everySeq;
    // 载体：本轮提醒走 followup（新回合），其余照旧走 steer（回合内唤醒）。
    // 两条都传 `dedupe:false`（引擎自驱的投递不去重：去重会吞掉真实迁移，见 deliverDirective 端口注释）。
    const send = (s: string, sm: string): void => {
      if (opts?.round && typeof ports.deliverRound === "function") {
        if (!ports.deliverRound(sid!, s, sm, { dedupe: false })) log("warn", "deliver_round_failed", { instId, step: step.id });
        return;
      }
      deliverDirective(state, s, sm);
    };
    if (trigger === undefined || !sid) {
      send(text, summary);
      return text;
    }
    if (typeof ports.resetSurface !== "function") {
      // 端口没装配：不假装做过（要重置的步骤也照常执行，只是没有重置）
      log("warn", "reset_surface_unavailable", { instId, step: step.id, trigger });
      send(text, `${summary}（⚠️ ${resetSourceText(trigger, step, every)}，但本进程未装配重置端口：上下文未重置）`);
      return text;
    }
    const req = resetRequestFor(state, instId, wf, step, trigger, opts?.rewind, every);
    // 替换之前先把**挂起的播报**补齐：它们因工具调用在飞而没能立刻 append，若拖到替换之后
    // 才落，就会站在交接稿后面，破坏「替换后表面 = 系统提示 + 交接稿 + DO」（判据 5）。
    // 此刻可见面必须配平（否则替换本身也会被判 unbalanced 放弃），所以这一步几乎总能落成。
    try { ports.flushNotices?.(sid); } catch {}
    // 替换是异步的（跨一个 maintenance 窗口）。若这段时间里实例已结束/被取消，
    // 就**不再投递 DO**（别把一条指令塞进一个已经收摊的实例）。
    //
    // ⚠️ 必须**重新读盘**：取消/完成走的是另一条 `readState`（每次 JSON.parse 新对象）
    // 并会销毁实例目录，advance 时读出的那个内存对象永远看不到状态变化。
    // （第一轮验证者 3/4 实测：闭包快照版本的护栏是空操作 —— 取消后替换照样提交、
    //   还把已取消工作流的 DO 投进了属主会话。）
    const stillLive = (): boolean => {
      try {
        const cur = readState(instId);
        return !!cur && cur.active === true && cur.current_step === step.id && cur.do_submitted === false && cur.paused === false;
      } catch { return false; }
    };
    req.canProceed = stillLive; // 载体在 append 之前同步复查一次（关掉「等窗口期间被取消」的竞态）
    // 从这一刻起「本步 DO 还没送达」——期间 turn-stopping 的回合收尾提醒必须闭嘴
    pendingDoDelivery.add(instId);
    if (trigger === "rewind") pendingRewindDelivery.add(instId);
    publishStatus();
    const releasePending = () => {
      pendingDoDelivery.delete(instId);
      pendingRewindDelivery.delete(instId);
      publishStatus();
    };
    void Promise.resolve()
      .then(() => ports.resetSurface!(sid, req))
      .then((outcome) => {
        releasePending();
        if (!stillLive()) {
          const reason = outcome.reason ?? "instance_not_live";
          log("info", "reset_do_dropped", { instId, step: step.id, reason });
          // 自动门（step/auto）被丢弃不需要额外播报：实例没在飞说明它已被推进/取消/结束，
          // 那三条路径各自已有播报，再补一条只是噪音。**手动重置**则绝不能静默作废 ——
          // 命令处理器当场已回 `{kind:"success"}`（零程序化卡片），这条可见告知是用户唯一
          // 的结果通道。若这里静默 return，用户在最需要手动逃生口的时刻（模型在飞、回合以
          // `ralphflow_submit` 收尾）会「按了命令、什么都没发生」（验证者 2/4 实测）。
          //
          // 只在 `!outcome.ok` 时谈「未生效」：`outcome.ok` 为真说明替换已经落地，实例随后
          // 被推进/取消不该被说成重置失败（DO 没到由实例自身的转场播报承担）。
          if (trigger === "manual" && !outcome.ok) {
            const note = manualResetDropNote(instId, step.id);
            logEvent(instId, "warn", "manual_reset_dropped", { step: step.id, reason });
            deliverNotice(state, note.text, note.summary);
          }
          // 回退**无论替换成败**都要告知：状态机已经拨到目标步，但模型没收到新任务书。
          // 静默会让用户以为回退生效（真机缺陷里 `replace` 为 0、用户却只看到命令受理）。
          if (trigger === "rewind") {
            const note = rewindDropNote(instId, step.id);
            logEvent(instId, "warn", "rewind_dropped", { step: step.id, reason });
            deliverNotice(state, note.text, note.summary);
          }
          return;
        }
        if (outcome.ok) {
          log("info", "reset_surface_applied", { instId, step: step.id, trigger, shadowed: outcome.shadowed, rounds: every?.count, threshold: everySeq });
          logEvent(instId, "info", "reset_surface", {
            step: step.id, trigger, shadowed: outcome.shadowed, handoffSeq: outcome.handoffSeq, noticeSeq: outcome.noticeSeq,
            // `rounds` / `threshold` 只在本次确实消耗了一个按轮阈值时才有意义 —— 包括
            // **静态门先赢、顺手把到期阈值记为已用**的情况（否则事后看日志会以为下一轮漏换）。
            // 它让 execution.log 能直接复盘「第 3、6 轮各换了一次」，不必再从别的事件反推。
            ...(everySeq > 0 ? { rounds: every?.count, threshold: everySeq } : {}),
          });
          // 阈值**换成了**才记账（同一阈值只换一次）；换失败不记 → 下一轮自然重试。
          // 任何来源的替换都记：同一次投递最多换一次，上下文已经干净，按轮门不该再为它换一次。
          if (everySeq > 0) markRoundResetApplied(instId, step.id, everySeq);
          send(text, summary);
          return;
        }
        log("warn", "reset_surface_skipped", { instId, step: step.id, trigger, reason: outcome.reason, detail: outcome.detail, rounds: every?.count });
        logEvent(instId, "warn", "reset_surface_skipped", { step: step.id, trigger, reason: outcome.reason ?? "unknown", detail: outcome.detail, ...(everySeq > 0 ? { rounds: every?.count, threshold: everySeq } : {}) });
        send(text, `${summary}（⚠️ ${resetSourceText(trigger, step, every)}，但本次上下文重置未生效：${resetFailureText(outcome)}）`);
      })
      .catch((e) => {
        releasePending();
        log("warn", "reset_surface_failed", { instId, step: step.id, trigger, error: e instanceof Error ? e.message : String(e) });
        if (stillLive()) send(text, `${summary}（⚠️ ${resetSourceText(trigger, step, every)}，但本次上下文重置未生效：宿主异常）`);
      });
    return text;
  }

  // ─── 报告归档 ──────────────────────────────────────────────────────────────

  function stepStatsOf(state: InstanceState, endTs: number): Array<{ step: string; ms: number; retries: number }> {
    return stepStats(state.history, state.fail_counts, endTs);
  }

  /**
   * 归档最终报告到 `<项目根>/.dsh/ralph-flow/reports/<instId>.md`。
   *
   * 返回**绝对路径**；写失败返回 `null`（**绝不吞掉失败**）：调用方
   * {@link destroyInstance} 依赖这个 `null` 决定「不销毁实例」——宁可留一个
   * doctor 能报出来、可人工抢救的可见残留，也不能静默丢掉全部轨迹。
   */
  function archiveReport(instId: string, state: InstanceState, wf: WorkflowDef, status: ArchiveStatus): string | null {
    try {
      // 报告与实例同属一个工作区（单根：实例目录在哪，报告就归档到哪）
      const target = reportsDir;
      fs.mkdirSync(target, { recursive: true });
      const end = new Date().toISOString();
      const endTs = new Date(end).getTime();
      const stats = stepStatsOf(state, endTs);
      const totalMs = Math.max(0, endTs - new Date(state.started_at).getTime());
      const totalFails = stats.reduce((a, s) => a + s.retries, 0);
      const artifactsRel = artifactsDisplayDirOf(instId);
      const lines = [
        `# ralphflow 报告 · ${wf.name}`,
        "",
        `- 实例：\`${instId}\``,
        `- 状态：**${status === "done" ? "完成" : "取消"}**`,
        `- 任务：${state.user_task}`,
        `- 开始：${state.started_at}`,
        `- 结束：${end}`,
        `- 总耗时：${formatDuration(totalMs)}`,
        `- 失败轮数：${totalFails}`,
        `- 产出目录：\`${artifactsRel}/\``,
        // §3.1：报告只新增**这一行**指路，其余内容逐字节不变（验收 2 用 diff 证明）。
        // 只在运行期日志确实存在时才写：日志压根没写出来时不指一个不存在的文件（诚实优先，
        // 也让「日志写失败」这件事在报告里表现为**少一行**而不是**假指路**）。
        ...(fs.existsSync(logFileOf(instId)) ? [`- 执行日志：\`${displayPath(projectDir, archivedLogOf(instId), externalState)}\``] : []),
        "",
        "## 步骤耗时与重试",
        "",
        ...(stats.length > 0
          ? stats.map((d) => `- \`${d.step}\`：耗时 ${formatDuration(d.ms)} · 返工 ${d.retries} 轮`)
          : ["- （无步骤记录）"]),
        "",
        "## 轨迹",
        "",
        ...state.history.map((h) => `- \`${h.ts}\` **${h.event}**${h.step ? ` [${h.step}]` : ""}${h.detail ? ` — ${h.detail}` : ""}`),
        "",
        "## 判定",
        "",
        ...(state.verdicts.length > 0
          ? state.verdicts.map((v) => `- [${v.status}] ${v.step_id}: ${v.reason}`)
          : ["- （无判定记录）"]),
      ];
      const file = path.join(target, `${instId}.md`);
      fs.writeFileSync(file, lines.join("\n"), "utf-8");
      return file;
    } catch (e) {
      log("warn", "report_write_failed", { instId, error: msg(e) });
      return null;
    }
  }

  /**
   * 销毁一个已终止的实例：归档报告 → 除名 → 删实例目录 → 删**空**产出目录。
   *
   * 顺序本身是正确性的一部分（不变量 2）：`unlink(state.json)` 必须**先于**递归删目录，
   * 否则部分删除失败（Windows EBUSY 等）会留下一个「列表里看不到、磁盘上还在」的幽灵；
   * 反过来先除名，实例在任何失败下都不会复活成幽灵。
   *
   * **路径必须在除名之前解析并固定**：实例目录与状态路径都从单根目录直接给出；
   * 先除名再解析路径会让删除落到错误的工作区，留下「报告有了、目录还在」。
   *
   * 返回 `{ reportPath, instanceDirRemoved }`；归档失败返回 `null` 且**不销毁**
   * （见不变量 3 与边界 2）。`state` 缺省从磁盘读；调用方（complete/cancel）传内存里的 state，
   * 这样报告里带着刚落账的最终事件，且不必为了渲染报告再落一次盘。
   * `instanceDirRemoved` 让调用方能**诚实播报**：只有真删掉了才说「实例目录已销毁」。
   */
  function destroyInstance(instId: string, status: ArchiveStatus, state?: InstanceState):
    { reportPath: string; instanceDirRemoved: boolean; instanceDir: string } | null {
    const s = state ?? readState(instId);
    // 工作流加载不出来时也要能出报告：用 state 里的名字兜底，绝不让坏 YAML 变成「永不销毁」。
    const wf: WorkflowDef = s ? (loadWorkflow(s.workflow_name).def ?? { name: s.workflow_name, steps: [], warnings: [] }) : { name: instId, steps: [], warnings: [] };

    // 1) 销毁前抢救：报告必须在销毁前写完。写不出来就中止销毁。
    const reportPath = s ? archiveReport(instId, s, wf, status) : null;
    if (!reportPath) {
      log("warn", "report_archive_failed", { instId, status });
      if (s) {
        // 保留一个**可见**残留：把「已结束」写回磁盘，doctor 才能按「已结束但未销毁」报出来。
        // （这一步写 state 是安全的：实例目录本就存在且不打算删。）
        s.active = false;
        writeState(s, instId);
        // 上一步的 writeState 会移除旧记录；这里补写**真实的**终态（报告没归档 → reportPath
        // 为 null）。否则留在盘上的最后一份 `paused` 会冒充“当前仍暂停”，与 active=false 矛盾。
        writeTerminalRecordFor(s, instId, status, null);
        notify(
          s,
          `⚠️ 实例 \`${instId}\` 的报告归档失败，已**保留**实例目录与 \`state.json\`，未销毁。\n\n` +
          `请检查报告目录 \`${reportsDirLabel}/\` 是否可写（例如被同名文件占位）。\n` +
          `报告不会自动补写；残留可用 \`/ralphflow-doctor\` 查看，确认无需保留后可手动删除该实例目录。`,
          `⚠️ 报告归档失败，实例 ${instId} 未销毁`,
        );
      }
      return null;
    }

    // 1a) 结构化终态记录：报告路径只有归档成功后才存在，所以 done / cancelled 的机器事实
    //     在这里落（暂停态已在 writeState 里同步过）。写入失败只告警（见 writeTerminalRecordFor）。
    if (s) writeTerminalRecordFor(s, instId, status, reportPath);

    // 1b) 执行日志随报告一起归档（§3.1）：先落 `destroy` 事件、再拷副本，归档的日志因此以
    //     `destroy` 收尾（副本必须在删目录之前拷）。**日志归档失败只告警、不阻塞销毁** ——
    //     与第 1 步「报告归档失败即中止销毁」是有意的不对称：报告是主事实，日志是辅助证据。
    logEvent(instId, "info", "destroy", { status });
    archiveExecutionLog(instId);

    // 2) 先把所有路径解析出来并固定：产出目录名存在 state.json 里，销毁后就查不到了。
    const artDir = artifactsDirOf(instId);
    const instDir = instanceDir(instId);
    const stPath = path.join(instDir, "state.json");
    // 3) 物理除名：即使第 4 步部分失败，实例也已从列表消失，不会变成幽灵。
    //    失败**不静默**（ENOENT 例外：文件本来就不在，不是异常）。
    try { fs.unlinkSync(stPath); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log("warn", "state_unlink_failed", { instId, path: stPath, error: msg(e) });
    }
    // 4) 递归删实例目录（失败告警：实例已经除名，但要留下可诊断痕迹，且播报不得谎称已销毁）。
    try {
      fs.rmSync(instDir, { recursive: true, force: true });
    } catch (e) {
      log("warn", "instance_dir_remove_failed", { instId, dir: instDir, error: msg(e) });
    }
    // 5) **本实例的**产出目录非递归删除：rmdir 拒绝非空目录，真实交付物永远活得比实例久。
    //    （注意用 artDir —— 第 2 步固定下来的那个；`artifactsDir` 是整个 artifacts/ 根目录。）
    try { fs.rmdirSync(artDir); } catch {}
    // 6) 复查：销毁必须是**事实**，而不只是"调用过删除"（播报要诚实，doctor 也要能报出残留）。
    const instanceDirRemoved = !fs.existsSync(instDir);
    if (!instanceDirRemoved) log("warn", "instance_dir_not_removed", { instId, dir: instDir });
    return { reportPath, instanceDirRemoved, instanceDir: instDir };
  }

  // ─── 对外动作 ──────────────────────────────────────────────────────────────

  function activeInstanceOfSession(sessionId: string): InstanceInfo | undefined {
    return listInstances().find((i) => i.state.active && i.state.owner_session === sessionId);
  }

  function start(workflowName: string, task: string, sessionId: string): ToolResult {
    if (!workflowName?.trim()) return { ok: false, text: "缺少工作流名。用法：`ralphflow_start(workflow, task)` 或 `/ralphflow-start <工作流> <任务>`。" };
    if (!task?.trim()) return { ok: false, text: "缺少任务描述。示例：`/ralphflow-start loop 修复登录模块的空指针`。" };
    const mine = activeInstanceOfSession(sessionId);
    if (mine) {
      return { ok: false, text: `当前会话已有活跃实例 \`${mine.id}\`。用 \`/ralphflow-continue\` 继续，或 \`/ralphflow-cancel\` 取消。` };
    }
    ensureLayout();
    const { def: wf, problems, warnings } = loadWorkflow(workflowName.trim());
    if (!wf) return { ok: false, text: `工作流 \`${workflowName}\` 无法启动：\n${problems.map((p) => `- ${p}`).join("\n")}` };
    const first = wf.steps[0]!;
    const instId = newInstId(wf.name);
    const now = new Date().toISOString();
    // 产出目录名在启动时**固定并落盘**：它不是派生量（子工作流将来会改写 user_task，
    // 名字事后无法重算），且必须与实例目录隔离（实例销毁后产出仍在）。
    const artifactsDirName = makeArtifactsDirName(task.trim(), instId);
    const state: InstanceState = {
      active: true, workflow_name: wf.name, current_step: first.id, user_task: task.trim(),
      fail_counts: {}, fail_count: 0, incomplete_counts: {}, round_reset_marks: {},
      paused: false, do_submitted: false, owner_session: sessionId,
      delegations: [], verdicts: [], history: [], started_at: now, updated_at: now,
      artifacts_dir_name: artifactsDirName,
    };
    stampOwner(state);
    pushHistory(state, "start", `workflow=${wf.name}`, first.id);
    writeState(state, instId);
    startDriving(instId);
    // 执行日志：启动 + 首步 step_start（首步也给 step_start，机器才能只靠该事件枚举步骤）
    logEvent(instId, "info", "start", { workflow: wf.name, step: first.id });
    logEvent(instId, "info", "step_start", { step: first.id, index: 1 });
    // §1.7 产出目录：实例启动时建好，完成后**保留**（不随实例结束删除）。
    // 用刚算出的名字直接建，避免依赖已落盘的状态。
    try { fs.mkdirSync(path.join(artifactsDir, artifactsDirName), { recursive: true }); } catch {}
    log("info", "instance_start", { instId, workflow: wf.name, workspace: projectDir });
    const warnText = warnings.length > 0 ? `\n\n⚠️ 工作流定义告警：\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
    // reset 门（步骤级 `reset: true` / 工作流级 `auto_reset: true`）在首步的**初次进入**无法
    // 生效，且必须如实说清为什么：首步 DO 是 `ralphflow_start` 工具的返回值，替换会落在工具调用
    // 内部 → 携带该 tool-call 的 assistant/message 被遮蔽、其 tool/result 之后 append 到新面尾部
    // → 孤儿 tool/result → 静默损坏会话（docs/v2/reset-feasibility.md §1.2，违反不报错）。
    // 所以初次进入**不做**替换；这里既不静默跳过，也不硬来。
    //
    // ⚠️ 但**重试会正常重置**：返工是引擎在验证回调里投递的（空闲窗口），走 deliverStepDo 的
    // 同一条接线。这个区分很重要 —— 内置 loop 只有一步、永远是首步，它标 reset 的**目的**正是
    // 重试卫生（opencode 同款注释：「单步轻量循环：失败重试频繁」）。说成「首步永远不行」会让
    // loop 白白用不了 reset，也会误导作者。
    //
    // 措辞按**来源**分述（任务书硬要求）：`auto_reset: true` / 调用点 `reset: true` 时作者
    // **没有**在这一步上标 `reset: true`，说「本步标了 `reset: true`」就是说错话。三支共用
    // 同一段结构性解释。
    const firstResetCause = resetCauseOf(wf, first).trigger;
    const firstResetStructure = "**工作流首步的初次进入无法做上下文重置**：首步的 DO 是启动工具的返回值，在工具调用内部替换会留下孤儿 tool/result（静默损坏会话）。**重试时会正常重置**（返工走空闲窗口）。";
    const firstStepResetNote = firstResetCause === "step"
      ? `⚠️ 本步标了 \`reset: true\`，但${firstResetStructure}`
      : firstResetCause === "auto"
        ? `⚠️ 本工作流标了 \`auto_reset: true\`（等价于每一步都标 reset）——但这**不是**你在这步上标了 \`reset: true\`；且${firstResetStructure}`
        : firstResetCause === "call"
          ? `⚠️ 首步来自调用点 \`${first.reset_from_call ?? "?"}\` 上标的 \`reset: true\`（进入子工作流 = 首个展开后子步骤的重置）——但这**不是**你在这步上标了 \`reset: true\`；且${firstResetStructure}`
          : "";
    if (firstResetCause) {
      // 级别用 info：这是**设计如此的结构事实**，不是问题，用户已在启动回执里看到说明。
      // 用 warn 会让**每次 loop 运行**（最常用的内置工作流）都记一条假告警 ——
      // execution-log-test 的「除日志写失败外无新增告警」会红。记下来仍有用：事后排查
      // 「我的 reset 为什么没生效」时它是唯一线索。
      log("info", "reset_skipped_first_step", { instId, step: first.id, trigger: firstResetCause });
      logEvent(instId, "info", "reset_skipped_first_step", { step: first.id, reason: "do_is_tool_return", trigger: firstResetCause });
    }
    const text = [
      `🚀 已启动工作流 **${wf.name}**（实例 \`${instId}\`，共 ${wf.steps.length} 步）。${warnText}`,
      "",
      // 诚实标注：首步没有检查依据时**不得预告一次不会发生的独立验证**（与 doPrompt / advance 播报同一口径）。
      // 有 check 的分支与改造前**逐字相同**（回归基线）。
      first.check_command ? programInstructions(wf, first) : stepHasVerification(first)
        ? (voterCountOf(first) > 0
          ? `接下来：模型执行本步 → 交卷 → **${voterCountOf(first)} 个独立验证者**（独立会话，看不到本对话）并行取证判定，**全过才放行** → 通过则推进，不通过自动返工。`
          : "接下来：模型执行本步 → 交卷 → **独立验证者**（独立会话，看不到本对话）取证判定 → 通过则推进，不通过自动返工。")
        : isGate(wf, first)
          ? "接下来：模型执行本步 → 交卷 → 本步**不配置对抗性检查**，会**跳过对抗性验证**（纯人工审查），停在审查门等你 `/ralphflow-continue` 放行。"
          : "接下来：模型执行本步 → 交卷 → 本步**不配置对抗性检查**，会**跳过对抗性验证**，直接进入下一步。",
      // reset 说明插在**无条件存在**的那个空行之前：不写 reset 时数组元素与基线逐字相同
      // （那个 `""` 是回归基线的一部分，绝不能因为条件插入而被吞掉——实测踩过）。
      ...(firstStepResetNote ? [firstStepResetNote] : []),
      "",
      "请现在开始执行上面的任务。",
    ].join("\n");
    return { ok: true, text: `${text}\n\n---\n\n${doPrompt(instId, wf, state, first)}` };
  }

  /**
   * 主会话交卷（三时刻①）。
   *
   * 交卷 = 模型**调用 `ralphflow_submit` 工具**（dsh 原生的完成方式：工具调用是事实，
   * 不是对模型自由文本做正则猜测）。宿主自己的结构化输出就是这么做的
   * （dsh-subagent-in-process-driver 注册 structured_output 工具，模型调用即完成，
   * 工具结果带 concludesTurn 由机器结束回合）。
   *
   * 返回 ToolResult：把「已受理 / 不能重复交卷 / 没有活跃实例」直接回给模型，
   * 而不是像文本标记那样静默失败。
   */
  /** 进度记录的 detail 形状；`lastCheckpointOf` 按同一形状读回条数（两个函数放在一起，改一处就够）。 */
  function checkpointDetail(items: string[]): string {
    return `未完成 ${items.length} 项：${items.join("；")}`;
  }

  /**
   * 本步最近的「报进度」（`submit_incomplete`）：本轮仍是 DO 阶段、且最后一条记录之后
   * 没有重新进入本步（step_start / 返工 / 恢复 / 已交卷）。只用来换催促的口径，不参与判定。
   *
   * 同时带回**条目原文**：上下文被压缩后，光说「还有 3 项」等于没说 —— 催促消息必须
   * 能独立恢复出"到底还剩什么"。
   */
  function lastCheckpointOf(state: InstanceState, stepId: string): { count: number; items: string[] } | null {
    const boundaries = new Set(["step_start", "rework_rewind", "resume", "do_submitted"]);
    let from = -1;
    let entry = -1;
    for (let i = 0; i < state.history.length; i++) {
      const h = state.history[i]!;
      if (h.step !== stepId) continue;
      if (boundaries.has(h.event)) from = i;
      if (h.event === "submit_incomplete") entry = i;
    }
    if (entry <= from) return null;
    const detail = state.history[entry]?.detail ?? "";
    const count = Number(/^未完成 (\d+) 项/.exec(detail)?.[1] ?? 0);
    if (count <= 0) return null;
    const raw = detail.replace(/^未完成 \d+ 项：/, "");
    const items = raw ? raw.split("；").map((item) => item.trim()).filter(Boolean) : [];
    return { count, items };
  }

  function onSubmit(sessionId: string, summary?: string, unfinished?: string[]): ToolResult {
    const info = activeInstanceOfSession(sessionId);
    if (!info) {
      const others = listInstances().filter((i) => i.state.active);
      return {
        ok: false,
        text: others.length === 0
          ? "当前会话没有活跃的 ralphflow 实例，这次交卷未被受理。用 `/ralphflow-start <工作流> <任务>` 启动一个。"
          : `当前会话没有活跃实例，但项目里还有其它活跃实例：\n${others.map((i) => `- \`${i.id}\` — ${i.state.workflow_name} · ${i.state.current_step}`).join("\n")}\n\n交卷只对**本会话**的实例生效；要接管请用 \`/ralphflow-continue <实例ID>\`。`,
      };
    }
    const { id: instId, state } = info;
    if (state.paused) {
      return { ok: false, text: `实例 \`${instId}\` 处于暂停状态（${pauseLabel(state.pause_reason)}），交卷未被受理。先按提示处理，再用 \`/ralphflow-continue\` 恢复。` };
    }
    const { def: wf } = loadWorkflow(state.workflow_name);
    if (!wf) {
      log("warn", "workflow_missing_at_submit", { instId });
      return { ok: false, text: `工作流 \`${state.workflow_name}\` 已无法加载，交卷未被受理。用 \`/ralphflow-doctor\` 诊断。` };
    }
    const step = stepOf(wf, state.current_step);
    if (!step) return { ok: false, text: `实例状态损坏：当前步骤 \`${state.current_step}\` 不在工作流里。用 \`/ralphflow-cancel\` 结束。` };

    // 这条判断回答的是「模型交的是**上一份任务书**的卷」：回退已经把 `current_step` 拨到
    // 目标步，而旧回合还在按旧任务书干活。它在这段 DO 投递窗口里交的卷收下就会把旧步的
    // 成果记成目标步的交卷（真机缺陷：回退 c→a 后旧回合的 submit 直接推进到 b）。
    // 因此拒收本次交卷：不设 do_submitted、不推进、不烧验证；新 DO 到达后按新任务书重做。
    // 手动重置不在此列（`current_step` 没变，旧交卷仍算数，见 `pendingRewindDelivery`）。
    if (pendingRewindDelivery.has(instId)) {
      return {
        ok: false,
        text: `步骤 \`${step.id}\` 的 DO 正在投递（回退进行中），本次交卷未受理；**不要重试**，等本步 DO 到达后按新任务书重做。`,
      };
    }

    // 未完成项非空 = 本轮进度记录，**不是**完成声明：不设 do_submitted、不委派验证者、不占返工预算。
    // 这一条是「没做完就先交卷」的机械闸门：模型自己知道还剩什么，把它的自述变成引擎可执行的判断。
    const remaining = normalizeUnfinished(unfinished);
    if (remaining.length > 0 && state.do_submitted && (state.program || step.check_command) && isGate(wf, step)) {
      reopenGate(state, instId, step, "审查门上报告未完成");
      stampOwner(state);
      startDriving(instId);
    }
    if (!state.do_submitted && remaining.length > 0) {
      // 唯一计数来源：模型自报未完成（CHECK 判定失败走 fail_counts，两条线互不干扰）。
      const rounds = bumpIncompleteCount(state, step.id);
      pushHistory(state, "submit_incomplete", checkpointDetail(remaining), step.id);
      writeState(state, instId);
      logEvent(instId, "info", "submit_incomplete", { step: step.id, count: remaining.length, rounds });
      // 进度记录也是一次动作（见 noteAction 的注释）：宿主把 ralphflow_submit 排除在
      // 「在干活」之外，引擎在这里补记自己受理过的那一次。
      try { ports.noteAction?.(sessionId, Date.now()); } catch {}
      // 攒够阈值时**只说事实**：真正换上下文发生在下一次 DO 投递（deliverStepDo），这里不投递、
      // 不重置（结构机制只有一处）。说出来的目的是让模型理解下一轮为什么拿到的是交接稿。
      // 阈值是引擎固定的默认行为：每次满 3 次都说「引擎默认每 3 次」，没有作者配置可冒充。
      const atThreshold = rounds % ROUND_RESET_THRESHOLD === 0;
      return {
        ok: true,
        text: `已记下这轮进度：本步还有 ${remaining.length} 项没完成。\n\n${remaining.map((item) => `- ${item}`).join("\n")}\n\n继续做这些；做完后再交卷。\n需要我决定的事：调用 \`ask_user_question\`。`
          + (atThreshold
            ? `\n\n本步已第 ${rounds} 次报「没做完」（引擎默认每 ${ROUND_RESET_THRESHOLD} 次自报未完成换一次上下文）：下一次投递本步任务书前会先换一次干净上下文，未完成清单会随任务书一起交回给你。`
            : ""),
      };
    }

    const resubmitted = state.do_submitted;
    const text = (summary ?? noteTextFor(sessionId) ?? "").slice(-4000).trim();
    if (state.do_submitted) {
      // 本步已交卷。区分「门上改稿重交」与「重复交卷」：
      //   a) 停在审查门（判定已落）→ 用户说「改一下」，改完重交：打回重验（design §5/§6）。
      //   b) 门开着但验证还在飞 → 抢先重交：同样打回（reopenGate 会中止在飞委派）。
      //   c) 判定已落地且非门 → 是不必要的重复调用，明确告知模型（不再静默丢弃）。
      // 改稿会重新执行本轮全部验证。重载资产新增的检查不能阻止改稿。
      const canRevise = isGate(wf, step) && (state.program || step.check_command
        || state.delegations.length > 0 || checksPassed(state, step));
      if (!canRevise) {
        return {
          ok: false,
          text: state.delegations.length > 0
            ? `步骤 \`${step.id}\` 已交卷，独立验证者正在取证判定 —— **不要重复交卷**，等验证结果即可。`
            : `步骤 \`${step.id}\` 已经交卷并在处理中，**不需要重复交卷**。用 \`/ralphflow-status\` 查看状态。`,
        };
      }
      // 同一份内容重复交卷 → 不重复烧验证（防止模型一次做完连调两次工具）
      if (text && text === (state.last_submit_summary ?? "")) {
        log("info", "gate_resubmit_identical", { instId });
        // 无对抗性检查的步骤本来就没有验证：「未重复验证」会读成"验证发生过" → 分文本书写
        return {
          ok: false,
          text: stepHasVerification(step)
            ? "交卷内容与上一次完全相同，未重复验证。若你确实改动了产出，请简述改动后再交卷。"
            : "交卷内容与上一次完全相同，未重复受理。若你确实改动了产出，请简述改动后再交卷。",
        };
      }
      reopenGate(state, instId, step, "审查门上重新交卷（改稿）");
    }
    state.do_submitted = true;
    state.last_submit_summary = text;
    pushHistory(state, "do_submitted", undefined, step.id);
    logEvent(instId, "info", "do_submitted", { step: step.id });
    const receipt = resubmitted ? "已受理重新交卷" : "交卷已受理";
    if (step.check_command) {
      return { ok: true, verification: launchProgram(instId, state, wf, step), text: `🔍 ${receipt}，已发起程序验证，本轮结束。` };
    }
    if (!stepHasVerification(step)) {
      const atGate = skipVerification(instId, state, wf, step);
      return {
        ok: true,
        text: `⏭ ${receipt}：步骤 \`${step.id}\` 未配置 \`check\`/\`check_voting\`，已跳过对抗性验证${atGate
          ? "（纯人工审查），" + (resubmitted ? "仍" : "") + "停在审查门等你放行。" : "，直接进入下一步。"}`,
      };
    }
    writeState(state, instId);
    return { ok: true, verification: launchVerification(instId, state, wf, step), text: `🔍 ${receipt}，已发起独立验证，本轮结束。` };
  }

  // ─── 交卷上下文捕获（**只**服务审查门重交去重；不落盘、不触发任何状态迁移）──────
  /**
   * 记下会话最近一条助手文本，作为 `ralphflow_submit` 未带 summary 时的兜底文本。
   *
   * **唯一用途**：审查门「同一份内容重复交卷 → 不重复烧验证」的去重判据
   * （见 onSubmit 里的 `state.last_submit_summary` 比较）。
   *
   * **T1 硬规则**：这段文本**绝不进入验证者视野**。`VerifyRequest` 里没有
   * `submitSummary` 字段，验证者 prompt 也不注入任何执行者自述（opencode 与
   * claude 版同样从不传入，并明令「不要依赖任何外部提供的实现总结」）。
   * 将来若想给它找新用途，先确认不违反 T1。
   *
   * 这是**纯上下文捕获**，不承担「检测交卷」的职责（那由 `ralphflow_submit` 工具承担）。
   * 只在内存里保留每个会话最后一条，避免无界增长。
   */
  const lastText = new Map<string, string>();
  function noteAssistantText(sessionId: string, text: string): void {
    if (!text) return;
    lastText.set(sessionId, text);
  }
  function noteTextFor(sessionId: string): string | undefined {
    return lastText.get(sessionId);
  }

  // ─── 回合收尾检查（原生 agent/turn-stopping 驱动）──────────────────────────
  //
  // 它问的是「还有没有剩余事项」，不是「你怎么还没交卷」：
  //   没有剩余 → 交卷；还有剩余 → 接着做；在等用户 → 直说。
  // 目标驱动（goal-round-driver）判定「做完没做完」的方式也是模型自报，没有独立评估器；
  // 我们不需要接它 —— 交卷之后由独立验证者判定，比自报更强。

  function reminderStateOf(
    state: InstanceState,
    stepId: string,
    lastActionAt: number | undefined,
  ): { stalls: number; worked: boolean } {
    // **次数按「本次进入该步」起算**：`step_start` 就是那条边界（回退也会记一条）。
    // 若统计整段 history，回退到一个已经连续空过两次的步骤会**立刻** `no_submit` 暂停 ——
    // 用户刚换了方向，工作流却一步没跑就停下。同理，返工（`rework_rewind` 换步、
    // `do_submitted` 开启本步新一轮）与 `/ralphflow-continue` 恢复（`resume` 后重投 DO）
    // 也都是新一轮的边界；只有**同一轮里**的提醒才累积。
    const boundaries = new Set(["step_start", "rework_rewind", "do_submitted", "resume"]);
    let from = -1;
    for (let i = 0; i < state.history.length; i++) {
      const h = state.history[i]!;
      if (h.step === stepId && boundaries.has(h.event)) from = i;
    }
    // 连续空回合（从 history 派生，不新增落盘字段）：`submit_reminder` 加一，
    // 一条有动作的 `submit_activity` 清零。只关心「最近连续几次没干活」，
    // 不关心历史总次数 —— 总次数会把干活的轮也算进去，反而让单次停顿被误暂停。
    let stalls = 0;
    let last = -1;
    for (let i = from + 1; i < state.history.length; i++) {
      const h = state.history[i]!;
      if (h.step !== stepId) continue;
      if (h.event === "submit_activity") { stalls = 0; last = i; }
      else if (h.event === "submit_reminder") { stalls++; last = i; }
    }
    const anchor = last >= 0 ? state.history[last]!.ts : from >= 0 ? state.history[from]!.ts : undefined;
    const anchorMs = anchor ? Date.parse(anchor) : Number.NaN;
    const worked = lastActionAt !== undefined && Number.isFinite(anchorMs) && lastActionAt > anchorMs;
    return { stalls, worked };
  }

  /** 把 history 里的 rewind detail（`from → step：reason`）还原成 doPrompt 需要的形状。 */
  function rewindOf(detail: string): { from: string; reason: string } {
    const cut = detail.indexOf("：");
    const head = cut >= 0 ? detail.slice(0, cut) : detail;
    const reason = cut >= 0 ? detail.slice(cut + 1).trim() : "";
    const arrow = head.indexOf(" → ");
    return { from: arrow >= 0 ? head.slice(0, arrow).trim() : head.trim(), reason };
  }

  /**
   * 无 `check` / `check_voting` 时，提醒与 continue 要如实写明的「跳过验证」说明。
   * DO 本身不写（`rewind` 契约：DO 只讲任务）；但「模型每一轮都会重新读到的通道」
   * 必须说清，否则它会误以为交卷后会启动验证者。
   */
  function verificationNoteOf(wf: WorkflowDef, step: StepDef): string {
    if (step.check_command || stepHasVerification(step)) return "";
    return `\n\n## 验证方式\n本步不配置对抗性检查：${isGate(wf, step) ? "交卷后停在审查门等用户放行（跳过对抗性验证）。" : "交卷后跳过对抗性验证。"}`;
  }

  /**
   * 回合收尾检查：**每一轮都投递同一份 doPrompt**。
   *
   * 旧实现给提醒单独写了一份「回顾 + 催办」的短卡，省 token；实测同一模型在完整 DO 下
   * 做 93/140 次工具调用，在短卡下只做 3 次 —— 轮长由入口决定，不是任务决定的。
   * 现在 start（工具结果）、continue（重投）、提醒（turn-stopping）都走 doPrompt：
   * 任务、验收依据、产出目录、交付物、交卷方式逐字相同，只有「本轮清单」和开头一行状态不同。
   */
  function remindToSubmit(sessionId: string): { remind: boolean; message?: string; summary?: string; delivered?: boolean } {
    const info = activeInstanceOfSession(sessionId);
    if (!info) return { remind: false };
    const { id: instId, state } = info;
    // 本步的 DO 还没送达（`reset: true` 的步骤要等空闲窗口做完替换才投递）：此刻提醒是**错的**
    // —— 模型还不知道这一步存在。不拦的话，两轮提醒后会把实例暂停（pause_reason=no_submit），
    // 而 DO 随后落在一个已暂停的实例上（第二轮验证者 2/4 实测）。
    if (pendingDoDelivery.has(instId)) return { remind: false };
    if (state.paused || state.do_submitted || state.delegations.length > 0) return { remind: false };
    const { def: wf } = loadWorkflow(state.workflow_name);
    const step = wf ? stepOf(wf, state.current_step) : undefined;
    if (!wf || !step) return { remind: false };

    const { stalls, worked } = reminderStateOf(state, step.id, ports.lastActionAt?.(sessionId));

    // 连续空回合到上限才暂停：模型中途干过活，连续计数就被打破，
    // 不该因为「历史上有过两次空回合」在它回来干活的这一轮把它停掉。
    const stalledOut = !worked && stalls >= SUBMIT_REMINDER_STALL_LIMIT;
    if (stalledOut) {
      // 不是交卷次数上限，也不是「提醒总次数到顶」：只是连续几个回合一个工具都没调用。
      const emptyRounds = stalls + 1;
      const why = `连续 ${emptyRounds} 个回合没有调用任何工具`;
      state.paused = true;
      state.pause_reason = "no_submit";
      pushHistory(state, "reminder_exhausted", why, step.id);
      logPause(instId, state, "no_submit", { emptyRounds });
      writeState(state, instId);
      log("warn", "submit_reminder_exhausted", { instId, step: step.id, emptyRounds });
      return {
        remind: false,
        summary: `⏸ 步骤 ${step.id} 已暂停：${why}`,
        message: `⏸ 步骤 \`${step.id}\` 已暂停等你处理。\n\n${why}。\n\n- \`/ralphflow-continue\` 会清零连续计数，然后重新投递本步任务书。\n- \`ralphflow_submit\` 没有次数上限；这里暂停只因为连续没有动作。\n- 它其实做完了：continue 后让它交卷（\`unfinished\` 留空）。\n- 它在等你：先回复它要的信息，再 continue。\n- 它卡住了：\`/ralphflow-cancel\` 结束。`,
      };
    }

    // 上次提醒之后有工具调用 = 模型在干活：不累计空回合，只记一条「有动作」的提醒。
    pushHistory(state, worked ? "submit_activity" : "submit_reminder", worked ? "有动作" : `第 ${stalls + 1}/${SUBMIT_REMINDER_STALL_LIMIT} 次连续无工具回合`, step.id);
    writeState(state, instId);
    const head = worked
      ? `[ralphflow] 提醒：本轮继续，本步（\`${step.id}\`）还没结束。`
      : `[ralphflow] 提醒（第 ${stalls + 1}/${SUBMIT_REMINDER_STALL_LIMIT} 次连续无工具回合）：本步（\`${step.id}\`）还没结束，上一轮没有调用任何工具。需要用户决定就调用 \`ask_user_question\`；否则继续做本轮清单。`;
    // 每一轮都拿同一份任务书：start 的工具结果、continue 的重投、这里的提醒都走 doPrompt。
    // 旧 stepRecap 是「催办 + 回顾」；实测同一模型在完整 DO 下做 93/140 次工具调用，
    // 在回顾下只做 3 次 —— 轮长由入口决定，不是任务决定的。统一成完整 DO 才能让每轮同形。
    const failed = state.verdicts.filter((verdict) => verdict.step_id === step.id && verdict.status === "failed");
    const rework = failed.length > 0
      ? failed.map((verdict) => `- ${verdict.reason.trim() || "（未给出原因）"}`).join("\n")
      : undefined;
    const rewindEvent = [...state.history].reverse().find((h) => h.event === "rewind" && h.step === step.id);
    // 无 check / check_voting 的步骤：提醒要如实写明跳过验证。
    // DO 本身不写（`rewind` 契约要求 DO 只讲任务）；提醒是模型每轮重新读到的通道，
    // 不能让它误以为交卷后会启动验证者。
    const verificationNote = verificationNoteOf(wf, step);
    const summary = worked
      ? `▶️ 步骤 ${step.id} 还没结束：本轮任务书`
      : `▶️ 步骤 ${step.id} 还没结束：本轮任务书（连续 ${stalls + 1} 个回合没有工具调用）`;
    // 提醒就是「下一轮 DO 投递」——**必须**走 deliverStepDo 这同一根接线（`opts.round` 让载体
    // 仍是 followup 的新回合），否则按轮门攒够阈值时这里就成了绕过重置判定的第二条路。
    // 回退原因只作为 DO 正文的一段（`rewindNote`），**不改变触发来源**：提醒不是回退动作，
    // 不能因为「这一步曾经被回退过」就每次提醒都强制重置。
    const message = deliverStepDo(state, instId, wf, step, summary, rework, {
      round: true,
      sameVisit: true,
      ...(rewindEvent ? { rewindNote: rewindOf(rewindEvent.detail ?? "") } : {}),
      composeDo: (doText) => `${head}\n\n${doText}${verificationNote}`,
    });
    return { remind: true, summary, message, delivered: true };
  }

  /**
   * 用户点停止按钮（宿主把当前回合 cancel 成 `turn/end { kind:"aborted", reason:{kind:"user"} }`）：
   * 把实例转成 `paused(user_stop)`。
   *
   * 只在 **DO 阶段**生效：已交卷 = 验证在飞 / 停在审查门，停止回合不该打断验证。
   * 暂停是**意图**，先落盘、再由调用方释放所有权（心跳/锁），顺序不能反 —— 先放所有权
   * 会让别的 host 把"在飞 + 无主"误判成中断。
   */
  function pauseForUserStop(sessionId: string): ToolResult {
    const info = activeInstanceOfSession(sessionId);
    if (!info) return { ok: false, text: "当前会话没有活跃的 Flow 实例，不需要暂停。" };
    const { id: instId, state } = info;
    if (state.paused) return { ok: false, text: `实例 \`${instId}\` 已经暂停。` };
    if (state.do_submitted) {
      return { ok: false, text: `步骤 \`${state.current_step}\` 已交卷；停止回合不会打断验证或审查门。` };
    }
    state.paused = true;
    state.pause_reason = "user_stop";
    pushHistory(state, "pause", `step=${state.current_step}`, state.current_step);
    logPause(instId, state, "user_stop", { step: state.current_step });
    writeState(state, instId);
    notify(
      state,
      `⏸ 已暂停：你停止了运行。用 \`/ralphflow-continue\` 继续步骤 \`${state.current_step}\`，或 \`/ralphflow-cancel\` 结束。`,
      "⏸ 已暂停：你停止了运行",
    );
    return { ok: true, text: `实例 \`${instId}\` 已暂停（你停止了运行）。` };
  }

  /**
   * 三时刻③：推进的唯一人工入口（fail-closed）。
   *
   * **接管规则（只在无属主时自动接管）**：
   *   · 本会话已有活跃实例 → 直接用它（不涉及接管）；
   *   · 显式给了实例 ID → 用户点了名，接管它（**即使它有属主** —— 「有属主就显式指定」里的
   *     「显式指定」正是这条路；显式意图优先于自动判据）；
   *   · 没给 ID → 只认**无属主**（`owner_session` 为空）的实例：恰好一个就自动接管；
   *     有属主（或不止一个无属主、无法判定）→ **列候选并要求 `/ralphflow-continue <实例ID>`**，
   *     绝不把别人的实例悄悄据为己有。
   */
  function continueInstance(sessionId: string, instanceRef?: string): ToolResult {
    const adopt = (target: InstanceInfo, via: "explicit" | "ownerless") => {
      target.state.owner_session = sessionId;
      pushHistory(target.state, "adopted", `by ${sessionId}${via === "explicit" ? " (explicit)" : ""}`);
      logEvent(target.id, "info", "adopted", { by: sessionId, via });
      writeState(target.state, target.id);
    };
    let info = activeInstanceOfSession(sessionId);
    if (!info && instanceRef) {
      const target = listInstances().find((i) => i.state.active && (i.id === instanceRef || i.id.startsWith(instanceRef)));
      if (!target) return { ok: false, text: `找不到活跃实例 \`${instanceRef}\`（用 \`/ralphflow-list\` 查看）。` };
      adopt(target, "explicit");
      info = target;
    }
    if (!info) {
      // 本会话无活跃实例：**只自动接管无属主的那个**；有属主的一律列出来，要求显式指定。
      const others = listInstances().filter((i) => i.state.active);
      const ownerless = others.filter((i) => !i.state.owner_session);
      if (ownerless.length === 1) {
        adopt(ownerless[0]!, "ownerless");
        info = ownerless[0]!;
      } else {
        if (others.length === 0) {
          return { ok: false, text: "当前会话没有活跃实例，也没有其它活跃实例可接管。用 `/ralphflow-start <工作流> <任务>` 启动一个。" };
        }
        const why = ownerless.length > 1
          ? `有 ${ownerless.length} 个无属主实例，无法判定该接管哪一个`
          : "它们都有属主（有属主的实例不会被自动接管）";
        return {
          ok: false,
          text: `当前会话没有活跃实例，${why} —— 请显式指定：\n${others.map((i) => `- \`${i.id}\` — ${i.state.workflow_name} · ${i.state.current_step} · ${i.state.owner_session ? `有属主（会话 \`${shortSessionId(i.state.owner_session)}\`）` : "无属主"}`).join("\n")}\n\n用 \`/ralphflow-continue <实例ID>\` 指定要接管/推进的实例。`,
        };
      }
    }
    const { id: instId, state } = info;
    const { def: wf, problems } = loadWorkflow(state.workflow_name);
    if (!wf) return { ok: false, text: `工作流 \`${state.workflow_name}\` 已无法加载：\n${problems.map((p) => `- ${p}`).join("\n")}` };
    const step = stepOf(wf, state.current_step);
    if (!step) return { ok: false, text: `实例状态损坏：当前步骤 \`${state.current_step}\` 不在工作流里。用 \`/ralphflow-cancel\` 结束。` };

    // 属主已失联、但复查还没落盘：用户显式 continue 就是最快的恢复入口，按中断处理。
    if (!state.paused && needsOwner(state) && !ownerAlive(state)) {
      state.paused = true;
      state.pause_reason = "host_restarted";
      if (state.program?.status === "running") state.program.status = "infra";
      state.delegations = [];
      pushHistory(state, "interrupted", "owner_heartbeat_stale", state.current_step);
      writeState(state, instId);
    }

    // ① 暂停中 → 解除暂停
    if (state.paused) {
      const reason = state.pause_reason;
      // 投票步的 `check_infra` 恢复：**已通过的票保留**，只重跑未出终态的票
      // （照抄 opencode §5.3「continue 把 infra_failed 重置为 pending，passed 不动」）。
      // 其它情形（max_failures / no_submit / 非投票步）保持原语义：清空判定重新验证。
      // `host_restarted` 与 `check_infra` 同形：已通过的票是盘上的事实，保留；只重跑没出终态的票。
      const resumeRound = state.do_submitted && (reason === "check_infra" || reason === "host_restarted");
      if (!resumeRound || state.program?.status !== "passed") delete state.program;
      const resumeVoting = resumeRound && voterCountOf(step) > 0;
      const keptVerdicts = resumeVoting
        ? state.verdicts.filter((v) => verdictBelongsToStep(v, step.id) && v.status === "passed")
        : [];
      state.paused = false;
      state.pause_reason = undefined;
      state.verdicts = keptVerdicts;
      state.delegations = [];
      // 恢复 = 本运行时重新成为属主：心跳立刻刷新，别让别的 host 的复查把刚恢复的实例再判死。
      stampOwner(state);
      startDriving(instId);
      // 重置当前步失败计数：这是投递给模型的机制说明（tools.ts / SHARED_MECHANISM）明确承诺的
      // 「重置失败计数并重试」。不清零的话，max_failures 恢复后只要再失败一次就立刻二次暂停，
      // 用户永远拿不到「修好→重试」的机会。
      clearFailCount(state, state.current_step);
      pushHistory(state, "resume", `from=${reason}`);
      logEvent(instId, "info", "resume", { step: state.current_step, from: reason });
      if (state.do_submitted && step.check_command && !state.program) {
        return { ok: true, verification: launchProgram(instId, state, wf, step), text: `▶️ 步骤 ${step.id} 已恢复，已发起程序验证。` };
      }
      writeState(state, instId);
      if (state.do_submitted) {
        // 无对抗性检查的步骤从不委派验证者（否则会为一步「作者已声明免验证」的步骤凭空造出判定）
        if (!stepHasVerification(step)) {
          const atGate = skipVerification(instId, state, wf, step);
          return {
            ok: true,
            text: atGate
              ? `▶️ 已解除暂停（原因：${pauseLabel(reason)}）。步骤 \`${step.id}\` 未配置 \`check\`/\`check_voting\`，已跳过对抗性验证，停在审查门等你放行。`
              : `▶️ 已解除暂停（原因：${pauseLabel(reason)}）。步骤 \`${step.id}\` 未配置 \`check\`/\`check_voting\`，已跳过对抗性验证，直接进入下一步。`,
          };
        }
        if (resumeVoting) {
          const { pending, verification } = resumeVotingRound(instId, state, wf, step);
          if (!pending) return { ok: true, text: `▶️ 步骤 ${step.id} 的判定已全部通过，已恢复。` };
          return { ok: true, verification, text: `▶️ 已解除暂停（原因：${pauseLabel(reason)}）：保留已通过的 ${keptVerdicts.length} 票，已对其余 ${pending} 票发起重新验证（基础设施故障不计失败）。` };
        }
        return { ok: true, verification: launchVerification(instId, state, wf, step), text: `▶️ 已解除暂停（原因：${pauseLabel(reason)}），已重新委派独立验证者检查步骤 \`${step.id}\`。` };
      }
      // 与推进/返工/提醒**同一根接线**：续跑重投也是「本步的又一轮」（`sameVisit`：静态重置门
      // 不重复触发，按轮门攒够阈值时照常先换上下文再投任务书）。
      deliverStepDo(state, instId, wf, step, `▶️ 步骤 ${step.id} 继续执行`, undefined, {
        sameVisit: true,
        composeDo: (doText) => doText + verificationNoteOf(wf, step),
      });
      return { ok: true, text: `▶️ 已解除暂停（原因：${pauseLabel(reason)}），已让模型继续步骤 \`${step.id}\`。` };
    }

    // ② 有在飞委派 → 不重复推进（防重复委派）
    if (state.delegations.length > 0) {
      if (ownerAlive(state)) {
        return { ok: false, text: `🔍 步骤 \`${step.id}\` 的独立验证者仍在取证判定中，现在不需要你操作——它跑完会自动唤醒本会话并继续。\n\n想了解进度用 \`/ralphflow-status\`；想中止用 \`/ralphflow-cancel\`。` };
      }
      // 心跳全停了 = 属主已失联（进程崩溃/被重启），判定永远回不来。绝不把用户卡在一个
      // 永远不会结束的「验证中」幽灵状态：按孤儿兜底，并**立刻重新委派**（用户显式动作，
      // 不必等下一个 restore 触发点）。投票步同样只重跑未通过的票。
      state.delegations = [];
      pushHistory(state, "orphan_delegation_recovered", "via=continue");
      log("warn", "orphan_delegation_recovered", { instId, via: "continue" });
      writeState(state, instId);
      return { ok: true, verification: launchVerification(instId, state, wf, step), text: `🔍 步骤 \`${step.id}\` 的验证属主已失联（那个运行时已经不在了），判定不可能回来 —— 已按孤儿兜底并**重新委派**独立验证者。` };
    }

    if (state.program?.status === "running") {
      return { ok: false, text: "程序验证进行中。用 `/ralphflow-status` 查看进度，或用 `/ralphflow-cancel` 取消实例。" };
    }
    if (step.check_command && !state.program) {
      if (!state.do_submitted) return { ok: false, text: "请先完成本步并交卷，程序验证通过后才能推进。" };
      return { ok: true, verification: launchProgram(instId, state, wf, step), text: "本轮已发起程序验证。" };
    }
    if (checksPassed(state, step)) {
      const byDefinition = !stepHasVerification(step) && !state.program;
      const programOnly = !stepHasVerification(step) && !!state.program;
      if (byDefinition) noteCheckSkipped(instId, state, step);
      if (isGate(wf, step)) {
        pushHistory(state, "gate_released", undefined, step.id);
        logEvent(instId, "info", "gate_released", { step: step.id, verified: !byDefinition });
      }
      advance(instId, state, wf, step);
      // 审查门放行是**在工具调用内部**推进的：若下一步要重置上下文（步骤级 `reset: true`
      // 或工作流级 `auto_reset: true`，或它来自一个标了 `reset: true` 的调用点），替换必须等
      // 本回合结束（空闲窗口）才做得成，所以它的 DO 会**稍后**才到。这里如实说明，免得模型
      // 以为「已推进 = 现在开始干下一步」而在没有 DO 的情况下盲干（那部分工作也会被随后的重置遮蔽）。
      const afterGate = nextStepId(wf, step);
      const afterStep = afterGate === "done" ? undefined : stepOf(wf, afterGate);
      const afterCause = afterStep ? resetCauseOf(wf, afterStep).trigger : undefined;
      const deferredNote = afterCause && afterStep
        ? `\n\n⚠️ 下一步 \`${afterStep.id}\` 会触发上下文重置（${resetSourceShort(afterCause, afterStep)}，重置门）：它的 DO 提示会在**本回合结束后**送达（上下文重置只能在步骤边界的空闲窗口里做）。**本回合请勿开始该步的工作**，简短确认即可。`
        : "";
      return {
        ok: true,
        text: (byDefinition
          ? `⏭ 步骤 \`${step.id}\` 未配置 \`check\`/\`check_voting\`（定义已声明免验证），已跳过对抗性验证并推进。`
          : `✅ 步骤 \`${step.id}\` ${programOnly ? "程序验证" : "判定"}通过，已推进。`) + deferredNote,
      };
    }

    // ③b 判定全 passed 但有条目不属于当前步 → 归属校验失败，fail-closed（绝不推进）
    const foreign = foreignVerdicts(state, step);
    if (foreign.length > 0) {
      return {
        ok: false,
        text: `步骤 \`${step.id}\` 的判定归属不符，不能推进（判定必须属于当前步）：\n${foreign.map((v) => `- [${v.status}] 判定属于步骤 \`${v.step_id}\`，不是 \`${step.id}\`：${v.reason}`).join("\n")}\n\n这是错位判定，已拒绝复用。重新交卷即可再次验证。`,
      };
    }

    // ④ 有判定但未通过 → 不烧 fail_count，说明原因
    if (state.verdicts.length > 0) {
      return { ok: false, text: `步骤 \`${step.id}\` 的判定未全部通过，不能推进：\n${state.verdicts.map((v) => `- [${v.status}] ${v.reason}`).join("\n")}\n\n模型修好后重新交卷即可再次验证。` };
    }

    // ⑤ 已交卷但无判定（崩溃/中断后）→ 重新验证
    if (state.do_submitted) {
      return { ok: true, verification: launchVerification(instId, state, wf, step), text: `🔍 步骤 \`${step.id}\` 已交卷但无判定记录，已重新委派独立验证者。` };
    }

    // ⑥ 还没交卷 → fail-closed（只对**有检查依据**的步骤可达：无检查依据已被 ③ 按定义声明放行）
    return { ok: false, text: `步骤 \`${step.id}\` 还没交卷，无法推进（本步配置了 \`check\`，没有判定不能推进）。已完成工作就交卷，或让模型继续。` };
  }

  /**
   * 手动重置（`/ralphflow-reset`）：**只换干净上下文**，当前步 DO 重投 —— 状态机不动。
   *
   * 与自动重置门（步骤级 `reset` / 工作流级 `auto_reset`）**同一根接线**（`deliverStepDo`
   * 的 `opts.manual`），差别只在「谁发起」与由此决定的措辞。四条机械护栏，缺一不可：
   *
   *   1. **属主必须是本会话**：`activeInstanceOfSession` 只返回属主会话的活跃实例 ——
   *      别的会话碰不到它（要接管先走 `/ralphflow-continue <实例ID>` 的显式路径）。
   *   2. **暂停中拒绝**并指向 `/ralphflow-continue`：那条路径才是显式的「解除暂停 + 重置
   *      失败计数」，reset 不做这件事（换干净上下文不会让暂停实例动起来，反而看似没反应）。
   *   3. **只在 DO 阶段允许**：已交卷 = 验证在飞或停在审查门；此时重置会打断在飞验证、
   *      把已有判定变成孤儿。等结果，或继续走既有路径。
   *   4. **不赦免失败**：`fail_counts` / `current_step` / `do_submitted` 一个字节都不动
   *      （只写一条 history 审计）。否则反复 reset 就能绕过 `max_fail_count`，
   *      推进权就不在机械程序手里了。
   *
   * 失败绝不抛：返回 `ToolResult` 让调用方如实转达。
   */
  function resetCurrent(sessionId: string): ToolResult {
    const info = activeInstanceOfSession(sessionId);
    if (!info) {
      const others = listInstances().filter((i) => i.state.active);
      return {
        ok: false,
        text: others.length === 0
          ? "当前会话没有活跃实例，无法重置。用 `/ralphflow-start <工作流> <任务>` 启动一个。"
          : `当前会话没有活跃实例（重置只对**属主会话**生效）。项目里还有其它活跃实例：\n${others.map((i) => `- \`${i.id}\` — ${i.state.workflow_name} · ${i.state.current_step}${i.state.owner_session ? "" : "（无属主）"}`).join("\n")}\n\n要接管请用 \`/ralphflow-continue <实例ID>\`。`,
      };
    }
    const { id: instId, state } = info;
    // ② 暂停中拒绝：reset 不解除暂停、也不赦免失败 —— 换干净上下文后空闲驱动对暂停实例静默，
    //    用户会看到「已重置」却永远不动。显式的赦免路径只有 /ralphflow-continue。
    if (state.paused) {
      return {
        ok: false,
        text: `实例 \`${instId}\` 处于暂停状态（${pauseLabel(state.pause_reason)}），**拒绝重置**。\n\n重置只换干净上下文、**不赦免失败**（返工计数原样保留），也不会解除暂停。请先运行 \`/ralphflow-continue\` 恢复（它会解除暂停、重置失败计数并重试）；恢复后若仍想要干净的上下文，再执行 \`/ralphflow-reset\`。`,
      };
    }
    // ③ 只在 DO 阶段：已交卷 = 验证在飞 / 停在审查门，重置会打断它、把判定变成孤儿。
    if (state.do_submitted) {
      return {
        ok: false,
        text: `步骤 \`${state.current_step}\` 已交卷（当前处于验证 / 审查门阶段），**拒绝重置**。\n\n重置只能在 DO 阶段做：等验证结果回来（会自动唤醒本会话），或用 \`/ralphflow-status\` 看进度。`,
      };
    }
    if (pendingDoDelivery.has(instId)) {
      return { ok: false, text: `实例 \`${instId}\` 的当前步 DO 正在投递中，稍后再试（上下文重置只能落在步骤边界的空闲窗口）。` };
    }
    const { def: wf, problems } = loadWorkflow(state.workflow_name);
    if (!wf) {
      return { ok: false, text: `工作流 \`${state.workflow_name}\` 已无法加载，无法重置：\n${problems.map((p) => `- ${p}`).join("\n")}` };
    }
    const step = stepOf(wf, state.current_step);
    if (!step) return { ok: false, text: `实例状态损坏：当前步骤 \`${state.current_step}\` 不在工作流里。用 \`/ralphflow-cancel\` 结束。` };

    // ④ 只记账，不动任何推进事实（fail_counts / current_step / do_submitted 原样）。
    pushHistory(state, "manual_reset", `step=${step.id}`);
    logEvent(instId, "info", "manual_reset", { step: step.id });
    writeState(state, instId);
    deliverStepDo(state, instId, wf, step, `♻️ 已按 /ralphflow-reset 重置上下文，重投步骤 ${step.id} 的 DO`, undefined, { manual: true });
    return { ok: true, text: `已按 /ralphflow-reset 排入上下文重置：步骤 \`${step.id}\` 的 DO 会在属主会话的空闲窗口完成整段替换后重投（失败计数保留，状态机不动）。` };
  }

  /**
   * 回退（`/ralphflow-rewind <步骤> <原因>`）：**先中止旧回合** + reset 的动作 + 状态机倒退 + 带走原因。
   *
   * 机械动作 = 中止属主会话当前回合（`ports.interrupt`；这是「旧回合交的是上一份任务书的
   * 卷」的源头，必须先停）→ 把 `current_step` 拨到目标步，清 `paused` / `pause_reason` /
   * `fail_counts` / `do_submitted` / `verdicts` / `delegations`（并中止在飞验证者），记
   * `rewind` + `step_start` → 走**同一根** `deliverStepDo` 接线：整段替换上下文（强制，
   * 无论该步有没有标 `reset`）+ 可见告知 + 重投目标步 DO（DO 里**自成一段**带着用户给出的原因）。
   * 载体（`src/reset.ts`）一行都不用动 —— 这是策略层的事。
   *
   * 中止与投递之间的竞态由 `onSubmit` 的 `pendingDoDelivery` 判据兜底：旧回合若在这段
   * 窗口里交卷，会被拒收（不设 `do_submitted`、不推进、不烧验证）。
   *
   * **没有第二道门**：引擎对进度的全部认知就是 `current_step`，「已通过 CHECK 的步骤」是现算的
   * 派生量（`verdicts[]` / `history`），不是状态。所以「回退到某步」与「跳到某步」在机械上是
   * 同一件事，合法性判据只有一条：**按工作流定义顺序、当前步之前的步骤**。
   * opencode 那份 `step-records.json` 现算出来的「已通过列表」本仓库已定案不移植（第二个事实源，
   * 见 design §9「不移植 step-records.json」）。
   *
   * 四条判据（都是「这句话得是真的」，不是额外护栏）：
   *   1. **属主必须是本会话**（与 reset 同）：别的会话要接管先走 `/ralphflow-continue <实例ID>`；
   *   2. **未暂停时 `do_submitted === false`**（判据**不是** `paused`）：已交卷 = 验证在飞 /
   *      停在审查门，回退会打断在飞验证、把判定变成孤儿。反过来**暂停态允许回退并顺带解除暂停**
   *      —— 暂停意味着机械程序已经把这一轮收尾（`max_failures` / `check_infra` 的暂停路径
   *      留下 `do_submitted=true` 只是那一轮的残留），「停下来后回到更早一步换方向」正是这个
   *      命令的旅程；`/ralphflow-reset` 才是「暂停中一律拒绝」的那一条；
   *   3. 目标必须是当前步**之前**的步骤；调用点 / 未来步 / 当前步 / 不存在的 id 各有一条**准确**
   *      的拒绝理由（笼统说「不能回退」等于没说）；
   *   4. 审查门是 `manual_step` **现算**的、静态展开后没有栈帧 —— **没有标记要清**。
   *
   * 失败绝不抛：返回 `ToolResult` 让命令处理器交回模型如实转达（与 reset 同一形态）。
   */
  function rewindTo(sessionId: string, targetRef: string, reason?: string): ToolResult {
    const targetId = String(targetRef ?? "").trim();
    const reasonText = String(reason ?? "").trim();
    if (!targetId) return { ok: false, text: "缺少目标步骤：`/ralphflow-rewind <步骤> <原因>` 两者都必填。" };
    if (!reasonText) {
      return { ok: false, text: `缺少回退原因：\`/ralphflow-rewind ${targetId} <原因>\` 两者都必填 —— 原因会写进目标步的 DO 提示词（自成一段），换方向时下游一定看得到。` };
    }

    const info = activeInstanceOfSession(sessionId);
    if (!info) {
      const others = listInstances().filter((i) => i.state.active);
      return {
        ok: false,
        text: others.length === 0
          ? "当前会话没有活跃实例，无法回退。用 `/ralphflow-start <工作流> <任务>` 启动一个。"
          : `当前会话没有活跃实例（回退只对**属主会话**生效）。项目里还有其它活跃实例：\n${others.map((i) => `- \`${i.id}\` — ${i.state.workflow_name} · ${i.state.current_step}${i.state.owner_session ? "" : "（无属主）"}`).join("\n")}\n\n要接管请用 \`/ralphflow-continue <实例ID>\`。`,
      };
    }
    const { id: instId, state } = info;
    const { def: wf, problems } = loadWorkflow(state.workflow_name);
    if (!wf) {
      return { ok: false, text: `工作流 \`${state.workflow_name}\` 已无法加载，无法回退：\n${problems.map((p) => `- ${p}`).join("\n")}` };
    }
    const curIdx = wf.steps.findIndex((s) => s.id === state.current_step);
    if (curIdx < 0) return { ok: false, text: `实例状态损坏：当前步骤 \`${state.current_step}\` 不在工作流里。用 \`/ralphflow-cancel\` 结束。` };

    // ② 已交卷 → 拒绝。判据是 `do_submitted`（**不是** `paused`）：
    //    · 未暂停 + 已交卷 = 验证在飞 / 审查门已开 —— 回退会把在飞判定变成孤儿，必须拒；
    //    · **暂停 + 已交卷 = 机械程序已经把这一轮收尾了**（`max_failures` / `check_infra` 的
    //      暂停路径正是这么落的：判定已终态、委派已摘除，`do_submitted` 只是那一轮的残留）。
    //      此时**允许回退并顺带解除暂停** —— 「停下来后回到更早一步换方向」正是这个命令的旅程。
    //      这也正是它不能用 `paused` 当判据的原因（`/ralphflow-reset` 才是暂停中一律拒绝）。
    if (state.do_submitted && !state.paused) {
      return {
        ok: false,
        text: `步骤 \`${state.current_step}\` 已交卷（独立验证者正在取证，或已停在审查门），**拒绝回退**。\n\n回退只能在 DO 阶段做：等验证结果回来（会自动唤醒本会话），或用 \`/ralphflow-status\` 看进度。要重做当前步而**不动状态机**，用 \`/ralphflow-reset\`。`,
      };
    }
    if (pendingDoDelivery.has(instId)) {
      return { ok: false, text: `实例 \`${instId}\` 的当前步 DO 正在投递中，稍后再试（上下文替换只能落在步骤边界的空闲窗口）。` };
    }

    // ③ 目标合法性：按工作流定义顺序，**当前步之前的步骤**
    const tgtIdx = wf.steps.findIndex((s) => s.id === targetId);
    const earlier = wf.steps.slice(0, curIdx).map((s) => `\`${s.id}\``);
    const earlierHint = earlier.length > 0 ? `本步之前可回退的步骤：${earlier.join("、")}。` : "";
    if (tgtIdx < 0) {
      if (isSubWorkflowCallId(wf, targetId)) {
        const expanded = wf.steps.filter((s) => s.id.startsWith(`${targetId}${SUBWORKFLOW_ID_SEP}`)).map((s) => `\`${s.id}\``);
        return {
          ok: false,
          text: `\`${targetId}\` 是**子工作流调用点**，不是可回退的步骤：加载期静态展开把它替换成了 ${expanded.join("、")}（调用点自己不在步骤列表里）。请用展开后的步骤 id。${earlierHint}`,
        };
      }
      return { ok: false, text: `工作流 \`${wf.name}\` 里没有步骤 \`${targetId}\`，无法回退。${earlierHint}` };
    }
    if (tgtIdx === curIdx) {
      return {
        ok: false,
        text: `目标 \`${targetId}\` **就是当前步**：回退只去**更早**的步骤；要重做当前步用 \`/ralphflow-reset\`（它不动状态机、也不赦免失败）。${earlierHint}`,
      };
    }
    if (tgtIdx > curIdx) {
      return {
        ok: false,
        text: `目标 \`${targetId}\` 在当前步 \`${state.current_step}\` **之后**（第 ${tgtIdx + 1}/${wf.steps.length} 步 vs 当前第 ${curIdx + 1} 步）：回退只能去当前步**之前**的步骤。${earlierHint}`,
      };
    }

    // ── 机械动作：先中止旧回合，再 reset 的动作 + 状态机倒退 + 带走原因 ─────────────
    const target = wf.steps[tgtIdx]!;
    const from = state.current_step;
    // ① 旧回合还在按旧任务书干活：先停掉它。否则它随后的 `ralphflow_submit` 会落到
    //    已经回退后的 `current_step` 上，把旧步的成果记成目标步的交卷（真机缺陷本体）。
    //    端口缺失/异常**绝不阻断回退**：只记 `interrupt_failed`，机械动作照常。
    try {
      if (typeof ports.interrupt === "function") ports.interrupt(sessionId);
      else log("warn", "interrupt_failed", { instId, reason: "unavailable" });
    } catch (e) {
      log("warn", "interrupt_failed", { instId, error: e instanceof Error ? e.message : String(e) });
    }
    // 在飞验证者一律中止（正常路径下 `do_submitted === false` ⇒ 无在飞委派；这里是硬护栏：
    // 清掉 delegations 而不中止，判定回来时会变成无人认领的孤儿）
    abortInstance(instId);
    state.delegations = [];
    state.verdicts = [];
    state.current_step = target.id;
    state.do_submitted = false;
    delete state.program;
    state.last_submit_summary = undefined;
    // 暂停与失败计数一并清：回退 = 换方向，旧方向的暂停理由与失败史都不再适用
    // （审查门没有标记要清：它是 `manual_step` 现算的，静态展开后没有栈帧）。
    state.paused = false;
    state.pause_reason = undefined;
    state.fail_counts = {};
    state.fail_count = 0;
    // 自报未完成计数是「这一轮循环里的轮数」：回退换方向后就地重新起算（与 fail_counts 同口径）。
    state.incomplete_counts = {};
    state.round_reset_marks = {};
    stampOwner(state);
    pushHistory(state, "rewind", `${from} → ${target.id}：${reasonText}`, target.id);
    pushHistory(state, "step_start", target.desc ?? "", target.id);
    log("info", "rewind", { instId, from, to: target.id, reason: reasonText });
    logEvent(instId, "info", "rewind", { from, to: target.id, reason: reasonText });
    logEvent(instId, "info", "step_start", { step: target.id });
    writeState(state, instId);
    // 同一根接线：整段替换上下文（强制）+ 可见告知 + 重投目标步 DO（带着原因）。
    // 替换是异步的（等空闲窗口），本函数只排入、当场返回 —— 与 /ralphflow-reset 同形。
    deliverStepDo(
      state,
      instId,
      wf,
      target,
      `↩️ 已按 /ralphflow-rewind 回退到步骤 ${target.id}（从 ${from}），正在重投其 DO`,
      undefined,
      { rewind: { from, reason: reasonText } },
    );
    return {
      ok: true,
      text: `已按 /ralphflow-rewind 回退到步骤 \`${target.id}\`（从 \`${from}\`）：暂停与失败计数已清、本轮判定与在飞验证已作废；属主会话上下文会在空闲窗口整段替换成交接稿，目标步 DO 带着你给的原因随即重投。`,
    };
  }

  function cancelInstance(sessionId: string, instanceRef?: string, reason?: string): ToolResult {
    const info = activeInstanceOfSession(sessionId)
      ?? (instanceRef ? listInstances().find((i) => i.state.active && (i.id === instanceRef || i.id.startsWith(instanceRef))) : undefined);
    if (!info) return { ok: false, text: "当前会话没有活跃实例可取消。" };
    const { id: instId, state } = info;
    // 中止**所有**在飞验证者（投票步是 N 笔）：取消后不留下还在烧 token 的孤儿
    abortInstance(instId);
    state.active = false;
    state.paused = false;
    state.pause_reason = undefined;
    state.delegations = [];
    pushHistory(state, "cancelled", reason);
    logEvent(instId, "info", "cancelled", { step: state.current_step, reason: reason ?? null });
    // 取消 = 与完成同一条销毁路径（归档报告 → 销毁实例目录 → 删空产出目录）。
    const destroyed = destroyInstance(instId, "cancelled", state);
    if (destroyed) {
      const rel = reportPathOf(instId);
      const head = `🛑 实例 \`${instId}\` 已取消${reason ? `：${reason}` : ""}。报告已归档到 \`${rel}\`。`;
      if (destroyed.instanceDirRemoved) {
        notify(state, head, `🛑 ralphflow 实例已取消（报告 ${rel}）`);
        return { ok: true, text: `已取消实例 \`${instId}\`。报告已归档：\`${rel}\`。` };
      }
      // 诚实播报：实例目录没删掉就说清楚（绝不谎称已销毁）
      notify(
        state,
        `${head}\n\n⚠️ 但**实例目录未能删除**（残留 \`${destroyed.instanceDir}\`），未销毁：\`/ralphflow-doctor\` 可查看，确认无需保留后可手动删除。`,
        `⚠️ ralphflow 实例已取消，但实例目录未销毁（残留，见 doctor）`,
      );
      return { ok: true, text: `已取消实例 \`${instId}\`。报告已归档：\`${rel}\`。⚠️ 但**实例目录未能删除**（残留 \`${destroyed.instanceDir}\`），\`/ralphflow-doctor\` 可查看。` };
    }
    // 归档失败时 destroyInstance 已保留实例目录并发出告警；这里只补交卷结果。
    return { ok: true, text: `已取消实例 \`${instId}\`，但**报告归档失败**，实例目录与 state.json 已保留未销毁。请按告警处理（\`/ralphflow-doctor\` 可查看残留）。` };
  }

  /**
   * `/ralphflow-status`：
   *   · 给了实例 ID → 那个实例的详情（已结束并销毁的走历史报告）；
   *   · 无参且本会话有活跃实例 → 它的详情；
   *   · 无参且本会话**没有**活跃实例 → **全部活跃实例的概览**（命令词已经承诺了这件事：
   *     `/ralphflow-status` 在不带参数时要能回答「项目里现在有什么在跑、归谁」，
   *     而不是随便挑最后一个实例讲 —— 那会让人以为别人的实例是自己的）。
   */
  function statusOf(sessionId: string, instanceRef?: string): ToolResult {
    if (!instanceRef) {
      const mine = activeInstanceOfSession(sessionId);
      if (mine) return { ok: true, text: renderInstance(mine, sessionId) };
      const all = listInstances();
      if (all.length > 0) return { ok: true, text: renderActiveOverview(all, sessionId) };
      return { ok: true, text: `当前没有活跃实例。用 \`/ralphflow-start <工作流> <任务>\` 启动；已结束的运行：报告在 \`${reportsDirLabel}/\`。` };
    }
    const info = listInstances().find((i) => i.id === instanceRef || i.id.startsWith(instanceRef));
    if (info) return { ok: true, text: renderInstance(info, sessionId) };
    // 实例可能是**已结束并销毁**的：必须去历史报告里找，绝不能因为查不到就说「没有实例」
    // ——那会让用户以为跑丢了（边界 4）。
    {
      const hit = findHistory(instanceRef);
      if (hit) {
        return {
          ok: true,
          text: [
            `**${hit.id}** — ✅ 实例已结束并销毁，历史在报告里`,
            "",
            hit.parsed ? `- 状态：${hit.statusLabel}` : "- 状态：无法解析报告头部",
            hit.task ? `- 任务：${hit.task}` : "",
            hit.endedAt ? `- 结束：${hit.endedAt}` : "",
            `- 报告：\`${hit.relPath}\``,
            "",
            `要再跑一次用 \`/ralphflow-start <工作流> <任务>\`；活跃实况看 \`/ralphflow-list\`。`,
          ].filter(Boolean).join("\n"),
        };
      }
      return { ok: true, text: `找不到活跃实例 \`${instanceRef}\`，也没有与它匹配的历史报告。用 \`/ralphflow-list\` 查看活跃实例，或直接看 \`${reportsDirLabel}/\`。` };
    }
  }

  /**
   * 无参 `status` 的概览：全部活跃实例一行一个，**每个都带属主会话**（命令词承诺的信息面）。
   * 本会话的实例标出来（用户一眼知道哪个是自己的）；属主别的会话的标出会话短 id。
   */
  function renderActiveOverview(all: InstanceInfo[], sessionId: string): string {
    const lines = [`## 活跃实例（${all.length} 个）`, ""];
    for (const i of all) {
      const s = i.state;
      const owner = !s.owner_session
        ? "无属主"
        : s.owner_session === sessionId
          ? "**本会话**"
          : `会话 \`${shortSessionId(s.owner_session)}\``;
      lines.push(`- \`${i.id}\` — ${s.workflow_name} · 步骤 \`${s.current_step}\`（${phaseLabel(s)}） · 属主：${owner}`);
    }
    lines.push("", "看某个实例的详情：`/ralphflow-status <实例ID>`；接管无属主实例：`/ralphflow-continue <实例ID>`。");
    return lines.join("\n");
  }

  /**
   * 每票进度行（派生量，现算不落盘）：终态看 `verdicts[]`，在飞看 `delegations[]`，
   * 其余为待验证。行格式照抄 opencode 的 status 渲染：
   * `✓ 验证者 1/3 <检查依据摘要>:<结论摘要>`。
   */
  function votingProgressRows(state: InstanceState, step: StepDef): Array<{ status: VoterDisplayStatus; label: string }> {
    const entries = step.check_voting;
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const count = voterCountOf(step);
    const rows: Array<{ status: VoterDisplayStatus; label: string }> = [];
    for (let i = 0; i < count; i++) {
      const verdict = state.verdicts.find((v) => v.check_index === i && verdictBelongsToStep(v, step.id));
      const running = state.delegations.some((d) => d.check_index === i);
      const status: VoterDisplayStatus = verdict ? verdict.status : running ? "running" : "pending";
      const basis = (entries[i]?.check ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 30) ?? "";
      const detail = verdict && (verdict.status === "passed" || verdict.status === "failed")
        ? `：${(verdict.reason.split("\n").find((l) => l.trim())?.trim() ?? "").slice(0, 120)}`
        : verdict ? `：${verdict.reason.slice(0, 120)}` : "";
      rows.push({ status, label: `${voterStatusLabel(status)} 验证者 ${i + 1}/${count} ${basis}${detail}` });
    }
    return rows;
  }

  /**
   * 实例详情。`sessionId` 用于把「属主会话」说成人话（**命令词承诺了详情里显示属主**：
   * 别的会话的实例只有显式 `/ralphflow-continue <实例ID>` 才碰得到，看不出属主就会误当成自己的）。
   */
  function renderInstance(info: InstanceInfo, sessionId?: string): string {
    const { id, state } = info;
    const facts = [
      phaseLabel(state, true),
      `工作流 \`${state.workflow_name}\``,
      `步骤 \`${state.current_step}\``,
      `返工 ${state.fail_count} 轮`,
    ];
    const ownerText = !state.owner_session
      ? "无（无属主：`/ralphflow-continue` 会自动接管）"
      : state.owner_session === sessionId
        ? `本会话（\`${shortSessionId(state.owner_session)}\`）`
        : `\`${shortSessionId(state.owner_session)}\`（别的会话；要推进用 \`/ralphflow-continue ${id}\` 显式接管）`;
    const lines = [`**${id}** — ${facts.join(" · ")}`, "", `任务：${state.user_task}`, `属主会话：${ownerText}`];
    // 「现在该干什么」——异步验证期间用户最需要的就是这句。
    // 传入本步有无对抗性检查（从 StepDef 现算，零新状态字段）：免验证的步骤不得宣称「会再次验证」。
    const wf = loadWorkflow(state.workflow_name).def;
    const step = wf ? stepOf(wf, state.current_step) : undefined;
    if (state.program) {
      const labels = { running: "进行中", passed: "通过", failed: "未通过", infra: "执行故障" };
      lines.push(`程序验证（${labels[state.program.status]}）：${JSON.stringify(state.program.argv)}`);
    }
    const hint = nextActionHint(state, id, step);
    if (hint) lines.push("", hint);
    // 多验证者投票的**每票进度**（对齐 opencode `/ralphflow-status` 的「验证进度」节）：
    // 不读第二个文件 —— 票的终态在 `verdicts[]`、在飞票在 `delegations[]`，这里现算。
    const progress = step ? votingProgressRows(state, step) : [];
    if (progress.length > 0) {
      const done = progress.filter((r) => r.status === "passed" || r.status === "failed").length;
      lines.push("", `验证进度（${done}/${progress.length} 票）：`, ...progress.map((r) => `- ${r.label}`));
    }
    if (state.verdicts.length > 0) {
      lines.push("", "本轮判定：", ...state.verdicts.map((v) => `- [${v.status}] ${v.reason}`));
    }
    const tail = state.history.slice(-5);
    if (tail.length > 0) {
      lines.push("", "最近轨迹：", ...tail.map((h) => `- \`${h.ts}\` ${h.event}${h.detail ? ` — ${h.detail.slice(0, 120)}` : ""}`));
    }
    return lines.join("\n");
  }

  /**
   * 「现在该干什么」——由派生事实算出，不落盘（宪法 §10.4）。
   * 异步验证期间这是用户最需要的一句话：说明要不要操作、去哪看、怎么退出。
   */
  function nextActionHint(s: InstanceState, instId?: string, step?: StepDef): string | undefined {
    if (!s.active) {
      // 基本不可达：实例一旦结束就被销毁。保留但改为**指向精确报告路径**。
      const rel = instId ? `\`${reportPathOf(instId)}\`` : "`" + reportsDirLabel + "/`";
      return `工作流已结束，历史在报告里：${rel}；要再跑一次用 \`/ralphflow-start <工作流> <任务>\`。`;
    }
    if (s.paused) {
      if (s.pause_reason === "host_restarted") return "**已中断**：驱动这个实例的运行时不在了（宿主重启或进程退出）。状态、判定与产出都保留；用 `/ralphflow-continue` 继续，或 `/ralphflow-cancel` 结束。";
      if (s.pause_reason === "user_stop") return "**等你继续**：你停止了运行。用 `/ralphflow-continue` 从当前步继续，或 `/ralphflow-cancel` 结束。";
      if (s.pause_reason === "max_failures") return "**等你定夺**：修好问题后 `/ralphflow-continue` 重新验证，或 `/ralphflow-cancel` 结束。";
      if (s.pause_reason === "no_submit") return "**等你处理**：本步反复停下且没有动作，已暂停。先 `/ralphflow-continue` 恢复，再让它交卷；或 `/ralphflow-cancel` 结束。";
      return `**暂停中**（${pauseLabel(s.pause_reason)}）：处理后 \`/ralphflow-continue\` 恢复（基础设施问题不计失败）。`;
    }
    if (s.program?.status === "running") return "程序验证中，完成后自动继续。可用 `/ralphflow-cancel` 取消实例。";
    if (s.delegations.length > 0) {
      // 心跳停了 = 属主没了：绝不显示成一个永远不会结束的「验证中」（读路径只如实说，不写状态）
      if (!ownerAlive(s)) {
        return "**验证已中断**：验证属主已失联（那个运行时已经不在了），判定回不来。`/ralphflow-continue` 会按孤儿兜底并重新委派验证；想结束就用 `/ralphflow-cancel`。";
      }
      return "**无需操作**：独立验证者正在取证判定，跑完会自动唤醒本会话继续。可用 `/ralphflow-status` 看进度，`/ralphflow-cancel` 中止。";
    }
    if (s.do_submitted) {
      // 无检查依据的步骤（纯人工审查/免验证）：不得写「会再次验证」——本步没有独立验证
      if (step && !stepHasVerification(step) && !s.program) {
        return "**等你放行**：本步未配置 `check` / `check_voting`（已**跳过对抗性验证**，纯人工审查）。确认无误运行 `/ralphflow-continue` 进入下一步；要修改就直接说明，改完重新交卷仍会停在这里。";
      }
      return "**等你放行**：确认无误运行 `/ralphflow-continue` 进入下一步；要修改就直接说明，改完重新交卷会再次验证。";
    }
    return "**执行中**：模型正在做本步任务。不要调用 `ralphflow_continue`（推进是自动的）。";
  }

  /** 派生状态标签（无相位字段） */
  function phaseLabel(s: InstanceState, withIcon = false): string {
    const label = (icon: string, text: string) => withIcon ? icon + " " + text : text;
    if (!s.active) return label("✅", "已结束");
    if (s.paused) return label("⏸", s.pause_reason === "host_restarted" ? "已中断（属主运行时失联）" : `暂停（${pauseLabel(s.pause_reason)}）`);
    if (s.program?.status === "running") return label("🔍", "程序验证中");
    if (s.delegations.length > 0) return label("🔍", "验证中");
    if (s.do_submitted) return label("🙋", "待放行");
    return label("▶️", "执行中");
  }

  function relativeTime(iso: string | undefined): string {
    if (!iso) return "未知";
    try {
      const t = new Date(iso).getTime();
      if (!Number.isFinite(t)) return "未知";
      const ms = Date.now() - t;
      if (ms < 60_000) return "刚刚";
      if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
      if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} 小时前`;
      return `${Math.floor(ms / 86_400_000)} 天前`;
    } catch { return "未知"; }
  }

  function listAll(): ToolResult {
    const all = listInstances();
    const wfs = listWorkflows();
    const head: string[] = ["## 可用工作流", ""];
    if (wfs.length === 0) head.push("没有找到工作流。");
    else {
      for (const w of wfs) {
        head.push(`- **${w.name}**: ${w.desc || "(无描述)"}${w.invalid ? "（定义无效）" : ""}`);
      }
    }

    // 「活跃实例」节：实例是临时的，这里只列还在跑的（边界 3）。
    const body: string[] = ["", `## 活跃实例（${all.length} 个）`, ""];
    if (all.length === 0) {
      body.push("（暂无活跃实例）");
    } else {
      for (const i of all) {
        const s = i.state;
        const task = s.user_task.replace(/\s+/g, " ").slice(0, 60) + (s.user_task.length > 60 ? "…" : "");
        body.push(`### \`${i.id}\``);
        body.push(`- **工作流**: ${s.workflow_name}`);
        if (task) body.push(`- **任务**: ${task}`);
        body.push(`- **步骤**: ${s.current_step}（${phaseLabel(s)}）`);
        body.push(`- **状态**: ${phaseLabel(s)}`);
        body.push(`- **属主会话**: ${s.owner_session ? `\`${shortSessionId(s.owner_session)}\`` : "无"}`);
        body.push(`- **最后活动**: ${relativeTime(s.updated_at)}`);
        body.push("");
      }
    }
    body.push("接管无属主实例：`/ralphflow-continue <实例ID>`。");

    // 已结束的运行**不在这里逐个列出**：`/ralphflow-list` 回答的是「现在有什么在跑」，
    // 一屏历史会把这个问题埋掉（作者实测的别扭）。归档是永久的、报告自带头部字段，
    // 需要时按目录翻即可；完成消息与 `/ralphflow-status` 也各自给过精确报告路径。
    //
    // **数据面 `listHistory()` 仍然保留**：doctor 的孤儿产出体检与 status 的历史报告查找
    // 都靠它 —— 去掉的是「列表里这一节」，不是「读历史的能力」。
    body.push("", `已结束的运行：报告在 \`${reportsDirLabel}/\`（不在此逐个列出；报告与产出永久保留，只能由你显式删除）。`);
    return { ok: true, text: head.concat(body).join("\n") };
  }

  /**
   * `doctor`：扫每个已知工作区的 `instances/`，报出实例目录异常。**只报不删。**
   *
   * 注意别把正常状态当异常：改造后「报告存在 + 产出存在 + 实例目录不存在」正是
   * 终止后的**正常终态**，不是异常。只有"三者对不上"才算异常。
   */
  function diagnoseInstanceDirs(): string[] {
    const issues: string[] = [];
    const instancesLabel = displayPath(projectDir, instancesDir, externalState);
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try { entries = fs.readdirSync(instancesDir, { withFileTypes: true }); } catch { return issues; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const id = e.name;
      const label = `${instancesLabel}/${id}/`;
      const sp = path.join(instancesDir, id, "state.json");
      if (!fs.existsSync(sp)) {
        issues.push(`实例目录 \`${label}\` 缺少 state.json —— 所有工具都看不到它。若是残留目录可直接删除`);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(sp, "utf-8"));
        if (!parsed || typeof parsed !== "object") throw new Error("不是 JSON 对象");
      } catch (err) {
        issues.push(`实例 \`${id}\` 的 state.json 损坏（${msg(err)}）—— 该实例无法恢复，确认无需保留后可删除整个目录`);
        continue;
      }
      // 旧 Graph 实例是已移除功能的残留：如实报告并提示**手动**清理，绝不自动删除（读盘边界）。
      // 这里同时承担「不静默放行」：doctor 必须让用户看见残留，而不是把它当成正常实例。
      if ((parsed as { kind?: unknown }).kind === "graph") {
        issues.push(`实例目录 \`${label}\` 是已移除功能（Graph）的残留：v3.0 起不再加载 Graph 运行时，任何工具都不会把它当成实例。doctor 只报告、不删除；确认无需保留后可手动删除整个目录`);
        continue;
      }
      if ((parsed as { active?: unknown }).active === false) {
        issues.push(`实例 \`${id}\` 已结束但目录未被销毁（可能是报告归档失败）。先确认报告是否已生成，再决定是否删除该目录`);
      }
    }
    return issues;
  }

  /** 孤儿产出：`artifacts/<name>/` 既无对应报告、也无对应活跃实例（通常来自被手动清理的实例）。同样只报不删。 */
  function diagnoseOrphanArtifacts(): string[] {
    const issues: string[] = [];
    const artifactsLabel = displayPath(projectDir, artifactsDir, externalState);
    const claimed = new Set<string>();
    for (const { state } of listInstances()) if (state.artifacts_dir_name) claimed.add(state.artifacts_dir_name);
    // v3.0 已移除 Graph：旧 Graph 状态的产出目录**不再被认领**（它没有对应的实例），
    // 因此会如实出现在孤儿报告里；正常活跃实例与已归档报告的产出目录照旧认领。
    for (const h of listHistory()) if (h.artifactsDirName) claimed.add(h.artifactsDirName);
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try { entries = fs.readdirSync(artifactsDir, { withFileTypes: true }); } catch { return issues; }
    for (const e of entries) {
      if (!e.isDirectory() || claimed.has(e.name)) continue;
      issues.push(`产出目录 \`${artifactsLabel}/${e.name}/\` 既无对应报告、也无对应实例目录（通常来自被手动清理的实例）—— 只报告，不删除`);
    }
    return issues;
  }

  /** 诊断（ralphflow_doctor）：工作流定义 + 实例状态，坏文件 fail-fast 说人话 */
  function diagnoseAll(): ToolResult {
    const wfs = listWorkflows();
    const lines = ["## 工作流诊断", ""];
    if (wfs.length === 0) lines.push("（没有工作流）");
    for (const w of wfs) {
      if (w.invalid) {
        lines.push(`- ❌ **${w.name}**：定义无效`);
        for (const p of w.problems) lines.push(`  - ${p}`);
      } else {
        lines.push(`- ✅ **${w.name}**: ${w.desc || "(无描述)"}`);
        for (const wn of w.warnings) lines.push(`  - ⚠️ ${wn}`);
      }
      lines.push("");
    }
    lines.push("## 实例诊断", "");
    const insts = listInstances();
    if (insts.length === 0) lines.push("（暂无实例）");
    for (const i of insts) {
      const s = i.state;
      const flags = [phaseLabel(s)];
      if (!s.owner_session) flags.push("无属主");
      if (s.delegations.length > 0) flags.push(`${s.delegations.length} 笔在飞委派`);
      lines.push(`- \`${i.id}\` — ${s.workflow_name} · ${flags.join(" · ")}`);
    }
    // 实例目录异常（缺 state.json / 损坏 / 已结束但未销毁）：只报不删（边界 5）。
    const dirIssues = diagnoseInstanceDirs();
    if (dirIssues.length > 0) {
      lines.push("", "## 实例目录异常", "");
      for (const it of dirIssues) lines.push(`- ⚠️ ${it}`);
    }
    const orphanArtifacts = diagnoseOrphanArtifacts();
    if (orphanArtifacts.length > 0) {
      lines.push("", "## 孤儿产出目录", "");
      for (const it of orphanArtifacts) lines.push(`- ⚠️ ${it}`);
    }
    lines.push("", "结论：所有 ❌ 项即阻塞项，修复后重跑本命令直至全部 ✅。");
    return { ok: true, text: lines.join("\n") };
  }

  /**
   * 目录形态的旧 Graph 资产（`graphs/<名字>/graph.yaml`）作为诊断目标。
   *
   * v3.0 不再识别 Graph 资产目录，它们不参与发现、加载或启动；但按工作区路径做单目标诊断时，
   * 这类目录仍然真实存在，必须交给加载器给出「Graph 已在 v3.0 移除」硬错误（#34），
   * 而不是含糊地报「里没有 workflow.yaml」。这里只生成诊断入口，不恢复任何 Graph 运行时。
   */
  function legacyGraphDiagnosisTarget(target: string): { file: string; name: string } | undefined {
    try { if (!fs.statSync(target).isDirectory()) return undefined; } catch { return undefined; }
    const file = path.join(target, "graph.yaml");
    try { if (!fs.statSync(file).isFile()) return undefined; } catch { return undefined; }
    return { file, name: path.basename(target) };
  }

  /** `file` 是否位于 `dir` 之下（用于识别被无头模式忽略的项目级资产路径）。 */
  function insideDir(file: string, dir: string): boolean {
    const relative = path.relative(path.resolve(dir), path.resolve(file));
    return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  }

  /**
   * 单目标诊断：工作流名，或工作区/用户级的资产路径（入口文件或资产目录）。
   *
   * 来源规则与加载面一致：无头运行时按项目级路径诊断只会验证一份**不会被用**的定义，
   * 所以直接说清它被忽略并指向用户级目录。
   */
  function diagnoseTarget(target: string): ToolResult {
    const absolute = path.isAbsolute(target) ? target : path.resolve(projectDir, target);
    if (headless) {
      const ignoredDir = assetSearchDirs(projectDir, false)[0];
      if (ignoredDir && insideDir(absolute, ignoredDir)) {
        return {
          ok: false,
          text: `无头运行忽略项目级工作流资产：\`${target}\` 在 \`${ignoredDir}\` 下，不会被发现、校验或启动。把资产放到用户级目录（\`${globalWorkflowsDirOf()}\`）再诊断。`,
        };
      }
    }
    // 1) 路径：工作区相对/绝对均可；入口文件、资产目录，或需要给出移除说明的旧 Graph 目录。
    const entry = assetEntryAt(absolute) ?? legacyGraphDiagnosisTarget(absolute);
    if (entry) {
      // 按路径诊断 = 诊断**这个入口文件**：把 entry.file 交给加载器，不用 name 再解析一次。
      const loaded = loadWorkflow(entry.name, undefined, entry.file);
      const valid = !!loaded.def && loaded.problems.length === 0;
      const lines = [
        `## 工作流资产诊断：\`${target}\``,
        "",
        `- 路径：\`${entry.file}\``,
        `- 名字：\`${entry.name}\``,
        "",
        ...(valid ? ["- ✅ 定义有效"] : ["- ❌ 定义无效", ...loaded.problems.map((problem) => `  - ${problem}`)]),
        ...(loaded.warnings.length ? ["", "### 告警", ...loaded.warnings.map((warning) => `- ⚠️ ${warning}`)] : []),
        "",
        "结论：所有 ❌ 项即阻塞项，修复后重跑本命令直至全部 ✅。",
      ];
      return { ok: valid, text: lines.join("\n") };
    }
    let isDirectory = false;
    try { isDirectory = fs.statSync(absolute).isDirectory(); } catch {}
    if (isDirectory) {
      return {
        ok: false,
        text: `❌ \`${target}\` 里没有 \`workflow.yaml\`：资产是目录加固定入口（\`workflows/<名字>/workflow.yaml\`，单文件形态 \`workflows/<名字>.yaml\` 也识别）。`,
      };
    }

    // 2) 工作流名。
    const loaded = loadWorkflow(target);
    const valid = !!loaded.def && loaded.problems.length === 0;
    const lines = [
      `## 工作流资产诊断：\`${target}\``,
      "",
      ...(valid ? ["- ✅ 定义有效"] : ["- ❌ 定义无效", ...loaded.problems.map((problem) => `  - ${problem}`)]),
      ...(loaded.warnings.length ? ["", "### 告警", ...loaded.warnings.map((warning) => `- ⚠️ ${warning}`)] : []),
      "",
      "结论：所有 ❌ 项即阻塞项，修复后重跑本命令直至全部 ✅。",
    ];
    return { ok: valid, text: lines.join("\n") };
  }

  /** 诊断入口：带目标 = 只诊断该工作流名/工作区路径；不带 = 全部资产与实例。 */
  function diagnose(target?: string): ToolResult {
    const trimmed = typeof target === "string" ? target.trim() : "";
    return trimmed ? diagnoseTarget(trimmed) : diagnoseAll();
  }

  // ─── 只读查看器目录（引擎直接产出，不再经过门面）────────────────────────
  let catalogCache: { at: number; value: ViewerAsset[] } | null = null;

  /** 只读查看器资产目录：每个工作流资产给出步骤链与 DO/CHECK，短周期缓存。 */
  function viewerCatalog(): ViewerAsset[] {
    if (catalogCache && Date.now() - catalogCache.at < 5000) return catalogCache.value;
    try {
      const value = buildViewerCatalog();
      catalogCache = { at: Date.now(), value };
      return value;
    } catch {
      // 只兜目录级不可恢复异常（例如列目录本身失败）：空目录比崩溃好，状态流绝不被打断。
      return [];
    }
  }

  /**
   * 逐资产投影：读不出 / 校验不通过的资产也作为目录条目返回，由条目自己的 `invalid` 与
   * `problems` 说明原因、`steps` 为空；单个坏资产绝不让整份目录降级。外层 `viewerCatalog()`
   * 的 `try/catch` 只兜目录级不可恢复异常（例如列目录本身失败）。
   */
  function buildViewerCatalog(): ViewerAsset[] {
    return listWorkflows().map((entry) => {
      const def = entry.invalid ? null : loadWorkflow(entry.name).def;
      const manual = new Set(def?.manual_step ?? []);
      return {
        name: entry.name,
        description: entry.desc,
        invalid: entry.invalid,
        problems: entry.problems,
        steps: (def?.steps ?? []).map((step) => ({
          id: step.id,
          description: step.desc ?? "",
          do: step.do ?? "",
          ...(step.check_command ? { command: JSON.stringify(step.check_command) } : {}),
          checks: step.check ? [step.check] : (step.check_voting ?? []).map((voter) => voter.check),
          input: step.input ?? "",
          output: step.output ?? "",
          onPass: step.on_pass ?? "",
          onFail: step.on_fail ?? "",
          manual: manual.has(step.id),
        })),
      };
    });
  }

  /**
   * 插件加载/进程重启：只处理「需要属主却没有属主」的实例（不隐式继续、不隐式通过）。
   *
   * 判据是**实例心跳**（`owner.ts`）：
   *   · 心跳过了 TTL 或缺失 → 属主确实死了，立刻标中断；
   *   · 心跳还新鲜 → 可能是另一个活着的 host，也可能是**快速重启**（最后一下心跳必然新鲜）。
   *     等一个刷新窗口再复查：心跳往前走了 = 活着；没走 = 死了。既不误伤另一个 host，
   *     也不用等满 TTL。
   *
   * 审查门/暂停不需要属主，一律不动。
   */
  function restore(): void {
    for (const { id, state } of listInstances()) {
      if (!needsOwner(state)) continue;
      if (!ownerAlive(state)) {
        markOwnerLost(id);
        continue;
      }
      // 心跳的属主就是本进程（例如同进程里另一个引擎实例正在驱动它）：我们知道自己活着，
      // 不必再复查，更不会把它判死。
      if (state.owner_runtime === runtimeId()) continue;
      scheduleOwnerRecheck(id, state.owner_heartbeat_at ?? 0);
    }
  }

  /**
   * 把「属主已失联」落盘：暂停（host_restarted），并清掉不可能回来的在飞委派。
   * **同步**写：restore() 在引擎创建时调用，调用方读完状态就要看到结果；
   * 这个实例不在本运行时的 driving 集合里，没有同实例的并发写要排队。
   */
  function markOwnerLost(instId: string): void {
    markOwnerLostLocked(instId);
  }

  /**
   * 已在实例锁内的版本。`beatAt` 是**快速复查**用的观察点：复查时心跳还没过 TTL，
   * 不能再用 `ownerAlive` 挡；判据换成「心跳是否越过复查前看到的那一下」。
   */
  function markOwnerLostLocked(instId: string, beatAt?: number): void {
    try {
      const fresh = readState(instId);
      if (!fresh || !needsOwner(fresh)) return;
      if (beatAt !== undefined ? (fresh.owner_heartbeat_at ?? 0) > beatAt : ownerAlive(fresh)) return;
      fresh.delegations = [];
      fresh.paused = true;
      fresh.pause_reason = "host_restarted";
      if (fresh.program?.status === "running") fresh.program.status = "infra";
      pushHistory(fresh, "interrupted", "owner_heartbeat_stale");
      logPause(instId, fresh, "host_restarted", { detail: "owner_heartbeat_stale" });
      writeState(fresh, instId);
      notify(fresh, "⏸ 已中断：驱动这个实例的运行时不在了（宿主重启或进程退出）。状态与产出都保留；用 `/ralphflow-continue` 继续当前步骤。", "⏸ 已中断：属主运行时失联");
      log("warn", "owner_lost", { instId });
    } catch (e) {
      log("warn", "owner_lost_check_failed", { instId, error: msg(e) });
    }
  }

  /**
   * 快速复查：等一个刷新窗口，心跳还没有往前走，才判属主已死。
   * 定时器 unref；实例被继续/暂停/结束时条件自然不成立，复查是空操作。
   */
  function scheduleOwnerRecheck(instId: string, beatAt: number): void {
    const delay = ownerRecheckMs();
    if (delay <= 0) return;
    const timer = setTimeout(() => {
      void withStateLock(instId, () => {
        try {
          const fresh = readState(instId);
          if (!fresh || !needsOwner(fresh)) return;
          markOwnerLostLocked(instId, beatAt);
        } catch (e) {
          log("warn", "owner_recheck_failed", { instId, error: msg(e) });
        }
      });
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  /** Read-only UI projection; never persists derived phase or advances an instance. */
  function uiStatus(sessionId: string): { status: WorkflowStatus | null; error: string | null } {
    let info = listInstances().find((i) => i.state.owner_session === sessionId);
    if (!info) {
      // An archive failure retains an inactive state; keep that failure visible to its owner.
      try {
        for (const entry of fs.readdirSync(instancesDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const state = readState(entry.name);
          if (state && !state.active && state.owner_session === sessionId && (!info || state.started_at > info.state.started_at)) {
            info = { id: entry.name, state };
          }
        }
      } catch {}
    }
    if (!info) return { status: null, error: null };
    const { id, state } = info;
    const wf = loadWorkflow(state.workflow_name).def;
    const step = wf?.steps.find((s) => s.id === state.current_step);
    const stage = !state.active || !wf || !step ? "unavailable" : state.paused ? "paused" : pendingDoDelivery.has(id) ? "switching"
      : state.program?.status === "running" ? "program"
      : state.delegations.length > 0 ? "verifying"
      : state.do_submitted && step && wf && atOpenGate(wf, state, step) ? "gate"
      : state.do_submitted ? "switching" : "executing";
    const total = step ? Math.max(voterCountOf(step), stepHasVerification(step) ? 1 : 0) : 0;
    // 每一票带上**它自己**的检查依据：状态弹层要能看出验证者在查什么，而不只是「通过/未通过」。
    const criterionOf = (index: number): string | undefined => (step?.check ?? step?.check_voting?.[index]?.check)?.trim() || undefined;
    const votes: WorkflowStatus["votes"] = state.do_submitted ? Array.from({ length: total }, (_, index) => {
      const verdict = state.verdicts.find((v) => verdictBelongsToStep(v, state.current_step) && (total === 1 || v.check_index === index));
      const running = state.delegations.some((d) => total === 1 || d.check_index === index);
      const check = criterionOf(index);
      return { index: index + 1, status: verdict?.status ?? (running ? "running" : "pending"), reason: verdict?.reason.slice(0, 500) ?? "", ...(check ? { check } : {}) };
    }) : [];
    const hint = stage === "unavailable" ? "状态或报告不可用，请用 /ralphflow-doctor 检查。" : stage === "switching" ? "正在切换步骤或准备本步上下文。" : stage === "executing" ? "执行阶段，等待本步交卷。"
      : (nextActionHint(state, id, step) ?? "").replace(/\*\*/g, "");
    return { status: { id, workflow: state.workflow_name, task: state.user_task.slice(0, 2000), step: state.current_step,
      stage, hint, failures: state.fail_count, maxFailures: step?.max_fail_count ?? 0, updatedAt: state.updated_at, report: null,
      steps: (wf?.steps ?? []).map((s) => ({ id: s.id, description: s.desc ?? "", current: s.id === state.current_step, failures: failCountOf(state, s.id) })),
      ...(state.program ? { program: { status: state.program.status, command: JSON.stringify(state.program.argv) } } : {}),
      votes, recent: state.history.slice(-5).map((h) => ({ step: h.step ?? "", event: h.event, detail: h.detail ?? "" })),
    }, error: statusErrors.get(id) ?? (!wf ? "工作流定义暂不可读取。" : !step ? "当前步骤已不在工作流定义中。" : null) };
  }

  /** Resolve only an exact trusted report id, never a browser-supplied filesystem path. */
  function uiReport(ref: WorkflowUiRef): WorkflowStatus | null {
    if (!/^[a-zA-Z0-9_-]+$/.test(ref.runId) || ref.reportRef !== reportPathOf(ref.runId)) return null;
    let report: HistoryInfo;
    try { report = parseReportHeader(ref.reportRef, ref.runId, fs.readFileSync(path.join(reportsDir, `${ref.runId}.md`), "utf-8")); }
    catch { return null; }
    if (!report.parsed || report.id !== ref.runId || report.statusLabel !== (ref.ended === "done" ? "完成" : "取消")) return null;
    return { id: ref.runId, workflow: report.workflow ?? "Ralph Flow", task: report.task ?? "", step: "",
      stage: ref.ended, hint: "运行已结束，报告与产出已归档。", failures: 0, maxFailures: 0,
      updatedAt: report.endedAt ?? "", report: report.relPath, steps: [], votes: [], recent: [] };
  }

  return {
    root, instancesDir, workflowsDir, reportsDir, projectDir,
    ensureLayout, listWorkflows, loadWorkflow,
    readState, listInstances, listHistory, instanceDir,
    artifactsDirOf, artifactsDisplayDirOf, reportPathOf, destroyInstance,
    start, onSubmit, noteAssistantText, remindToSubmit, pauseForUserStop, continueInstance, resetCurrent, rewindTo, cancelInstance, statusOf, listAll, restore, diagnose, viewerCatalog,
    activeInstanceOfSession, uiStatus, uiReport,
  };
}

export type Engine = ReturnType<typeof createEngine>;

function msg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/**
 * 会话 id 的**可辨认**短形式。
 *
 * dsh 的会话 id 一律以 `session-` 开头，所以 `slice(0, 8)` 会把每一个实例都显示成
 * `session-`——列表里那一行等于没写。这里保留前缀、截 uuid 的首段。
 */
function shortSessionId(id: string): string {
  const head = "session-";
  const rest = id.startsWith(head) ? id.slice(head.length) : id;
  return rest.length > 8 ? `${id.startsWith(head) ? head : ""}${rest.slice(0, 8)}…` : id;
}

/**
 * 归一化 ports.verify 的返回（判定是不可信的外部输入）。
 * 缺字段/坏 status 一律按 infra（fail-closed，绝不默认通过）；补齐 step_id/ts/reason，
 * 避免下游 `verdict.reason.slice()` 之类的访问把 async 链抛成未处理拒绝。
 */
function normalizeVerdict(v: Verdict | undefined | null, stepId: string, checkIndex: number): Verdict {
  const raw = (v ?? {}) as Partial<Verdict>;
  const status = raw.status === "passed" || raw.status === "failed" || raw.status === "infra" ? raw.status : "infra";
  return {
    check_index: typeof raw.check_index === "number" ? raw.check_index : checkIndex,
    status,
    reason: typeof raw.reason === "string" ? raw.reason : `验证者未返回可解析的判定（原始 status=${String(raw.status)}）。`,
    step_id: typeof raw.step_id === "string" && raw.step_id ? raw.step_id : stepId,
    ts: typeof raw.ts === "string" && raw.ts ? raw.ts : new Date().toISOString(),
    ...(raw.agent_id !== undefined ? { agent_id: String(raw.agent_id) } : {}),
  };
}

export const BUILTIN_WORKFLOWS = ["loop", "spec"];
