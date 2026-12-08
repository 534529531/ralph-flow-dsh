#!/usr/bin/env node
/**
 * `npm pack --json` 归一化（#43）的接缝测试。
 *
 * 验收面选在归一化函数与两支发布套件的公开输出上，不读实现内部：
 *   A) npm 10 数组形状取首元素；npm 12 对象形状取首个值，且不依赖固定包名键；
 *   B) 两种形状归一化结果一致，原字段（filename、files[].path）原样保留；
 *   C) 空数组、空对象、非法 JSON、缺少 filename 或 files 时返回 undefined（fail-closed）；
 *   D) 四处打包测试共用同一归一化函数，不再各自内联解析；
 *   E) 把 npm 输出改写成 npm 12 对象形状后，两支发布套件仍全绿；
 *      把输出改成不可识别形状后，套件以非零退出码和明确失败收尾，且无未捕获异常堆栈。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readPackedPackageInfo } from "./helpers/packed-package-info.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 600)}` : ""}`); }
}
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** npm 打包成功后 stdout 里的单个包信息，字段形态与 npm 10/12 实际输出一致。 */
const PACKAGE_INFO = {
  id: "ralphflow-dsh@2.7.1",
  name: "ralphflow-dsh",
  version: "2.7.1",
  filename: "ralphflow-dsh-2.7.1.tgz",
  files: [{ path: "lib/index.js" }, { path: "README.md" }],
};

console.log("A) npm 10 数组与 npm 12 对象归一到同一包信息");
{
  const npm10 = readPackedPackageInfo(JSON.stringify([PACKAGE_INFO]));
  check("npm 10 数组形状取首元素", sameJson(npm10, PACKAGE_INFO), JSON.stringify(npm10));

  const npm12 = readPackedPackageInfo(JSON.stringify({ "ralphflow-dsh": PACKAGE_INFO }));
  check("npm 12 对象形状取首个值", sameJson(npm12, PACKAGE_INFO), JSON.stringify(npm12));

  const keyless = readPackedPackageInfo(JSON.stringify({ "some-other-package": PACKAGE_INFO }));
  check("对象形状不依赖固定包名键", sameJson(keyless, PACKAGE_INFO), JSON.stringify(keyless));

  check("两种形状归一化结果一致", sameJson(npm10, npm12), `${JSON.stringify(npm10)} !== ${JSON.stringify(npm12)}`);
  check("归一化保留 filename", npm12?.filename === PACKAGE_INFO.filename, String(npm12?.filename));
  check("归一化保留 files[].path", sameJson(npm12?.files, PACKAGE_INFO.files), JSON.stringify(npm12?.files));
}

console.log("\nB) 不可识别输出返回 undefined，不把空清单当成通过");
{
  const UNRECOGNIZED = [
    ["空字符串", ""],
    ["仅空白", "  \n"],
    ["非法 JSON", "{not json"],
    ["空数组", "[]"],
    ["空对象", "{}"],
    ["null", "null"],
    ["数字", "42"],
    ["字符串", '"text"'],
    ["首元素不是对象", "[1]"],
    ["缺少 filename", JSON.stringify([{ files: [{ path: "lib/index.js" }] }])],
    ["filename 为空串", JSON.stringify([{ filename: "", files: [] }])],
    ["filename 非字符串", JSON.stringify([{ filename: 42, files: [] }])],
    ["缺少 files", JSON.stringify([{ filename: "ralphflow-dsh-2.7.1.tgz" }])],
    ["files 非数组", JSON.stringify([{ filename: "ralphflow-dsh-2.7.1.tgz", files: {} }])],
    ["对象值不是包信息", JSON.stringify({ "ralphflow-dsh": "oops" })],
    ["对象值为 null", JSON.stringify({ "ralphflow-dsh": null })],
  ];
  for (const [name, stdout] of UNRECOGNIZED) {
    const info = readPackedPackageInfo(stdout);
    check(`返回 undefined：${name}`, info === undefined, JSON.stringify(info));
  }
}

console.log("\nC) 四处打包测试共用同一归一化函数");
{
  const CONSUMERS = [
    "scripts/client-package-test.mjs",
    "scripts/prompt-contract-test.mjs",
    "scripts/release-2.7.0-test.mjs",
    "scripts/release-package-surface-test.mjs",
  ];
  for (const rel of CONSUMERS) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf-8");
    check(`${rel} 调用 readPackedPackageInfo`,
      /\breadPackedPackageInfo\s*\(/.test(text) && /from\s+"\.\/helpers\/packed-package-info\.mjs"/.test(text));
    check(`${rel} 不再内联按数组取首元素`, !/JSON\.parse\([^)\n]*\)\s*\[\s*0\s*\]/.test(text));
  }
}

/**
 * 用 PATH 里的 `npm` 替身包住真实 npm：成功时把数组输出改写成 npm 12 的对象形状，
 * 或直接输出不可识别的包信息，从而在 npm 10 环境里真实复现两个主版本的差异。
 */
