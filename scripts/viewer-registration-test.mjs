#!/usr/bin/env node
/**
 * 查看器标签异步注册（#56）：右侧栏服务晚就绪、热重载与卸载都不丢标签。
 *
 * 判据站在真实客户端注册入口 `registerViewerTab` 外侧，用真实 cordis 服务生命周期驱动
 * 宿主右侧栏边界（`slots` + `sidebarRightTabs`）：
 *   A) `sidebarRightTabs` 晚于注册入口就绪：服务出现后仍注册标签类型与查看器面板，且可按 kind 打开；
 *   B) 服务热重载（销毁后重新注入）：旧注册随旧服务卸载，新服务上恰好恢复一份，不产生重复；
 *   C) 插件卸载：标签类型与查看器面板一并注销，不残留失效标签；
 *   D) 服务完全缺失：注册入口不阻塞、不抛错，客户端插件其余能力仍可继续注册。
 *
 * 接缝：只替换宿主右侧栏与 slots 外部服务，注册逻辑本身走打包后的真实客户端模块。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Context } from "@deepseek-ai/cordis";

const VIRTUAL = {
  react: `
    export const Fragment = Symbol.for("ralphflow.test.fragment");
    export const useEffect = () => {};
    export const useRef = (value) => ({ current: value });
    export const useState = (value) => [typeof value === "function" ? value() : value, () => {}];
    export const useSyncExternalStore = (_subscribe, snapshot) => snapshot();
    export const createElement = () => null;
    export const jsx = () => null;
    export const jsxs = jsx;
    export const jsxDEV = jsx;
  `,
  primitives: `
    export function Menu() { return null; }
  `,
};

/** 从真实客户端模块源码打包查看器注册入口，只替换浏览器渲染依赖。 */
async function loadViewerModule() {
  const bundle = await build({
    entryPoints: ["src/client/viewer.tsx"],
    bundle: true, write: false, platform: "node", format: "esm", jsx: "automatic",
    plugins: [{
      name: "viewer-registration-harness",
      setup(b) {
        b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: "react", namespace: "rf" }));
        b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, () => ({ path: "primitives", namespace: "rf" }));
        b.onLoad({ filter: /.*/, namespace: "rf" }, (args) => ({ contents: VIRTUAL[args.path], loader: "js" }));
      },
    }],
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-viewer-registration-"));
  const file = path.join(dir, "viewer.mjs");
  fs.writeFileSync(file, bundle.outputFiles[0].text, "utf-8");
  return import(pathToFileURL(file).href);
}

/** 宿主 slots 边界替身：记录注入/注册，并在重复 key 时像真实槽位一样拒绝。 */
function fakeSlots() {
  const body = { injected: [], registered: [], disposed: [], active: new Map() };
  const slots = {
    inject(name, factory) {
      body.injected.push(name);
      const disposeBody = factory();
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        body.disposed.push(`inject:${name}`);
        disposeBody?.();
      };
    },
    register(props, component) {
      if (body.active.has(props.key)) throw new Error(`slot key already registered: ${props.key}`);
      body.registered.push({ props, component });
      body.active.set(props.key, { props, component });
      return () => {
        if (!body.active.delete(props.key)) return;
        body.disposed.push(`register:${props.key}`);
      };
    },
  };
  return { slots, body };
}

/** 宿主 `sidebarRightTabs` 边界替身：真实约束——id/kind 重复即拒绝注册。 */
class HostTabRegistry {
  #types = new Map();
  #ids = new Set();

