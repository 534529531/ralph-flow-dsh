#!/usr/bin/env node
/**
 * 状态胶囊浮层的关闭交互（工单 #10）。
 *
 * 判据：在受控的 slot 宿主属性下分别进入 Portal 与内联两条路径，断言用户可见结果：
 * 1. 浮层内部点击（展开「最近轨迹」、选中复制报告路径）不关闭浮层；
 * 2. 点击浮层之外的页面区域关闭浮层；
 * 3. 再次点击状态胶囊按钮把已展开浮层收起；
 * 4. Escape 关闭浮层、阻止默认行为并把焦点归还状态胶囊按钮；
 * 5. Portal 模式经文档级监听捕获 Escape；内联模式沿用按钮容器的 Escape 处理；
 * 6. 外部点击钩子收到浮层根元素引用，浮层内部点击不被误判为外部点击；
 * 7. 只在浮层展开且存在有效实例状态时注册外部点击与键盘监听。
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
const statusDismissRegistration = pickExport("statusDismissRegistration");
const closeStatusOnEscape = pickExport("closeStatusOnEscape");
if (!StatusControlView || !statusPortalOf || !statusDismissRegistration || !closeStatusOnEscape) {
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
  // React keeps `ref` off props; preserve it so the test can assert which node the host hook receives.
  if (node.ref !== undefined) element.ref = node.ref;
  if (node.key !== undefined && node.key !== null) element.key = node.key;
  return element;
}
function* elements(node) {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!isElement(node)) return;
  yield node;
  yield* elements(node.props.children);
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isElement(node) ? textOf(node.props.children) : node;
};
const find = (tree, predicate) => [...elements(tree)].find(predicate);
const popoverOf = (tree) => find(tree, (element) => element.props?.["data-ralphflow-status-popover"] !== undefined);
const buttonOf = (tree) => find(tree, (element) => element.type === "button");
const escapeEvent = (key = "Escape") => {
  const event = { key, prevented: false, preventDefault() { event.prevented = true; } };
  return event;
};

const pausedStatus = () => ({
  id: "run-flow", kind: "flow", workflow: "loop", task: "补齐浮层关闭交互", step: "implement",
  stage: "paused", hint: "用户暂停：等待数据", failures: 0, maxFailures: 0, updatedAt: "2026-12-04T00:00:00Z",
  report: "/reports/run-flow.json",
  steps: [{ id: "implement", description: "实现浮层", current: true, failures: 0 }],
  votes: [], recent: [{ step: "implement", event: "暂停", detail: "用户要求" }],
});

/**
 * The header slot in miniature: `portal` selects the controlled host props (with or without
 * `useDocumentPortal`), and the harness owns `opened` so a second click really toggles.
 */
function createHost(portal) {
  let opened = false;
  const calls = { toggle: 0, close: 0, focus: 0, portalProps: null, portalMounts: 0 };
  const HostPortal = (props) => { calls.portalMounts++; calls.portalProps = props; return props.children; };
  const Portal = statusPortalOf(portal ? { useDocumentPortal: () => HostPortal } : {});
  const refs = {
    root: { current: null },
    trigger: { current: { focus() { calls.focus++; } } },
    surface: { current: null },
  };
  const tree = () => render(StatusControlView({
    id: "rf-status", status: pausedStatus(), connection: "live", error: null, opened, Portal,
    placement: Portal ? { left: 120, top: 64, width: 380, maxHeight: 480 } : null,
    dot: "•", rootRef: refs.root, triggerRef: refs.trigger, surfaceRef: refs.surface,
    onToggle() { calls.toggle++; opened = !opened; },
    onClose() { calls.close++; opened = false; },
  }));
  return { calls, refs, tree, isOpen: () => opened };
}

console.log("A 展开浮层：内部点击与折叠项不关闭");
for (const [mode, portal] of [["Portal 宿主", true], ["内联降级宿主", false]]) {
  const host = createHost(portal);
  let tree = host.tree();
  check(`${mode}：初始收起时没有浮层，也没有键盘监听`, popoverOf(tree) === undefined && tree.props.onKeyDown === undefined);
  buttonOf(tree).props.onClick();
  tree = host.tree();
  const popover = popoverOf(tree);
  check(`${mode}：点击状态胶囊展开浮层，aria-expanded=true`, popover !== undefined && buttonOf(tree).props["aria-expanded"] === true && host.isOpen());
  check(`${mode}：外部点击钩子收到的浮层根元素引用就是浮层根节点`, popover?.ref === host.refs.surface);
  check(`${mode}：浮层内「最近轨迹」折叠项与报告路径可读`,
    find(popover, (element) => element.type === "details") !== undefined
    && find(popover, (element) => element.type === "summary") !== undefined
    && textOf(popover).includes("/reports/run-flow.json"),
    textOf(popover).slice(0, 200));
  check(`${mode}：浮层内部没有任何点击/指针关闭处理（点折叠项与复制路径不关浮层）`,
    [...elements(popover)].every((element) => typeof element.props.onClick !== "function" && typeof element.props.onPointerDown !== "function"));
  // Simulate the native activation of the disclosure row and selecting the report path: with no
  // close handler anywhere in the surface subtree, the popover stays open.
  const summary = find(popover, (element) => element.type === "summary");
  const reportCode = find(popover, (element) => element.type === "code");
  summary?.props.onClick?.({});
  reportCode?.props.onClick?.({});
  check(`${mode}：在浮层内操作后浮层仍展开、未走关闭路径`, host.isOpen() && host.calls.close === 0, JSON.stringify(host.calls));
}

