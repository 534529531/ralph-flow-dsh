#!/usr/bin/env node
/**
 * 工作流活动只读详情与查看器快捷入口（工单 #57）。
 *
 * 判据：
 * 1. 活动条目只读，并且主交互是 `expand`（面板内就地展开，不跳路由）；
 * 2. 悬停摘要卡（宿主 `details`）给出当前步骤与轮次；
 * 3. 展开内容惰性渲染只读实时详情：任务说明、步骤链、实时验证投票、最近轨迹、
 *    可复制报告路径与连接状态横幅；
 * 4. 详情订阅同一个共享状态源，实例推进时随状态更新，不新开轮询；
 * 5. 行尾快捷按钮安全调用右侧栏 `openTab` 打开并聚焦查看器；服务缺失或调用抛错时
 *    不抛错、不崩溃；
 * 6. 条目、悬停卡与详情都不承载停止、取消、暂停或放行控制动作。
 *
 * 接缝：真实 `registerWorkflowStatus` 注册路径 + esbuild 打包真实组件树，只替换
 * 宿主边界（React 运行时、UI 原语与右侧栏查看器）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  NO_ACTIVITY_ITEMS, WORKFLOW_ACTIVITY_ID, activityItemOf, activityRoundLabel,
  connectionBanner, copyReportPath, createWorkflowActivitySnapshot, openViewerTab,
} from "../lib/client/activity.js";
import { VIEWER_KIND } from "../lib/client/viewer-contract.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

// ── 组件树无头渲染夹具 ─────────────────────────────────────────────
const VIRTUAL = {
  react: `
    const Fragment = Symbol.for("ralphflow.test.fragment");
    let hookIndex = 0;
    let hookValues = [];
    const reset = () => { hookIndex = 0; hookValues = []; };
    const useState = (initial) => {
      const index = hookIndex++;
      if (!(index in hookValues)) hookValues[index] = typeof initial === "function" ? initial() : initial;
      const setter = (next) => { hookValues[index] = typeof next === "function" ? next(hookValues[index]) : next; };
      return [hookValues[index], setter];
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
  primitives: `export function StateDot() { return null; }`,
  viewer: `export function registerViewerTab() {}`,
};

const bundle = await build({
  stdin: {
    contents: [
      'export { registerWorkflowStatus } from "./src/client/status.tsx";',
      'export { ActivityContent, ActivityActions } from "./src/client/activity-view.tsx";',
    ].join("\n"),
    resolveDir: root,
    sourcefile: "session-panel-activity-detail-entry.tsx",
    loader: "tsx",
  },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  plugins: [{
    name: "session-panel-activity-detail-harness",
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: "react", namespace: "rf" }));
      b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, () => ({ path: "primitives", namespace: "rf" }));
      b.onResolve({ filter: /\/viewer\.js$/ }, () => ({ path: "viewer", namespace: "rf" }));
      b.onLoad({ filter: /.*/, namespace: "rf" }, (args) => ({ contents: VIRTUAL[args.path], loader: "js" }));
    },
  }],
});
const sandbox = { module: { exports: {} }, exports: {}, console, setTimeout };
vm.runInNewContext(bundle.outputFiles[0].text, sandbox);
const { registerWorkflowStatus, ActivityContent, ActivityActions } = sandbox.module.exports;
const hooks = sandbox.__rfHooks;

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
const find = (tree, attribute) => [...elements(tree)].find((element) => attribute in element.props);
const textAll = (tree) => textOf(tree);

// ── 真实注册路径：只替换宿主服务 ───────────────────────────────────
const captured = {};
const registered = {};
const opens = [];
let dismissals = 0;
const viewerService = { openTab(kind) { opens.push(kind); } };
const ctx = {
  remote: { $mount: async () => {} },
  inject: async (_deps, callback) => callback(ctx),
  effect: (callback) => { const dispose = callback(); return dispose ?? (() => {}); },
  get: (name) => (name === "sidebarRight" ? viewerService : undefined),
  slots: {
    inject(_name, factory) { factory(); },
    register(props, component) { captured[props.name] = { props, component }; return () => {}; },
  },
  sessionPanelActivities: { register(activity) { registered.activity = activity; return () => {}; } },
};
await registerWorkflowStatus(ctx);

