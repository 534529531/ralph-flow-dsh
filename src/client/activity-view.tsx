/**
 * 工作流活动的只读展开详情与行尾快捷入口。
 *
 * 为什么单独一层：`activity.ts` 只做状态契约与纯映射，组件树需要 React；把两者
 * 分开后映射可以单独被测试，组件只在宿主真正展开条目时才惰性渲染。
 *
 * 边界：详情复用调用方给的同一份状态源（与查看器、输入区同源），不新开轮询、
 * 不复制下一动作逻辑；只出现“复制报告路径”和“打开查看器”两个便利动作，停止、
 * 取消、暂停、继续与放行仍只经对话与斜杠命令。
 */
import { useState, useSyncExternalStore } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { WorkflowStatus } from "../status-contract.js";
import {
  WORKFLOW_ACTIVITY_ID, activityRoundLabel, connectionBanner, copyReportPath,
  openViewerTab, stageLabelOf, voteStatusLabels, type ActivityStatusSource,
} from "./activity.js";

export const ACTIVITY_CONTENT_SLOT = "conversation.session.panel.activity.item.content";
export const ACTIVITY_ACTIONS_SLOT = "conversation.session.panel.activity.item.actions";

const VOTE_TONE: Readonly<Record<WorkflowStatus["votes"][number]["status"], string>> = {
  pending: "off",
  running: "run",
  passed: "done",
  failed: "fault",
  infra: "fault",
};

const STAGE_TONE: Readonly<Record<WorkflowStatus["stage"], string>> = {
  executing: "run",
  program: "run",
  verifying: "run",
  switching: "run",
  gate: "wait",
  paused: "wait",
  done: "done",
  cancelled: "off",
  failed: "fault",
  unavailable: "fault",
};

export interface ActivityContentProps {
  sessionId: string;
  itemId: string;
  source: ActivityStatusSource;
}

export interface ActivityActionsProps {
  sessionId: string;
  itemId: string;
  status: string;
  dismissOverlay: () => void;
  openViewer: () => boolean;
}

/** One shared, idempotent stylesheet; the host owns the row, we only draw the expanded body. */
export function injectActivityCss(): void {
  if (typeof document === "undefined" || document.querySelector("style[data-ralphflow-activity-css]") !== null) return;
  const style = document.createElement("style");
  style.dataset.ralphflowActivityCss = "";
  style.textContent = activityCss;
  document.head.appendChild(style);
}

