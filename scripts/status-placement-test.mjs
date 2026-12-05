#!/usr/bin/env node
/**
 * 状态胶囊浮层的定位边界契约（工单 #9）。
 *
 * 判据：给定触发按钮矩形、浮层实测尺寸与视口尺寸，产出不越界的左上坐标。
 * 1. 常规：左边缘与按钮对齐，顶部在按钮底部下方 8px；
 * 2. 贴右：向视口内侧夹紧，右侧保留 16px；
 * 3. 窄视口：浮层收窄到视口可用宽度，左右各留 16px；
 * 4. 贴底：向上收紧到视口内，底部保留 16px；
 * 5. 尺寸变化：高度变化后重新计算，仍不越界；
 * 6. 首帧：尚未取得测量结果时浮层不可见，不从 (0, 0) 闪出。
 *
 * 这是纯读模型测试：直接穿过 placeStatusPopover 这一公开 Seam，不耦合组件内部状态。
 */
import {
  StatusSurface, placeStatusPopover, statusCss, STATUS_VIEWPORT_MARGIN, STATUS_TRIGGER_GAP,
} from "../lib/client/status-surface.js";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

const MARGIN = 16;
const rect = (left, bottom) => ({ left, right: left + 80, bottom });
const size = (width, height) => ({ width, height });
const viewport = (width, height) => ({ width, height });
/** Effective painted height after the CSS max-height clamp. */
const paintedHeight = (placement, measured, vp) => Math.min(measured.height, placement.maxHeight);
const fits = (placement, measured, vp) => {
  const height = paintedHeight(placement, measured, vp);
  return placement.left >= MARGIN
    && placement.top >= MARGIN
    && placement.left + placement.width <= vp.width - MARGIN
    && placement.top + height <= vp.height - MARGIN;
};

const isElement = (value) => value !== null && typeof value === "object" && typeof value.type !== "undefined" && value.props;
const resolveComponent = (element) => typeof element?.type === "function" ? resolveComponent(element.type(element.props)) : element;
const flowStatus = {
  id: "run-flow", kind: "flow", workflow: "loop", task: "浮层定位与视口边界夹紧", step: "implement",
  stage: "executing", hint: "", failures: 1, maxFailures: 3, updatedAt: "2026-12-04T00:00:00Z", report: null,
  steps: [], votes: [], recent: [],
};

console.log("A 常规左对齐");
{
  const measured = size(380, 300);
  const vp = viewport(1000, 800);
  const placed = placeStatusPopover(rect(120, 40), vp, measured);
  check("左边缘与触发按钮对齐", placed.left === 120, JSON.stringify(placed));
  check("顶部位于按钮底部下方 8px", placed.top === 48 && placed.top === 40 + STATUS_TRIGGER_GAP, JSON.stringify(placed));
  check("常规位置完全落在视口内", fits(placed, measured, vp), JSON.stringify(placed));
}

console.log("B 贴右边缘夹紧");
{
  const measured = size(380, 300);
  const vp = viewport(1000, 800);
  const placed = placeStatusPopover(rect(900, 40), vp, measured);
  check("向视口内侧夹紧并保留 16px", placed.left === 604, JSON.stringify(placed));
  check("右侧不越界", placed.left + placed.width === vp.width - MARGIN, JSON.stringify(placed));
}

console.log("C 窄视口");
{
  const measured = size(380, 300);
  const vp = viewport(360, 800);
  const placed = placeStatusPopover(rect(120, 40), vp, measured);
  check("浮层收窄到视口可用宽度", placed.width === 328, JSON.stringify(placed));
  check("左缘保留 16px", placed.left === 16, JSON.stringify(placed));
  check("窄视口下不横向溢出", placed.left + placed.width <= vp.width - MARGIN, JSON.stringify(placed));
}

