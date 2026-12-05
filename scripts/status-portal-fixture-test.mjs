#!/usr/bin/env node
/**
 * 受控宿主夹具的装配契约（工单 #11）。
 *
 * 真机验收依赖夹具在浏览器里补上 `useDocumentPortal` 标准属性，并暴露真实的顶栏裁剪
 * 与故意裁剪开关。这里在 Node 里按宿主协议执行夹具的浏览器工厂：
 * 1. 包声明必须让 client-modules 能加载 `./client`（platform/inject/external/exports）；
 * 2. apply 必须向 slots.provideRoot 注入可调用的 useDocumentPortal；
 * 3. 真实宿主已提供同名属性（重复贡献抛错）时，夹具必须吞掉错误并保留宿主实现；
 * 4. 裁剪/解除裁剪/强制裁剪三个开关必须真实暴露，供真机脚本调用。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers/status-portal-fixture");
const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));

console.log("A 宿主可加载的 client 包声明");
{
  check("包声明 dsh.client.platform=web", pkg.dsh?.client?.platform === "web", JSON.stringify(pkg.dsh));
  check("client 半边声明 inject slots", JSON.stringify(pkg.dsh?.client?.inject) === JSON.stringify(["slots"]), JSON.stringify(pkg.dsh?.client?.inject));
  check("react/react-dom 走宿主共享模块表", ["react", "react-dom"].every((name) => pkg.dsh?.client?.external?.includes(name)), JSON.stringify(pkg.dsh?.client?.external));
  check("exports['./client'] 指向真实文件", pkg.exports?.["./client"] === "./client.js" && fs.existsSync(path.join(dir, pkg.exports["./client"])));
}

/** Execute the browser factory against a minimal ModuleLoader + React surface. */
function loadFixture() {
  let factory;
  const window = {
    __ModuleLoader__: {
      load({ id, factory: received }) {
        assert.equal(id, "status-portal-fixture");
        factory = received;
      },
    },
  };
  const react = {
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    createElement: (type, props) => ({ type, props }),
  };
  const reactDom = { createPortal: (children) => children };
  vm.runInNewContext(fs.readFileSync(path.join(dir, "client.js"), "utf8"), { window, console });
  assert.equal(typeof factory, "function", "factory must register through window.__ModuleLoader__.load");
  const module = factory((name) => {
    if (name === "react") return react;
    if (name === "react-dom") return reactDom;
    throw new Error(`unexpected external ${name}`);
  });
  return { module, window };
}

console.log("B 注入等价标准属性");
{
  const { module, window } = loadFixture();
  check("浏览器半边声明 inject slots", JSON.stringify(module.inject) === JSON.stringify(["slots"]), JSON.stringify(module.inject));
  let contribution = null;
  module.apply({ slots: { provideRoot(value) { contribution = value; return () => {}; } } });
  check("apply 向 slots.provideRoot 提供属性", contribution !== null);
  check("属性名与组件消费的 useDocumentPortal 一致", typeof contribution?.props?.useDocumentPortal === "function", JSON.stringify(Object.keys(contribution?.props ?? {})));
  const Portal = contribution.props.useDocumentPortal();
  check("调用标准属性得到 Portal 组件", typeof Portal === "function" && Portal.name === "DocumentPortal", String(Portal?.name));
  check("夹具记录注入成功", window.__statusPortalFixture.injected === true);
  for (const name of ["clipHeaderTitleCluster", "unclipHeader", "forceClipPopover", "releaseForcedClip"]) {
    check(`暴露 ${name} 供真机脚本调用`, typeof window.__statusPortalFixture[name] === "function");
  }
}

console.log("C 真实宿主已提供标准属性时不抢占");
{
  const { module, window } = loadFixture();
  module.apply({ slots: { provideRoot() { throw new Error("duplicate root standard prop 'useDocumentPortal'"); } } });
  check("重复贡献异常被吞掉，宿主实现保留", window.__statusPortalFixture.injected === false && /duplicate/.test(window.__statusPortalFixture.error ?? ""), JSON.stringify(window.__statusPortalFixture));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
