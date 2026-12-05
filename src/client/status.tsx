import { useId, useLayoutEffect, useRef, useState } from "react";
import { StateDot, useDismissOnOutsidePointer } from "@deepseek-ai/dsh-client-ui-primitives";
import type { Context } from "@deepseek-ai/cordis";
import { registerViewerTab } from "./viewer.js";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import { statusRemote, type PauseResult, type WorkflowStage } from "../status-contract.js";
import { createStatusSource, type ClientStatus } from "./status-source.js";
import {
  labels, placeStatusPopover, StatusSurface, statusCss, statusPortalOf, terminalStages, watchStatusGeometry,
  type DocumentPortalHook, type StatusPlacement,
} from "./status-surface.js";

/** The only stages that need the user to act. The input-area prompt appears for these and only these. */
const actionStages: ReadonlySet<WorkflowStage> = new Set(["gate", "paused"]);
const whole = (s: ClientStatus) => s;
type Props = {
  useWorkflowStatus: <T>(selector: (s: ClientStatus) => T) => T;
  /** Host global standard slot props: optional document-level Portal hook on dsh >= 0.2.3. */
  useDocumentPortal?: DocumentPortalHook;
};
const samePlacement = (a: StatusPlacement, b: StatusPlacement): boolean =>
  a.left === b.left && a.top === b.top && a.width === b.width && a.maxHeight === b.maxHeight;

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

/** The single persistent location: bare text + dot, no container, dsh jobs-trigger style. */
function WorkflowStatusControl({ useWorkflowStatus, useDocumentPortal }: Props) {
  const { status, connection, error } = useWorkflowStatus(whole);
  const [opened, setOpened] = useState(false);
  const [placement, setPlacement] = useState<StatusPlacement | null>(null);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  // The hook is stable for the component lifetime: new hosts pass it, old hosts omit the prop.
  const Portal = statusPortalOf({ useDocumentPortal });
  const portalEnabled = Portal !== null;
  const statusId = status?.id ?? null;
  // A portaled surface sits outside the trigger root; count it as inside for outside-dismiss.
  useDismissOnOutsidePointer(root, opened, setOpened, surface);
  useLayoutEffect(() => {
    // No instance → no popover: drop every geometry listener instead of keeping them alive.
    if (!statusId) { setOpened(false); setPlacement(null); return; }
    if (!opened || !portalEnabled) { setPlacement(null); return; }
    const triggerNode = trigger.current;
    const surfaceNode = surface.current;
    if (!triggerNode || !surfaceNode) return;
    const measure = () => {
      const anchor = triggerNode.getBoundingClientRect();
      const box = surfaceNode.getBoundingClientRect();
      const next = placeStatusPopover(
        anchor,
        { width: window.innerWidth, height: window.innerHeight },
        { width: box.width, height: box.height },
      );
      // Recompute keeps the current position until a value actually changes, so a
      // ResizeObserver callback cannot loop on placement-only renders.
      setPlacement((current) => current && samePlacement(current, next) ? current : next);
    };
    // Layout commit: measure before paint, so the first visible frame is already placed.
    measure();
    return watchStatusGeometry(
      window, surfaceNode, measure,
      typeof ResizeObserver === "undefined" ? undefined : ResizeObserver,
    );
  }, [opened, portalEnabled, statusId]);
  if (!status) return null;
  const terminal = terminalStages.has(status.stage);
  const label = labels[status.stage];
  return <div ref={root} style={{ position: "relative" }} onKeyDown={(e) => { if (e.key === "Escape") { setOpened(false); trigger.current?.focus(); } }}>
    <button ref={trigger} type="button" className="ralphflow-status" data-ralphflow-status={status.id} data-stage={status.stage} data-connection={connection}
      aria-expanded={opened} aria-controls={opened ? id : undefined} aria-label="查看工作流状态" onClick={() => setOpened((v) => !v)}
      title={`${status.workflow} · ${status.kind === "graph" ? (status.graph?.current?.name ?? status.graph?.phase ?? "Graph") : status.step} · ${label}`}>
      <StatusDot stage={status.stage} />
      <span>{status.kind === "graph"
        ? `${status.graph?.phase ?? label}${status.graph?.counts ? ` · ${status.graph.counts.completed}/${status.graph.counts.total}` : ""}${connection === "live" ? "" : " · 同步中"}`
        : terminal ? `${label} · 报告` : `${status.step} · ${status.stage === "paused" ? `返工 ${status.failures} 次` : `第 ${status.failures + 1} 轮`} · ${label}`}{connection === "live" ? "" : " · 同步中"}</span>
    </button>
    {opened ? <StatusSurface id={id} status={status} connection={connection} error={error} Portal={Portal}
      placement={placement} rootRef={surface}
      onKeyDown={(event) => { if (event.key !== "Escape") return; event.preventDefault(); setOpened(false); trigger.current?.focus(); }} /> : null}
  </div>;
}

