/**
 * 工作流活动：把属主会话的当前实例投影成宿主 Session Panel 的只读条目。
 *
 * 为什么单独一层：条目只呈现阶段与进度，不承载停止、取消、暂停或放行——
 * 这些控制动作仍只经对话与斜杠命令。映射与快照稳定化放在这里，注册与宿主
 * 服务等待放在 `registerWorkflowActivity`，界面本身由宿主绘制。
 *
 * 边界：不读实例目录、不碰时间、不产生副作用；没有实例时返回空列表，由宿主
 * 隐藏整个工作流活动分组。
 */
import type { Context } from "@deepseek-ai/cordis";
import type {
  SessionPanelActivities,
  SessionPanelActivityItem,
  SessionPanelActivityItemDetails,
} from "@deepseek-ai/dsh-client-ui-session-panel/client";
import type { WorkflowStage, WorkflowStatus } from "../status-contract.js";
import { connectionNotice, type ConnectionState } from "./connection.js";
import type { ClientStatus } from "./status-source.js";
import { VIEWER_KIND } from "./viewer-contract.js";

export const WORKFLOW_ACTIVITY_ID = "ralphflow";
export const WORKFLOW_ACTIVITY_ORDER = 120;
export const WORKFLOW_ACTIVITY_TITLE = "工作流活动";

export type ActivityItemStatus = SessionPanelActivityItem["status"];

/**
 * 阶段到宿主原生状态的固定映射（工单 #54）：
 * 执行 / 验证 / 切换 = 运行中；审查门 / 暂停 = 需要处理；完成 = 已完成；
 * 取消 = 已取消；失败与建连前不可用 = 失败。
 */
export const ACTIVITY_STATUS_BY_STAGE: Readonly<Record<WorkflowStage, ActivityItemStatus>> = {
  executing: "running",
  program: "running",
  verifying: "running",
  switching: "running",
  gate: "attention",
  paused: "attention",
  done: "done",
  cancelled: "canceled",
  failed: "failed",
  unavailable: "failed",
};

export function activityStatusOf(stage: WorkflowStage): ActivityItemStatus {
  return ACTIVITY_STATUS_BY_STAGE[stage];
}

export const stageLabels: Readonly<Record<WorkflowStage, string>> = {
  executing: "执行中",
  program: "程序验证中",
  verifying: "独立验证中",
  switching: "切换步骤中",
  gate: "等待你放行",
  paused: "已暂停",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败",
  unavailable: "状态不可用",
};

export function stageLabelOf(stage: WorkflowStage): string {
  return stageLabels[stage];
}

/** 轮次：同一实例的当前回合 = 已返工次数 + 1。悬停摘要与展开详情共用这一种说法。 */
export function activityRoundLabel(status: WorkflowStatus): string {
  return `第 ${status.failures + 1} 轮 · 返工 ${status.failures} 次`;
}

/**
 * 悬停摘要卡（宿主原生 HoverCard）：只给当前步骤与轮次，展开后才看完整取证。
 * 这里刻意不塞步骤链、投票或轨迹——悬停卡是快速预览，不是第二个详情面板。
 * 连接结局只经 `connectionNotice` 一种说法进入卡片，与查看器横幅保持同句。
 */
export function activityDetailsOf(
  status: WorkflowStatus,
  connection: ConnectionState = "live",
): SessionPanelActivityItemDetails {
  const notice = connectionNotice(connection);
  return {
    title: `${status.workflow} · ${status.step}`,
    statusText: stageLabelOf(status.stage),
    description: [
      activityRoundLabel(status),
      status.task,
      ...(status.report ? [`报告：${status.report}`] : []),
      ...(notice.message ? [`连接：${notice.message}`] : []),
    ],
  };
}

/** Returned votes, used only to describe live verification progress in one line. */
function verificationProgress(status: WorkflowStatus): string {
  if (status.stage !== "verifying" || status.votes.length === 0) return "";
  const returned = status.votes.filter((vote) => vote.status !== "pending" && vote.status !== "running").length;
  return ` ${returned}/${status.votes.length}`;
}

/**
 * One read-only activity item. Its only interaction is an in-place `expand`; it
 * deliberately omits `onStop` and `contextMenu`, because every instance control
 * stays in the conversation surface.
 *
 * The connection suffix and the banner line both come from `connectionNotice`, so
 * the activity row says exactly what the viewer banner says (终结 EOF is offline,
 * not forever "resyncing").
 */
export function activityItemOf(
  status: WorkflowStatus,
  connection: ConnectionState = "live",
): SessionPanelActivityItem {
  const label = stageLabels[status.stage];
  const notice = connectionNotice(connection);
  const suffix = notice.label ? ` · ${notice.label}` : "";
  return {
    id: status.id,
    status: activityStatusOf(status.stage),
    text: `${status.workflow} · ${status.step} · ${label}${verificationProgress(status)}${suffix}`,
    // No machine epoch is exposed by the status contract; `null` keeps the host
    // from synthesizing a trailing time that would change on every observation.
    time: null,
    // The row expands in place; it never navigates away from the conversation.
    action: { kind: "expand" },
    details: activityDetailsOf(status, connection),
  };
}

/** The empty projection is one frozen array so an idle Session keeps a stable reference. */
export const NO_ACTIVITY_ITEMS: readonly SessionPanelActivityItem[] = Object.freeze([]);