  get(kind) { return this.#types.get(kind); }
  entries() { return [...this.#types.values()]; }

  register(definition) {
    if (this.#ids.has(definition.id)) throw new Error(`tab id already registered: ${definition.id}`);
    if (this.#types.has(definition.kind)) throw new Error(`tab kind already registered: ${definition.kind}`);
    this.#ids.add(definition.id);
    this.#types.set(definition.kind, definition);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.#ids.delete(definition.id);
      if (this.#types.get(definition.kind) === definition) this.#types.delete(definition.kind);
    };
  }

  claim(address, kind) {
    const definition = this.#types.get(kind);
    if (!definition) throw new Error(`no tab type registered as ${kind}`);
    return { kind, contentId: address, title: definition.title(address) };
  }
}

const sourceFor = () => ({ getSnapshot: () => ({ catalog: [] }), subscribe: () => () => {}, dispose: () => {} });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${(error.stack ?? error.message).split("\n").slice(0, 6).join("\n      ")}`); }
};

const { VIEWER_KIND, VIEWER_TAB_ID, registerViewerTab } = await loadViewerModule();

console.log("A) 右侧栏服务晚于注册入口就绪");
const ctx = new Context();
const host = fakeSlots();
ctx.provide("slots", host.slots);
await check("服务缺失时注册入口立即返回且不阻塞", async () => {
  registerViewerTab(ctx, sourceFor);
  await tick();
  assert.equal(host.body.injected.length, 0);
  assert.equal(host.body.registered.length, 0);
});
let firstTabs;
let disposeFirstTabs;
await check("服务就绪后注册标签类型，且可按 kind 打开", async () => {
  firstTabs = new HostTabRegistry();
  disposeFirstTabs = ctx.provide("sidebarRightTabs", firstTabs);
  await tick();
  assert.equal(firstTabs.entries().length, 1, JSON.stringify(firstTabs.entries()));
  const definition = firstTabs.get(VIEWER_KIND);
  assert.equal(definition.id, VIEWER_TAB_ID);
  assert.equal(definition.kind, VIEWER_KIND);
  assert.equal(definition.title("sidebar://ralphflow-viewer"), "RalphFlow 查看器（只读）");
  const claim = firstTabs.claim("sidebar://ralphflow-viewer", VIEWER_KIND);
  assert.equal(claim.kind, VIEWER_KIND);
  assert.equal(claim.contentId, "sidebar://ralphflow-viewer");
});
await check("查看器面板注册在同一 tab id 下", async () => {
  assert.equal(host.body.injected.filter((name) => name === "sidebar.right.pane.tab").length, 1);
  assert.equal(host.body.registered.length, 1);
  assert.equal(host.body.registered[0].props.key, VIEWER_TAB_ID);
  assert.equal(typeof host.body.registered[0].component, "function");
});

console.log("\nB) 右侧栏服务热重载后恢复注册且不重复");
await check("服务销毁时旧标签与面板一并注销", async () => {
  // 移除旧服务：cordis 会卸载注入作用域，旧注册随 effect 一起释放。
  disposeFirstTabs();
  await tick();
  assert.equal(firstTabs.entries().length, 0, JSON.stringify(firstTabs.entries()));
  assert.equal(host.body.active.size, 0, JSON.stringify([...host.body.active.keys()]));
  assert.equal(host.body.disposed.filter((entry) => entry === "inject:sidebar.right.pane.tab").length, 1);
  assert.equal(host.body.disposed.filter((entry) => entry === `register:${VIEWER_TAB_ID}`).length, 1);
});
await check("服务重新注入后恰好恢复一份标签与面板", async () => {
  const nextTabs = new HostTabRegistry();
  ctx.provide("sidebarRightTabs", nextTabs);
  await tick();
  assert.equal(nextTabs.entries().length, 1, JSON.stringify(nextTabs.entries()));
  assert.equal(nextTabs.get(VIEWER_KIND).id, VIEWER_TAB_ID);
  assert.equal(host.body.active.size, 1, JSON.stringify([...host.body.active.keys()]));
  assert.equal(host.body.injected.filter((name) => name === "sidebar.right.pane.tab").length, 2);
  assert.equal(host.body.registered.length, 2);
});

console.log("\nC) 插件卸载时注销已有注册");
await check("卸载插件后标签类型与查看器面板都不残留", async () => {
  const appCtx = new Context();
  const appHost = fakeSlots();
  appCtx.provide("slots", appHost.slots);
  const appTabs = new HostTabRegistry();
  appCtx.provide("sidebarRightTabs", appTabs);
  const app = appCtx.plugin({ apply: (pluginCtx) => { registerViewerTab(pluginCtx, sourceFor); } });
  await app;
  await tick();
  assert.equal(appTabs.entries().length, 1);
  assert.equal(appHost.body.active.size, 1);
  await app.dispose();
  await tick();
  assert.equal(appTabs.get(VIEWER_KIND), undefined, JSON.stringify(appTabs.entries()));
  assert.equal(appHost.body.active.size, 0, JSON.stringify([...appHost.body.active.keys()]));
});

console.log("\nD) 右侧栏服务完全缺失时客户端插件其余能力正常");
await check("服务缺失只让查看器单独降级，其他槽位照常注册", async () => {
  const degradedCtx = new Context();
  const degradedHost = fakeSlots();
  degradedCtx.provide("slots", degradedHost.slots);
  registerViewerTab(degradedCtx, sourceFor);
  await tick();
  assert.equal(degradedHost.body.injected.length, 0);
  let registered = 0;
  const dispose = degradedHost.slots.inject("conversation.input.dock", () => {
    registered++;
    return () => {};
  });
  assert.equal(registered, 1);
  dispose();
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