const statusOf = (over = {}) => ({
  id: "run-detail", workflow: "loop", task: "把工作流活动做成只读实时详情", step: "implement",
  stage: "verifying", hint: "独立验证中。", failures: 1, maxFailures: 3, updatedAt: "now",
  report: "/tmp/ralph-flow/reports/run-detail.md",
  steps: [
    { id: "spec", description: "澄清规格", current: false, failures: 0 },
    { id: "implement", description: "实现切片", current: true, failures: 1 },
  ],
  votes: [
    { index: 1, status: "passed", reason: "证据充分", check: "实现产物存在" },
    { index: 2, status: "running", reason: "", check: "既有断言未弱化" },
  ],
  recent: [
    { step: "implement", event: "check-verdict", detail: "验证者 1 通过" },
    { step: "implement", event: "submit", detail: "交卷完成，开始独立验证" },
  ],
  ...over,
});

console.log("A 活动条目：就地展开的只读主交互与实时悬停摘要");
{
  const item = activityItemOf(statusOf());
  check("主交互是面板内 expand，不跳转路由", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(item.action)), { kind: "expand" });
  });
  check("条目没有 onStop / contextMenu：不承载实例控制", () => {
    assert.equal(item.onStop, undefined);
    assert.equal(item.contextMenu, undefined);
  });
  check("条目主文本给出工作流、当前步骤与阶段", () => {
    assert.match(item.text, /loop/);
    assert.match(item.text, /implement/);
    assert.match(item.text, /独立验证中/);
  });
  check("悬停摘要卡标题给出当前步骤", () => {
    assert.match(item.details.title, /loop/);
    assert.match(item.details.title, /implement/);
  });
  check("悬停摘要卡给出轮次与返工次数", () => {
    const description = item.details.description.join("\n");
    assert.match(description, /第 2 轮/);
    assert.match(description, /返工 1 次/);
    assert.equal(activityRoundLabel(statusOf()), "第 2 轮 · 返工 1 次");
  });
  check("悬停摘要卡包含任务说明与报告路径", () => {
    const description = item.details.description.join("\n");
    assert.match(description, /把工作流活动做成只读实时详情/);
    assert.match(description, /\/tmp\/ralph-flow\/reports\/run-detail\.md/);
  });
  check("条目完全不出现停止、取消、暂停、继续或放行文案", () => {
    assert.doesNotMatch(JSON.stringify(item), /停止|取消|暂停|继续|放行/);
  });
}

console.log("B 注册：展开内容与行尾动作槽位都挂在同一个活动 id 下");
{
  check("工作流活动仍以固定 id / order 注册且 uncounted", () => {
    assert.equal(registered.activity?.id, WORKFLOW_ACTIVITY_ID);
    assert.equal(registered.activity?.uncounted, true);
    assert.equal(registered.activity?.onStop, undefined);
  });
  check("注册展开内容槽位，key 为工作流活动 id", () => {
    const entry = captured["conversation.session.panel.activity.item.content"];
    assert.equal(entry?.props.name, "conversation.session.panel.activity.item.content");
    assert.equal(entry?.props.key, WORKFLOW_ACTIVITY_ID);
    assert.equal(typeof entry?.component, "function");
  });
  check("注册行尾动作槽位，key 为工作流活动 id", () => {
    const entry = captured["conversation.session.panel.activity.item.actions"];
    assert.equal(entry?.props.name, "conversation.session.panel.activity.item.actions");
    assert.equal(entry?.props.key, WORKFLOW_ACTIVITY_ID);
    assert.equal(typeof entry?.component, "function");
  });
  check("输入区 dock 仍只保留暂停与审查门提示", () => {
    assert.ok(captured["conversation.input.dock"]);
    assert.equal(captured["conversation.session.header.actions"], undefined);
  });
}

let snapshot = {
  status: statusOf(), connection: "live", error: null, catalog: [],
};
const source = {
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  dispose: () => {},
};
const contentEntry = captured["conversation.session.panel.activity.item.content"];
const contentProps = {
  sessionId: "session-owner", itemId: "run-detail",
  ...contentEntry.props.inject("session-owner"),
};
const renderContent = () => {
  hooks.reset();
  return render(ActivityContent({ sessionId: "session-owner", itemId: "run-detail", source }));
};