console.log("B 再次点击状态胶囊按钮收起浮层");
for (const [mode, portal] of [["Portal 宿主", true], ["内联降级宿主", false]]) {
  const host = createHost(portal);
  let tree = host.tree();
  buttonOf(tree).props.onClick();
  tree = host.tree();
  check(`${mode}：第一次点击展开`, host.isOpen() && popoverOf(tree) !== undefined);
  buttonOf(tree).props.onClick();
  tree = host.tree();
  check(`${mode}：第二次点击收起浮层`, !host.isOpen() && popoverOf(tree) === undefined);
  check(`${mode}：收起后按钮 aria-expanded=false 且不残留键盘监听`, buttonOf(tree).props["aria-expanded"] === false && tree.props.onKeyDown === undefined);
}

console.log("C Escape 关闭、阻止默认行为并归还焦点");
{
  const host = createHost(true);
  let tree = host.tree();
  buttonOf(tree).props.onClick();
  tree = host.tree();
  const keyDown = host.calls.portalProps?.onKeyDown;
  check("Portal 模式把文档级键盘监听交给宿主 Portal", typeof keyDown === "function" && host.calls.portalMounts === 1);
  const other = escapeEvent("a");
  keyDown(other);
  check("非 Escape 按键不关闭浮层", host.isOpen() && host.calls.close === 0 && !other.prevented);
  const escape = escapeEvent();
  keyDown(escape);
  check("文档级监听捕获 Escape：关闭浮层并阻止默认行为", !host.isOpen() && host.calls.close === 1 && escape.prevented, JSON.stringify(host.calls));
  check("Escape 关闭后焦点归还状态胶囊按钮", host.calls.focus === 1, String(host.calls.focus));
  tree = host.tree();
  check("关闭后浮层与 Portal 键盘监听一并移除", popoverOf(tree) === undefined && host.calls.portalMounts === 1);
}
{
  const host = createHost(false);
  let tree = host.tree();
  buttonOf(tree).props.onClick();
  tree = host.tree();
  check("内联模式在按钮容器上处理 Escape", typeof tree.props.onKeyDown === "function");
  const other = escapeEvent("a");
  tree.props.onKeyDown(other);
  check("内联模式非 Escape 按键不关闭浮层", host.isOpen() && host.calls.close === 0 && !other.prevented);
  const escape = escapeEvent();
  tree.props.onKeyDown(escape);
  check("内联模式 Escape 关闭浮层并阻止默认行为", !host.isOpen() && host.calls.close === 1 && escape.prevented, JSON.stringify(host.calls));
  check("内联模式 Escape 关闭后焦点归还状态胶囊按钮", host.calls.focus === 1, String(host.calls.focus));
}

console.log("D 外部点击监听只在展开且有实例状态时注册");
{
  const surface = { current: null };
  const open = statusDismissRegistration(true, "run-flow", surface);
  check("展开且存在有效实例状态时注册外部点击监听", open.open === true);
  check("外部点击钩子收到浮层根元素引用（内部点击不算外部）", open.surface === surface);
  check("收起后不注册外部点击监听", statusDismissRegistration(false, "run-flow", surface).open === false);
  check("实例状态消失后不残留外部点击监听", statusDismissRegistration(true, null, surface).open === false);
}
{
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const source = fs.readFileSync(path.join(repo, "src/client/status.tsx"), "utf8");
  check("复用宿主 UI 原语的外部点击关闭钩子", /useDismissOnOutsidePointer\s*\(/.test(source));
  check("外部点击关闭钩子显式传入浮层根元素引用", /useDismissOnOutsidePointer\(\s*root\s*,\s*dismiss\.open\s*,\s*setOpened\s*,\s*dismiss\.surface\s*\)/.test(source));
  const verifyAll = fs.readFileSync(path.join(repo, "scripts/verify-all.mjs"), "utf8");
  check("用例在默认离线验收的扫描范围内", path.basename(fileURLToPath(import.meta.url)).endsWith("-test.mjs")
    && /\.endsWith\("-test\.mjs"\)/.test(verifyAll));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
