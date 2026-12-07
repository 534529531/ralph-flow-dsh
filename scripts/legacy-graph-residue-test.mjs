#!/usr/bin/env node
/**
 * v3.0 旧 Graph 残留防御（#34）：
 *
 *   L1 `kind: flow` 的旧定义可加载、可启动，且**恰好**一条温和告警说明该字段已无需声明、可删去；
 *   L2 `kind: graph` 或节点定义字段（顶层 `nodes` / 节点依赖 `depends_on`）在列表与诊断中无效，
 *      启动得到明确硬错误：Graph 已在 v3.0 移除，并给出可执行的补救方向；
 *   L3 instances/ 里的历史 Graph 状态在活跃列表、状态查询、崩溃恢复与无头运行中被安全跳过，
 *      不抛错、不冒充工作流实例，且 doctor 前后文件系统逐字节不变；
 *   L4 doctor 逐个指出旧 Graph 实例目录是已移除功能的残留并提示手动清理，只报不删；
 *   L5 孤儿产出检测不再为旧 Graph 状态认领产出目录；正常活跃实例与已归档实例的产出目录
 *      仍被正确认领。
 *
 * 判据只读引擎公开接口 / doctor 文本与磁盘事实，不读私有函数。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.js";
import { deliveryPorts } from "./helpers/ports.mjs";
import { mkTmp, cleanupTmp } from "./helpers/plugin-harness.mjs";

process.env.HOME = mkTmp("legacy-graph-home");
process.env.DSH_HOME = path.join(process.env.HOME, ".dsh");
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;

let passed = 0;
let failed = 0;
const check = (name, ok, extra = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 800)}` : ""}`); }
};
const iso = () => new Date().toISOString();
const mkdir = (dir) => fs.mkdirSync(dir, { recursive: true });

/** 一个最小可用工作流（带 check，避免 lint 的「未配置对抗性检查」告警干扰 L1 计数）。 */
function flowYaml(description) {
  return [
    `description: ${description}`,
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
    "",
  ].join("\n");
}

function writeFlow(workflows, name, text) {
  const dir = path.join(workflows, name);
  mkdir(dir);
  fs.writeFileSync(path.join(dir, "workflow.yaml"), text, "utf-8");
}

function writeState(instancesDir, id, state) {
  const dir = path.join(instancesDir, id);
  mkdir(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state, null, 2), "utf-8");
}

function graphState(id, artifactsDirName) {
  return {
    kind: "graph",
    active: true,
    workflow_name: "legacy-graph",
    user_task: "旧 Graph 残留",
    owner_session: `session-${id}`,
    owner_runtime: "dead-runtime",
    owner_heartbeat_at: Date.now() - 60 * 60 * 1000,
    artifacts_dir_name: artifactsDirName,
    graph: {
      asset: { kind: "graph", id: "legacy-graph", name: "legacy-graph", nodes: [] },
      asset_hash: "legacy",
      status: "running",
      project: { mode: "artifact" },
      attempts: [],
      verdicts: [],
      acceptances: [],
      human_todos: [],
      worktrees: [],
      rework_counts: {},
      integration_retries: {},
      fault_retries: {},
    },
    history: [],
    started_at: iso(),
    updated_at: iso(),
  };
}

function flowState(sessionId, artifactsDirName) {
  return {
    active: true,
    workflow_name: "ok-flow",
    current_step: "only",
    user_task: "正常活跃实例",
    fail_counts: {},
    paused: false,
    do_submitted: false,
    owner_session: sessionId,
    owner_runtime: "dead-runtime",
    owner_heartbeat_at: Date.now() - 60 * 60 * 1000,
    delegations: [],
    verdicts: [],
    history: [],
    started_at: iso(),
    updated_at: iso(),
    artifacts_dir_name: artifactsDirName,
  };
}

/** 目录 + 文件内容的稳定快照：doctor 前后必须逐字节相同（只报告、不改盘）。 */
function snapshotTree(root) {
  const lines = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) { lines.push(`D ${rel}`); walk(full); }
      else lines.push(`F ${rel} ${fs.readFileSync(full, "utf-8")}`);
    }
  };
  walk(root);
  return lines.join("\n");
}

