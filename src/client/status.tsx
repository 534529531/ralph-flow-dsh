/**
 * 工作流状态的客户端装配：输入区提示、只读查看器与只读工作流活动。
 *
 * 旧顶栏自建胶囊、文档门户浮层、几何定位与外部点击关闭已按 ADR-0002 退役；
 * 阶段状态现在由宿主 Session Panel
 * 的只读**工作流活动**承载，面板收起时由宿主 Session Island 自动投影。
 *
 * 边界：不提供停止、取消、暂停或放行；这些动作只经对话与斜杠命令。
 */
import { StateDot } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { Context } from "@deepseek-ai/cordis";
import { registerViewerTab } from "./viewer.js";
import { registerWorkflowActivity } from "./activity.js";
import { registerWorkflowActivityViews } from "./activity-view.js";
import { statusRemote, type WorkflowStage } from "../status-contract.js";
import { createStatusSource, type ClientStatus } from "./status-source.js";

/** The only stages that need the user to act. The input-area prompt appears for these and only these. */
const actionStages: ReadonlySet<WorkflowStage> = new Set(["gate", "paused"]);
const whole = (s: ClientStatus) => s;
type Props = {
  useWorkflowStatus: <T>(selector: (s: ClientStatus) => T) => T;
};

/** One shared, idempotent stylesheet; no timers or per-instance style nodes. */
export function injectStatusCss(): void {
  if (typeof document === "undefined" || document.querySelector("style[data-ralphflow-status-css]") !== null) return;
  const style = document.createElement("style");
  style.dataset.ralphflowStatusCss = "";
  style.textContent = statusCss;
  document.head.appendChild(style);
}
injectStatusCss();

function StatusDot({ stage }: { stage: WorkflowStage }) {
  const state = stage === "done" ? "done" : stage === "gate" || stage === "paused" ? "warning"
    : stage === "unavailable" || stage === "failed" ? "error" : stage === "cancelled" ? "idle" : "ongoing";
  return <StateDot state={state} className="ralphflow-status-dot" />;
}

/** Input-area prompt: present exactly while the user must act (review gate or paused). */
function WorkflowStatusAction({ useWorkflowStatus }: Props) {
  const { status } = useWorkflowStatus(whole);
  if (!status) return null;
  if (!actionStages.has(status.stage)) return null;
  const reason = status.stage === "gate" ? "等待你放行" : status.maxFailures > 0 && status.failures >= status.maxFailures ? "返工已到上限" : "已暂停";
  return <div className="ralphflow-status-action-dock"><div className="ralphflow-status-action" data-ralphflow-status-action={status.id} data-stage={status.stage} role="status">
    <StatusDot stage={status.stage} />
    <span className="ralphflow-status-action-text">{reason} · 输入 <code>/ralphflow-continue</code> 继续</span>
  </div></div>;
}

/** Additive entries, with a single reference-counted observable for each bound Session. */
export async function registerWorkflowStatus(ctx: Context): Promise<void> {
  await ctx.remote.$mount(statusRemote);
  await ctx.inject(["remote.ralphflowStatus"], registerUi);
}

function registerUi(ctx: Context): void {
  const sources = new Map<string, ReturnType<typeof createStatusSource>>();
  const sourceFor = (sessionId: string) => {
    let source = sources.get(sessionId);
    if (!source) { source = createStatusSource(ctx, sessionId); sources.set(sessionId, source); }
    return source;
  };
  const sourceOf = (sessionId: string) => ({
    hooks: { workflowStatus: sourceFor(sessionId) },
  });
  ctx.effect(() => () => { for (const source of sources.values()) source.dispose(); sources.clear(); });
  ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
    name: "conversation.input.dock", id: "ralphflow-status", order: 5, inject: sourceOf,
  }, WorkflowStatusAction));
  // 只读查看器：同一个 status source，不新开轮询、不复制下一动作逻辑。
  registerViewerTab(ctx, sourceFor);
  // 只读工作流活动：宿主 Session Panel 负责绘制与顶栏投影，这里登记观察、
  // 就地展开的只读详情与行尾查看器快捷入口；三者共用同一个状态源。
  registerWorkflowActivity(ctx, sourceFor);
  registerWorkflowActivityViews(ctx, sourceFor);
}

/**
 * Colors, radii, shadows, and typography use installed dsh theme tokens.
 * Only the input-area prompt and the timeline notice remain after the header
 * capsule retirement; the Session Panel owns the activity row's visuals.
 */
export const statusCss = `
.ralphflow-status-dot { flex: none; }
.ralphflow-status-action-dock { width: calc(100% - 2 * var(--dsh-composer-side-clearance) - 4 * var(--dsh-composer-dock-inset)); margin: 0 auto; }
.ralphflow-status-action { box-sizing: border-box; width: 100%; max-width: calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset)); margin: 0 auto; display: flex; align-items: center; gap: 8px; padding: 4px 12px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-panel); color: var(--dsw-alias-label-primary); font-size: var(--dsh-content-font-size-secondary); line-height: var(--dsw-font-xs-13-line-height); min-height: 36px; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); }
.ralphflow-status-action-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The timeline broadcast row keeps its record role; only its radius/font move to tokens. */
.ralphflow-notice { margin: 8px 0; padding: 8px 12px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); color: inherit; font-size: var(--dsh-content-font-size-secondary); line-height: 1.6; overflow-wrap: anywhere; }
.ralphflow-notice > summary { cursor: pointer; }
.ralphflow-notice-text { padding-top: 8px; white-space: pre-wrap; }
`;
