/**
 * dsh 0.4 宿主准入与客户端接入面（#50）的确定性回归。
 *
 * 验收面选在**发布接缝**上，不读实现内部：
 *   1. 包清单只声明当前宿主线：`engines.dsh` 是 `^0.4.0-rc.1`，全部宿主 peer/dev
 *      依赖指向 `0.4.0-rc.1`，peer 仍为 optional（不触发 npm 二次安装宿主包）；
 *   2. 用宿主自己的 `evaluatePluginCompatibility` 判定：0.4.0-rc.1 通过，旧宿主被拒
 *      且拒绝原因就是 `engines.dsh` 的最低版本，而不是装成功后运行期才出故障；
 *   3. React 19 工具链（react / @types/react = 19.x）；
 *   4. 构建产物只从 UI 原语 `./client` 子路径导入，根入口导入为零。
 *
 * 前置：本测试读取 `lib/client.js`，需先 `npm run build`。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePluginCompatibility } from "@deepseek-ai/dsh-app-boot";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const HOST = "0.4.0-rc.1";
const PRIMITIVES = "@deepseek-ai/dsh-client-ui-primitives";
let passed = 0;
const check = (name, cond, detail = "") => {
  assert.ok(cond, `${name}${detail ? ` — ${detail}` : ""}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

console.log("A) 包清单只声明 0.4 宿主线");
check(`engines.dsh 为 ^${HOST}`, pkg.engines?.dsh === `^${HOST}`, JSON.stringify(pkg.engines));
check("全部 @deepseek-ai/dsh-* peer 依赖指向 0.4.0-rc.1",
  Object.entries(pkg.peerDependencies ?? {}).filter(([n]) => n === "@deepseek-ai/dsh" || n.startsWith("@deepseek-ai/dsh-"))
    .every(([, range]) => range === HOST),
  JSON.stringify(pkg.peerDependencies));
check("全部 @deepseek-ai/dsh-* 开发依赖指向 0.4.0-rc.1",
  Object.entries(pkg.devDependencies ?? {}).filter(([n]) => n === "@deepseek-ai/dsh" || n.startsWith("@deepseek-ai/dsh-"))
    .every(([, range]) => range === HOST),
  JSON.stringify(pkg.devDependencies));
check("宿主 peer 全部标记 optional",
  Object.keys(pkg.peerDependencies ?? {}).every((n) => pkg.peerDependenciesMeta?.[n]?.optional === true),
  JSON.stringify(pkg.peerDependenciesMeta));
check("cordis 对齐 0.4 宿主线（^4.3.0 / 4.3.0）",
  pkg.peerDependencies?.["@deepseek-ai/cordis"] === "^4.3.0" && pkg.devDependencies?.["@deepseek-ai/cordis"] === "4.3.0",
  JSON.stringify({ peer: pkg.peerDependencies?.["@deepseek-ai/cordis"], dev: pkg.devDependencies?.["@deepseek-ai/cordis"] }));

console.log("\nB) 宿主自己的兼容性门禁");
for (const version of [HOST, "0.4.0-rc.2", "0.4.0", "0.4.1"]) {
  check(`${version} 宿主准入通过`, evaluatePluginCompatibility(pkg, {}, version) === undefined);
}
for (const unsupported of ["0.2.1-rc.5", "0.2.2-rc.5", "0.3.0-rc.5", "0.4.0-alpha.3", "0.5.0"]) {
  const rejected = evaluatePluginCompatibility(pkg, {}, unsupported);
  check(`${unsupported} 被拒绝且原因指向 engines.dsh`, rejected?.requirements?.["engines.dsh"] === `^${HOST}`,
    JSON.stringify(rejected));
}

console.log("\nC) React 19 工具链");
const reactMajor = (range) => Number(String(range).replace(/^[^0-9]*/, "").split(".")[0]);
check("react 已是 19.x", reactMajor(pkg.devDependencies?.react) === 19, String(pkg.devDependencies?.react));
check("@types/react 已是 19.x", reactMajor(pkg.devDependencies?.["@types/react"]) === 19, String(pkg.devDependencies?.["@types/react"]));

console.log("\nD) 客户端模块图只走 UI 原语 ./client 子路径");
check("dsh.client.external 使用 ./client 子路径且不含根入口",
  pkg.dsh?.client?.external?.includes(`${PRIMITIVES}/client`) && !pkg.dsh.client.external.includes(PRIMITIVES),
  JSON.stringify(pkg.dsh?.client?.external));
const bundlePath = path.join(ROOT, "lib/client.js");
check("构建产物存在（先 npm run build）", fs.existsSync(bundlePath), bundlePath);
const bundle = fs.readFileSync(bundlePath, "utf8");
check("构建产物从 ./client 子路径导入", bundle.includes(`${PRIMITIVES}/client`));
check("构建产物没有根入口导入", !new RegExp(`["']${PRIMITIVES.replace("/", "\\/")}["']`).test(bundle));
const clientSources = fs.readdirSync(path.join(ROOT, "src/client")).filter((f) => /\.tsx?$/.test(f));
const rootImport = clientSources.filter((f) => new RegExp(`from\\s+["']${PRIMITIVES.replace("/", "\\/")}["']`).test(fs.readFileSync(path.join(ROOT, "src/client", f), "utf8")));
check("客户端源码没有根入口导入", rootImport.length === 0, rootImport.join(", "));

console.log(`\nPASS: ${passed} passed, 0 failed`);