const ports = () => ({ ...deliveryPorts([]), verify: async (req) => ({ check_index: req.checkIndex, step_id: req.step.id, status: "passed", reason: "ok", ts: iso() }), log: () => {} });

const ws = mkTmp("legacy-graph-ws");
const rf = path.join(ws, ".dsh", "ralph-flow");
const workflows = path.join(rf, "workflows");
const instances = path.join(rf, "instances");
const artifacts = path.join(rf, "artifacts");
const reports = path.join(rf, "reports");
mkdir(workflows);

writeFlow(workflows, "legacy-flow", `kind: flow\n${flowYaml("'遗留 kind: flow 字段的工作流'")}`);
writeFlow(workflows, "legacy-graph", `kind: graph\n${flowYaml("旧 Graph 定义")}`);
writeFlow(workflows, "node-list", [
  "description: 旧版顶层节点列表",
  "nodes:",
  "  - id: a",
  "    do: 旧节点",
  "",
].join("\n"));
writeFlow(workflows, "node-deps", [
  "description: 旧版节点依赖",
  "steps:",
  "  - id: a",
  "    desc: 上游",
  "    input: 任务",
  "    output: 结果",
  "    check: 产物存在",
  "    on_pass: done",
  "    on_fail: a",
  "    max_fail_count: 2",
  "    do: 做事。",
  "  - id: b",
  "    desc: 下游",
  "    input: 上游产物",
  "    output: 结果",
  "    check: 产物存在",
  "    on_pass: done",
  "    on_fail: b",
  "    max_fail_count: 2",
  "    depends_on:",
  "      - a",
  "    do: 做事。",
  "",
].join("\n"));
writeFlow(workflows, "ok-flow", flowYaml("正常活跃实例使用的工作流"));

const engine = createEngine(ws, ports());

console.log("L1 kind: flow —— 可加载、可启动，恰好一条温和告警");
{
  const loaded = engine.loadWorkflow("legacy-flow");
  check("可加载（定义有效）", loaded.def !== null, JSON.stringify(loaded.problems));
  check("恰好一条告警", loaded.warnings.length === 1, JSON.stringify(loaded.warnings));
  const warning = loaded.warnings[0] ?? "";
  check("告警说明 kind: flow 已无需声明", warning.includes("kind: flow") && warning.includes("无需声明"), warning);
  check("告警说明该字段可以删去", warning.includes("删去"), warning);
  const entry = engine.listWorkflows().find((item) => item.name === "legacy-flow");
  check("列表中有效且只带这一条告警",
    entry?.invalid === false && entry?.warnings.length === 1 && entry.warnings[0].includes("kind: flow"),
    JSON.stringify(entry));
  const started = engine.start("legacy-flow", "kind flow 启动用例", "session-legacy-flow");
  check("可启动", started.ok, started.text?.slice(0, 500));
  check("启动回执恰好出现一次 kind: flow 告警（不刷屏）",
    (started.text.match(/kind: flow/g) ?? []).length === 1, started.text?.slice(0, 800));
  check("启动回执说明字段可删去", started.text.includes("可以删去"), started.text?.slice(0, 800));
  if (started.ok) engine.cancelInstance("session-legacy-flow");
}

