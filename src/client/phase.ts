/**
 * 阶段投影（纯函数）：把状态面的事实翻译成查看器步骤卡上的芯片。
 *
 * 为什么单独一层：步骤卡过去不论 DO 还是 CHECK 都写「执行中」，光看查看器分不出
 * 当前在哪个阶段。这里把「哪个阶段、什么状态、什么语气」集中成一份映射，界面只负责画。
 *
 * 语气只有五种，语义固定：run = 在飞、done = 已通过、wait = 等你、fault = 失败、
 * off = 未开始。在飞用业务色（有彩色），不是品牌色 —— 品牌色是黑白中性色，
 * 夜间模式下整张查看器会退化成纯黑白。
 *
 * 边界：不读实例状态、不碰时间、不产生副作用；没有运行状态时只说结构，不猜进度。
 */
import type { WorkflowStatus } from "../status-contract.js";

export type PhaseTone = "run" | "done" | "wait" | "fault" | "off";
export interface PhaseChip { label: string; tone: PhaseTone }

const DO_RUNNING: PhaseChip = { label: "DO · 执行中", tone: "run" };
const DO_SUBMITTED: PhaseChip = { label: "DO · 已交卷", tone: "done" };
const CHECK_IDLE: PhaseChip = { label: "CHECK · 待验证", tone: "off" };
const CHECK_RUNNING: PhaseChip = { label: "CHECK · 验证中", tone: "run" };
const CHECK_PASSED: PhaseChip = { label: "CHECK · 已通过", tone: "done" };

/** 当前步：先 DO 后 CHECK，一眼看出引擎在哪个阶段。 */
export function flowPhaseChips(flow: WorkflowStatus): PhaseChip[] {
  const total = flow.votes.length;
  const returned = flow.votes.filter((vote) => vote.status === "passed" || vote.status === "failed" || vote.status === "infra").length;
  const submitted: PhaseChip[] = [DO_SUBMITTED];
  if (flow.program?.status === "passed") submitted.push({ label: "程序验证通过", tone: "done" });
  switch (flow.stage) {
    case "executing":
      return total > 0 ? [DO_RUNNING, CHECK_IDLE] : [DO_RUNNING];
    case "program":
      return [DO_SUBMITTED, { label: "程序验证中", tone: "run" }];
    case "verifying":
      return [...submitted, total > 1 ? { ...CHECK_RUNNING, label: `CHECK · 验证中 ${returned}/${total}` } : CHECK_RUNNING];
    case "gate":
      return [...submitted, ...(total ? [CHECK_PASSED] : []), { label: "等待你放行", tone: "wait" }];
    // switching 既可能是「本步刚拿到 DO 投递」，也可能是「判定齐了正在推进」：
    // 只有票已存在才敢说 DO 已交卷，否则只说切换中。
    case "switching":
      return total > 0 ? [DO_SUBMITTED, CHECK_PASSED] : [{ label: "切换步骤中", tone: "run" }];
    case "paused":
      return [{ label: "已暂停", tone: "wait" }];
    case "done":
      return [{ label: "已完成", tone: "done" }];
    case "cancelled":
      return [{ label: "已取消", tone: "off" }];
    case "failed":
      return [{ label: "失败", tone: "fault" }];
    default:
      return [{ label: "状态不可用", tone: "off" }];
  }
}

/** 步骤详情顶部状态条：把阶段翻成查看器的状态枚举，别让详情永远显示「在飞」。 */
export function flowPanelStatus(flow: WorkflowStatus | null, current: boolean): string {
  if (!current || !flow) return "pending";
  switch (flow.stage) {
    case "program":
    case "verifying": return "verifying";
    case "gate":
    case "paused": return "waiting";
    case "done": return "completed";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    default: return "running";
  }
}
