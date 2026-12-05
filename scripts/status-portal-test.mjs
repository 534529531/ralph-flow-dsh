#!/usr/bin/env node
/**
 * 状态胶囊浮层的无头接缝：顶栏动作槽位注入受控宿主属性。
 *
 * 判据（工单 #6）：
 * 1. 宿主提供 `useDocumentPortal` 时，浮层交给 Portal 组件，顶栏内联挂载点不再承接浮层；
 * 2. 经 Portal 的浮层带 Portal 层标记，并沿用插件 `ralphflow-` 样式作用域；
 * 3. 浮层 `position: fixed`、`z-index: 1100`，表面/边框/圆角/阴影/字号取自宿主主题 token 且不透明；
 * 4. Flow、独立验证、Graph、终态、暂停/审查门五类内容在浮层里完整可读；
 * 5. 浮层只读：没有任何按钮或点击动作；
 * 6. 没有 Portal 钩子的当前宿主依赖图安全内联降级。
 *
 * 这是纯读模型测试：直接调用 StatusSurface（无 React 运行时依赖），把 slot 宿主属性当作公开 Seam。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StatusSurface, placeStatusPopover, statusCss, statusPortalOf, STATUS_PORTAL_ATTRIBUTE, STATUS_Z_INDEX,
} from "../lib/client/status-surface.js";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

const isElement = (value) => value !== null && typeof value === "object" && typeof value.type !== "undefined" && value.props;
/** StatusSurface is pure; resolve its one nested function component to the host element tree. */
const resolveComponent = (element) => typeof element?.type === "function" ? resolveComponent(element.type(element.props)) : element;
function* elements(node) {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!isElement(node)) return;
  yield node;
  yield* elements(node.props.children);
}
const text = (node) => {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isElement(node) ? text(node.props.children) : "";
};