console.log("L2 kind: graph / 节点定义字段 —— 列表与诊断无效，启动硬错误说明 v3.0 已移除");
{
  for (const [name, marker] of [["legacy-graph", "kind"], ["node-list", "nodes"], ["node-deps", "depends_on"]]) {
    const loaded = engine.loadWorkflow(name);
    const problem = loaded.problems.join("\n");
    check(`${name}：加载失败`, loaded.def === null, JSON.stringify(loaded.problems));
    check(`${name}：错误明确提到 Graph 已在 v3.0 移除`, problem.includes("Graph 已在 v3.0 移除"), problem);
    check(`${name}：错误给出可执行补救方向（改写为工作流资产或删除文件）`,
      problem.includes("改写成工作流资产") && problem.includes("删除该文件"), problem);
    check(`${name}：错误点出命中的旧字段`, problem.includes(marker), problem);
    const entry = engine.listWorkflows().find((item) => item.name === name);
    check(`${name}：列表显示为无效并带同一条错误`,
      entry?.invalid === true && entry.problems.join("\n").includes("Graph 已在 v3.0 移除"),
      JSON.stringify(entry));
    const started = engine.start(name, "不该启动", "session-should-not-start");
    check(`${name}：启动返回硬错误且说明 v3.0 已移除`,
      started.ok === false && started.text.includes("Graph 已在 v3.0 移除"), started.text?.slice(0, 500));
  }
  const nodesProblem = engine.loadWorkflow("node-list").problems.join("\n");
  check("顶层节点列表不会先报成「缺少 steps」", !nodesProblem.includes("缺少非空的 steps"), nodesProblem);
  const doctor = engine.diagnose();
  check("doctor 把旧 Graph 资产标成无效并保留 v3.0 说明",
    doctor.text.includes("❌ **legacy-graph**") && doctor.text.includes("❌ **node-list**")
      && doctor.text.includes("❌ **node-deps**") && doctor.text.includes("Graph 已在 v3.0 移除"),
    doctor.text.slice(0, 1200));
  const targeted = engine.diagnose(path.join(workflows, "node-deps", "workflow.yaml"));
  check("单目标 doctor 同样给出 Graph 已移除的硬错误",
    targeted.ok === false && targeted.text.includes("Graph 已在 v3.0 移除"), targeted.text.slice(0, 700));
}

console.log("L3 历史 Graph 状态 —— 列表 / 状态 / 恢复 / 无头运行安全跳过，不冒充工作流实例");
{
  writeState(instances, "legacy-graph-inst-1", graphState("legacy-graph-inst-1", "legacy-graph-artifacts-1"));
  writeState(instances, "legacy-graph-inst-2", graphState("legacy-graph-inst-2", "legacy-graph-artifacts-2"));
  writeState(instances, "normal-inst", flowState("session-normal", "active-artifacts"));
  const graphStateBefore = fs.readFileSync(path.join(instances, "legacy-graph-inst-1", "state.json"), "utf-8");
  const graphState2Before = fs.readFileSync(path.join(instances, "legacy-graph-inst-2", "state.json"), "utf-8");

  check("readState 对旧 Graph 状态返回 null", engine.readState("legacy-graph-inst-1") === null);
  let restoreThrew = null;
  try { engine.restore(); } catch (e) { restoreThrew = e; }
  check("崩溃恢复不抛错", restoreThrew === null, restoreThrew?.stack);
  const activeIds = engine.listInstances().map((item) => item.id);
  check("活跃实例列表不含旧 Graph 实例", !activeIds.includes("legacy-graph-inst-1") && !activeIds.includes("legacy-graph-inst-2"), JSON.stringify(activeIds));
  check("正常活跃实例仍被恢复流程处理（心跳过期 → 暂停）",
    engine.readState("normal-inst").paused === true && engine.readState("normal-inst").pause_reason === "host_restarted",
    JSON.stringify(engine.readState("normal-inst")));
  check("旧 Graph 状态文件在恢复前后逐字节不变",
    fs.readFileSync(path.join(instances, "legacy-graph-inst-1", "state.json"), "utf-8") === graphStateBefore
      && fs.readFileSync(path.join(instances, "legacy-graph-inst-2", "state.json"), "utf-8") === graphState2Before);

  const status = engine.statusOf("session-legacy-graph-inst-1");
  check("按会话查询状态不把旧 Graph 实例当成工作流实例",
    !status.text.includes("legacy-graph-inst-1") && !status.text.includes("旧 Graph"), status.text.slice(0, 500));
  const statusRef = engine.statusOf("session-legacy-graph-inst-1", "legacy-graph-inst-1");
  check("按实例 ID 查询状态只回「找不到活跃实例」，不冒充工作流实例",
    statusRef.text.includes("找不到活跃实例") && !statusRef.text.includes("执行中") && !statusRef.text.includes("待放行"),
    statusRef.text.slice(0, 500));
  const ui = engine.uiStatus("session-legacy-graph-inst-1");
  check("状态流投影对旧 Graph 实例返回空状态", ui.status === null && ui.error === null, JSON.stringify(ui));

  let headlessThrew = null;
  let headlessIds = [];
  let headlessUi = null;
  try {
    const headless = createEngine(ws, ports(), { ignoreWorkspaceWorkflows: true });
    headless.restore();
    headlessIds = headless.listInstances().map((item) => item.id);
    headlessUi = headless.uiStatus("session-legacy-graph-inst-1");
  } catch (e) { headlessThrew = e; }
  check("无头运行加载/恢复不抛错", headlessThrew === null, headlessThrew?.stack);
  check("无头运行的活跃列表同样跳过旧 Graph 实例",
    !headlessIds.includes("legacy-graph-inst-1") && !headlessIds.includes("legacy-graph-inst-2"), JSON.stringify(headlessIds));
  check("无头运行的状态投影同样不冒充工作流实例", headlessUi?.status === null, JSON.stringify(headlessUi));
}

