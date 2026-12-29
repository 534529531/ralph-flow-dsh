#!/usr/bin/env node
/**
 * 工作流活动（Session Panel）契约：注册、状态映射、空态与只读边界。
 *
 * 判据（工单 #54）：
 * 1. 客户端只向输入区 dock 注册提示，不再向 `conversation.session.header.actions`
 *    注册任何内容；旧状态胶囊、DocumentPortal、几何定位与外部点击关闭代码退役；
 * 2. 工作流活动经 `sessionPanelActivities` 注册：`uncounted: true`、无 `onStop`，
 *    由宿主原生活动面板绘制；
 * 3. 阶段映射固定：执行/验证/切换 = running，审查门/暂停 = attention，
 *    完成 = done，取消 = canceled，失败与建连前不可用 = failed；
 * 4. 无实例时返回空列表，宿主隐藏整个分组；
 * 5. 观察快照引用稳定，宿主活动中心不会把每次读取都判成变更；
 * 6. 包清单包含 Session Panel 的对等依赖（optional）、开发依赖与客户端 inject。
 *
 * 接缝：注册路径使用真实 `registerWorkflowStatus`（只替换宿主槽位服务），
 * 纯映射与快照稳定化直接穿过 `createWorkflowActivitySnapshot`。
 */
import host from "@deepseek-ai/dsh/package.json" with { type: "json" };
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  ACTIVITY_STATUS_BY_STAGE, NO_ACTIVITY_ITEMS, WORKFLOW_ACTIVITY_ID, WORKFLOW_ACTIVITY_ORDER,
  WORKFLOW_ACTIVITY_TITLE, activityItemOf, createWorkflowActivitySnapshot,
} from "../lib/client/activity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

const VIRTUAL = {
  "react-jsx": `
    const Fragment = Symbol.for("ralphflow.test.fragment");
    export const jsx = (type, props) => ({ type, props });
    export const jsxs = jsx;
    export const jsxDEV = jsx;
    export const useState = (initial) => [typeof initial === "function" ? initial() : initial, () => {}];
    export const useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();
    export const useEffect = () => {};
    export const useRef = (initial) => ({ current: initial });
    export { Fragment };
  `,
  primitives: `export function StateDot() { return null; }`,
  viewer: `export function registerViewerTab() {}`,
};
const bundle = await build({
  entryPoints: [path.join(root, "src/client/status.tsx")],
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  plugins: [{
    name: "session-panel-activity-harness",
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: "react-jsx", namespace: "rf" }));
      b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, () => ({ path: "primitives", namespace: "rf" }));
      b.onResolve({ filter: /\/viewer\.js$/ }, () => ({ path: "viewer", namespace: "rf" }));
      b.onLoad({ filter: /.*/, namespace: "rf" }, (args) => ({ contents: VIRTUAL[args.path], loader: "js" }));
    },
  }],
});
const sandbox = { module: { exports: {} }, exports: {}, console };
vm.runInNewContext(bundle.outputFiles[0].text, sandbox);
const { registerWorkflowStatus } = sandbox.module.exports;

console.log("A 真实注册路径：只留输入区 dock，工作流活动交给 Session Panel");
const slots = [];
const effects = [];
const registered = {};
const ctx = {
  remote: { $mount: async () => {} },
  inject: async (_deps, callback) => callback(ctx),
  effect: (callback) => { const dispose = callback(); effects.push(dispose); return dispose ?? (() => {}); },
  slots: {
    inject(_name, factory) { factory(); },
    register(props) { slots.push(props); return () => {}; },
  },
  sessionPanelActivities: {
    register(activity) { registered.activity = activity; return () => {}; },
  },
};
await registerWorkflowStatus(ctx);