/** The read-only slice of the shared status source the activity observer needs. */
export interface ActivityStatusSource {
  getSnapshot(): ClientStatus;
  subscribe(listener: () => void): () => void;
}

export interface WorkflowActivitySnapshot {
  getSnapshot(): readonly SessionPanelActivityItem[];
  subscribe(listener: () => void): () => void;
}

/**
 * Observe one Session's workflow activity with a reference-stable snapshot.
 *
 * The host activity hub compares snapshots by reference; rebuilding the item list
 * on every read would look like a change forever. Rebuild only when the status
 * object identity or the connection outcome moves (the row carries the connection
 * banner), and keep one frozen empty array when there is no instance.
 */
export function createWorkflowActivitySnapshot(source: ActivityStatusSource): WorkflowActivitySnapshot {
  let observed: WorkflowStatus | null | undefined;
  let observedConnection: ConnectionState | undefined;
  let items = NO_ACTIVITY_ITEMS;
  return {
    getSnapshot() {
      const { status, connection } = source.getSnapshot();
      if (status !== observed || connection !== observedConnection) {
        observed = status;
        observedConnection = connection;
        items = status ? [activityItemOf(status, connection)] : NO_ACTIVITY_ITEMS;
      }
      return items;
    },
    subscribe: (listener) => source.subscribe(listener),
  };
}

/**
 * Register the read-only activity after the host exposes `sessionPanelActivities`.
 * Injection waits for the service (startup and hot reload), so registration never
 * races the Session Panel provider; the disposer follows the caller's effect scope.
 */
export function registerWorkflowActivity(
  ctx: Context,
  sourceFor: (sessionId: string) => ActivityStatusSource,
): void {
  ctx.inject(["sessionPanelActivities"], (scope) => {
    const activities: SessionPanelActivities = scope.sessionPanelActivities;
    scope.effect(() => activities.register({
      id: WORKFLOW_ACTIVITY_ID,
      order: WORKFLOW_ACTIVITY_ORDER,
      title: () => WORKFLOW_ACTIVITY_TITLE,
      // One process, not a countable roster: no redundant "1" on the Session Island.
      uncounted: true,
      observe: (sessionId) => createWorkflowActivitySnapshot(sourceFor(sessionId)),
    }), "ralphflow: session panel activity");
  });
}

/** 连接状态横幅：与查看器共用 `connectionNotice` 的同一句文案；终结 EOF 不再说重同步。 */
export interface ConnectionBanner {
  kind: "live" | "wait" | "error";
  text: string;
}

export function connectionBanner(connection: ClientStatus["connection"], error: string | null): ConnectionBanner {
  if (connection === "live") return { kind: "live", text: "实时状态已连接，实例推进时自动更新。" };
  const notice = connectionNotice(connection);
  return {
    kind: connection === "connecting" ? "wait" : "error",
    text: notice.message ?? error ?? "连接中断",
  };
}

/** 验证票状态的中文标签；展开详情与测试共用同一份说法。 */
export const voteStatusLabels: Readonly<Record<WorkflowStatus["votes"][number]["status"], string>> = {
  pending: "待投",
  running: "验证中",
  passed: "通过",
  failed: "不通过",
  infra: "基础设施故障",
};

/** Clipboard 的最小接口：只声明用到的能力，浏览器与测试替身都能满足。 */
export interface ClipboardWriter {
  writeText(text: string): Promise<void>;
}

/**
 * 把精确报告路径写进剪贴板。没有报告、没有剪贴板能力或写入被拒绝都只是返回
 * `false`：复制是便利动作，不能拖垮只读详情。
 */
export async function copyReportPath(
  report: string | null,
  clipboard?: ClipboardWriter | null,
): Promise<boolean> {
  if (typeof report !== "string" || report.trim() === "") return false;
  let writer = clipboard;
  if (!writer) {
    try { writer = typeof navigator === "undefined" ? undefined : navigator.clipboard; }
    catch { return false; }
  }
  if (!writer || typeof writer.writeText !== "function") return false;
  try {
    await writer.writeText(report);
    return true;
  } catch {
    return false;
  }
}

type SidebarNavigator = { openTab(kind: string): void };

/** Lazily resolve the right sidebar service; a missing service is a capability gap, not a crash. */
function sidebarNavigator(ctx: Context): SidebarNavigator | undefined {
  try {
    const face = ctx as unknown as { get?: (name: string) => unknown; sidebarRight?: unknown };
    const service = face.get?.("sidebarRight") ?? face.sidebarRight;
    if (!service || typeof (service as SidebarNavigator).openTab !== "function") return undefined;
    return service as SidebarNavigator;
  } catch {
    return undefined;
  }
}

/**
 * Open and focus the read-only viewer tab through the host right sidebar service.
 * Returns whether a navigation was issued; the caller only dismisses an overlay
 * after a successful open. Every failure (service absent, tab type not
 * registered, host throwing) degrades to a no-op instead of crashing the panel.
 */
export function openViewerTab(ctx: Context): boolean {
  const service = sidebarNavigator(ctx);
  if (!service) return false;
  try {
    service.openTab(VIEWER_KIND);
    return true;
  } catch {
    return false;
  }
}
