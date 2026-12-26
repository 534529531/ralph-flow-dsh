#!/usr/bin/env node
/**
 * 右侧栏只读查看器的无头渲染回归夹具。
 *
 * 判据：
 * 1. 查看器可切换工作流资产，并展示步骤链、阶段芯片与 DO/CHECK 详情；
 * 2. 资产为空或定义损坏时显示只读空态/错误说明，不崩溃；
 * 3. 查看器只读：没有启动、暂停、放行等控制动作。
 *
 * 接缝：经 esbuild 打包真实的 `src/client/viewer.tsx`，只替换宿主边界
 * （React 运行时与 Menu 原语），让组件树在无浏览器环境里可遍历。
 */
import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { connectionNotice } from "../lib/client/connection.js";

const VIRTUAL = {
  react: `
    const Fragment = Symbol.for("ralphflow.test.fragment");
    let hookIndex = 0;
    let hookValues = [];
    const reset = () => { hookIndex = 0; };
    const useState = (initial) => {
      const index = hookIndex++;
      if (!(index in hookValues)) hookValues[index] = {
        value: typeof initial === "function" ? initial() : initial,
        setter: (next) => { hookValues[index].value = typeof next === "function" ? next(hookValues[index].value) : next; },
      };
      return [hookValues[index].value, hookValues[index].setter];
    };
    const useRef = (initial) => {
      const index = hookIndex++;
      if (!(index in hookValues)) hookValues[index] = { current: initial };
      return hookValues[index];
    };
    const useEffect = () => {};
    const useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();
    const childList = (props, children) => children.length ? children
      : props?.children === undefined ? [] : Array.isArray(props.children) ? props.children : [props.children];
    const createElement = (type, props, ...children) => {
      const { key, ...rest } = props ?? {};
      return { type, key: key ?? null, props: { ...rest, children: childList(props, children) } };
    };
    const jsx = (type, props, key) => createElement(type, key === undefined ? props : { ...props, key });
    const jsxs = jsx;
    const jsxDEV = jsx;
    globalThis.__rfHooks = { reset };
    export { Fragment, createElement, jsx, jsxs, jsxDEV, useState, useRef, useEffect, useSyncExternalStore };
  `,
  primitives: `
    export function Menu(props) { globalThis.__rfMenu = props; return props.anchor; }
  `,
};

const bundle = await build({
  entryPoints: ["src/client/viewer.tsx"],
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  plugins: [{
    name: "viewer-render-harness",
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: "react", namespace: "rf" }));
      b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, () => ({ path: "primitives", namespace: "rf" }));
      b.onLoad({ filter: /.*/, namespace: "rf" }, (args) => ({ contents: VIRTUAL[args.path], loader: "js" }));
    },
  }],
});

const sandbox = { module: { exports: {} }, exports: {}, console };
vm.runInNewContext(bundle.outputFiles[0].text, sandbox);
const { ViewerPage } = sandbox.module.exports;
const hooks = sandbox.__rfHooks;
assert.equal(typeof ViewerPage, "function", "viewer module must export the page");

