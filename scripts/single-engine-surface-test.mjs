#!/usr/bin/env node
/**
 * 单一工作流引擎的装配接缝（#32）：插件入口直连工作流引擎，门面/双类资产合并/Graph 运行时不再存在。
 *
 * 判据只看**装载完整插件后的外部表面**与仓库里实际存在的模块：
 *   S1 工具面恰好 7 个，Graph 专属工具（respond / artifact_write / cleanup）不可调用；命令面没有 cleanup；
 *   S2 列表没有类别列与跨类同名冲突，Graph 资产目录不参与发现；
 *   S3 启动只接受「工作流名 + 任务」，不做 Git 隔离检查；重复启动只给实例 ID 与继续/取消入口；
 *   S4 交卷只归属当前属主会话：非属主会话被明确拒绝，实例状态不动；
 *   S5 doctor 支持「全部 / 工作流名 / 工作区路径」三种入口；
 *   S6 仓库里不再存在 Graph 引擎、门面路由与双类资产合并模块（源码与构建产物都没有）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as plugin from "../lib/index.js";
import { mkEnv, toolOf, cmdOf, execTool, sleep, mkTmp, cleanupTmp, readStateFile, instanceDirs } from "./helpers/plugin-harness.mjs";

process.env.HOME = mkTmp("home-single-engine");
process.env.DSH_HOME = path.join(process.env.HOME, ".dsh");
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 500)}` : ""}`); }
};

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ws = mkTmp("single-engine-ws");
const rf = path.join(ws, ".dsh", "ralph-flow");
const workflows = path.join(rf, "workflows");
fs.mkdirSync(workflows, { recursive: true });
const workflowFile = path.join(workflows, "only-flow.yaml");
fs.writeFileSync(workflowFile, [
  "description: 单引擎表面探针",
  "steps:",
  "  - id: only",
  "    desc: 唯一一步",
  "    input: 任务",
  "    output: 结果",
  "    check: 产物存在",
  "    on_pass: done",
  "    on_fail: only",
  "    max_fail_count: 2",
  "    do: 写出结果。",
].join("\n"));
// 旧 Graph 资产目录：既不再参与发现，也不能被启动。
const graphDir = path.join(rf, "graphs", "ghost");
fs.mkdirSync(graphDir, { recursive: true });
fs.writeFileSync(path.join(graphDir, "graph.yaml"), [
  "kind: graph",
  "description: 不该被发现的 Graph 资产",
  "steps:",
  "  - id: a",
  "    desc: 一步",
  "    do: 做事。",
  "    output: a.md",
].join("\n"));

const sid = "session-single-engine";
const env = mkEnv(ws, sid);
plugin.apply(env.ctx);

const tool = (name) => toolOf(env.registered, name);

console.log("S1 工具面与命令面：恰好 7 个工作流工具，Graph 专属入口不再注册");
{
  const names = env.registered.tools.map((item) => item.name).sort();
  const expected = ["ralphflow_cancel", "ralphflow_continue", "ralphflow_doctor", "ralphflow_list", "ralphflow_start", "ralphflow_status", "ralphflow_submit"];
  check("工具面恰好 7 个（启动、交卷、继续、状态、列表、取消、诊断）",
    JSON.stringify(names) === JSON.stringify(expected), JSON.stringify(names));
  check("Graph 专属工具不可调用（respond / artifact_write / cleanup）",
    ["ralphflow_respond", "ralphflow_artifact_write", "ralphflow_cleanup"].every((name) => !tool(name)),
    names.join(","));
  check("命令面不再注册 /ralphflow-cleanup",
    !cmdOf(env.registered, "ralphflow-cleanup"),
    env.registered.commands.map((item) => item.name).join(","));
}

console.log("S2 列表：可用工作流与活跃实例各成节，没有类别列与跨类同名冲突");
{
  const listed = await execTool(tool("ralphflow_list"), {}, sid);
  check("列表同时有「可用工作流」与「活跃实例」两节",
    listed.includes("## 可用工作流") && listed.includes("## 活跃实例"), listed.slice(0, 300));
  check("列表发现项目级工作流", listed.includes("**only-flow**"), listed.slice(0, 300));
  check("列表没有类别列，也没有跨类同名冲突提示",
    !/\| 名字 \| 类别 \||跨类别同名|同时出现在 workflows\/ 与 graphs\//.test(listed), listed.slice(0, 500));
  check("graphs/ 下的旧 Graph 资产不参与发现（ghost 不在列表里）",
    !listed.includes("ghost"), listed.slice(0, 500));
}

console.log("S3 启动：只接受工作流名 + 任务；不做 Git 隔离检查；重复启动给实例 ID 与出口");
{
  const ghost = await execTool(tool("ralphflow_start"), { workflow: "ghost", task: "不该启动" }, sid);
  check("Graph 资产名字无法启动（按普通工作流查找失败）",
    ghost.includes("未找到工作流") && !ghost.includes("Git"), ghost.slice(0, 300));

  const started = await execTool(tool("ralphflow_start"), { workflow: "only-flow", task: "单引擎用例" }, sid);
  check("工作流名 + 任务即可启动", started.includes("已启动工作流 **only-flow**"), started.slice(0, 300));
  check("启动回执没有 Git 隔离前置检查",
    !/Git|worktree|隔离/.test(started), started.slice(0, 400));
  const instId = instanceDirs(ws)[0];
  check("实例已落盘", Boolean(instId) && Boolean(readStateFile(ws, instId)), JSON.stringify(instId));

  const again = await execTool(tool("ralphflow_start"), { workflow: "only-flow", task: "重复启动" }, sid);
  check("重复启动给出活跃实例 ID 与继续/取消入口",
    again.includes("当前会话已有活跃实例") && again.includes(instId)
      && again.includes("/ralphflow-continue") && again.includes("/ralphflow-cancel"), again);
  check("重复启动提示不再区分 Flow / Graph",
    !/\bFlow\b|\bGraph\b/.test(again), again);
}

console.log("S4 交卷只归属当前属主会话：非属主被明确拒绝且状态不动");
{
  const before = instanceDirs(ws)[0];
  const stateBefore = readStateFile(ws, before);
  const other = "session-not-owner";
  const rejected = await execTool(tool("ralphflow_submit"), { unfinished: [], summary: "越权交卷" }, other);
  check("非属主交卷被拒绝并说明交卷只对本会话实例生效",
    rejected.includes("当前会话没有活跃实例") && rejected.includes(before), rejected.slice(0, 400));
  const stateAfter = readStateFile(ws, before);
  check("被拒绝的交卷没有改动实例状态",
    stateAfter.do_submitted === stateBefore.do_submitted && stateAfter.current_step === stateBefore.current_step,
    JSON.stringify({ before: stateBefore.do_submitted, after: stateAfter.do_submitted }));
}

console.log("S5 doctor：全部 / 工作流名 / 工作区路径三种入口");
{
  const all = await execTool(tool("ralphflow_doctor"), {}, sid);
  check("不带目标：诊断全部资产与实例",
    all.includes("## 工作流诊断") && all.includes("## 实例诊断") && all.includes("only-flow"), all.slice(0, 400));

  const byName = await execTool(tool("ralphflow_doctor"), { workflow: "only-flow" }, sid);
  check("按工作流名只诊断该目标",
    byName.includes("工作流资产诊断") && byName.includes("only-flow") && byName.includes("✅ 定义有效")
      && !byName.includes("## 工作流诊断"), byName.slice(0, 400));

  const byPath = await execTool(tool("ralphflow_doctor"), { workflow: path.join(workflows, "only-flow.yaml") }, sid);
  check("按工作区路径只诊断该目标，并给出入口文件路径",
    byPath.includes("工作流资产诊断") && byPath.includes(workflowFile) && byPath.includes("only-flow")
      && byPath.includes("✅ 定义有效"), byPath.slice(0, 400));

  const missing = await execTool(tool("ralphflow_doctor"), { workflow: "no-such-workflow" }, sid);
  check("坏目标给出可复核的失败结论", missing.includes("❌") && missing.includes("未找到工作流"), missing.slice(0, 300));
}

console.log("S6 仓库里不再存在 Graph 引擎、门面路由与双类资产合并模块");
{
  for (const rel of ["src/graph", "src/facade.ts", "src/assets.ts", "lib/graph", "lib/facade.js", "lib/assets.js"]) {
    check(`已删除 ${rel}`, !fs.existsSync(path.join(REPO, rel)), path.join(REPO, rel));
  }
  const indexJs = fs.readFileSync(path.join(REPO, "lib", "index.js"), "utf-8");
  check("构建产物不再引用门面 / Graph 引擎",
    !/facade|graph\/engine|createGraphEngine/.test(indexJs), indexJs.slice(0, 300));
}

await sleep(30);
await execTool(tool("ralphflow_cancel"), { instance: instanceDirs(ws)[0], reason: "test cleanup" }, sid);
cleanupTmp(ws);
cleanupTmp(process.env.HOME);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