/** Input-area prompt: present while the user must act, or while a Graph node is in flight. */
function WorkflowStatusAction({ useWorkflowStatus, pause }: Props & { pause: () => Promise<PauseResult> }) {
  const { status } = useWorkflowStatus(whole);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return null;
  const graph = status.kind === "graph" ? status.graph : undefined;
  const running = graph?.status === "running" ? graph.nodes.filter((node) => node.status === "running") : [];
  const backgroundRunning = running.filter((node) => node.execution === "background").length;
  const mainRunning = running.some((node) => node.execution === "main");
  // Graph 的常态是后台节点；主会话没有在飞回合，宿主的停止键是灰的。这里给一个
  // 不依赖主回合的暂停入口，走 status remote 直接落 paused(user_stop)。主节点在飞时
  // 宿主停止键本身可用，不重复给按钮。
  if (backgroundRunning > 0 && !mainRunning && !actionStages.has(status.stage)) {
    return <div className="ralphflow-status-action-dock"><div className="ralphflow-status-action" data-ralphflow-status-pause={status.id}>
      <StatusDot stage={status.stage} />
      <span className="ralphflow-status-action-text">Graph 执行中 · {backgroundRunning} 个节点在飞{error ? ` · ${error}` : ""}</span>
      <button type="button" className="ralphflow-status-pause" disabled={pending} onClick={() => {
        setPending(true); setError(null);
        void pause().then((result) => { if (!result.ok) setError(result.text); },
          (cause) => { setError(cause instanceof Error ? cause.message : String(cause)); }).finally(() => setPending(false));
      }}>{pending ? "暂停中…" : "暂停"}</button>
    </div></div>;
  }
  if (!actionStages.has(status.stage)) return null;
  const reason = status.stage === "gate" ? "等待你放行" : status.maxFailures > 0 && status.failures >= status.maxFailures ? "返工已到上限" : "已暂停";
  return <div className="ralphflow-status-action-dock"><div className="ralphflow-status-action" data-ralphflow-status-action={status.id} data-stage={status.stage} role="status">
    <StatusDot stage={status.stage} />
    <span className="ralphflow-status-action-text">{reason} · {status.kind === "graph" && status.stage === "gate"
      ? "直接回复你的决定（“批准此版本”或要改什么）"
      : <>输入 <code>/ralphflow-continue</code> 继续</>}</span>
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
    pause: () => sourceFor(sessionId).pause(),
  });
  ctx.effect(() => () => { for (const source of sources.values()) source.dispose(); sources.clear(); });
  ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
    name: "conversation.input.dock", id: "ralphflow-status", order: 5, inject: sourceOf,
  }, WorkflowStatusAction));
  ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
    name: "conversation.session.header.actions", id: "ralphflow-status", order: 15, inject: sourceOf,
  }, WorkflowStatusControl));
  // 只读查看器：同一个 status source，不新开轮询、不复制下一动作逻辑。
  registerViewerTab(ctx, sourceFor);
}
