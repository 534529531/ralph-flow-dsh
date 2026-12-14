import { useId, useLayoutEffect, useRef, useState } from "react";
import { StateDot, useDismissOnOutsidePointer } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { Context } from "@deepseek-ai/cordis";
import { registerViewerTab } from "./viewer.js";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import { statusRemote, type WorkflowStage } from "../status-contract.js";
import { createStatusSource, type ClientStatus } from "./status-source.js";
import {
  placeStatusPopover, StatusControlView, statusCss, statusPortalOf, useStatusOutsideDismiss, watchStatusGeometry,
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
  // Registration drops on close or when the instance status disappears, so no listener remains.
  const dismiss = useStatusOutsideDismiss(useDismissOnOutsidePointer, root, opened, statusId, surface, setOpened);
  useLayoutEffect(() => {
    // No instance → no popover: drop every geometry listener instead of keeping them alive.
    if (!statusId) { setOpened(false); setPlacement(null); return; }
    if (!dismiss.open || !portalEnabled) { setPlacement(null); return; }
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
  }, [dismiss.open, portalEnabled, statusId]);
  if (!status) return null;
  // The pure view owns Escape close + focus return; both host modes pass through the same path.
  const close = () => setOpened(false);
  return <StatusControlView id={id} status={status} connection={connection} error={error}
    opened={opened} Portal={Portal} placement={placement} dot={<StatusDot stage={status.stage} />}
    rootRef={root} triggerRef={trigger} surfaceRef={surface}
    onToggle={() => setOpened((v) => !v)} onClose={close} />;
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
  ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
    name: "conversation.session.header.actions", id: "ralphflow-status", order: 15, inject: sourceOf,
  }, WorkflowStatusControl));
  // 只读查看器：同一个 status source，不新开轮询、不复制下一动作逻辑。
  registerViewerTab(ctx, sourceFor);
}
