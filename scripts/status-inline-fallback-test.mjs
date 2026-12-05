#!/usr/bin/env node
/**
 * 旧版宿主（未注入 `useDocumentPortal`）的状态胶囊内联降级（工单 #8）。
 *
 * 受控的槽位宿主属性是唯一输入：把 `useDocumentPortal` 从 `StatusSlotHostProps` 中移除，
 * 就复现了只安装当前 dsh 依赖图的旧版宿主。判据：
 * 1. 状态胶囊自身的按钮容器内同时承接触发按钮与浮层，浮层不经过 Portal，也不白屏；
 * 2. 降级模式构树不抛异常、不产生 console.error / console.warn；
 * 3. 内联与 Portal 两种宿主模式下，浮层内容与可访问性语义一致，
 *    覆盖 Flow、Graph、终态报告与暂停上下文；
 * 4. 点击开关与 Escape 关闭在降级模式仍然生效；
 * 5. 降级分支不硬导入宿主 Portal 原语，也不新增宿主版本依赖声明；
 * 6. 用例落在默认离线验收（`scripts/verify-all.mjs` 的 `*-test.mjs` 扫描）里。
 *
 * 纯读模型测试：直接调用公开视图与 slot 宿主属性接缝，不依赖浏览器布局或私有状态。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as surfaceModule from "../lib/client/status-surface.js";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};
const pickExport = (name) => {
  const value = surfaceModule[name];
  if (typeof value === "function") return value;
  failed++;
  console.log(`  ✗ 公开 Seam 缺少导出 ${name}`);
  return null;
};
const StatusControlView = pickExport("StatusControlView");
const statusPortalOf = pickExport("statusPortalOf");
const { STATUS_PORTAL_ATTRIBUTE } = surfaceModule;
if (!StatusControlView || !statusPortalOf) {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

const isElement = (value) => value !== null && typeof value === "object" && typeof value.type !== "undefined" && value.props;
/** Resolve function components the way React would, without a renderer (the repo's headless convention). */
function render(node) {
  if (Array.isArray(node)) return node.map(render);
  if (!isElement(node)) return node;
  if (typeof node.type === "function") return render(node.type(node.props));
  const props = { ...node.props };
  if ("children" in props) props.children = render(props.children);
  const element = { type: node.type, props };
  if (node.key !== undefined && node.key !== null) element.key = node.key;
  return element;
}
function* elements(node) {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!isElement(node)) return;
  yield node;
  yield* elements(node.props.children);
}
function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isElement(node) ? textOf(node.props.children) : "";
}
/** Content + accessibility projection: ignores positioning style and the portal-only marker class. */
const normalizeClass = (value) => String(value ?? "").split(/\s+/)
  .filter((name) => name && name !== "ralphflow-status-portal").sort().join(" ");
const keepsProp = (key) => key === "id" || key === "role" || key === "className"
  || key.startsWith("aria-") || key === "data-ralphflow-status-popover";
function shape(node) {
  if (Array.isArray(node)) return node.map(shape);
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!isElement(node)) return null;
  const props = {};
  for (const [key, value] of Object.entries(node.props)) {
    if (!keepsProp(key)) continue;
    props[key] = key === "className" ? normalizeClass(value) : value;
  }
  const sorted = Object.fromEntries(Object.keys(props).sort().map((key) => [key, props[key]]));
  return [node.type, sorted, shape(node.props.children)];
}
const sameShape = (a, b) => JSON.stringify(shape(a)) === JSON.stringify(shape(b));