check("不向顶栏会话头部动作槽位注册，只登记输入区与面板内展开/行尾动作", () => {
  assert.deepEqual(slots.map((slot) => slot.name).sort(), [
    "conversation.input.dock",
    "conversation.session.panel.activity.item.actions",
    "conversation.session.panel.activity.item.content",
  ]);
  assert.equal(slots.some((slot) => slot.name === "conversation.session.header.actions"), false);
});
check("工作流活动以固定 id / order 注册", () => {
  assert.equal(registered.activity?.id, WORKFLOW_ACTIVITY_ID);
  assert.equal(registered.activity?.order, WORKFLOW_ACTIVITY_ORDER);
  assert.equal(registered.activity?.title(), WORKFLOW_ACTIVITY_TITLE);
});
check("活动标记 uncounted，顶栏投影不出现冗余计数", () => {
  assert.equal(registered.activity?.uncounted, true);
});
check("活动没有 onStop：停止、取消、暂停仍只经对话与斜杠命令", () => {
  assert.equal(registered.activity?.onStop, undefined);
});
check("无实例时观察返回空列表且引用稳定", () => {
  const snapshot = registered.activity.observe("session-owner");
  const first = snapshot.getSnapshot();
  assert.equal(first.length, 0);
  assert.equal(snapshot.getSnapshot(), first);
  assert.equal(typeof snapshot.subscribe, "function");
});

console.log("B 阶段到宿主原生状态的固定映射");
const statusOf = (over = {}) => ({
  id: "run-1", workflow: "loop", task: "工作流活动迁移", step: "implement",
  stage: "executing", hint: "", failures: 0, maxFailures: 3, updatedAt: "now", report: null,
  steps: [{ id: "implement", description: "实现", current: true, failures: 0 }],
  votes: [], recent: [], ...over,
});
const expectations = {
  executing: "running", verifying: "running", switching: "running",
  gate: "attention", paused: "attention", done: "done",
  cancelled: "canceled", failed: "failed", unavailable: "failed",
};
for (const [stage, expected] of Object.entries(expectations)) {
  check(`${stage} → ${expected}`, () => {
    assert.equal(activityItemOf(statusOf({ stage })).status, expected);
    assert.equal(ACTIVITY_STATUS_BY_STAGE[stage], expected);
  });
}

console.log("C 条目只读且表达阶段与进度");
check("条目 id 跟随实例，主文本含工作流、步骤与阶段", () => {
  const item = activityItemOf(statusOf({ stage: "executing" }));
  assert.equal(item.id, "run-1");
  assert.match(item.text, /loop/);
  assert.match(item.text, /implement/);
  assert.match(item.text, /执行中/);
});
check("验证中条目给出已返回投票进度", () => {
  const item = activityItemOf(statusOf({
    stage: "verifying",
    votes: [{ index: 1, status: "passed", reason: "" }, { index: 2, status: "running", reason: "" }],
  }));
  assert.equal(item.status, "running");
  assert.match(item.text, /1\/2/);
});
check("条目只承载面板内 expand，不含 onStop 或 contextMenu", () => {
  const item = activityItemOf(statusOf({ stage: "gate" }));
  assert.equal(item.onStop, undefined);
  assert.deepEqual(item.action, { kind: "expand" });
  assert.equal(item.contextMenu, undefined);
});
check("不暂停时不伪造时间，悬停详情给出任务与报告", () => {
  const item = activityItemOf(statusOf({ stage: "done", report: "/tmp/report.md" }));
  assert.equal(item.time, null);
  assert.match(item.details.description.join("\n"), /工作流活动迁移/);
  assert.match(item.details.description.join("\n"), /\/tmp\/report\.md/);
});

console.log("C2 连接结局进入条目后缀与详情横幅（工单 #55）");
check("live：没有连接后缀，也没有连接横幅", () => {
  const item = activityItemOf(statusOf(), "live");
  assert.doesNotMatch(item.text, /同步中|已离线/);
  assert.doesNotMatch(item.details.description.join("\n"), /连接：/);
});
check("可重连断连：后缀「同步中」，详情明确正在重新同步", () => {
  const item = activityItemOf(statusOf(), "offline");
  assert.equal(item.text.split("同步中").length - 1, 1, item.text);
  assert.match(item.details.description.join("\n"), /连接：.*正在重新同步/);
});
check("终结 EOF：显示「已离线」，不再说同步中或重新同步", () => {
  const item = activityItemOf(statusOf(), "ended");
  assert.match(item.text, /已离线/);
  assert.doesNotMatch(item.text, /同步中/);
  const details = item.details.description.join("\n");
  assert.match(details, /状态流已结束/);
  assert.doesNotMatch(details, /正在重新同步/);
});
check("连接中仍显示一次「同步中」", () => {
  const item = activityItemOf(statusOf(), "connecting");
  assert.equal(item.text.split("同步中").length - 1, 1, item.text);
  assert.match(item.details.description.join("\n"), /正在连接状态流/);
});

