import type { ComponentType, ReactElement, ReactNode, RefObject } from "react";
import type { WorkflowStage, WorkflowStatus } from "../status-contract.js";

/**
 * The host's global standard slot props expose an optional document-level Portal hook.
 * Newer dsh hosts pass it through `conversation.session.header.actions`; older hosts omit
 * the property entirely, so this slice never imports the host primitive or bumps a host
 * dependency — it only consumes the injected shape.
 */
export interface DocumentPortalProps {
  children?: ReactNode;
  /** Document-level key listener owned by the host Portal (Escape arrives here). */
  onKeyDown?: (event: KeyboardEvent) => void;
}
export type DocumentPortalComponent = ComponentType<DocumentPortalProps>;
export type DocumentPortalHook = () => DocumentPortalComponent;

/** The slice of host slot props this surface consumes. */
export interface StatusSlotHostProps {
  useDocumentPortal?: DocumentPortalHook;
}

/**
 * Resolve the optional Portal hook from the injected slot host props during render.
 * No hook on the current host dependency graph → null, and the surface stays inline.
 */
export function statusPortalOf(props: StatusSlotHostProps): DocumentPortalComponent | null {
  return props.useDocumentPortal ? props.useDocumentPortal() : null;
}

export interface StatusAnchor {
  left: number;
  bottom: number;
}
export interface StatusViewport {
  width: number;
  height: number;
}
export interface StatusPlacement {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

export const STATUS_PORTAL_ATTRIBUTE = "data-ralphflow-status-portal";
export const STATUS_Z_INDEX = 1100;
export const STATUS_VIEWPORT_MARGIN = 16;
export const STATUS_TRIGGER_GAP = 8;
export const STATUS_MAX_WIDTH = 380;
export const STATUS_MAX_HEIGHT = 480;

export const labels: Record<WorkflowStage, string> = {
  executing: "待交卷", verifying: "独立验证中", gate: "等待你放行", paused: "已暂停",
  switching: "切换步骤中", done: "已完成", cancelled: "已取消", failed: "失败", unavailable: "状态不可用",
};
export const votes = { pending: "等待验证", running: "验证中", passed: "通过", failed: "未通过", infra: "验证者故障" };
export const checks: Record<string, string> = { passed: "已通过", failed: "未通过", infra: "验证未跑成", pending: "待验证", skipped: "已跳过" };
export const terminalStages: ReadonlySet<WorkflowStage> = new Set(["done", "cancelled", "failed"]);

export interface StatusSize {
  width: number;
  height: number;
}

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

/**
 * Portal surfaces are viewport-anchored: align with the trigger's left edge, sit 8px below,
 * then clamp inside a 16px viewport margin on every side. Passing the popover's measured size
 * (the production path) keeps the whole box on screen even when the trigger sits near the right
 * or bottom edge; the measured size also makes height changes (recent activity, live votes)
 * recompute a still-valid top. Omitting the size keeps the pre-measurement estimate, which only
 * widens to the available room below the trigger. Pure, so the headless seam can pin the
 * geometry without a browser layout.
 *
 * The measured height is expected to be the intrinsic content height (the portal class lifts the
 * legacy 480px CSS cap): the same clamped height used for `top` is returned as `maxHeight`, so the
 * first visible frame is already inside the bottom margin instead of growing past it afterwards.
 */
export function placeStatusPopover(
  anchor: StatusAnchor,
  viewport: StatusViewport,
  measured?: StatusSize | null,
): StatusPlacement {
  const availableWidth = Math.max(0, viewport.width - STATUS_VIEWPORT_MARGIN * 2);
  const availableHeight = Math.max(0, viewport.height - STATUS_VIEWPORT_MARGIN * 2);
  if (!measured) {
    const width = Math.max(0, Math.min(STATUS_MAX_WIDTH, availableWidth));
    const left = Math.min(
      Math.max(anchor.left, STATUS_VIEWPORT_MARGIN),
      Math.max(STATUS_VIEWPORT_MARGIN, viewport.width - STATUS_VIEWPORT_MARGIN - width),
    );
    const top = anchor.bottom + STATUS_TRIGGER_GAP;
    const maxHeight = Math.max(0, Math.min(STATUS_MAX_HEIGHT, viewport.height - STATUS_VIEWPORT_MARGIN - top));
    return { left, top, width, maxHeight };
  }
  const width = Math.min(measured.width, availableWidth);
  const height = Math.min(measured.height, availableHeight);
  const left = clamp(
    anchor.left,
    STATUS_VIEWPORT_MARGIN,
    Math.max(STATUS_VIEWPORT_MARGIN, viewport.width - STATUS_VIEWPORT_MARGIN - width),
  );
  const top = clamp(
    anchor.bottom + STATUS_TRIGGER_GAP,
    STATUS_VIEWPORT_MARGIN,
    Math.max(STATUS_VIEWPORT_MARGIN, viewport.height - STATUS_VIEWPORT_MARGIN - height),
  );
  return { left, top, width, maxHeight: availableHeight };
}

/** The minimal event target the geometry subscription needs; fakes stand in headlessly. */
export interface StatusEventSource {
  addEventListener(type: string, listener: () => void, options?: boolean): void;
  removeEventListener(type: string, listener: () => void, options?: boolean): void;
}
/** The minimal ResizeObserver shape; the real browser class and a fake both satisfy it. */
export interface StatusGeometryObserver {
  observe(target: object): void;
  disconnect(): void;
}
export type StatusGeometryObserverCtor = new (callback: () => void) => StatusGeometryObserver;

/**
 * Recompute the placement on every geometry input that can invalidate it: page scroll in the
 * capture phase (so nested scrollers count too), window resize, and the popover's own size.
 * Returns the disposer that removes all three; callers invoke it on close/unmount, and after the
 * instance status disappears, so no listener outlives the open popover.
 */
export function watchStatusGeometry(
  win: StatusEventSource,
  surface: object,
  onChange: () => void,
  Observer: StatusGeometryObserverCtor | undefined = typeof ResizeObserver === "undefined" ? undefined : ResizeObserver,
): () => void {
  win.addEventListener("scroll", onChange, true);
  win.addEventListener("resize", onChange);
  const observer = Observer ? new Observer(onChange) : null;
  observer?.observe(surface);
  return () => {
    win.removeEventListener("scroll", onChange, true);
    win.removeEventListener("resize", onChange);
    observer?.disconnect();
  };
}

/** The keyboard event shape both host modes hand to the one close path. */
export interface StatusEscapeEvent {
  key: string;
  preventDefault(): void;
}

/**
 * Close the popover on Escape from either keyboard seam: the Portal's document-level listener
 * (new host) or the inline button container (old host). One implementation keeps the
 * prevent-default and focus-return semantics identical in both host modes.
 * Returns whether this event was an Escape, so callers can keep the seam observable in tests.
 */
export function closeStatusOnEscape(event: StatusEscapeEvent, close: () => void): boolean {
  if (event.key !== "Escape") return false;
  event.preventDefault();
  close();
  return true;
}

/** The host outside-pointer hook's inputs, derived from the public open + instance-state contract. */
export interface StatusDismissRegistration {
  /** Host hook's `open`: listeners exist only while an open popover has a live instance. */
  open: boolean;
  /** Host hook's `portal`: the popover root, so clicks inside it are never outside clicks. */
  surface: RefObject<HTMLDivElement> | undefined;
}

/**
 * Do not keep the document-level outside-pointer listener after the popover closes or the
 * instance status disappears; always pass the popover root so inside clicks stay inside.
 */
export function statusDismissRegistration(
  opened: boolean,
  statusId: string | null,
  surface: RefObject<HTMLDivElement> | undefined,
): StatusDismissRegistration {
  return { open: opened && statusId !== null, surface };
}

/** The host outside-pointer hook's shape; injected so the headless seam can stand in for the DOM. */
export type StatusOutsidePointerHook = (
  root: RefObject<HTMLElement | null>,
  open: boolean,
  setOpen: (open: boolean) => void,
  portal?: RefObject<HTMLElement | null>,
) => void;

/**
 * Wire the host's outside-pointer hook from the open + instance-state contract. The slot
 * component passes the real host hook; the headless seam passes a controlled fake, so a
 * pointerdown inside or outside the popover is observable without a browser.
 */
export function useStatusOutsideDismiss(
  hook: StatusOutsidePointerHook,
  root: RefObject<HTMLElement | null>,
  opened: boolean,
  statusId: string | null,
  surface: RefObject<HTMLDivElement> | undefined,
  setOpened: (open: boolean) => void,
): StatusDismissRegistration {
  const dismiss = statusDismissRegistration(opened, statusId, surface);
  hook(root, dismiss.open, setOpened, dismiss.surface);
  return dismiss;
}

/**
 * Colors, radii, shadows, and typography use installed dsh theme tokens.
 * Geometry follows the native jobs trigger and goal dock. The opaque layer token
 * replaces dsh’s translucent menu material, as requested.
 */
export const statusCss = `
.ralphflow-status { position: relative; display: inline-flex; align-items: center; gap: 4px; max-width: min(320px, 38vw); min-height: 28px; padding: 3px 2px; border: 0; background: none; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: var(--dsw-font-xxs-12-font-size); line-height: var(--dsw-font-xxs-12-line-height); cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
.ralphflow-status:hover, .ralphflow-status:focus-visible { color: var(--dsw-alias-label-secondary); }
.ralphflow-status-dot { flex: none; }
.ralphflow-status > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ralphflow-status-popover { position: absolute; right: 0; top: calc(100% + 8px); width: min(380px, calc(100vw - 32px)); max-height: min(480px, 100vh - 140px); z-index: 100; box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 12px; overflow: auto; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border: 0; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); font-size: var(--dsh-content-font-size-secondary); line-height: var(--dsw-font-xs-13-line-height); }
.ralphflow-status-portal { position: fixed; right: auto; top: auto; z-index: 1100; /* First layout pass measures the intrinsic height: the inline maxHeight returned by placeStatusPopover is the only height bound, so the first visible frame already matches the clamped top. */ max-height: none; }
.ralphflow-status-popover-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ralphflow-status-popover-title { min-width: 0; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ralphflow-status-popover-stage { flex: none; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.ralphflow-status-banner { padding: 6px 8px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.ralphflow-status-banner[data-kind="error"] { background: var(--dsw-alias-state-error-secondary); color: var(--dsw-alias-label-primary); }
.ralphflow-status-hint { color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.ralphflow-status-task { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.ralphflow-status-label { color: var(--dsw-alias-label-tertiary); }
.ralphflow-status-steps { margin: 4px 0; padding-left: 20px; }
.ralphflow-status-steps li { overflow-wrap: anywhere; }
.ralphflow-status-votes { margin: 4px 0; padding-left: 20px; }
.ralphflow-status-votes li { overflow-wrap: anywhere; }
.ralphflow-status-vote-check { color: var(--dsw-alias-label-tertiary); }
.ralphflow-status-recent { margin: 4px 0; padding-left: 20px; }
.ralphflow-status-recent li { overflow-wrap: anywhere; }
.ralphflow-status-report { margin: 0; overflow-wrap: anywhere; }
.ralphflow-status-report code { font-family: var(--dsw-font-mono, monospace); }
.ralphflow-status-action-dock { width: calc(100% - 2 * var(--dsh-composer-side-clearance) - 4 * var(--dsh-composer-dock-inset)); margin: 0 auto; }
.ralphflow-status-action { box-sizing: border-box; width: 100%; max-width: calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset)); margin: 0 auto; display: flex; align-items: center; gap: 8px; padding: 4px 12px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-panel); color: var(--dsw-alias-label-primary); font-size: var(--dsh-content-font-size-secondary); line-height: var(--dsw-font-xs-13-line-height); min-height: 36px; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); }
.ralphflow-status-action-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ralphflow-status-pause { flex: none; margin-left: auto; padding: 3px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer; }
.ralphflow-status-pause:hover:not(:disabled) { background: var(--dsw-alias-bg-module-platform); }
.ralphflow-status-pause:disabled { opacity: .6; cursor: default; }
/* The timeline broadcast row keeps its record role; only its radius/font move to tokens. */
.ralphflow-notice { margin: 8px 0; padding: 8px 12px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); color: inherit; font-size: var(--dsh-content-font-size-secondary); line-height: 1.6; overflow-wrap: anywhere; }
.ralphflow-notice > summary { cursor: pointer; }
.ralphflow-notice-text { padding-top: 8px; white-space: pre-wrap; }
`;

export interface StatusSurfaceProps {
  id: string;
  status: WorkflowStatus;
  connection: "connecting" | "live" | "offline";
  error: string | null;
  /** Host hook result; absent on old hosts, which keep the inline surface. */
  Portal?: DocumentPortalComponent | null;
  placement?: StatusPlacement | null;
  rootRef?: RefObject<HTMLDivElement>;
  onKeyDown?: (event: KeyboardEvent) => void;
}

/** Props of the pure status capsule view; the host slot supplies the resolved Portal (or null). */
export interface StatusControlViewProps {
  id: string;
  status: WorkflowStatus;
  connection: "connecting" | "live" | "offline";
  error: string | null;
  opened: boolean;
  /** Resolved from the optional slot hook: a component on new hosts, null on old hosts. */
  Portal?: DocumentPortalComponent | null;
  placement?: StatusPlacement | null;
  /** Host-rendered status dot, injected so this module stays importable without host primitives. */
  dot?: ReactNode;
  rootRef?: RefObject<HTMLDivElement>;
  triggerRef?: RefObject<HTMLButtonElement>;
  surfaceRef?: RefObject<HTMLDivElement>;
  onToggle: () => void;
  onClose: () => void;
}

/**
 * The read-only status surface (also the headless test seam): one popover element that either
 * stays inline inside the header action root or is handed to the host Portal. No controls.
 */
export function StatusSurface({ id, status, connection, error, Portal, placement, rootRef, onKeyDown }: StatusSurfaceProps): ReactElement {
  const popover = <StatusPopover
    id={id}
    status={status}
    connection={connection}
    error={error}
    portal={Portal ? true : false}
    placement={placement ?? null}
    rootRef={rootRef}
  />;
  if (!Portal) return popover;
  return <Portal onKeyDown={onKeyDown}>{popover}</Portal>;
}

/**
 * The pure status capsule tree: trigger button plus its popover in one button container.
 * The host slot resolves the optional Portal first; passing null (old host, no
 * `useDocumentPortal`) keeps the popover inline inside this container and routes Escape
 * through the same `onClose`, while a Portal host gets the document-level keyboard listener.
 */
export function StatusControlView({
  id, status, connection, error, opened, Portal, placement, dot, rootRef, triggerRef, surfaceRef, onToggle, onClose,
}: StatusControlViewProps): ReactElement {
  const terminal = terminalStages.has(status.stage);
  const label = labels[status.stage];
  const text = status.kind === "graph"
    ? `${status.graph?.phase ?? label}${status.graph?.counts ? ` · ${status.graph.counts.completed}/${status.graph.counts.total}` : ""}${connection === "live" ? "" : " · 同步中"}`
    : terminal ? `${label} · 报告` : `${status.step} · ${status.stage === "paused" ? `返工 ${status.failures} 次` : `第 ${status.failures + 1} 轮`} · ${label}`;
  // The trigger lives in this tree, so this is the one place that owns focus return.
  const close = () => { onClose(); triggerRef?.current?.focus(); };
  const onEscape = (event: StatusEscapeEvent) => { closeStatusOnEscape(event, close); };
  return <div ref={rootRef} style={{ position: "relative" }} onKeyDown={Portal || !opened ? undefined : onEscape}>
    <button ref={triggerRef} type="button" className="ralphflow-status" data-ralphflow-status={status.id} data-stage={status.stage} data-connection={connection}
      aria-expanded={opened} aria-controls={opened ? id : undefined} aria-label="查看工作流状态" onClick={onToggle}
      title={`${status.workflow} · ${status.kind === "graph" ? (status.graph?.current?.name ?? status.graph?.phase ?? "Graph") : status.step} · ${label}`}>
      {dot}
      <span>{text}{connection === "live" ? "" : " · 同步中"}</span>
    </button>
    {opened ? <StatusSurface id={id} status={status} connection={connection} error={error} Portal={Portal}
      placement={placement} rootRef={surfaceRef}
      onKeyDown={onEscape} /> : null}
  </div>;
}

function StatusPopover({ id, status, connection, error, portal, placement, rootRef }: {
  id: string;
  status: WorkflowStatus;
  connection: "connecting" | "live" | "offline";
  error: string | null;
  portal: boolean;
  placement: StatusPlacement | null;
  rootRef?: RefObject<HTMLDivElement>;
}) {
  const terminal = terminalStages.has(status.stage);
  const returned = status.votes.filter((vote) => vote.status === "passed" || vote.status === "failed" || vote.status === "infra").length;
  // The internal failure budget is noise until it is nearly spent; only then surface n/m.
  const nearLimit = status.maxFailures > 0 && status.failures > 0 && status.failures >= status.maxFailures * 0.8;
  const style = portal ? {
    position: "fixed" as const,
    zIndex: STATUS_Z_INDEX,
    left: placement?.left,
    top: placement?.top,
    width: placement?.width,
    maxHeight: placement?.maxHeight,
    visibility: placement ? undefined : "hidden" as const,
  } : undefined;
  return <div ref={rootRef} id={id} className={portal ? "ralphflow-status-popover ralphflow-status-portal" : "ralphflow-status-popover"}
    {...(portal ? { [STATUS_PORTAL_ATTRIBUTE]: "" } : {})}
    data-ralphflow-status-popover role="status" style={style}>
    <div className="ralphflow-status-popover-head">
      <span className="ralphflow-status-popover-title">Ralph Flow · {status.workflow}</span>
      <span className="ralphflow-status-popover-stage">{labels[status.stage]}{connection === "live" ? "" : " · 同步中"}</span>
    </div>
    {error ? <div className="ralphflow-status-banner" data-kind="error" role="status">Ralph Flow · {error}</div> : null}
    {connection !== "live" && !error ? <div className="ralphflow-status-banner" role="status">正在重新同步，显示最后状态。</div> : null}
    {!terminal && nearLimit ? <div className="ralphflow-status-banner" role="status">本步返工接近上限 · {status.failures}/{status.maxFailures}</div> : null}
    {!terminal && status.hint ? <div className="ralphflow-status-hint">{status.hint}</div> : null}
    {!terminal ? <p className="ralphflow-status-task">{status.task}</p> : null}
    {status.kind === "graph" && status.graph ? <div>
      <div className="ralphflow-status-label">节点 · {status.graph.counts.completed}/{status.graph.counts.total} 已完成{status.graph.counts.running ? ` · ${status.graph.counts.running} 在飞` : ""}</div>
      <ol className="ralphflow-status-steps" aria-label="Graph 节点">
        {status.graph.nodes.map((node) => <li key={node.id} aria-current={node.current ? "step" : undefined}>
          {node.current ? "→ " : ""}<strong>{node.id}</strong> · {node.name} · {node.label}{node.check.mode !== "disabled" ? ` · CHECK ${checks[node.check.status] ?? node.check.status}` : ""}{node.check.reworks ? ` · 返工 ${node.check.reworks} 次` : ""}
        </li>)}
      </ol>
      {status.graph.integration ? <div className="ralphflow-status-label">集成分支 {status.graph.integration.branch} · 已接纳 {status.graph.integration.accepted}</div> : null}
      <div className="ralphflow-status-label">交付 · 已交付 {status.graph.delivery.delivered} · 未接纳 {status.graph.delivery.unaccepted} · 未验证 {status.graph.delivery.unverified} · 未完成 {status.graph.delivery.unfinished}</div>
    </div> : null}
    {status.kind !== "graph" && !terminal ? <div className="ralphflow-status-label">本步返工 {status.failures} 次</div> : null}
    {status.kind !== "graph" && !terminal && status.steps.length ? <div>
      <div className="ralphflow-status-label">步骤</div>
      <ol className="ralphflow-status-steps" aria-label="工作流步骤">
        {status.steps.map((step) => <li key={step.id} aria-current={step.current ? "step" : undefined}>
          {step.current ? "→ " : ""}<strong>{step.id}</strong> · {step.description}{step.failures ? ` · 失败 ${step.failures} 次` : ""}
        </li>)}
      </ol>
    </div> : null}
    {status.kind !== "graph" && !terminal && status.votes.length ? <div>
      <div className="ralphflow-status-label">本轮验证 · {returned}/{status.votes.length} 已返回</div>
      <ul className="ralphflow-status-votes" aria-label={`本轮验证 · ${returned}/${status.votes.length} 已返回`}>
        {status.votes.map((vote) => <li key={vote.index}>验证者 {vote.index}/{status.votes.length} · {votes[vote.status]}
          {vote.check ? <div className="ralphflow-status-vote-check">检查依据：{vote.check}</div> : null}
          {vote.reason ? <div>{vote.reason}</div> : null}</li>)}
      </ul>
    </div> : null}
    {!terminal && status.recent.length ? <details><summary className="ralphflow-status-label">最近轨迹</summary>
      <ul className="ralphflow-status-recent">{status.recent.map((event, index) => <li key={index}>{event.step} · {event.event}{event.detail ? `：${event.detail}` : ""}</li>)}</ul>
    </details> : null}
    {status.report ? <p className="ralphflow-status-report">报告：<code>{status.report}</code></p> : null}
  </div>;
}