const flowStatus = (overrides = {}) => ({
  id: "run-flow", kind: "flow", workflow: "loop", task: "实现文档级 Portal 降级", step: "implement",
  stage: "executing", hint: "", failures: 2, maxFailures: 3, updatedAt: "2026-12-04T00:00:00Z", report: null,
  steps: [
    { id: "implement", description: "实现浮层", current: true, failures: 2 },
    { id: "review", description: "审查改动", current: false, failures: 0 },
  ],
  votes: [
    { index: 1, status: "passed", reason: "证据充分", check: "测试全绿" },
    { index: 2, status: "running", reason: "", check: "测试全绿" },
  ],
  recent: [], ...overrides,
});
const graphStatus = () => ({
  id: "run-graph", kind: "graph", workflow: "codewiki", task: "梳理模块", step: "",
  stage: "executing", hint: "", failures: 0, maxFailures: 0, updatedAt: "2026-12-04T00:00:00Z", report: null,
  steps: [], votes: [], recent: [],
  graph: {
    phase: "执行节点", status: "running", counts: { total: 4, completed: 2, running: 1, waiting: 1, pending: 0, blocked: 0 },
    current: { nodeId: "write", name: "write", status: "running" },
    nextAction: null,
    nodes: [
      { id: "scan", name: "scan", status: "completed", label: "已完成", dependsOn: [], attempts: 1, current: false, execution: "background", artifact: null, check: { mode: "custom", status: "passed", reason: "ok", reworks: 1 }, manual: "", integration: "accepted", integrationCommit: "abc", todoId: null },
      { id: "write", name: "write", status: "running", label: "执行中", dependsOn: ["scan"], attempts: 1, current: true, execution: "background", artifact: null, check: { mode: "custom", status: "pending", reason: "", reworks: 0 }, manual: "", integration: "pending", integrationCommit: null, todoId: null },
    ],
    integration: { branch: "integration", currentCommit: "def", accepted: 3 },
    delivery: { success: true, outcome: "running", delivered: 2, unaccepted: 1, unverified: 1, unfinished: 1 },
  },
});
const terminalStatus = () => flowStatus({
  id: "run-done", stage: "done", task: "已完成的任务", failures: 0, steps: [], votes: [], recent: [],
  report: "/reports/run-flow.json", hint: "",
});
const pausedStatus = () => flowStatus({
  id: "run-paused", stage: "paused", hint: "用户暂停：等待数据",
  recent: [{ step: "implement", event: "暂停", detail: "用户要求" }],
});

/**
 * Build the status capsule the way the header slot does: resolve the optional portal from the
 * controlled host props, then render the pure control view. `portal: false` is the old host.
 */
function build({ portal, status, opened = true }) {
  const calls = { toggle: 0, close: 0, portalProps: null };
  const HostPortal = (props) => { calls.portalProps = props; return props.children; };
  const Portal = statusPortalOf(portal ? { useDocumentPortal: () => HostPortal } : {});
  const tree = render(StatusControlView({
    id: "rf-status", status, connection: "live", error: null, opened, Portal,
    placement: Portal ? { left: 120, top: 64, width: 380, maxHeight: 480 } : null,
    dot: "•",
    onToggle: () => { calls.toggle++; },
    onClose: () => { calls.close++; },
  }));
  return { tree, calls };
}

const cases = [
  ["Flow 运行态", flowStatus(), ["实现文档级 Portal 降级", "本步返工 2 次", "实现浮层", "审查改动", "验证者 1/2 · 通过"]],
  ["Graph 运行态", graphStatus(), ["2/4 已完成", "1 在飞", "集成分支 integration", "已接纳 3", "已交付 2", "未接纳 1", "未验证 1", "未完成 1"]],
  ["终态报告", terminalStatus(), ["报告：", "/reports/run-flow.json"]],
  ["暂停上下文", pausedStatus(), ["用户暂停：等待数据", "最近轨迹", "用户要求"]],
];