function makeNpmStub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-npm-stub-"));
  const script = path.join(dir, "pack-json-stub.cjs");
  fs.writeFileSync(script, `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");

const MODE = process.env.AFK_STUB_NPM || "object";
const REAL = process.env.AFK_REAL_NPM;
const INVALID = {
  "invalid": "not-json\\n",
  "empty-array": "[]\\n",
  "empty-object": "{}\\n",
  "missing-filename": JSON.stringify({ pkg: { files: [{ path: "lib/index.js" }] } }) + "\\n",
  "missing-files": JSON.stringify({ pkg: { filename: "ralphflow-dsh-2.7.1.tgz" } }) + "\\n",
  "empty-files": JSON.stringify({ pkg: { filename: "ralphflow-dsh-2.7.1.tgz", files: [] } }) + "\\n",
};
if (MODE !== "object") {
  process.stdout.write(INVALID[MODE] || "not-json\\n");
  process.exit(0);
}
const args = process.argv.slice(2);
const r = spawnSync(REAL, args, { encoding: "utf8" });
let stdout = r.stdout || "";
if (args.includes("--json") && r.status === 0) {
  try {
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const name = JSON.parse(fs.readFileSync("package.json", "utf8")).name;
      stdout = JSON.stringify({ [name]: parsed[0] });
    }
  } catch {}
}
process.stdout.write(stdout);
process.stderr.write(r.stderr || "");
process.exit(r.status == null ? 1 : r.status);
`);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, "npm.cmd"), `@echo off\r\nnode "%~dp0pack-json-stub.cjs" %*\r\n`);
  } else {
    const wrapper = path.join(dir, "npm");
    fs.writeFileSync(wrapper, `#!/usr/bin/env node\nrequire(${JSON.stringify(script)});\n`);
    fs.chmodSync(wrapper, 0o755);
  }
  return dir;
}

const which = spawnSync(process.platform === "win32" ? "where" : "which", [NPM], { encoding: "utf-8" });
const realNpm = (which.stdout ?? "").split(/\r?\n/).find(Boolean);
const stubDir = makeNpmStub();

function runSuite(file, mode) {
  const env = {
    ...process.env,
    PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ""}`,
    AFK_REAL_NPM: realNpm,
    AFK_STUB_NPM: mode,
  };
  return spawnSync(process.execPath, [path.join(ROOT, "scripts", file)], { cwd: ROOT, encoding: "utf-8", env });
}

const tail = (r) => `${(r.stdout ?? "").split("\n").slice(-4).join("\n")}\n${(r.stderr ?? "").split("\n").slice(-4).join("\n")}`;
const hasStack = (out) => /^\s+at .+:\d+:\d+/m.test(out);

console.log("\nD) npm 12 对象形状下两支发布套件全绿");
try {
  check("已定位真实 npm 可执行文件", Boolean(realNpm), String(which.stderr ?? ""));
  const surface = runSuite("release-package-surface-test.mjs", "object");
  check("发布包表面套件在对象形状下全绿",
    surface.status === 0 && /PASS: \d+ passed, 0 failed/.test(surface.stdout), tail(surface));

  const release = runSuite("release-2.7.0-test.mjs", "object");
  check("发布 2.7.0 验收套件在对象形状下全绿",
    release.status === 0 && /PASS: \d+ passed, 0 failed/.test(release.stdout), tail(release));
} finally {
  fs.rmSync(stubDir, { recursive: true, force: true });
}

console.log("\nE) 不可识别包信息时套件 fail-closed 且不抛未捕获异常");
{
  const badStubDir = makeNpmStub();
  const runBad = (file, mode) => spawnSync(process.execPath, [path.join(ROOT, "scripts", file)], {
    cwd: ROOT, encoding: "utf-8",
    env: {
      ...process.env,
      PATH: `${badStubDir}${path.delimiter}${process.env.PATH ?? ""}`,
      AFK_REAL_NPM: realNpm,
      AFK_STUB_NPM: mode,
    },
  });
  try {
    const CASES = [
      ["空数组", "empty-array"],
      ["空对象", "empty-object"],
      ["非法 JSON", "invalid"],
      ["缺少 filename", "missing-filename"],
      ["缺少 files", "missing-files"],
      ["空文件清单", "empty-files"],
    ];
    for (const [label, mode] of CASES) {
      const r = runBad("release-package-surface-test.mjs", mode);
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      check(`发布包表面套件在${label}时以非零退出码收尾`, r.status !== 0, `status=${r.status}\n${tail(r)}`);
      check(`发布包表面套件在${label}时给出明确失败检查`,
        /✗ .*返回可识别的包信息/.test(out) || /✗ .*返回文件清单/.test(out), tail(r));
      check(`发布包表面套件在${label}时无未捕获异常堆栈`, !hasStack(out), tail(r));
    }

    const release = runBad("release-2.7.0-test.mjs", "invalid");
    const releaseOut = `${release.stdout ?? ""}${release.stderr ?? ""}`;
    check("发布 2.7.0 验收套件在非法 JSON 时以非零退出码收尾", release.status !== 0, `status=${release.status}\n${tail(release)}`);
    check("发布 2.7.0 验收套件在非法 JSON 时给出明确失败检查", /✗ .*返回可识别的包信息/.test(releaseOut), tail(release));
    check("发布 2.7.0 验收套件不再因空文件名抛 ENOENT", !/ENOENT/.test(releaseOut) && !hasStack(releaseOut), tail(release));
  } finally {
    fs.rmSync(badStubDir, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
