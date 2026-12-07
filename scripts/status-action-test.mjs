#!/usr/bin/env node
/**
 * 输入区提示条：只在用户需要动作的阶段出现，且不再提供 Graph 后台暂停入口。
 *
 * 判据：
 * 1. 执行、验证、切换、完成等阶段不渲染提示条；
 * 2. 审查门与暂停阶段各渲染恰好一条提示条，并给出唯一的 `/ralphflow-continue` 继续动作；
 * 3. 任何阶段都不渲染独立暂停按钮或远程暂停标记，暂停动作只回宿主原生停止按钮。
 *
 * 接缝：走真实的 `registerWorkflowStatus` 注册路径，读取 `conversation.input.dock` 槽位组件，
 * 用受控 `useWorkflowStatus` 渲染；只替换宿主 UI 原语与原语边界。
 */
import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const VIRTUAL = {
  react: `
    const Fragment = Symbol.for("ralphflow.test.fragment");
    let hookIndex = 0;
    let hookValues = [];
    const reset = () => { hookIndex = 0; hookValues = []; };
    const useState = (initial) => {
      const index = hookIndex++;
      if (!(index in hookValues)) hookValues[index] = typeof initial === "function" ? initial() : initial;
      return [hookValues[index], () => {}];
    };
    const useRef = (initial) => {
      const index = hookIndex++;
      if (!(index in hookValues)) hookValues[index] = { current: initial };
      return hookValues[index];
    };
    const useId = () => ":r" + (hookIndex++) + ":";
    const useLayoutEffect = () => {};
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
    export { Fragment, createElement, jsx, jsxs, jsxDEV, useState, useRef, useId, useLayoutEffect };
  `,
  primitives: `
    export function StateDot() { return null; }
    export function useDismissOnOutsidePointer() {}
  `,
  viewer: `export function registerViewerTab() {}`,
};

const bundle = await build({
  entryPoints: ["src/client/status.tsx"],
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  plugins: [{
    name: "status-action-harness",
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: "react", namespace: "rf" }));
      b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: "primitives", namespace: "rf" }));
      b.onResolve({ filter: /\/viewer\.js$/ }, () => ({ path: "viewer", namespace: "rf" }));
      b.onLoad({ filter: /.*/, namespace: "rf" }, (args) => ({ contents: VIRTUAL[args.path], loader: "js" }));
    },
  }],
});

const sandbox = { module: { exports: {} }, exports: {}, console };
vm.runInNewContext(bundle.outputFiles[0].text, sandbox);
const { registerWorkflowStatus } = sandbox.module.exports;
const hooks = sandbox.__rfHooks;

const captured = {};
const ctx = {
  remote: { $mount: async () => {} },
  inject: async (_deps, callback) => callback(ctx),
  effect: () => {},
  slots: {
    inject(_name, factory) { factory(); },
    register(props, component) { captured[props.name] = component; return () => {}; },
  },
};
await registerWorkflowStatus(ctx);
const Action = captured["conversation.input.dock"];
assert.equal(typeof Action, "function", "input dock must register the action prompt");

const isElement = (value) => value !== null && typeof value === "object" && typeof value.type !== "undefined" && value.props;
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
  if (typeof node.type === "function") return textOf(node.type(node.props));
  return textOf(node.props?.children);
}
const render = (status) => {
  hooks.reset();
  return Action({ useWorkflowStatus: (selector) => selector({ status, connection: "live", error: null, catalog: [] }) });
};
const statusOf = (over = {}) => ({
  id: "run-action", workflow: "loop", task: "输入区提示条", step: "implement",
  stage: "executing", hint: "", failures: 0, maxFailures: 3, updatedAt: "now", report: null,
  steps: [{ id: "implement", description: "实现", current: true, failures: 0 }],
  votes: [], recent: [], ...over,
});

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

console.log("A 只有需要用户动作的阶段显示提示条");
for (const stage of ["executing", "verifying", "switching", "done", "cancelled", "failed", "unavailable"]) {
  check(`${stage} 不渲染提示条`, () => assert.equal(render(statusOf({ stage })), null));
}
for (const stage of ["gate", "paused"]) {
  check(`${stage} 渲染恰好一条提示条`, () => {
    const tree = render(statusOf({ stage }));
    const prompts = [...elements(tree)].filter((element) => "data-ralphflow-status-action" in element.props);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].props.role, "status");
  });
}

console.log("B 提示条只给一个继续动作");
check("审查门提示「等待你放行」并指向 /ralphflow-continue", () => {
  const text = textOf(render(statusOf({ stage: "gate" })));
  assert.match(text, /等待你放行/);
  assert.match(text, /输入 \/ralphflow-continue 继续/);
});
check("暂停且返工到上限时提示上限原因", () => {
  const text = textOf(render(statusOf({ stage: "paused", failures: 3, maxFailures: 3 })));
  assert.match(text, /返工已到上限/);
});
check("暂停未到上限时只说已暂停", () => {
  const text = textOf(render(statusOf({ stage: "paused", failures: 1, maxFailures: 3 })));
  assert.match(text, /已暂停/);
  assert.doesNotMatch(text, /返工已到上限/);
});

console.log("C 任何阶段都不再出现 Graph 后台暂停入口");
for (const stage of ["executing", "verifying", "switching", "gate", "paused", "done", "cancelled", "failed", "unavailable"]) {
  check(`${stage} 没有独立暂停按钮或远程暂停标记`, () => {
    const tree = render(statusOf({ stage, graph: { status: "running", nodes: [{ status: "running", execution: "background" }] } }));
    if (tree === null) return;
    const nodes = [...elements(tree)];
    assert.equal(nodes.some((element) => "data-ralphflow-status-pause" in element.props), false);
    assert.equal(nodes.some((element) => element.type === "button"), false);
    assert.doesNotMatch(textOf(tree), /Graph|暂停中/);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