const flowStatus = (overrides = {}) => ({
  id: "run-flow", kind: "flow", workflow: "loop", task: "实现文档级 Portal", step: "implement",
  stage: "executing", hint: "", failures: 2, maxFailures: 3, updatedAt: "2026-12-04T00:00:00Z", report: null,
  steps: [
    { id: "implement", description: "实现浮层", current: true, failures: 2 },
    { id: "review", description: "审查改动", current: false, failures: 0 },
  ],
  votes: [], recent: [], ...overrides,
});
const voteStatus = (overrides = {}) => flowStatus({
  stage: "verifying",
  votes: [
    { index: 1, status: "passed", reason: "证据充分", check: "测试全绿" },
    { index: 2, status: "running", reason: "", check: "测试全绿" },
  ],
  ...overrides,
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
const surface = (status, options = {}) => StatusSurface({
  id: "rf-status", status, connection: "live", error: null, ...options,
});

console.log("A 注入 useDocumentPortal 的受控 slot 宿主属性");
let portalProps = null;
let portalCalls = 0;
const HostPortal = function HostPortal(props) { portalCalls++; portalProps = props; return null; };
const useDocumentPortal = () => HostPortal;
const portalSurface = surface(flowStatus(), {
  Portal: statusPortalOf({ useDocumentPortal }),
  placement: { left: 120, top: 64, width: 380, maxHeight: 480 },
  onKeyDown() {},
});
const surfaceElement = portalSurface.props.children;
const popover = resolveComponent(surfaceElement);
check("浮层经注入的 Portal 组件渲染", portalSurface.type === HostPortal);
HostPortal(portalSurface.props);
check("顶栏标题簇内不再承接浮层挂载（Portal 渲染位置返回空）", portalCalls === 1 && portalProps?.children === surfaceElement);
check("浮层根节点带可识别的 Portal 层标记", popover?.props?.[STATUS_PORTAL_ATTRIBUTE] !== undefined, JSON.stringify(popover?.props));
check("浮层沿用插件 ralphflow- 样式作用域标记", /(^|\s)ralphflow-status-popover(\s|$)/.test(popover?.props?.className ?? "") && /(^|\s)ralphflow-status-portal(\s|$)/.test(popover?.props?.className ?? ""), popover?.props?.className);
check("Portal 层接收文档级键盘监听", typeof portalProps?.onKeyDown === "function");

console.log("B 固定定位、层级与宿主主题 token");
const style = popover.props.style ?? {};
check("浮层采用 position: fixed", style.position === "fixed", JSON.stringify(style));
check("浮层层级为 1100", style.zIndex === 1100 && STATUS_Z_INDEX === 1100, String(style.zIndex));
check("浮层按触发按钮坐标落位", style.left === 120 && style.top === 64, JSON.stringify(style));
const popoverRule = statusCss.match(/\.ralphflow-status-popover\s*\{[^}]*\}/)?.[0] ?? "";
check("表面使用宿主不透明层 token", /background:\s*var\(--dsw-alias-bg-layer-2\)/.test(popoverRule) && !/rgba?\(|transparent/i.test(popoverRule), popoverRule.slice(0, 160));
check("边框、圆角、阴影、字号来自宿主主题 token", ["--dsw-alias-border-l1", "--dsw-radius-lg", "--dsw-elevation-prominent", "--dsh-content-font-size-secondary"].every((token) => popoverRule.includes(token)), popoverRule.slice(0, 220));

console.log("C 普通左对齐、贴右夹紧、窄视口、贴底收紧");
const rect = (left, bottom) => ({ left, right: left + 80, bottom });
const normal = placeStatusPopover(rect(120, 40), { width: 1000, height: 800 });
check("常规：与按钮左边缘对齐、下方 8px", normal.left === 120 && normal.top === 48, JSON.stringify(normal));
const right = placeStatusPopover(rect(900, 40), { width: 1000, height: 800 });
check("贴右边缘：向视口内夹紧并保留 16px", right.left === 604, JSON.stringify(right));
const narrow = placeStatusPopover(rect(120, 40), { width: 360, height: 800 });
check("窄视口：浮层收窄且左缘保留 16px", narrow.width === 328 && narrow.left === 16, JSON.stringify(narrow));
const bottom = placeStatusPopover(rect(120, 700), { width: 1000, height: 800 });
check("贴底边缘：收紧可用高度", bottom.maxHeight === 76, JSON.stringify(bottom));

console.log("D Flow 运行态内容");
{
  const popoverText = text(popover);
  check("展示本步任务", popoverText.includes("实现文档级 Portal"), popoverText.slice(0, 120));
  check("展示本步返工次数", popoverText.includes("本步返工 2 次"));
  check("展示步骤列表", popoverText.includes("步骤") && popoverText.includes("实现浮层") && popoverText.includes("审查改动"));
}

console.log("E 独立验证进行中内容");
{
  const popoverText = text(resolveComponent(surface(voteStatus())));
  check("展示各验证者实时返回状态", /验证者 1\/2 · 通过/.test(popoverText) && /验证者 2\/2 · 验证中/.test(popoverText), popoverText);
  check("展示检查依据", popoverText.includes("检查依据：测试全绿"));
  check("展示判定理由", popoverText.includes("证据充分"));
}

console.log("F Graph 运行态内容");
{
  const popoverText = text(resolveComponent(surface(graphStatus())));
  check("展示节点完成度", popoverText.includes("2/4 已完成"), popoverText);
  check("展示在飞节点数", popoverText.includes("1 在飞"));
  check("展示集成分支接纳进度", popoverText.includes("集成分支 integration") && popoverText.includes("已接纳 3"));
  check("展示交付汇总", ["已交付 2", "未接纳 1", "未验证 1", "未完成 1"].every((part) => popoverText.includes(part)), popoverText);
}

console.log("G 终态与暂停/审查门内容");
{
  const terminalText = text(resolveComponent(surface(flowStatus({ stage: "done", report: "/reports/run-flow.json", steps: [], failures: 0 }))));
  check("终态展示报告路径", terminalText.includes("报告：") && terminalText.includes("/reports/run-flow.json"), terminalText);
  const pausedText = text(resolveComponent(surface(flowStatus({
    stage: "paused", hint: "用户暂停：等待数据", recent: [{ step: "implement", event: "暂停", detail: "用户要求" }],
  }))));
  check("暂停展示暂停上下文", pausedText.includes("用户暂停：等待数据"), pausedText);
  check("暂停展示最近轨迹", pausedText.includes("最近轨迹") && pausedText.includes("用户要求"), pausedText);
  const gateText = text(resolveComponent(surface(flowStatus({
    stage: "gate", hint: "等待你放行", recent: [{ step: "implement", event: "审查门", detail: "等待人工放行" }],
  }))));
  check("人工审查门展示暂停上下文与最近轨迹", gateText.includes("等待你放行") && gateText.includes("最近轨迹") && gateText.includes("等待人工放行"), gateText);
}

console.log("H 只读边界与旧宿主降级");
{
  const subtree = [...elements(popover)];
  check("浮层内没有按钮（启动/暂停/取消/放行控制）", subtree.every((element) => element.type !== "button"), subtree.filter((element) => element.type === "button").length + " button(s)");
  check("浮层内没有点击或键盘动作挂载", subtree.every((element) => typeof element.props.onClick !== "function" && typeof element.props.onKeyDown !== "function"));
  check("浮层内没有控制面标记", subtree.every((element) => !("data-ralphflow-status-pause" in element.props) && !("data-ralphflow-status-action" in element.props)));
  check("无 useDocumentPortal 的 slot 宿主属性解析为空（当前宿主依赖图）", statusPortalOf({}) === null);
  const inline = resolveComponent(surface(flowStatus()));
  check("无 useDocumentPortal 时安全内联降级", inline.type === "div" && inline.props.className.includes("ralphflow-status-popover") && inline.props[STATUS_PORTAL_ATTRIBUTE] === undefined, JSON.stringify({ type: inline.type, className: inline.props.className }));
}

const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
check("宿主版本依赖声明未被本切片改动（无 useDocumentPortal 的 dsh 依赖即可通过类型检查/构建）",
  Object.keys(manifest.devDependencies).filter((name) => name.startsWith("@deepseek-ai/dsh")).every((name) => /^\d+\.\d+\.\d+-rc\.\d+$/.test(manifest.devDependencies[name])));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
