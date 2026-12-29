/** The installed host parser/composer is the packaging gate, including its throw paths. */
import host from "@deepseek-ai/dsh/package.json" with { type: "json" };
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { Context } from "@deepseek-ai/cordis";
import { evaluatePluginCompatibility } from "@deepseek-ai/dsh-app-boot";
import { ClientModuleRegistry } from "@deepseek-ai/dsh-client-modules";
import { loadNoticeClient } from "./helpers/notice-client.mjs";
import { readPackedPackageInfo } from "./helpers/packed-package-info.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rf-client-package-"));
try {
  const pack = spawnSync("npm", ["pack", "--json", "--pack-destination", root], { encoding: "utf8" });
  assert.equal(pack.status, 0, pack.stderr);
  const packed = readPackedPackageInfo(pack.stdout);
  assert(packed, `npm pack --json 输出无法识别为包信息: ${(pack.stdout ?? "").slice(0, 300)}`);
  assert(packed.files.some((f) => f.path === "lib/client.js"));
  assert(packed.files.some((f) => f.path === "lib/client/index.d.ts"));
  assert(packed.files.some((f) => f.path === "lib/typert.js"));
  assert(packed.files.some((f) => f.path === "lib/status-contract.js"));
  assert(packed.files.some((f) => f.path === "lib/status-service.js"));
  assert.equal(spawnSync("tar", ["-xzf", path.join(root, packed.filename), "-C", root]).status, 0);
  const packageDir = path.join(root, "package");
  const manifestPath = path.join(packageDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  function compose(manifest) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const ctx = new Context();
    ctx.provide("logger", { warn() {} });
    ctx.provide("loader", { entries: () => [{
      options: { name: path.join(packageDir, "lib/index.js") },
      fiber: { uid: 1, entry: undefined, parent: {}, ctx: { fiber: { uid: null, entry: undefined, parent: {} } } },
      parent: { tree: { ctx: { baseUrl: pathToFileURL(root + "/").href } } },
    }] });
    return new ClientModuleRegistry(ctx).graph();
  }
  // Exercise the host's real compatibility gate, not a hand-written semver check.
  const HOST_VERSION = host.version;
  assert.equal(evaluatePluginCompatibility(pkg, {}, HOST_VERSION), undefined, `host admission: ${HOST_VERSION}`);
  for (const version of ["0.2.1-rc.5", "0.2.2-rc.5", "0.3.0-alpha.1", "0.3.0-rc.5", "0.4.0-alpha.3"]) {
    const rejected = evaluatePluginCompatibility(pkg, {}, version);
    assert(rejected, `legacy host must be rejected: ${version}`);
    assert.equal(rejected.requirements["engines.dsh"], `^${HOST_VERSION}`, `minimum-version reason: ${version}`);
  }
  // Peer ranges remain the fallback only when a manifest omits engines.dsh; engines.dsh alone decides.
  const peersOnly = structuredClone(pkg);
  delete peersOnly.engines;
  for (const name of Object.keys(peersOnly.peerDependencies)) if (name.startsWith("@deepseek-ai/dsh-")) {
    peersOnly.peerDependencies[name] = "0.2.1-rc.5";
  }
  assert(evaluatePluginCompatibility(peersOnly, {}, HOST_VERSION), "negative: a 0.2-only peer manifest rejects the 0.4 host");
  // The client module graph may only import the UI primitives' client subpath; the root is a host stub.
  assert(JSON.stringify(pkg.dsh.client.external) === JSON.stringify(["react", "@deepseek-ai/dsh-api-gateway/client", "@deepseek-ai/dsh-client-ui-primitives/client"]), JSON.stringify(pkg.dsh.client.external));
  const clientBundle = fs.readFileSync(path.join(packageDir, "lib/client.js"), "utf8");
  assert(clientBundle.includes("@deepseek-ai/dsh-client-ui-primitives/client"), "client bundle imports the primitives client subpath");
  assert(!/["']@deepseek-ai\/dsh-client-ui-primitives["']/.test(clientBundle), "client bundle has no root primitives import");
  // These remain host-version constraints, but must not install a second host via npm peers.
  for (const name of Object.keys(pkg.peerDependencies)) assert.equal(pkg.peerDependenciesMeta[name].optional, true);
  const composed = compose(pkg);
  assert(JSON.stringify(composed).includes(pkg.name));
  loadNoticeClient(); // The factory must also materialize and register its client face.
  for (const mutation of [
    (p) => { p.dsh.client.platform = 1; },
    (p) => { p.dsh.client.inject = "slots"; },
    (p) => { p.dsh.client.external = [1]; },
    (p) => { delete p.exports["./client"]; },
    (p) => { p.exports["./client"] = { types: "./lib/client/index.d.ts" }; },
    (p) => { p.exports["./client"].default = "./lib/missing.js"; },
  ]) {
    const bad = structuredClone(pkg);
    mutation(bad);
    assert.throws(() => compose(bad), /client-modules/);
  }
  console.log("15 passed, 0 failed — npm pack, 0.4 runtime admission, legacy rejection with minimum, peer fallback negative, 6 negative declarations");
} finally { fs.rmSync(root, { recursive: true, force: true }); }