console.log("C 展开内容：惰性渲染六类只读实时详情");
{
  const tree = renderContent();
  const text = textAll(tree);
  check("渲染任务说明", () => assert.match(text, /把工作流活动做成只读实时详情/));
  check("渲染完整步骤链并标出当前步骤", () => {
    assert.match(text, /澄清规格/);
    assert.match(text, /实现切片/);
    const current = [...elements(tree)].find((element) => element.props["data-ralphflow-step-current"] === "true");
    assert.ok(current, "缺少当前步骤标记");
    assert.match(textOf(current), /实现切片/);
  });
  check("渲染实时验证投票的通过 / 验证中状态与判据", () => {
    assert.match(text, /实现产物存在/);
    assert.match(text, /既有断言未弱化/);
    assert.match(text, /通过/);
    assert.match(text, /验证中/);
  });
  check("渲染最近轨迹", () => {
    assert.match(text, /check-verdict/);
    assert.match(text, /交卷完成，开始独立验证/);
  });
  check("渲染可复制报告路径", () => {
    assert.match(text, /\/tmp\/ralph-flow\/reports\/run-detail\.md/);
    assert.ok(find(tree, "data-ralphflow-copy-report"), "缺少复制报告路径按钮");
  });
  check("渲染连接状态横幅", () => {
    const banner = find(tree, "data-ralphflow-connection");
    assert.ok(banner, "缺少连接状态横幅");
    assert.equal(banner.props["data-ralphflow-connection"], "live");
    assert.match(text, /实时状态已连接/);
  });
  check("详情严格只读：没有停止、取消、暂停、继续或放行控件", () => {
    const buttons = [...elements(tree)].filter((element) => element.type === "button");
    assert.ok(buttons.length > 0, "至少有复制报告路径按钮");
    for (const button of buttons) {
      assert.doesNotMatch(textOf(button), /停止|取消|暂停|继续|放行/);
    }
    assert.equal(find(tree, "data-ralphflow-control"), undefined);
  });
}

console.log("D 详情随共享状态源实时推进，不新开轮询");
{
  const before = renderContent();
  const advanced = statusOf({
    step: "verify", stage: "gate",
    steps: [
      { id: "spec", description: "澄清规格", current: false, failures: 0 },
      { id: "implement", description: "实现切片", current: false, failures: 1 },
      { id: "verify", description: "放行查看器入口", current: true, failures: 0 },
    ],
    votes: [
      { index: 1, status: "passed", reason: "证据充分", check: "实现产物存在" },
      { index: 2, status: "passed", reason: "断言完整", check: "既有断言未弱化" },
    ],
  });
  snapshot = { ...snapshot, status: advanced };
  const after = renderContent();
  check("同一共享状态源让详情随实例推进更新", () => {
    assert.notEqual(textAll(after), textAll(before));
    assert.match(textAll(after), /放行查看器入口/);
    assert.match(textAll(after), /等待你放行/);
  });
  check("展开内容与活动观察复用同一个状态源实例", () => {
    assert.equal(contentEntry.props.inject("session-owner").source, contentEntry.props.inject("session-owner").source);
    assert.equal(typeof contentProps.source.getSnapshot, "function");
  });
  check("快照仍返回 expand 动作并随阶段更新宿主状态", () => {
    const observed = createWorkflowActivitySnapshot(source).getSnapshot();
    assert.equal(observed[0].status, "attention");
    assert.deepEqual(JSON.parse(JSON.stringify(observed[0].action)), { kind: "expand" });
  });
}

console.log("E 连接状态横幅区分在线、连接中与断连");
{
  check("在线横幅说明实时更新", () => {
    const banner = connectionBanner("live", null);
    assert.equal(banner.kind, "live");
    assert.match(banner.text, /实时状态已连接/);
  });
  check("建连中横幅说明正在连接", () => {
    const banner = connectionBanner("connecting", null);
    assert.equal(banner.kind, "wait");
    assert.match(banner.text, /正在连接/);
  });
  check("断连横幅保留最后状态与重同步提示", () => {
    const banner = connectionBanner("offline", "连接中断，显示最后状态；正在重新同步。");
    assert.equal(banner.kind, "error");
    assert.match(banner.text, /连接中断/);
    assert.match(banner.text, /重新同步/);
  });
  check("终结 EOF 横幅说明流已结束，不再提示重新同步", () => {
    const banner = connectionBanner("ended", null);
    assert.equal(banner.kind, "error");
    assert.match(banner.text, /状态流已结束/);
    assert.doesNotMatch(banner.text, /正在重新同步/);
  });
  snapshot = { ...snapshot, connection: "offline", error: "连接中断，显示最后状态；正在重新同步。" };
  const tree = renderContent();
  check("断连时展开内容渲染错误横幅而不是装作在线", () => {
    const banner = find(tree, "data-ralphflow-connection");
    assert.equal(banner?.props["data-ralphflow-connection"], "offline");
    assert.match(textAll(tree), /重新同步/);
  });
}