export const activityCss = `
.ralphflow-activity { display: grid; gap: 10px; min-width: 0; margin: 0 6px 8px; padding: 12px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: var(--dsh-content-font-size-secondary, var(--dsw-font-xs-13-font-size)); line-height: 1.6; overflow-wrap: anywhere; }
.ralphflow-activity * { box-sizing: border-box; }
.ralphflow-activity .ra-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; padding-bottom: 6px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.ralphflow-activity .ra-kicker { color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); font-weight: 700; letter-spacing: .07em; text-transform: uppercase; }
.ralphflow-activity .ra-head-meta { display: inline-flex; align-items: center; gap: 6px; flex: none; min-width: 0; }
.ralphflow-activity .ra-round { flex: none; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxxs-11-font-size); white-space: nowrap; }
.ralphflow-activity .ra-banner { display: flex; align-items: center; gap: 7px; padding: 6px 9px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: 1.5; }
.ralphflow-activity .ra-banner::before { content: ""; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-success-primary); }
.ralphflow-activity .ra-banner[data-kind="wait"]::before { background: var(--dsw-alias-state-warn-primary); }
.ralphflow-activity .ra-banner[data-kind="error"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); outline: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, var(--dsw-alias-border-l1)); outline-offset: -1px; }
.ralphflow-activity .ra-banner[data-kind="error"]::before { background: var(--dsw-alias-state-error-primary); }
.ralphflow-activity .ra-section { display: grid; gap: 5px; min-width: 0; }
.ralphflow-activity .ra-label { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); font-weight: 700; letter-spacing: .07em; text-transform: uppercase; }
.ralphflow-activity .ra-note { margin: 0; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: 1.55; }
.ralphflow-activity .ra-task { margin: 0; white-space: pre-wrap; color: var(--dsw-alias-label-primary); font-size: var(--dsw-font-xxs-12-font-size); line-height: 1.6; }
.ralphflow-activity .ra-steps, .ralphflow-activity .ra-votes, .ralphflow-activity .ra-recent { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
.ralphflow-activity .ra-step { display: flex; align-items: baseline; gap: 7px; min-width: 0; padding: 3px 6px; border-radius: var(--dsw-radius-sm); }
.ralphflow-activity .ra-step[data-ralphflow-step-current="true"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 9%, transparent); }
.ralphflow-activity .ra-step-index { flex: none; color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); font-variant-numeric: tabular-nums; }
.ralphflow-activity .ra-step-text { flex: 1; min-width: 0; font-size: var(--dsw-font-xxs-12-font-size); }
.ralphflow-activity .ra-chip { flex: none; padding: 1px 6px; border-radius: var(--dsw-radius-xl); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 12%, transparent); color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxxs-11-font-size); font-weight: 600; line-height: 1.6; white-space: nowrap; }
.ralphflow-activity .ra-chip[data-tone="run"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); color: var(--dsw-alias-state-business-primary); }
.ralphflow-activity .ra-chip[data-tone="done"] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); color: var(--dsw-alias-state-success-primary); }
.ralphflow-activity .ra-chip[data-tone="wait"] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 15%, transparent); color: var(--dsw-alias-state-warn-primary); }
.ralphflow-activity .ra-chip[data-tone="fault"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent); color: var(--dsw-alias-state-error-primary); }
.ralphflow-activity .ra-chip[data-tone="off"] { opacity: .65; }
.ralphflow-activity .ra-vote, .ralphflow-activity .ra-trace { display: grid; gap: 2px; padding: 4px 6px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); }
.ralphflow-activity .ra-vote-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ralphflow-activity .ra-vote-who { color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); font-weight: 700; letter-spacing: .04em; white-space: nowrap; }
.ralphflow-activity .ra-vote-check, .ralphflow-activity .ra-vote-reason, .ralphflow-activity .ra-trace-detail { color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-xxs-12-font-size); line-height: 1.55; white-space: pre-wrap; }
.ralphflow-activity .ra-trace-head { color: var(--dsw-alias-label-tertiary); font-size: var(--dsw-font-xxxs-11-font-size); letter-spacing: .02em; }
.ralphflow-activity .ra-report { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.ralphflow-activity .ra-report code { flex: 1; min-width: 0; padding: 5px 7px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: var(--dsw-font-xxxs-11-font-size); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.ralphflow-activity .ra-copy { flex: none; height: 26px; padding: 0 8px; border: 0; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 12%, transparent); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: var(--dsw-font-xxxs-11-font-size); font-weight: 600; line-height: 1; cursor: pointer; }
.ralphflow-activity .ra-copy:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 20%, transparent); }
.ralphflow-activity .ra-copy:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
.ralphflow-activity-open { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 24px; height: 24px; margin-inline-end: 4px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.ralphflow-activity-open:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent); color: var(--dsw-alias-label-primary); }
.ralphflow-activity-open:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
@media (prefers-reduced-motion: reduce) { .ralphflow-activity .ra-copy, .ralphflow-activity-open { transition: none; } }
`;

