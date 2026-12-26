/**
 * 只读查看器：右侧栏一个 tab，浏览工作流资产的步骤链、DO/CHECK 与当前阶段。
 *
 * 边界：没有启动、暂停、取消、放行、产物写入或运行选择控制；数据来自同一个
 * `ralphflowStatus` 只读流（与工作流活动同源），不新开轮询、不碰运行状态。
 *
 * 视觉参考 Ralph 的只读步骤链：一个工作流选择器 + 步骤链 + 步骤 inspector；
 * 所有颜色、边框、状态色走 dsh 原生 token。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Menu, type MenuEntry } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { ViewerAsset, ViewerAssetStep, WorkflowStatus } from "../status-contract.js";
import type { ClientStatus } from "./status-source.js";
import { flowPanelStatus, flowPhaseChips, type PhaseChip } from "./phase.js";
import { connectionNotice } from "./connection.js";
import { assetMenuLabel, pickAssetName } from "./selection.js";
import { VIEWER_KIND, VIEWER_TAB_ID } from "./viewer-contract.js";

export { VIEWER_KIND, VIEWER_TAB_ID } from "./viewer-contract.js";

type Source = {
  getSnapshot(): ClientStatus;
  subscribe(listener: () => void): () => void;
  dispose(): void;
};

type Props = { sessionId: string; source: Source };

const ASSET_STORAGE_KEY = "ralphflow:viewer:asset";

const STAGE_LABELS: Record<WorkflowStatus["stage"], string> = {
  executing: "执行中",
  program: "程序验证中",
  verifying: "独立验证中",
  gate: "等待你审查",
  paused: "已暂停",
  switching: "切换中",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败",
  unavailable: "不可用",
};

const css = `
.ralphflow-viewer {
  --rv-ink: var(--dsw-alias-label-primary);
  --rv-muted: var(--dsw-alias-label-secondary);
  --rv-faint: var(--dsw-alias-label-tertiary);
  --rv-line: var(--dsw-alias-border-l1);
  --rv-line-strong: var(--dsw-alias-border-l2);
  /* 品牌色是黑白中性色：拿它当主色，整张查看器会退化成黑白线稿。焦点色用业务蓝。 */
  --rv-run: var(--dsw-alias-state-business-primary);
  --rv-wait: var(--dsw-alias-state-warn-primary);
  --rv-fault: var(--dsw-alias-state-error-primary);
  --rv-done: var(--dsw-alias-state-success-primary);
  --rv-accent: var(--rv-run);
  --rv-track: color-mix(in srgb, var(--rv-muted) 11%, transparent);
  --rv-panel: var(--dsw-alias-bg-layer-1);
  --rv-card: var(--dsw-alias-bg-layer-2);
  --rv-shadow: color-mix(in srgb, var(--rv-ink) 10%, transparent);
  /* 状态底色：和主题卡片混色，亮/暗两套主题各自成立，不写死黑白色值。 */
  --rv-run-wash: color-mix(in srgb, var(--rv-run) 15%, var(--rv-card));
  --rv-wait-wash: color-mix(in srgb, var(--rv-wait) 14%, var(--rv-card));
  --rv-done-wash: color-mix(in srgb, var(--rv-done) 11%, var(--rv-card));
  --rv-fault-wash: color-mix(in srgb, var(--rv-fault) 13%, var(--rv-card));
  --rv-mono: ui-monospace, SFMono-Regular, "SF Mono", Consolas, "Liberation Mono", monospace;
  box-sizing: border-box;
  display: grid;
  align-content: start;
  gap: 14px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 100%;
  padding: 16px 14px 28px;
  overflow-x: hidden;
  background: linear-gradient(180deg, color-mix(in srgb, var(--rv-run) 5%, transparent), transparent 240px);
  color: var(--rv-ink);
  font-size: var(--dsh-content-font-size-secondary, 12.5px);
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
.ralphflow-viewer * { box-sizing: border-box; }
.ralphflow-viewer .rv-head { display: grid; gap: 8px; min-width: 0; max-width: 100%; }
.ralphflow-viewer .rv-kicker { display: inline-flex; align-items: center; gap: 6px; color: var(--rv-muted); font: 9.5px/1.4 var(--rv-mono); letter-spacing: .09em; text-transform: uppercase; }
.ralphflow-viewer .rv-kicker::before { content: ""; width: 6px; height: 6px; border-radius: 2px; background: var(--rv-accent); }
.ralphflow-viewer .rv-title-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; padding-bottom: 7px; border-bottom: 1px solid color-mix(in srgb, var(--rv-run) 14%, var(--rv-line)); }
.ralphflow-viewer .rv-title { margin: 0; min-width: 0; font-size: 20px; line-height: 1.28; font-weight: 650; letter-spacing: -.014em; text-wrap: balance; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-meta { margin: 0; color: var(--rv-muted); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-desc { margin: 0; color: var(--rv-muted); font-size: 11.5px; line-height: 1.6; text-wrap: pretty; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-callout { padding: 8px 10px; border-radius: 10px; background: color-mix(in srgb, var(--rv-wait) 10%, var(--rv-panel)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--rv-wait) 28%, var(--rv-line)); color: var(--rv-ink); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-callout strong { color: var(--rv-wait); font-weight: 650; }
.ralphflow-viewer .rv-toolbar { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px 6px 4px 9px; border-radius: 11px; background: var(--rv-panel); box-shadow: inset 0 0 0 1px var(--rv-line); }
.ralphflow-viewer .rv-select-label { flex: none; color: var(--rv-faint); font: 9.5px/1.4 var(--rv-mono); letter-spacing: .07em; text-transform: uppercase; }
.ralphflow-viewer .rv-picker { display: flex; flex: 1; min-width: 0; }
.ralphflow-viewer .rv-picker-trigger { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-width: 0; height: 30px; padding: 0 8px 0 4px; border: 0; border-radius: 7px; background: transparent; color: var(--rv-ink); font-family: inherit; font-size: 12px; line-height: 1.4; font-weight: 550; cursor: pointer; }
.ralphflow-viewer .rv-picker-trigger:hover { background: var(--rv-track); }
.ralphflow-viewer .rv-picker-trigger:focus-visible { outline: 2px solid var(--rv-accent); outline-offset: 1px; }
.ralphflow-viewer .rv-picker-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ralphflow-viewer .rv-picker-chevron { flex: none; color: var(--rv-muted); }
.ralphflow-viewer .rv-banner { padding: 8px 10px; border-radius: 10px; background: var(--rv-panel); box-shadow: inset 0 0 0 1px var(--rv-line); color: var(--rv-muted); font-size: 11.5px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-banner[data-kind="error"] { background: color-mix(in srgb, var(--rv-fault) 10%, var(--rv-panel)); color: var(--rv-ink); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--rv-fault) 32%, var(--rv-line)); }
.ralphflow-viewer .rv-empty { display: grid; gap: 7px; padding: 34px 18px; border-radius: 14px; background: var(--rv-panel); box-shadow: inset 0 0 0 1px var(--rv-line); color: var(--rv-muted); text-align: center; font-size: 11.5px; line-height: 1.65; text-wrap: pretty; }
.ralphflow-viewer .rv-empty strong { color: var(--rv-ink); font-size: 12.5px; font-weight: 650; }
.ralphflow-viewer .rv-toolbar, .ralphflow-viewer .rv-inspector, .ralphflow-viewer .rv-flow { min-width: 0; max-width: 100%; }
.ralphflow-viewer .rv-chip { display: inline-flex; align-items: center; gap: 5px; width: fit-content; padding: 2px 8px; border-radius: 999px; background: var(--rv-track); color: var(--rv-muted); font-size: 10px; font-weight: 550; line-height: 1.6; white-space: nowrap; }
.ralphflow-viewer .rv-chip::before { content: ""; width: 6px; height: 6px; border-radius: 999px; background: currentColor; opacity: .9; }
.ralphflow-viewer .rv-chip[data-tone="run"] { background: color-mix(in srgb, var(--rv-run) 13%, transparent); color: var(--rv-run); }
.ralphflow-viewer .rv-chip[data-tone="done"] { background: color-mix(in srgb, var(--rv-done) 14%, transparent); color: var(--rv-done); }
.ralphflow-viewer .rv-chip[data-tone="wait"] { background: color-mix(in srgb, var(--rv-wait) 15%, transparent); color: var(--rv-wait); }
.ralphflow-viewer .rv-chip[data-tone="fault"] { background: color-mix(in srgb, var(--rv-fault) 13%, transparent); color: var(--rv-fault); }
.ralphflow-viewer .rv-chip[data-tone="off"] { opacity: .65; }
.ralphflow-viewer .rv-card-badges { display: flex; flex-wrap: wrap; gap: 4px; align-content: start; }
.ralphflow-viewer .rv-flow { display: grid; gap: 10px; }
.ralphflow-viewer .rv-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 0 2px 2px; color: var(--rv-faint); font: 9.5px/1.4 var(--rv-mono); letter-spacing: .05em; }
.ralphflow-viewer .rv-section-head span:first-child::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 2px; background: var(--rv-run); vertical-align: 1px; }
.ralphflow-viewer .rv-section-head span:last-child { text-transform: none; letter-spacing: 0; font-family: inherit; font-size: 10px; }
.ralphflow-viewer .rv-flow-item { position: relative; padding-left: 22px; }
.ralphflow-viewer .rv-flow-item::before { content: ""; position: absolute; left: 7px; top: 18px; bottom: -10px; width: 1px; background: var(--rv-line); }
.ralphflow-viewer .rv-flow-item:last-child::before { bottom: auto; height: 20px; }
.ralphflow-viewer .rv-flow-dot { position: absolute; left: 3px; top: 20px; width: 9px; height: 9px; border-radius: 999px; background: color-mix(in srgb, var(--rv-run) 34%, var(--rv-line-strong)); box-shadow: 0 0 0 3px var(--rv-panel); }
.ralphflow-viewer .rv-flow-item[data-current="true"] .rv-flow-dot { background: var(--rv-run); }
.ralphflow-viewer .rv-flow-item[data-done="true"] .rv-flow-dot { background: var(--rv-done); }
.ralphflow-viewer .rv-step { display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px; width: 100%; padding: 13px; border: 0; border-left: 3px solid color-mix(in srgb, var(--rv-run) 26%, var(--rv-line)); border-radius: 12px; background: linear-gradient(150deg, color-mix(in srgb, var(--rv-run) 5%, var(--rv-card)), var(--rv-card) 58%, color-mix(in srgb, var(--rv-wait) 4%, var(--rv-card))); box-shadow: 0 1px 2px var(--rv-shadow), inset 0 0 0 1px var(--rv-line); color: inherit; text-align: left; font: inherit; cursor: pointer; transition: box-shadow .16s ease, transform .16s ease, border-color .16s ease; }
.ralphflow-viewer .rv-step:hover { transform: translateY(-1px); box-shadow: 0 8px 20px color-mix(in srgb, var(--rv-ink) 12%, transparent), inset 0 0 0 1px var(--rv-line-strong); }
.ralphflow-viewer .rv-step:focus-visible { outline: 2px solid var(--rv-accent); outline-offset: 2px; }
.ralphflow-viewer .rv-step[data-current="true"] { border-left-color: var(--rv-run); background: linear-gradient(150deg, var(--rv-run-wash), var(--rv-card) 64%); }
.ralphflow-viewer .rv-step[data-done="true"] { border-left-color: var(--rv-done); background: linear-gradient(150deg, var(--rv-done-wash), var(--rv-card) 64%); }
.ralphflow-viewer .rv-step[data-failed="true"] { border-left-color: var(--rv-fault); background: linear-gradient(150deg, var(--rv-fault-wash), var(--rv-card) 64%); }
.ralphflow-viewer .rv-step h3 { margin: 0; font-size: 13px; line-height: 1.4; font-weight: 650; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-step p { margin: 0; color: var(--rv-muted); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-step .rv-step-preview { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; max-height: 3.2em; overflow: hidden; color: var(--rv-faint); font-size: 10.5px; }
.ralphflow-viewer .rv-inspector { overflow: clip; border-radius: 14px; background: var(--rv-panel); box-shadow: inset 0 0 0 1px var(--rv-line); }
.ralphflow-viewer .rv-inspector[data-status="running"], .ralphflow-viewer .rv-inspector[data-status="verifying"] { box-shadow: inset 0 3px 0 var(--rv-run), inset 0 0 0 1px var(--rv-line); }
.ralphflow-viewer .rv-inspector[data-status="waiting"] { box-shadow: inset 0 3px 0 var(--rv-wait), inset 0 0 0 1px var(--rv-line); }
.ralphflow-viewer .rv-inspector[data-status="completed"] { box-shadow: inset 0 3px 0 var(--rv-done), inset 0 0 0 1px var(--rv-line); }
.ralphflow-viewer .rv-inspector[data-status="failed"], .ralphflow-viewer .rv-inspector[data-status="cancelled"] { box-shadow: inset 0 3px 0 var(--rv-fault), inset 0 0 0 1px var(--rv-line); }
.ralphflow-viewer .rv-inspector-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 10px; padding: 14px; background: var(--rv-card); border-bottom: 1px solid var(--rv-line); }
.ralphflow-viewer .rv-eyebrow { color: var(--rv-faint); font: 9px/1.4 var(--rv-mono); letter-spacing: .07em; text-transform: uppercase; }
.ralphflow-viewer .rv-inspector-title { margin: 4px 0 0; font-size: 16px; line-height: 1.35; font-weight: 650; text-wrap: balance; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-inspector-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin: 6px 0 0; color: var(--rv-muted); font-size: 10.5px; }
.ralphflow-viewer .rv-back { flex: none; height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--rv-track); color: var(--rv-ink); font-family: inherit; font-size: 11px; line-height: 1; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background-color .16s ease, transform .12s ease; }
.ralphflow-viewer .rv-back:hover { background: color-mix(in srgb, var(--rv-muted) 18%, transparent); }
.ralphflow-viewer .rv-back:active { transform: scale(.96); }
.ralphflow-viewer .rv-back:focus-visible { outline: 2px solid var(--rv-accent); outline-offset: 1px; }
.ralphflow-viewer .rv-section { display: grid; gap: 7px; padding: 13px 14px; border-top: 1px solid var(--rv-line); }
.ralphflow-viewer .rv-inspector-head + .rv-section { border-top: 0; }
.ralphflow-viewer .rv-label { color: var(--rv-faint); font-size: 9.5px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase; }
.ralphflow-viewer .rv-pre { margin: 0; padding: 10px 11px; border-radius: 10px; background: var(--rv-card); box-shadow: inset 0 0 0 1px var(--rv-line); color: var(--rv-ink); font: 11.5px/1.7 var(--rv-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-note { margin: 0; color: var(--rv-muted); font-size: 11.5px; line-height: 1.6; overflow-wrap: anywhere; }
.ralphflow-viewer .rv-check-list { display: grid; gap: 8px; }
.ralphflow-viewer .rv-check { display: grid; gap: 5px; }
.ralphflow-viewer .rv-foot { padding-top: 2px; color: var(--rv-faint); font-size: 10px; line-height: 1.5; }
.ralphflow-viewer .rv-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; color: var(--rv-faint); font: 9.5px/1.4 var(--rv-mono); letter-spacing: .02em; }
.ralphflow-viewer .rv-card-top span:first-child { color: color-mix(in srgb, var(--rv-run) 55%, var(--rv-muted)); font-weight: 600; }
.ralphflow-viewer .rv-card-top span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ralphflow-viewer .rv-card-foot { align-self: end; display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-width: 0; color: var(--rv-faint); font-size: 10px; line-height: 1.5; white-space: nowrap; overflow: hidden; }
.ralphflow-viewer .rv-card-foot span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ralphflow-viewer .rv-card-foot span:last-child { flex: none; white-space: nowrap; }
@media (max-width: 560px) {
  .ralphflow-viewer { padding: 12px 10px 22px; gap: 11px; }
  .ralphflow-viewer .rv-title { font-size: 18px; }
  .ralphflow-viewer .rv-toolbar { flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  .ralphflow-viewer .rv-step, .ralphflow-viewer .rv-back { transition: none; }
  .ralphflow-viewer .rv-step:hover { transform: none; }
}
`;

export function injectViewerCss(): void {
  if (typeof document === "undefined" || document.querySelector("style[data-ralphflow-viewer-css]") !== null) return;
  const style = document.createElement("style");
  style.dataset.ralphflowViewerCss = "";
  style.textContent = css;
  document.head.appendChild(style);
}

function readStored(key: string): string | null {
  try { return typeof window === "undefined" ? null : window.localStorage.getItem(key); } catch { return null; }
}
function storeStored(key: string, value: string | null): void {
  try {
    if (typeof window === "undefined") return;
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {}
}

function Chips({ chips, current }: { chips: PhaseChip[]; current?: boolean }) {
  return <>{chips.map((chip, index) => <span key={`${index}-${chip.label}`} className="rv-chip" data-tone={chip.tone}>{current && index === 0 ? "当前 · " : ""}{chip.label}</span>)}</>;
}

function WorkflowPicker({ catalog, name, running, onChoose }: { catalog: ViewerAsset[]; name: string; running: string | null; onChoose: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const selected = catalog.find((asset) => asset.name === name);
  const items: MenuEntry[] = catalog.map((asset) => ({ id: asset.name, label: assetMenuLabel(asset, running) }));
  return <Menu
    open={open}
    anchor={<button type="button" className="rv-picker-trigger" aria-haspopup="menu" aria-expanded={open} aria-label="选择工作流" onClick={() => setOpen((value) => !value)}>
      <span className="rv-picker-text">{selected ? `${selected.name} · ${selected.steps.length} 步` : "选择工作流"}</span>
      <svg className="rv-picker-chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>}
    items={items}
    selectedId={selected ? selected.name : undefined}
    onSelect={(id) => {
      const next = catalog.find((asset) => asset.name === id);
      setOpen(false);
      if (next) onChoose(next.name);
    }}
    onClose={() => setOpen(false)}
    portal
    compact
    className="rv-picker"
    listClassName="rv-picker-menu"
  />;
}

function Header({
  asset, flow, catalog, name, running, onChoose,
}: {
  asset: ViewerAsset | null;
  flow: WorkflowStatus | null;
  catalog: ViewerAsset[];
  name: string;
  running: string | null;
  onChoose: (name: string) => void;
}) {
  const flowIndex = flow && asset ? asset.steps.findIndex((step) => step.id === flow.step) : -1;
  const votesReturned = flow ? flow.votes.filter((vote) => vote.status === "passed" || vote.status === "failed" || vote.status === "infra").length : 0;
  const baseMeta = !asset
    ? "选择一个工作流查看只读结构"
    : asset.invalid
      ? `定义无效 · ${asset.problems[0] ?? "校验失败"}`
      : flow
        ? `${STAGE_LABELS[flow.stage]}${flow.stage === "verifying" && flow.votes.length > 1 ? ` ${votesReturned}/${flow.votes.length} 票` : ""}${flowIndex >= 0 ? ` · 第 ${flowIndex + 1}/${asset.steps.length} 步` : ""} · 只读浏览`
        : `${asset.steps.length} 个步骤 · 只读浏览`;
  // 正在跑的不是手上这个：明说一句，别让人以为看的就是运行中的。
  const meta = running && asset && asset.name !== running ? `${baseMeta} · 运行中：${running}` : baseMeta;
  return <header className="rv-head">
    <div className="rv-kicker">RalphFlow <span aria-hidden="true">/</span> 只读查看器</div>
    <div className="rv-title-row">
      <h1 className="rv-title">{asset?.name ?? "工作流浏览"}</h1>
    </div>
    <p className="rv-meta">{meta}</p>
    {asset?.description ? <p className="rv-desc">{asset.description}</p> : null}
    {flow && (flow.stage === "gate" || flow.stage === "paused") ? <div className="rv-callout"><strong>{STAGE_LABELS[flow.stage]}</strong> · {flow.hint} <span className="rv-foot">在聊天里继续或放行。</span></div> : null}
    {catalog.length > 0 ? <div className="rv-toolbar">
      <label className="rv-select-label">工作流</label>
      <WorkflowPicker catalog={catalog} name={name} running={running} onChoose={onChoose} />
    </div> : null}
  </header>;
}

function FlowList({ asset, flow, onOpen }: { asset: ViewerAsset; flow: WorkflowStatus | null; onOpen: (id: string) => void }) {
  const currentIndex = flow ? asset.steps.findIndex((step) => step.id === flow.step) : -1;
  return <div>
    <div className="rv-section-head"><span>步骤链</span><span>on_pass 推进 · on_fail 回退</span></div>
    <div className="rv-flow">
    {asset.steps.map((step, index) => {
      const current = step.id === flow?.step;
      const command = (current && flow?.program ? flow.program.command : step.command);
      const passed = flow?.stage === "done" || (currentIndex >= 0 && index < currentIndex);
      const runtime = flow?.steps.find((candidate) => candidate.id === step.id);
      const failed = (runtime?.failures ?? 0) > 0;
      return <div key={step.id} className="rv-flow-item" data-current={current ? "true" : "false"} data-done={passed ? "true" : "false"}>
        <span className="rv-flow-dot" aria-hidden="true" />
        <button type="button" className="rv-step" data-ralphflow-step={step.id} data-current={current ? "true" : "false"} data-done={passed ? "true" : "false"} data-failed={failed ? "true" : "false"} aria-label={`查看步骤 ${step.description || step.id}`} onClick={() => onOpen(step.id)}>
          <div className="rv-card-top"><span>步骤 {String(index + 1).padStart(2, "0")} · {step.id}</span><span>{command && "程序验证 · "}{step.manual ? "人工门" : step.checks.length > 1 ? `${step.checks.length} 票 CHECK` : step.checks.length === 1 ? "有 CHECK" : "无 CHECK"}</span></div>
          <h3>{step.description || step.id}</h3>
          <p className="rv-step-preview">{step.checks.length ? `${step.checks[0]!.replace(/\s+/g, " ").trim()}${step.checks.length > 1 ? `　等 ${step.checks.length} 条` : ""}` : command ?? "跳过对抗性验证，完成即推进。"}</p>
          <div className="rv-card-badges">
            {flow && current ? <Chips chips={flowPhaseChips(flow)} />
              : <span className="rv-chip" data-tone={flow ? passed ? "done" : "off" : "off"}>{flow ? passed ? "已通过" : "未开始" : "静态浏览"}</span>}
            {failed ? <span className="rv-chip" data-tone="fault">返工 {runtime?.failures} 次</span> : null}
            {step.manual ? <span className="rv-chip" data-tone="wait">人工门</span> : null}
          </div>
          <div className="rv-card-foot"><span>通过 → {step.onPass === "done" ? "结束" : step.onPass || "下一步"}</span><span>详情 →</span></div>
        </button>
      </div>;
    })}
    </div>
  </div>;
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return <section className="rv-section"><div className="rv-label">{label}</div>{children}</section>;
}

function StepInspector({ asset, flow, step, onClose }: { asset: ViewerAsset; flow: WorkflowStatus | null; step: ViewerAssetStep; onClose: () => void }) {
  const runtime = flow?.steps.find((candidate) => candidate.id === step.id);
  const index = asset.steps.findIndex((candidate) => candidate.id === step.id);
  const current = flow?.step === step.id;
  const executed = current ? flow?.program?.command : undefined;
  return <aside className="rv-inspector" data-status={flowPanelStatus(flow, current)} data-ralphflow-step-inspector={step.id} aria-label={`步骤详情：${step.description || step.id}`}>
    <div className="rv-inspector-head">
      <div>
        <div className="rv-eyebrow">STEP · {String(index + 1).padStart(2, "0")} · {step.id}</div>
        <h2 className="rv-inspector-title">{step.description || step.id}</h2>
        <div className="rv-inspector-sub">
          {current && flow ? <Chips chips={flowPhaseChips(flow)} />
            : <span className="rv-chip" data-tone={current ? "run" : "off"}>{current ? "当前步骤" : "静态浏览"}</span>}
          <span>· {step.manual ? "人工审查门" : "自动推进"}</span>
        </div>
      </div>
      <button type="button" className="rv-back" onClick={onClose} aria-label="返回步骤链">← 步骤链</button>
    </div>
    <Section label="DO · 步骤任务"><pre className="rv-pre">{step.do || "（未声明 DO）"}</pre></Section>
    {executed && executed !== step.command && <Section label="本轮程序验证"><pre className="rv-pre">{executed}</pre></Section>}
    {step.command && <Section label="程序验证 · 当前定义"><pre className="rv-pre">{step.command}</pre></Section>}
    <Section label="CHECK · 独立验收">
      {step.checks.length === 0 ? <p className="rv-note">（跳过对抗性验证）</p>
        : step.checks.length === 1 ? <pre className="rv-pre">{step.checks[0]}</pre>
          : <div className="rv-check-list">{step.checks.map((criterion, checkIndex) => <div className="rv-check" key={checkIndex}>
            <div className="rv-label">验证者 {checkIndex + 1}/{step.checks.length}</div>
            <pre className="rv-pre">{criterion}</pre>
          </div>)}</div>}
    </Section>
    <Section label="流转">
      <p className="rv-note">通过 → {step.onPass === "done" ? "结束" : step.onPass || "下一步"}</p>
      <p className="rv-note">失败 → {step.onFail === "done" ? "结束" : step.onFail || "自身"}</p>
    </Section>
    <Section label="输入 / 交付物">
      <p className="rv-note">输入：{step.input || "（无）"}</p>
      <p className="rv-note">交付物：{step.output || "（无）"}</p>
      {runtime ? <p className="rv-note">本步返工次数：{runtime.failures}</p> : null}
    </Section>
  </aside>;
}

export function ViewerPage(props: Props) {
  injectViewerCss();
  const status = useSyncExternalStore(props.source.subscribe, props.source.getSnapshot, props.source.getSnapshot);
  const notice = connectionNotice(status.connection);
  const [chosenName, setChosenName] = useState<string | null>(null);
  const [pinnedName, setPinnedName] = useState<string | null>(() => readStored(ASSET_STORAGE_KEY));
  const [selectedStep, setSelectedStep] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const catalog = status.catalog;
  const currentName = status.status?.workflow ?? null;
  const running = currentName && catalog.some((asset) => asset.name === currentName) ? currentName : null;
  // 跑着的那个优先于上次浏览偏好：打开查看器先看到正在跑的；手动切换在本次打开内仍然有效。
  const name = pickAssetName({ catalogNames: catalog.map((asset) => asset.name), running, chosen: chosenName, pinned: pinnedName });
  const asset = catalog.find((candidate) => candidate.name === name) ?? null;
  const flow = asset && status.status?.workflow === asset.name ? status.status : null;

  // 运行中的工作流换了身份（新一轮 / 换成别的 / 状态消失）→ 作废手动选择，重新跟随运行。
  useEffect(() => { setChosenName(null); }, [running]);

  // 换资产 / 打开或关闭详情后回到顶部：滚动容器是查看器自己，
  // 上一个长详情留下的 scrollTop 会盖住新面板的标题。
  useEffect(() => {
    const element = rootRef.current;
    if (element) element.scrollTop = 0;
  }, [name, selectedStep]);

  const choose = (next: string) => {
    setChosenName(next);
    setPinnedName(next);
    storeStored(ASSET_STORAGE_KEY, next);
    setSelectedStep(null);
  };
  const selectedFlowStep = selectedStep && asset ? asset.steps.find((step) => step.id === selectedStep) ?? null : null;

  return <div ref={rootRef} className="ralphflow-viewer" data-ralphflow-viewer>
    <Header asset={asset} flow={flow} catalog={catalog} name={name} running={running} onChoose={choose} />
    {status.error ? <div className="rv-banner" data-kind="error">{status.error}</div> : null}
    {notice.message ? <div className="rv-banner" data-connection={status.connection}
      data-kind={notice.terminal ? "terminal" : undefined}>{notice.message}</div> : null}
    {catalog.length === 0 ? <div className="rv-empty"><strong>还没有可显示的工作流</strong><span>在聊天里创建或启动一个工作流后，这里会显示只读结构。</span></div> : null}
    {asset?.invalid ? <div className="rv-banner" data-kind="error">{asset.problems.join("\n")}</div> : null}
    {asset && !asset.invalid ? selectedFlowStep ? <StepInspector asset={asset} flow={flow} step={selectedFlowStep} onClose={() => setSelectedStep(null)} />
      : <FlowList asset={asset} flow={flow} onOpen={setSelectedStep} /> : null}
  </div>;
}

/** 注册只读 tab：类型 + 右侧栏 seat；数据走调用方给的共享 status source。 */
export function registerViewerTab(ctx: Context, sourceOf: (sessionId: string) => Source): void {
  // `sidebarRightTabs` 在宿主里晚于客户端初始化就绪：用服务注入等它，而不是同步读一次。
  // 服务热重载或重新注入时，cordis 先卸载这个作用域（注销旧标签与面板）再重跑回调；
  // 注册与注销都归 effect 管理，因此不会丢标签，也不会留下重复或失效的注册。
  ctx.inject(["sidebarRightTabs"], (tabsCtx) => {
    // 服务在但槽位缺失：查看器单独降级，不拖垮客户端插件其余能力。
    if (!tabsCtx.slots) return;
    try {
      tabsCtx.effect(() => tabsCtx.sidebarRightTabs.register({
        id: VIEWER_TAB_ID,
        kind: VIEWER_KIND,
        title: () => "RalphFlow 查看器（只读）",
        guide: [{
          id: VIEWER_TAB_ID,
          order: 10,
          title: () => "RalphFlow 查看器（只读）",
          description: () => "浏览工作流的步骤链、DO/CHECK 与当前状态；启动、继续与放行都在聊天里完成。",
        }],
      }), "ralphflow viewer tab type");
      tabsCtx.effect(() => tabsCtx.slots.inject("sidebar.right.pane.tab", () => {
        try {
          return tabsCtx.slots.register({
            name: "sidebar.right.pane.tab",
            key: VIEWER_TAB_ID,
            inject: (sessionId: string) => ({ sessionId, source: sourceOf(sessionId) }),
          }, ViewerPage);
        } catch {
          return () => {};
        }
      }), "ralphflow viewer tab body");
    } catch {
      // 只读查看器是可降级能力：宿主右侧栏版本不匹配时不能拖垮整个客户端插件。
    }
  });
}