console.log("D 贴底边缘夹紧");
{
  const measured = size(380, 300);
  const vp = viewport(1000, 800);
  const placed = placeStatusPopover(rect(120, 700), vp, measured);
  check("顶部向上收紧，底部保留 16px", placed.top === 484, JSON.stringify(placed));
  check("底部不越界", placed.top + measured.height === vp.height - MARGIN, JSON.stringify(placed));
  check("可用高度为视口减去上下边距", placed.maxHeight === 768, JSON.stringify(placed));
}

console.log("E 尺寸变化重算");
{
  const vp = viewport(1000, 800);
  const anchor = rect(120, 700);
  const short = placeStatusPopover(anchor, vp, size(380, 200));
  const tall = placeStatusPopover(anchor, vp, size(380, 460));
  check("高度增大后顶点上移", short.top === 584 && tall.top === 324, JSON.stringify({ short: short.top, tall: tall.top }));
  check("两种高度都不把底部推出视口", fits(short, size(380, 200), vp) && fits(tall, size(380, 460), vp));
  const grown = placeStatusPopover(rect(120, 700), vp, size(380, 900));
  check("内容高于视口可用高度时仍从 16px 起收敛", grown.top === 16 && grown.maxHeight === 768, JSON.stringify(grown));
}

console.log("F 左侧越界与退化视口");
{
  const vp = viewport(1000, 800);
  const placed = placeStatusPopover(rect(-40, 40), vp, size(380, 300));
  check("按钮越过左缘时浮层左缘保留 16px", placed.left === 16, JSON.stringify(placed));
  const tiny = viewport(300, 200);
  const measured = size(380, 500);
  const tight = placeStatusPopover(rect(260, 180), tiny, measured);
  check("极窄且极矮视口仍完整夹在边距内", tight.left === 16 && tight.width === 268 && tight.top === 16 && fits(tight, measured, tiny), JSON.stringify(tight));
}

console.log("G 首帧测量前不可见");
{
  const Portal = ({ children }) => children;
  const hidden = resolveComponent(StatusSurface({
    id: "rf-status", status: flowStatus, connection: "live", error: null, Portal, placement: null,
  }).props.children);
  check("没有测量结果时浮层不可见", hidden.props.style?.visibility === "hidden", JSON.stringify(hidden.props.style));
  const shown = resolveComponent(StatusSurface({
    id: "rf-status", status: flowStatus, connection: "live", error: null, Portal,
    placement: { left: 120, top: 48, width: 380, maxHeight: 768 },
  }).props.children);
  check("取得测量结果后恢复可见", shown.props.style?.visibility === undefined && shown.props.style?.left === 120, JSON.stringify(shown.props.style));
}

console.log("H 首测高度与最终 maxHeight 同一上限");
{
  const portalRule = statusCss.match(/\.ralphflow-status-portal\s*\{[^}]*\}/)?.[0] ?? "";
  check("Portal 首测不被内联模式的 480px 上限截断", /max-height:\s*none/.test(portalRule), portalRule);
  const inlineRule = statusCss.match(/\.ralphflow-status-popover\s*\{[^}]*\}/)?.[0] ?? "";
  check("内联模式保留原有的高度上限", /max-height:\s*min\(480px, 100vh - 140px\)/.test(inlineRule), inlineRule.slice(0, 80));
  // 评审场景：视口 1000x800、anchor.bottom=700、内容固有高度 900px。
  // Portal 首测拿到固有高度，top 与 maxHeight 使用同一个收缩后的 768px。
  const content = size(380, 900);
  const placed = placeStatusPopover(rect(120, 700), viewport(1000, 800), content);
  const painted = Math.min(content.height, placed.maxHeight);
  check("首帧顶点按内容高度向上收紧", placed.top === 16 && placed.maxHeight === 768, JSON.stringify(placed));
  check("首帧底部不越出 16px 边距", placed.top + painted === 784, String(placed.top + painted));
}

check("视口边距常量保持 16px", STATUS_VIEWPORT_MARGIN === 16);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
