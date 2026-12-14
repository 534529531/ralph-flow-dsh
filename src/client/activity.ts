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
} from "@deepseek-ai/dsh-client-ui-session-panel/client";
import type { WorkflowStage, WorkflowStatus } from "../status-contract.js";
import { connectionNotice, type ConnectionState } from "./connection.js";
import type { ClientStatus } from "./status-source.js";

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

const stageLabels: Readonly<Record<WorkflowStage, string>> = {
  executing: "执行中",
  verifying: "独立验证中",
  switching: "切换步骤中",
  gate: "等待你放行",
  paused: "已暂停",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败",
  unavailable: "状态不可用",
};

/** Returned votes, used only to describe live verification progress in one line. */
function verificationProgress(status: WorkflowStatus): string {
  if (status.stage !== "verifying" || status.votes.length === 0) return "";
  const returned = status.votes.filter((vote) => vote.status !== "pending" && vote.status !== "running").length;
  return ` ${returned}/${status.votes.length}`;
}

/**
 * One read-only activity item. Deliberately omits `onStop` and `action`: the row
 * reports state, while every instance control stays in the conversation surface.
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
    details: {
      title: `${status.workflow} · ${status.step}`,
      statusText: label,
      description: [
        status.task,
        `第 ${status.failures + 1} 轮 · 返工 ${status.failures} 次`,
        ...(status.report ? [`报告：${status.report}`] : []),
        ...(notice.message ? [`连接：${notice.message}`] : []),
      ],
    },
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