console.log("L4 doctor 逐个报告旧 Graph 残留并提示手动清理；前后文件系统不变");
{
  // 正常归档实例：报告是历史的唯一事实源，其产出目录必须继续被认领。
  mkdir(reports);
  fs.writeFileSync(path.join(reports, "archived-inst.md"), [
    "# ralphflow 报告 · ok-flow",
    "",
    "- 实例：`archived-inst`",
    "- 状态：**完成**",
    "- 任务：正常归档实例",
    `- 开始：${iso()}`,
    `- 结束：${iso()}`,
    "- 产出目录：`.dsh/ralph-flow/artifacts/archived-artifacts/`",
    "",
  ].join("\n"), "utf-8");

  const before = snapshotTree(rf);
  const doctor = engine.diagnose();
  const after = snapshotTree(rf);
  check("doctor 前后文件系统内容逐字节不变", before === after);
  check("doctor 逐个指出两个旧 Graph 实例目录",
    doctor.text.includes("legacy-graph-inst-1") && doctor.text.includes("legacy-graph-inst-2"), doctor.text.slice(0, 1500));
  check("doctor 明确标为已移除功能（Graph）的残留",
    doctor.text.includes("已移除功能（Graph）的残留"), doctor.text.slice(0, 1500));
  check("doctor 提示可手动清理", doctor.text.includes("可手动删除整个目录"), doctor.text.slice(0, 1500));
  check("doctor 声明只报告、不删除", doctor.text.includes("doctor 只报告、不删除"), doctor.text.slice(0, 1500));
  check("doctor 仍能看见正常活跃实例", doctor.text.includes("normal-inst"), doctor.text.slice(0, 1500));
}

console.log("L5 孤儿产出 —— 不再认领旧 Graph 状态声明的产出目录，正常实例与归档实例仍被认领");
{
  for (const name of ["legacy-graph-artifacts-1", "legacy-graph-artifacts-2", "active-artifacts", "archived-artifacts"]) {
    mkdir(path.join(artifacts, name));
    fs.writeFileSync(path.join(artifacts, name, "out.md"), `${name}\n`, "utf-8");
  }
  const doctor = engine.diagnose();
  const orphanSection = doctor.text.split("## 孤儿产出目录")[1] ?? "";
  check("doctor 有孤儿产出目录一节", orphanSection.length > 0, doctor.text.slice(-1200));
  check("旧 Graph 状态声明的两个产出目录都被报告为孤儿",
    orphanSection.includes("legacy-graph-artifacts-1") && orphanSection.includes("legacy-graph-artifacts-2"), orphanSection);
  check("正常活跃实例的产出目录不被误报为孤儿", !orphanSection.includes("active-artifacts"), orphanSection);
  check("已归档实例的产出目录不被误报为孤儿", !orphanSection.includes("archived-artifacts"), orphanSection);
}

cleanupTmp(ws);
cleanupTmp(process.env.HOME);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
