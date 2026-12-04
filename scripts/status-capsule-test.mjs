#!/usr/bin/env node
/**
 * 状态胶囊主文本（默认离线验收）。
 *
 * 判据：Graph 与 Flow 断连重同步时，状态胶囊主文本里「同步中」恰好出现一次；
 * 连接恢复为实时后不再出现；Flow 的轮次/返工文案与 Graph 的阶段、完成计数保持不变。
 *
 * 接缝：走真实的 `registerWorkflowStatus` 注册路径，把受控的 slot 宿主属性
 * （`useWorkflowStatus`）注入状态胶囊组件，读取用户可见文本。组件源码经
 * esbuild + 最小 React 运行时在无头 Node 中渲染；只替换宿主边界（UI 原语、
 * 只读查看器标签页），不 mock 状态胶囊自身的文案逻辑。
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
    // 状态胶囊只在 Portal 宿主上量测浮层；主文本断言不需要布局副作用。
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
    name: "status-capsule-harness",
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

/** The real registration path, with a controlled slot host prop + inert host boundaries. */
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
const StatusCapsule = captured["conversation.session.header.actions"];
assert.equal(typeof StatusCapsule, "function", "header slot must register the status capsule");

/** Render the capsule through the real component and collect its user-visible text. */
function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node.type === "function") return textOf(node.type(node.props));
  return textOf(node.props?.children);
}
function capsuleText(status, connection) {
  hooks.reset();
  return textOf(StatusCapsule({
    useWorkflowStatus: (selector) => selector({ status, connection, error: null, catalog: [] }),
  }));
}
const occurrences = (text, needle) => text.split(needle).length - 1;

const flow = (over = {}) => ({
  id: "flow-1", kind: "flow", workflow: "loop", task: "修复状态胶囊", step: "implement",
  stage: "executing", hint: "", failures: 0, maxFailures: 3, updatedAt: "now", report: null,
  steps: [{ id: "implement", description: "实现", current: true, failures: 0 }],
  votes: [], recent: [], ...over,
});
const graph = (over = {}) => ({
  id: "graph-1", kind: "graph", workflow: "codewiki", task: "生成资产", step: "build",
  stage: "executing", hint: "", failures: 0, maxFailures: 3, updatedAt: "now", report: null,
  steps: [], votes: [], recent: [],
  graph: {
    phase: "执行中", status: "running",
    counts: { total: 4, completed: 2, running: 1, waiting: 0, pending: 1, blocked: 0 },
    current: { nodeId: "build", name: "构建", status: "running" },
    nextAction: null,
    nodes: [{
      id: "build", name: "构建", status: "running", label: "进行中", dependsOn: [], attempts: 1,
      current: true, execution: "background", artifact: null,
      check: { mode: "custom", status: "pending", reason: "", reworks: 0 },
      manual: "", integration: "", integrationCommit: null, todoId: null,
    }],
    integration: { branch: "ralph/integration", currentCommit: "abc123", accepted: 2 },
    delivery: { success: true, outcome: "pending", delivered: 2, unaccepted: 0, unverified: 1, unfinished: 1 },
  },
  ...over,
});

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

console.log("状态胶囊 · 断连文案");
check("Graph 断连重同步：主文本「同步中」恰好一次", () => {
  const text = capsuleText(graph(), "offline");
  assert.equal(occurrences(text, "同步中"), 1, `实际文案：${text}`);
  assert.match(text, /执行中 · 2\/4/, `Graph 阶段与完成计数应保留：${text}`);
});
check("Flow 断连：主文本「同步中」恰好一次", () => {
  const text = capsuleText(flow(), "offline");
  assert.equal(occurrences(text, "同步中"), 1, `实际文案：${text}`);
  assert.match(text, /implement · 第 1 轮 · 待交卷/, `Flow 轮次文案应保留：${text}`);
});
check("连接恢复为实时后，Graph 主文本不再含「同步中」", () => {
  const text = capsuleText(graph(), "live");
  assert.equal(occurrences(text, "同步中"), 0, `实际文案：${text}`);
});
check("连接恢复为实时后，Flow 主文本不再含「同步中」", () => {
  const text = capsuleText(flow(), "live");
  assert.equal(occurrences(text, "同步中"), 0, `实际文案：${text}`);
});

console.log("状态胶囊 · 既有文案不变");
check("Flow 执行中仍显示「第 N 轮」", () => {
  assert.match(capsuleText(flow({ failures: 1 }), "live"), /implement · 第 2 轮 · 待交卷/);
});
check("Flow 暂停时仍显示「返工 N 次」", () => {
  assert.match(capsuleText(flow({ stage: "paused", failures: 2 }), "live"), /implement · 返工 2 次 · 已暂停/);
});
check("Graph 仍显示阶段与完成计数，且断连时只加一次后缀", () => {
  const text = capsuleText(graph(), "connecting");
  assert.match(text, /执行中 · 2\/4/);
  assert.equal(occurrences(text, "同步中"), 1, `实际文案：${text}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
