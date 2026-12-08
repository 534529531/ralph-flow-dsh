#!/usr/bin/env node
/**
 * 发布验收的 semver 格式校验（#47）的接缝测试。
 *
 * 验收面选在共享校验函数的公开输出上：
 *   A) 当前包版本与常见 release / prerelease / build 形态被接受；
 *   B) 空值、非字符串、缺段、前导零、`v` 前缀、残缺后缀与多余段被拒绝（fail-closed）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSemver } from "./helpers/semver.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 500)}` : ""}`); }
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"));

console.log("A) 合法 semver 被接受");
{
  const VALID = [
    "0.0.0",
    "2.7.1",
    "3.0.0",
    "3.0.0-rc.1",
    "3.0.0-beta.1+build.5",
    "3.0.0+exp.sha.5114f85",
  ];
  check("当前根 package.json 的版本是合法 semver", isSemver(pkg.version), `实际 ${JSON.stringify(pkg.version)}`);
  for (const value of VALID) {
    check(`接受 ${value}`, isSemver(value));
  }
}

console.log("\nB) 非法或非字符串版本被拒绝");
{
  const INVALID = [
    ["空字符串", ""],
    ["仅空白", "  "],
    ["非字符串", 42],
    ["null", null],
    ["undefined", undefined],
    ["缺 patch", "3.0"],
    ["缺 minor 与 patch", "3"],
    ["v 前缀", "v3.0.0"],
    ["多余段", "3.0.0.0"],
    ["major 前导零", "03.0.0"],
    ["minor 前导零", "3.00.0"],
    ["patch 前导零", "3.0.00"],
    ["空 prerelease", "3.0.0-"],
    ["空 build", "3.0.0+"],
    ["prerelease 空段", "3.0.0-beta..1"],
    ["尾随空格", "3.0.0 "],
    ["前导空格", " 3.0.0"],
  ];
  for (const [label, value] of INVALID) {
    check(`拒绝 ${label}`, !isSemver(value), `实际 ${JSON.stringify(value)}`);
  }
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