console.log("A 降级模式构树无异常、无 console 错误");
const consoleEvents = [];
const originalError = console.error;
const originalWarn = console.warn;
console.error = (...args) => { consoleEvents.push(["error", ...args.map(String)]); };
console.warn = (...args) => { consoleEvents.push(["warn", ...args.map(String)]); };
let buildFailure = null;
let built = [];
try {
  built = cases.map(([, status]) => ({ inline: build({ portal: false, status }), portal: build({ portal: true, status }) }));
} catch (cause) {
  buildFailure = cause;
} finally {
  console.error = originalError;
  console.warn = originalWarn;
}
check("移除 useDocumentPortal 后构树不抛异常", buildFailure === null, buildFailure instanceof Error ? buildFailure.stack : String(buildFailure));
check("两种宿主模式都不产生 console.error / console.warn", consoleEvents.length === 0, JSON.stringify(consoleEvents));
check("旧宿主解析出的 Portal 为空（内联分支）", statusPortalOf({}) === null);
if (buildFailure) {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

console.log("B 浮层内联挂在状态胶囊自身的按钮容器内");
for (const [index, [name, status]] of cases.entries()) {
  const { tree } = built[index].inline;
  const nodes = [...elements(tree)];
  const button = nodes.find((element) => element.type === "button");
  const popover = nodes.find((element) => element.props[STATUS_PORTAL_ATTRIBUTE] !== undefined)
    ?? nodes.find((element) => element.props["data-ralphflow-status-popover"] !== undefined);
  const root = tree;
  check(`${name}：按钮容器内同时承接按钮与浮层`, root.type === "div"
    && Array.isArray(root.props.children) && root.props.children.length === 2
    && root.props.children[0] === button && root.props.children[1] === popover);
  check(`${name}：浮层不是触发按钮的子节点，页面不白屏`, button !== undefined && popover !== undefined
    && ![...elements(button)].includes(popover) && textOf(button).length > 0 && textOf(popover).length > 0);
  check(`${name}：内联浮层不带 Portal 标记、固定定位或 Portal 样式类`, popover !== undefined
    && popover.props[STATUS_PORTAL_ATTRIBUTE] === undefined
    && popover.props.style === undefined
    && !/(^|\s)ralphflow-status-portal(\s|$)/.test(popover.props.className ?? ""));
  check(`${name}：浮层保留只读 role=status`, popover?.props.role === "status", String(popover?.props.role));
  check(`${name}：触发按钮的 aria-expanded / aria-controls 指向内联浮层`, button?.props["aria-expanded"] === true
    && button?.props["aria-controls"] === popover?.props.id);
}

console.log("C 内联与 Portal 模式内容、可访问性语义一致");
for (const [index, [name, , expected]] of cases.entries()) {
  const { inline, portal } = built[index];
  const pickPopover = (tree) => [...elements(tree)].find((element) => element.props["data-ralphflow-status-popover"] !== undefined);
  const inlinePopover = pickPopover(inline.tree);
  const portalPopover = pickPopover(portal.tree);
  const inlineText = textOf(inlinePopover);
  const portalText = textOf(portalPopover);
  check(`${name}：降级模式展示全部只读详情`, expected.every((part) => inlineText.includes(part)), inlineText.slice(0, 220));
  check(`${name}：两种模式文本一致`, inlineText === portalText && inlineText.length > 0);
  check(`${name}：两种模式内容与可访问性投影一致`, sameShape(inlinePopover, portalPopover),
    `${JSON.stringify(shape(inlinePopover)).slice(0, 400)}\n      ${JSON.stringify(shape(portalPopover)).slice(0, 400)}`);
  check(`${name}：Portal 模式仍带走 Portal 标记（对照组有效）`, portalPopover?.props[STATUS_PORTAL_ATTRIBUTE] === ""
    && /(^|\s)ralphflow-status-portal(\s|$)/.test(portalPopover.props.className ?? ""));
}

console.log("D 降级模式交互不因缺少新接口而失效");
{
  const { inline } = built[0];
  const root = inline.tree;
  const nodes = [...elements(root)];
  const button = nodes.find((element) => element.type === "button");
  const escape = (key) => {
    const event = { key, prevented: false, preventDefault() { event.prevented = true; } };
    return event;
  };
  button.props.onClick();
  check("点击触发按钮切换展开状态", inline.calls.toggle === 1, String(inline.calls.toggle));
  check("内联分支在按钮容器上处理 Escape", typeof root.props.onKeyDown === "function");
  const close = escape("Escape");
  root.props.onKeyDown(close);
  check("Escape 关闭浮层并阻止默认行为（与 Portal 模式语义一致）", inline.calls.close === 1 && close.prevented, JSON.stringify(inline.calls));
  root.props.onKeyDown(escape("a"));
  check("非 Escape 按键不关闭浮层", inline.calls.close === 1, String(inline.calls.close));
  const portalKeyDown = built[0].portal.calls.portalProps?.onKeyDown;
  check("Portal 模式同一 Escape 语义（对照组有效）", typeof portalKeyDown === "function");
  const portalClose = escape("Escape");
  portalKeyDown(portalClose);
  check("Portal 模式 Escape 同样关闭并阻止默认行为", built[0].portal.calls.close === 1 && portalClose.prevented, String(built[0].portal.calls.close));
}

console.log("E 降级切片没有宿主原语硬依赖，也不改宿主版本声明");
{
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const source = fs.readFileSync(path.join(repo, "src/client/status-surface.tsx"), "utf8");
  check("状态胶囊视图源码只有类型导入，不硬导入宿主原语", !/^\s*import\s+(?!type\b)/m.test(source));
  const builtSource = fs.readFileSync(path.join(repo, "lib/client/status-surface.js"), "utf8");
  const runtimeImports = [...builtSource.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  check("构建产物只依赖 React，不硬导入宿主 Portal 原语", runtimeImports.every((specifier) => specifier === "react/jsx-runtime"), runtimeImports.join(", "));
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
  const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})];
  check("宿主依赖声明仍指向当前 dsh 依赖图，未新增 Portal 包", declared.includes("@deepseek-ai/dsh-client-ui-primitives")
    && declared.every((name) => !/portal/i.test(name)), declared.filter((name) => /portal/i.test(name)).join(", "));
  const verifyAll = fs.readFileSync(path.join(repo, "scripts/verify-all.mjs"), "utf8");
  check("用例在默认离线验收的扫描范围内", path.basename(fileURLToPath(import.meta.url)).endsWith("-test.mjs")
    && /\.endsWith\("-test\.mjs"\)/.test(verifyAll));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