/** The expanded body: lazy, read-only, and subscribed to the same source as the row. */
export function ActivityContent({ itemId, source }: ActivityContentProps) {
  injectActivityCss();
  const { status, connection, error } = useSyncExternalStore(
    source.subscribe, source.getSnapshot, source.getSnapshot,
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  if (!status) {
    return <div className="ralphflow-activity" data-ralphflow-activity-details={itemId}>
      <p className="ra-note">当前没有可显示的实例。</p>
    </div>;
  }
  const banner = connectionBanner(connection, error);
  const copy = () => {
    void copyReportPath(status.report).then((ok) => setCopyState(ok ? "copied" : "failed"));
  };
  return <div className="ralphflow-activity" data-ralphflow-activity-details={itemId} data-ralphflow-readonly="true">
    <div className="ra-head">
      <span className="ra-kicker">{status.workflow} · 只读详情</span>
      <span className="ra-head-meta">
        <span className="ra-chip" data-tone={STAGE_TONE[status.stage]}>{stageLabelOf(status.stage)}</span>
        <span className="ra-round">{activityRoundLabel(status)}</span>
      </span>
    </div>
    <div className="ra-banner" data-kind={banner.kind} data-ralphflow-connection={connection} role="status">{banner.text}</div>
    <section className="ra-section">
      <h3 className="ra-label">任务说明</h3>
      <p className="ra-task">{status.task || "（没有任务说明）"}</p>
    </section>
    <section className="ra-section">
      <h3 className="ra-label">步骤链</h3>
      {status.steps.length === 0 ? <p className="ra-note">暂无步骤链。</p> : <ol className="ra-steps">
        {status.steps.map((step, index) => <li key={`${index}-${step.id}`} className="ra-step"
          data-ralphflow-step={step.id} data-ralphflow-step-current={step.current ? "true" : "false"}
          data-ralphflow-step-failures={String(step.failures)}>
          <span className="ra-step-index">{String(index + 1).padStart(2, "0")}</span>
          <span className="ra-step-text">{step.description || step.id}</span>
          {step.current ? <span className="ra-chip" data-tone="run">当前</span> : null}
          {step.failures > 0 ? <span className="ra-chip" data-tone="fault">返工 {step.failures} 次</span> : null}
        </li>)}
      </ol>}
    </section>
    {status.program && <section className="ra-section">
      <h3 className="ra-label">程序验证</h3>
      <div className="ra-vote">
        <span className="ra-chip" data-tone={VOTE_TONE[status.program.status]}>{voteStatusLabels[status.program.status]}</span>
        <code className="ra-vote-check">{status.program.command}</code>
      </div>
    </section>}
    <section className="ra-section">
      <h3 className="ra-label">实时验证投票</h3>
      {status.votes.length === 0 ? <p className="ra-note">尚无验证票。</p> : <ul className="ra-votes">
        {status.votes.map((vote) => <li key={vote.index} className="ra-vote" data-ralphflow-vote={String(vote.index)} data-vote-status={vote.status}>
          <div className="ra-vote-head">
            <span className="ra-vote-who">验证者 {vote.index}</span>
            <span className="ra-chip" data-tone={VOTE_TONE[vote.status]}>{voteStatusLabels[vote.status]}</span>
          </div>
          {vote.check ? <span className="ra-vote-check">{vote.check}</span> : null}
          {vote.reason ? <span className="ra-vote-reason">{vote.reason}</span> : null}
        </li>)}
      </ul>}
    </section>
    <section className="ra-section">
      <h3 className="ra-label">最近轨迹</h3>
      {status.recent.length === 0 ? <p className="ra-note">暂无轨迹。</p> : <ol className="ra-recent">
        {status.recent.slice().reverse().map((trace, index) => <li key={`${index}-${trace.event}`} className="ra-trace" data-ralphflow-trace={trace.event}>
          <span className="ra-trace-head">{trace.step} · {trace.event}</span>
          <span className="ra-trace-detail">{trace.detail}</span>
        </li>)}
      </ol>}
    </section>
    <section className="ra-section">
      <h3 className="ra-label">报告</h3>
      {status.report ? <div className="ra-report">
        <code data-ralphflow-report-path>{status.report}</code>
        <button type="button" className="ra-copy" data-ralphflow-copy-report={status.report}
          onClick={copy}>{copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制路径"}</button>
      </div> : <p className="ra-note">运行结束后生成报告路径。</p>}
    </section>
  </div>;
}

/** Row-end shortcut: open and focus the read-only viewer, or do nothing if the service is absent. */
export function ActivityActions({ itemId, openViewer, dismissOverlay }: ActivityActionsProps) {
  injectActivityCss();
  return <button type="button" className="ralphflow-activity-open" data-ralphflow-open-viewer={itemId}
    title="打开查看器（只读）" aria-label="打开并聚焦 RalphFlow 查看器（只读）"
    onClick={() => { if (openViewer()) dismissOverlay(); }}>
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M1.5 2.5h9M1.5 6h9M1.5 9.5h9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  </button>;
}

interface SlotFace {
  slots?: {
    inject(name: string, factory: () => () => void): void;
    register(props: Record<string, unknown>, component: unknown): () => void;
  };
}

/**
 * Register the two keyed surfaces of the read-only activity: the lazy expanded
 * body and the row-end viewer shortcut. Both are keyed by the activity id; the
 * content receives the Session's shared status source, and the action resolves
 * the right sidebar lazily on click so a missing service cannot break rendering.
 */
export function registerWorkflowActivityViews(
  ctx: Context,
  sourceFor: (sessionId: string) => ActivityStatusSource,
): void {
  const face = ctx as unknown as SlotFace;
  if (!face.slots) return;
  // The host owns these slots. An older host without them should lose the extra
  // surface, not the whole client plugin: registration failures degrade quietly.
  try {
    face.slots.inject(ACTIVITY_CONTENT_SLOT, () => face.slots!.register({
      name: ACTIVITY_CONTENT_SLOT,
      key: WORKFLOW_ACTIVITY_ID,
      inject: (sessionId: string) => ({ source: sourceFor(sessionId) }),
    }, ActivityContent));
  } catch {}
  try {
    face.slots.inject(ACTIVITY_ACTIONS_SLOT, () => face.slots!.register({
      name: ACTIVITY_ACTIONS_SLOT,
      key: WORKFLOW_ACTIVITY_ID,
      inject: () => ({ openViewer: () => openViewerTab(ctx) }),
    }, ActivityActions));
  } catch {}
}