console.log("D 观察快照引用稳定化");
const source = {
  value: { status: statusOf(), connection: "live", error: null, catalog: [] },
  getSnapshot() { return this.value; },
  listeners: new Set(),
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); },
};
const snapshot = createWorkflowActivitySnapshot(source);
check("同一状态对象重复读取返回同一数组与同一条目", () => {
  const first = snapshot.getSnapshot();
  assert.equal(first, snapshot.getSnapshot());
  assert.equal(first[0], snapshot.getSnapshot()[0]);
  assert.equal(first[0].status, "running");
});
check("状态对象与连接结局都未变时保持引用", () => {
  const before = snapshot.getSnapshot();
  source.value = { ...source.value, error: "断连" };
  assert.equal(snapshot.getSnapshot(), before);
});
check("连接结局变化后重建条目并给出统一横幅", () => {
  const before = snapshot.getSnapshot();
  source.value = { ...source.value, connection: "offline" };
  const after = snapshot.getSnapshot();
  assert.notEqual(after, before);
  assert.match(after[0].text, /同步中/);
  assert.match(after[0].details.description.join("\n"), /正在重新同步/);
  source.value = { ...source.value, connection: "ended" };
  const ended = snapshot.getSnapshot();
  assert.match(ended[0].text, /已离线/);
  assert.match(ended[0].details.description.join("\n"), /状态流已结束/);
  assert.doesNotMatch(ended[0].details.description.join("\n"), /正在重新同步/);
});
check("实例阶段变化后产生新快照与新状态", () => {
  const before = snapshot.getSnapshot();
  source.value = { ...source.value, status: statusOf({ stage: "gate" }) };
  const after = snapshot.getSnapshot();
  assert.notEqual(after, before);
  assert.equal(after[0].status, "attention");
});
check("实例消失后回到同一个冻结空列表", () => {
  source.value = { ...source.value, status: null };
  assert.equal(snapshot.getSnapshot(), NO_ACTIVITY_ITEMS);
  assert.equal(snapshot.getSnapshot(), NO_ACTIVITY_ITEMS);
});
check("订阅透传到共享状态源", () => {
  let calls = 0;
  const off = snapshot.subscribe(() => { calls++; });
  for (const listener of [...source.listeners]) listener();
  assert.equal(calls, 1);
  off();
  assert.equal(source.listeners.size, 0);
});

console.log("E 包清单声明与旧入口退役");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
check("Session Panel 对等依赖与宿主同版且 optional", () => {
  assert.equal(pkg.peerDependencies["@deepseek-ai/dsh-client-ui-session-panel"], host.version);
  assert.equal(pkg.peerDependenciesMeta["@deepseek-ai/dsh-client-ui-session-panel"].optional, true);
});
check("Session Panel 进入开发依赖与客户端 inject", () => {
  assert.equal(pkg.devDependencies["@deepseek-ai/dsh-client-ui-session-panel"], host.version);
  assert(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-session-panel"));
});
check("状态胶囊、文档门户、几何定位与外部点击关闭代码已退役", () => {
  assert.equal(fs.existsSync(path.join(root, "src/client/status-surface.tsx")), false);
  const sourceText = fs.readdirSync(path.join(root, "src/client"))
    .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
    .map((file) => fs.readFileSync(path.join(root, "src/client", file), "utf8"))
    .join("\n");
  for (const retired of ["conversation.session.header.actions", "DocumentPortal", "useDocumentPortal", "placeStatusPopover"]) {
    assert.equal(sourceText.includes(retired), false, `src/client 仍含 ${retired}`);
  }
});
check("旧顶栏门户与几何测试已退役，替换为本次契约测试", () => {
  for (const retired of [
    "status-capsule-test.mjs", "status-close-test.mjs", "status-geometry-test.mjs",
    "status-inline-fallback-test.mjs", "status-placement-test.mjs", "status-portal-test.mjs",
    "status-portal-fixture-test.mjs", "status-visibility-test.mjs",
  ]) {
    assert.equal(fs.existsSync(path.join(root, "scripts", retired)), false, `仍有 ${retired}`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
