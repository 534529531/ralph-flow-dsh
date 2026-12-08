#!/usr/bin/env node
/**
 * 发布包表面收敛（#37）：打包产物与包元数据只描述并包含单一工作流模型。
 *
 * 验收面选在**发布接缝**上，不读实现内部：
 *   1. `npm pack --dry-run --json` 的文件清单不含 Graph 资产目录，工作流资产恰好是
 *      `loop` 与 `spec`，入口（`lib/index.*`）、客户端（`lib/client.*`）、类型入口与
 *      随包参考资料齐全，且不夹带 `src/`、`docs/`、`scripts/` 等开发目录；
 *   2. 包描述只描述单一工作流模型，不再出现「Flow 顺序状态机 + Graph DAG」式双轨表述；
 *   3. 包版本从根 `package.json` 动态读取（校验为合法非空 semver），并与
 *      `package-lock.json` 保持一致，不再钉死历史版本；
 *   4. 构建脚本产出的客户端 bundle 在打包清单里可见。
 *
 * 前置：本测试读取 `lib/`，需先 `npm run build`（与 `release-2.7.0-test.mjs` 相同）。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPackedPackageInfo } from "./helpers/packed-package-info.mjs";
import { isSemver } from "./helpers/semver.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf-8"));

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 500)}` : ""}`); }
}

const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
/** 当前包版本：由根 `package.json` 动态给出，lock 与打包产物必须与它逐字一致。 */
const VERSION = pkg.version;

console.log("A) 包元数据只描述单一工作流模型");
{
  const description = pkg.description ?? "";
  check("包描述非空", description.trim().length > 0, description);
  check("包描述声明单一工作流模型", /单一工作流/.test(description), description);
  check("包描述不再出现 Graph / DAG 双轨表述", !/\bGraph\b|\bDAG\b/i.test(description), description);
  check("包描述不再出现「Flow 顺序状态机」式双轨表述", !/顺序状态机/.test(description), description);
}

console.log("\nB) 包版本随根 package.json 动态一致");
{
  check("package.json 版本为合法非空 semver", isSemver(VERSION), `实际 ${JSON.stringify(VERSION)}`);
  check("package-lock.json 顶层与根包版本与 package.json 一致",
    lock.version === VERSION && lock.packages?.[""]?.version === VERSION,
    `${lock.version} / ${lock.packages?.[""]?.version}，期望 ${VERSION}`);
}

console.log("\nC) 打包清单只含单一工作流资产");
{
  const EXPECTED_FILES = ["lib", "workflows", "cordis.patch.yml", "README.md", "skills"];
  check("package.json files 清单不含 graphs，且只列构建产物与工作流资产",
    JSON.stringify([...(pkg.files ?? [])].sort()) === JSON.stringify([...EXPECTED_FILES].sort()),
    JSON.stringify(pkg.files));
  check("files 清单不夹带 Graph 资产目录", !(pkg.files ?? []).includes("graphs"), JSON.stringify(pkg.files));

  const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
  // 清掉 npm 生命周期注入的变量，避免在 `npm run verify` 里再跑 pack 时被宿主环境影响。
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith("npm_config_") && !k.startsWith("npm_package_") && k !== "npm_lifecycle_event" && k !== "npm_lifecycle_script"));
  const packed = spawnSync(NPM, ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf-8", env: cleanEnv });
  check("npm pack --dry-run 成功", packed.status === 0, packed.stderr || packed.stdout);
  const info = readPackedPackageInfo(packed.stdout);
  const hasInfo = Boolean(info);
  const packedFiles = hasInfo ? info.files.map((f) => f.path) : [];
  check("npm pack --dry-run --json 返回可识别的包信息（filename 与 files）", hasInfo, (packed.stdout || "").slice(0, 200));
  check("npm pack --dry-run --json 返回文件清单", packedFiles.length > 0, (packed.stdout || "").slice(0, 200));

  // 空包信息或空清单不得让「不含某类文件」的断言空转通过：先要求清单真实存在。
  const hasFileList = hasInfo && packedFiles.length > 0;
  check(`打包产物文件名按当前版本 ${VERSION} 生成`,
    info?.filename === `ralphflow-dsh-${VERSION}.tgz`, String(info?.filename));
  check("打包清单不含任何 graphs/ 文件",
    hasFileList && packedFiles.every((p) => !p.startsWith("graphs/")),
    hasFileList ? packedFiles.filter((p) => p.startsWith("graphs/")).join(", ") : "包信息不可识别或清单为空");
  check("打包清单不夹带已删除的 Graph 资产或设计/证据目录",
    hasFileList && packedFiles.every((p) => !/^(graphs|docs|e2e-harness|cmd-probe)\//.test(p) && !p.includes("create-graph") && !p.includes("codewiki")),
    hasFileList ? packedFiles.filter((p) => /^(graphs|docs|e2e-harness|cmd-probe)\//.test(p) || p.includes("create-graph") || p.includes("codewiki")).join(", ") : "包信息不可识别或清单为空");

  const workflowFiles = packedFiles.filter((p) => p.startsWith("workflows/")).sort();
  check("工作流资产只含 loop 与 spec",
    JSON.stringify(workflowFiles) === JSON.stringify(["workflows/loop/workflow.yaml", "workflows/spec/workflow.yaml"]),
    workflowFiles.join(", "));

  const required = [
    "package.json",
    "README.md",
    "cordis.patch.yml",
    "lib/index.js",
    "lib/index.d.ts",
    "lib/typert.js",
    "lib/typert.d.ts",
    "lib/client.js",
    "lib/client/index.d.ts",
    "skills/ralphflow-create/SKILL.md",
    "skills/ralphflow-create/workflow-authoring.md",
    "skills/ralphflow-create/matt/writing-for-agents.md",
    "skills/ralphflow-create/matt/SHA256SUMS",
    "skills/ralphflow-create/matt/SOURCE.md",
    "skills/ralphflow-create/matt/LICENSE",
  ];
  const missing = required.filter((p) => !packedFiles.includes(p));
  check("入口、客户端与随包参考资料齐全", missing.length === 0, `缺少 ${missing.join(", ")}`);
  check("打包清单不含源码与开发脚本",
    hasFileList && packedFiles.every((p) => !p.startsWith("src/") && !p.startsWith("scripts/") && !p.startsWith("node_modules/")),
    hasFileList ? packedFiles.filter((p) => /^(src|scripts|node_modules)\//.test(p)).join(", ") : "包信息不可识别或清单为空");
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