console.log("F 复制报告路径：真实写入剪贴板，缺失或失败时安全降级");
await checkAsync("复制成功时把精确报告路径写入剪贴板", async () => {
  let copied = null;
  const ok = await copyReportPath("/tmp/report.md", { writeText: async (text) => { copied = text; } });
  assert.equal(ok, true);
  assert.equal(copied, "/tmp/report.md");
});
await checkAsync("剪贴板不可用时返回 false 而不是抛错", async () => {
  assert.equal(await copyReportPath("/tmp/report.md", undefined), false);
  assert.equal(await copyReportPath("/tmp/report.md", {}), false);
});
await checkAsync("剪贴板写入抛错时返回 false 而不是崩溃", async () => {
  assert.equal(await copyReportPath("/tmp/report.md", { writeText: async () => { throw new Error("denied"); } }), false);
});
await checkAsync("没有报告路径时复制直接返回 false，不写入空串", async () => {
  let copied = null;
  assert.equal(await copyReportPath(null, { writeText: async (text) => { copied = text; } }), false);
  assert.equal(copied, null);
});

console.log("G 行尾快捷按钮：安全 openTab 查看器并聚焦");
{
  const actionsEntry = captured["conversation.session.panel.activity.item.actions"];
  const actionsProps = {
    sessionId: "session-owner", itemId: "run-detail", status: "running",
    dismissOverlay: () => { dismissals++; },
    ...actionsEntry.props.inject("session-owner"),
  };
  const renderActions = () => {
    hooks.reset();
    return render(actionsEntry.component(actionsProps));
  };
  const tree = renderActions();
  const button = find(tree, "data-ralphflow-open-viewer");
  check("行尾动作槽位渲染一个查看器快捷按钮", () => {
    assert.ok(button, "缺少查看器快捷按钮");
    assert.equal(button.type, "button");
    assert.match(button.props["aria-label"], /查看器/);
  });
  check("点击按钮调用右侧栏 openTab 打开查看器并关闭浮层", () => {
    opens.length = 0;
    dismissals = 0;
    button.props.onClick();
    assert.deepEqual(opens, [VIEWER_KIND]);
    assert.equal(VIEWER_KIND, "ralphflow-viewer");
    assert.equal(dismissals, 1);
  });
  check("右侧栏服务不可用时点击不抛错、不崩溃、不关浮层", () => {
    const originalGet = ctx.get;
    ctx.get = () => undefined;
    dismissals = 0;
    try {
      assert.doesNotThrow(() => button.props.onClick());
      assert.equal(dismissals, 0);
    } finally { ctx.get = originalGet; }
  });
  check("openTab 抛错时安全吞掉，不影响面板", () => {
    viewerService.openTab = () => { throw new Error("sidebar unavailable"); };
    dismissals = 0;
    try {
      assert.doesNotThrow(() => button.props.onClick());
      assert.equal(dismissals, 0);
    } finally {
      delete viewerService.openTab;
      viewerService.openTab = (kind) => { opens.push(kind); };
    }
  });
  check("按钮本身没有停止、取消、暂停、继续或放行文案", () => {
    assert.doesNotMatch(textOf(tree), /停止|取消|暂停|继续|放行/);
  });
  check("openViewerTab 对抛错 / 缺失服务都返回 false", () => {
    assert.equal(openViewerTab({ get: () => undefined }), false);
    assert.equal(openViewerTab({ get: () => ({ openTab: () => { throw new Error("x"); } }) }), false);
    assert.equal(openViewerTab({ get: () => ({ openTab: (kind) => { assert.equal(kind, VIEWER_KIND); } }) }), true);
  });
}

console.log("H 无实例时保持空列表，不注册假的详情");
{
  const empty = createWorkflowActivitySnapshot({
    getSnapshot: () => ({ status: null, connection: "connecting", error: null, catalog: [] }),
    subscribe: () => () => {},
  });
  check("无实例时返回同一个冻结空列表", () => {
    assert.equal(empty.getSnapshot(), NO_ACTIVITY_ITEMS);
    assert.equal(empty.getSnapshot(), NO_ACTIVITY_ITEMS);
  });
  check("活动模块不包含实例控制回调", () => {
    const text = ["activity.ts", "activity-view.tsx"].map((file) => fs.readFileSync(path.join(root, "src/client", file), "utf8")).join("\n");
    assert.equal(/onStop\s*:/.test(text), false, "活动模块不得承载 onStop 回调");
    assert.equal(/ralphflow-cancel|ralphflow-continue/.test(text), false, "活动模块不得承载取消或放行命令");
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