const isElement = (value) => value !== null && typeof value === "object" && typeof value.type !== "undefined" && value.props;
function render(node) {
  if (Array.isArray(node)) return node.map(render);
  if (!isElement(node)) return node;
  if (typeof node.type === "function") return render(node.type(node.props));
  return { ...node, props: { ...node.props, children: render(node.props.children) } };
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

const stepsOf = (prefix, description) => [
  {
    id: `${prefix}-build`, description, do: `写出 ${prefix} 产物。`, checks: [`${prefix} 产物存在`, `${prefix} 内容正确`],
    input: "任务说明", output: `${prefix}.md`, onPass: `${prefix}-review`, onFail: `${prefix}-build`, manual: false,
  },
  {
    id: `${prefix}-review`, description: `${description} 审查`, do: "等待审查门。", checks: [],
    input: `${prefix}.md`, output: `${prefix}-review.md`, onPass: "done", onFail: `${prefix}-review`, manual: true,
  },
];
const loopAsset = {
  name: "loop", description: "循环工作流", invalid: false, problems: [], steps: stepsOf("loop", "实现切片"),
};
const specAsset = {
  name: "spec", description: "规格工作流", invalid: false, problems: [], steps: stepsOf("spec", "澄清规格"),
};
const brokenAsset = {
  name: "broken", description: "坏资产", invalid: true, problems: ["YAML 解析失败：expected block end"], steps: [],
};

const status = {
  id: "run-loop", workflow: "loop", task: "实现查看器", step: "loop-build",
  stage: "verifying", hint: "独立验证中。", failures: 1, maxFailures: 3, updatedAt: "now", report: null,
  steps: [
    { id: "loop-build", description: "实现切片", current: true, failures: 1 },
    { id: "loop-review", description: "实现切片 审查", current: false, failures: 0 },
  ],
  votes: [
    { index: 1, status: "passed", reason: "证据充分", check: "loop 产物存在" },
    { index: 2, status: "running", reason: "", check: "loop 内容正确" },
  ],
  recent: [],
};
let snapshot = { status, connection: "live", error: null, catalog: [loopAsset, specAsset] };
const source = {
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  dispose: () => {},
};
const renderPage = () => {
  hooks.reset();
  return render(ViewerPage({ sessionId: "session-viewer", source }));
};

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

console.log("A 步骤链、阶段芯片与当前进度");
{
  const tree = renderPage();
  const text = textOf(tree);
  check("展示正在运行的工作流资产", () => assert.match(text, /loop/));
  check("展示两段式进度「第 1/2 步」", () => assert.match(text, /第 1\/2 步/));
  check("展示 DO 已交卷与 CHECK 验证中的阶段芯片", () => {
    assert.match(text, /DO · 已交卷/);
    assert.match(text, /CHECK · 验证中 1\/2/);
  });
  check("展示步骤链的两步与人工门标记", () => {
    assert.match(text, /实现切片/);
    assert.match(text, /人工门/);
    assert.equal([...elements(tree)].filter((element) => "data-ralphflow-step" in element.props).length, 2);
  });
}

check("重载资产后，步骤详情标明本轮实际执行的程序和当前定义", () => {
  const original = snapshot;
  const command = '["npm","test"]';
  const step = { ...loopAsset.steps[0], command: '["npm","run","all"]' };
  snapshot = { ...snapshot, catalog: [{ ...loopAsset, steps: [step] }, specAsset],
    status: { ...status, program: { status: "passed", command } } };
  const card = [...elements(renderPage())].find(element => element.props["data-ralphflow-step"] === step.id);
  card.props.onClick();
  const detail = renderPage();
  const text = textOf(detail);
  [...elements(detail)].find(element => element.props["aria-label"] === "返回步骤链").props.onClick();
  snapshot = original;
  assert.match(text, /程序验证通过/);
  assert.ok(text.includes(command), "保留本轮实际执行的命令");
  assert.ok(text.includes(step.command), "仍可查阅当前定义");
});

console.log("B 切换工作流资产与 DO/CHECK 详情");
{
  const tree = renderPage();
  const menu = sandbox.__rfMenu;
  check("资产选择器提供全部工作流且不带类别分组", () => {
    assert.deepEqual(menu.items.map((item) => item.id), ["loop", "spec"]);
    assert.equal(menu.items.some((item) => item.type === "label"), false);
  });
  check("切换到另一个资产后展示它的步骤链", () => {
    menu.onSelect("spec");
    const text = textOf(renderPage());
    assert.match(text, /spec/);
    assert.match(text, /澄清规格/);
    assert.doesNotMatch(text, /实现切片/);
  });
  check("打开步骤详情展示 DO 与全部 CHECK 判据", () => {
    const first = [...elements(renderPage())].find((element) => "data-ralphflow-step" in element.props);
    assert(first, "step card must be rendered");
    first.props.onClick();
    const detail = renderPage();
    const text = textOf(detail);
    assert.match(text, /DO · 步骤任务/);
    assert.match(text, /写出 spec 产物/);
    assert.match(text, /CHECK · 独立验收/);
    assert.match(text, /spec 产物存在/);
    assert.match(text, /spec 内容正确/);
    assert([...elements(detail)].some((element) => "data-ralphflow-step-inspector" in element.props), "step inspector must be rendered");
  });
}

console.log("D 空态与损坏资产");
{
  snapshot = { status: null, connection: "live", error: null, catalog: [] };
  const tree = renderPage();
  const text = textOf(tree);
  check("空目录显示只读空态且不崩溃", () => {
    assert.match(text, /还没有可显示的工作流/);
    assert.match(text, /只读结构/);
  });
  snapshot = { status: null, connection: "live", error: null, catalog: [brokenAsset] };
  const brokenTree = renderPage();
  const brokenText = textOf(brokenTree);
  check("损坏资产显示错误说明且不渲染步骤链", () => {
    assert.match(brokenText, /定义无效/);
    assert.match(brokenText, /YAML 解析失败/);
    assert.equal([...elements(brokenTree)].some((element) => "data-ralphflow-step" in element.props), false);
  });
}

console.log("E 查看器保持只读");
{
  snapshot = { status, connection: "live", error: null, catalog: [loopAsset, specAsset] };
  const nodes = [...elements(renderPage())];
  check("没有启动、暂停、取消或放行控制按钮", () => {
    const labels = nodes.filter((element) => element.type === "button").map((element) => String(element.props?.["aria-label"] ?? textOf(element)));
    assert.equal(labels.some((label) => /启动|暂停|继续|取消|放行|批准/.test(label)), false, labels.join(" | "));
  });
  check("没有远程暂停标记", () => assert.equal(nodes.some((element) => "data-ralphflow-status-pause" in element.props), false));
}

console.log("F 连接状态横幅");
{
  const bannerText = () => {
    const tree = renderPage();
    const banners = [...elements(tree)].filter((element) => element.props?.className === "rv-banner");
    return banners.map(textOf).join("\n");
  };
  snapshot = { status, connection: "offline", error: null, catalog: [loopAsset, specAsset] };
  const offlineText = bannerText();
  check("可重连断连显示正在重新同步", () => {
    assert.match(offlineText, /正在重新同步/);
    assert.equal(offlineText.includes(connectionNotice("offline").message), true);
  });
  snapshot = { status, connection: "ended", error: null, catalog: [loopAsset, specAsset] };
  const endedText = bannerText();
  check("终结 EOF 显示终结离线文案", () => {
    assert.match(endedText, /状态流已结束/);
    assert.equal(endedText.includes(connectionNotice("ended").message), true);
  });
  check("终结 EOF 不误报正在重新同步", () => assert.doesNotMatch(endedText, /重新同步/));
  check("两种连接文案与状态详情共用同一判定来源", () => {
    assert.notEqual(connectionNotice("offline").message, connectionNotice("ended").message);
    assert.equal(connectionNotice("ended").terminal, true);
  });
  snapshot = { status, connection: "live", error: null, catalog: [loopAsset, specAsset] };
  check("恢复实时后连接横幅消失", () => assert.equal(bannerText(), ""));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
