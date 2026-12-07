#!/usr/bin/env node
/**
 * 无头宿主集成面的最终回归证据（#39）：
 *
 *   H1 无头 + 外部状态目录：只用用户级/内置来源，项目级同名工作流被忽略；内置 `loop`
 *      完成一次完整运行（3 张验证票），实例、产出、报告与终态记录全部落外部目录，
 *      目标 Git 仓库零污染。
 *   H2 外部状态目录里存在历史 Graph 实例目录：无头列表 / 状态查询 / 崩溃恢复都不崩溃，
 *      旧 Graph 实例被安全跳过、文件逐字节不变，doctor 如实报告为可手动清理的残留。
 *   H3 外部状态目录里的终态记录：恢复后的暂停态与随后的取消态都写出可解析 JSON，
 *      `status`、`pauseReason`、`reportPath` 与真实状态一致。
 *
 * 测试纪律：mkdtemp + 隔离 HOME；环境变量按场景显式设置/清除；只读公开引擎接口与磁盘事实。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createEngine } from "../lib/engine.js";
import { deliveryPorts } from "./helpers/ports.mjs";
import { mkTmp, cleanupTmp } from "./helpers/plugin-harness.mjs";

process.env.HOME = mkTmp("headless-host-home");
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
const sleep = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));
const mkdir = (dir) => fs.mkdirSync(dir, { recursive: true });

/** 一张最小工作流：目录形态入口，带一个 check。 */
function flowYaml(description, extra = []) {
  return [
    `description: ${description}`,
    ...extra,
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
  mkdir(path.join(workflows, name));
  fs.writeFileSync(path.join(workflows, name, "workflow.yaml"), text, "utf-8");
}

function makeGitProject(prefix, setup = () => {}) {
  const dir = mkTmp(prefix);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  setup(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "baseline\n");
  execFileSync("git", ["init", "-q"], { cwd: dir, env });
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: dir, env });
  return { dir, env, status: () => execFileSync("git", ["status", "--porcelain"], { cwd: dir, env, encoding: "utf-8" }).trim() };
}

/** 验证端口按交卷次数入队通过判定；`loop` 是 3 票步骤。 */
function makePorts(scripted = []) {
  const calls = [];
  return {
    calls,
    ports: {
      ...deliveryPorts(),
      verify: async (req) => {
        calls.push(req.step.id);
        const verdict = scripted.shift() ?? { status: "passed", reason: "host-regression" };
        return { check_index: req.checkIndex, step_id: req.step.id, ts: new Date().toISOString(), ...verdict };
      },
      log: () => {},
    },
  };
}

function graphState(id) {
  const iso = new Date().toISOString();
  return {
    kind: "graph",
    active: true,
    workflow_name: "legacy-graph",
    user_task: "旧 Graph 残留",
    owner_session: `session-${id}`,
    owner_runtime: "dead-runtime",
    owner_heartbeat_at: Date.now() - 60 * 60 * 1000,
    artifacts_dir_name: `${id}-artifacts`,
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
    started_at: iso,
    updated_at: iso,
  };
}

function flowState(sessionId, artifactsDirName) {
  const iso = new Date().toISOString();
  return {
    active: true,
    workflow_name: "loop",
    current_step: "loop",
    user_task: "历史残留并存时的正常实例",
    fail_counts: {},
    incomplete_counts: {},
    round_reset_marks: {},
    paused: false,
    do_submitted: false,
    owner_session: sessionId,
    owner_runtime: "dead-runtime",
    owner_heartbeat_at: Date.now() - 60 * 60 * 1000,
    delegations: [],
    verdicts: [],
    history: [],
    started_at: iso,
    updated_at: iso,
    artifacts_dir_name: artifactsDirName,
  };
}

function writeFlowInstance(instancesDir, id, state) {
  const dir = path.join(instancesDir, id);
  mkdir(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state, null, 2), "utf-8");
  return path.join(dir, "state.json");
}

function writeGraphInstance(instancesDir, id) {
  const dir = path.join(instancesDir, id);
  mkdir(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(graphState(id), null, 2), "utf-8");
  return path.join(dir, "state.json");
}

// ── H1 无头 + 外部状态目录：内置 loop 完整跑完，运行态全部外部化 ─────────────
console.log("H1 无头 + 外部状态目录：内置 loop 完成一次运行，仓库零污染");
// 项目级工作流是仓库里的既有文件（不是本次运行写出的运行态），因此先于基线提交写入。
const project = makeGitProject("headless-host-ws", (dir) => {
  const projectWorkflows = path.join(dir, ".dsh", "ralph-flow", "workflows");
  // 项目级同名 loop 带审查门：无头模式必须在加载期忽略它，而不是加载后拒绝。
  writeFlow(projectWorkflows, "loop", flowYaml("PROJECT-SHOULD-NOT-LOAD", ["manual_step: [only]"]));
  writeFlow(projectWorkflows, "project-only", flowYaml("PROJECT-ONLY-SHOULD-NOT-LOAD"));
});
const external = mkTmp("headless-host-state");

process.env.RALPH_FLOW_STATE_DIR = external;
process.env.RALPH_FLOW_HEADLESS = "1";

let runningId = "";
let ownerSession = "session-headless-host";
{
  const { calls, ports } = makePorts();
  const engine = createEngine(project.dir, ports);
  engine.ensureLayout();
  const builtinLoop = engine.loadWorkflow("loop");
  check("内置 loop 在无头模式可加载", builtinLoop.def !== null, JSON.stringify(builtinLoop.problems));
  check("项目级同名 loop 被忽略，列表用的是内置版本",
    engine.listWorkflows().find((item) => item.name === "loop")?.desc === builtinLoop.def?.description,
    JSON.stringify(engine.listWorkflows().find((item) => item.name === "loop")));
  check("项目级独有工作流不参与发现，加载面同样找不到",
    !engine.listWorkflows().some((item) => item.name === "project-only") && engine.loadWorkflow("project-only").def === null);
  check("内置 loop 没有审查门告警（项目级带门的同名版本未被加载）",
    builtinLoop.warnings.length === 0 && builtinLoop.problems.length === 0, JSON.stringify(builtinLoop.warnings));

  const started = engine.start("loop", "无头宿主完整运行", ownerSession);
  check("无头模式启动 loop 成功", started.ok, started.text?.slice(0, 600));
  check("启动回执来自内置 loop（不含项目级内容）",
    started.text.includes("按用户要求完成任务") && !started.text.includes("PROJECT-SHOULD-NOT-LOAD"),
    started.text?.slice(0, 800));
  runningId = engine.listInstances()[0]?.id ?? "";
  check("实例目录落外部状态目录", Boolean(runningId) && fs.existsSync(path.join(external, "instances", runningId)), runningId);
  check("项目根 .dsh/ 下只有既有工作流资产，没有实例 / 报告 / 产出",
    JSON.stringify(fs.readdirSync(path.join(project.dir, ".dsh", "ralph-flow")).sort()) === JSON.stringify(["workflows"]),
    JSON.stringify(fs.readdirSync(path.join(project.dir, ".dsh", "ralph-flow"))));
  const artifactsName = runningId ? engine.readState(runningId).artifacts_dir_name : "";
  check("产出目录落外部状态目录",
    Boolean(artifactsName) && fs.existsSync(path.join(external, "artifacts", artifactsName)), artifactsName);
  if (artifactsName) fs.writeFileSync(path.join(external, "artifacts", artifactsName, "summary.md"), "过程记录\n");

  engine.onSubmit(ownerSession, "完成");
  await sleep(200);
  check("内置 loop 三张验证票全部落定", calls.length === 3, `verify 调用 ${calls.length} 次`);
  check("完成后实例目录已销毁", engine.listInstances().length === 0 && engine.readState(runningId) === null);

  const md = path.join(external, "reports", `${runningId}.md`);
  const json = path.join(external, "reports", `${runningId}.json`);
  check("报告归档到外部 reports/", fs.existsSync(md), md);
  check("产出目录与过程记录保留在外部目录",
    Boolean(artifactsName) && fs.existsSync(path.join(external, "artifacts", artifactsName, "summary.md")), artifactsName);
  check("终态记录落外部 reports/<实例ID>.json", fs.existsSync(json), json);
  const record = fs.existsSync(json) ? JSON.parse(fs.readFileSync(json, "utf-8")) : null;
  check("终态记录可解析且 status=done",
    record?.status === "done" && record.instanceId === runningId && record.workflow === "loop", JSON.stringify(record));
  check("终态记录的 reportPath 指向外部已归档报告",
    Boolean(record) && record.reportPath === md && fs.existsSync(record.reportPath), JSON.stringify(record?.reportPath));
  check("目标 Git 仓库工作区保持干净（git status --porcelain 为空）", project.status() === "", project.status());
}

// ── H2 外部状态目录里的历史 Graph 实例：无头列表 / 状态 / 恢复不崩溃 ─────────
console.log("\nH2 外部状态目录中的历史 Graph 实例：无头列表 / 状态 / 恢复安全跳过");
{
  const legacyA = writeGraphInstance(path.join(external, "instances"), "legacy-graph-a");
  const legacyB = writeGraphInstance(path.join(external, "instances"), "legacy-graph-b");
  const beforeA = fs.readFileSync(legacyA, "utf-8");
  const beforeB = fs.readFileSync(legacyB, "utf-8");

  // 正常活跃实例：上一个宿主进程已死（runtime 不同、心跳过期），恢复时应标为 paused(host_restarted)。
  const normalId = "normal-inst";
  writeFlowInstance(path.join(external, "instances"), normalId, flowState("session-normal-active", "normal-artifacts"));

  const engine = createEngine(project.dir, makePorts().ports);
  check("前置：正常实例状态已落盘", engine.readState(normalId)?.active === true);
  let threw = null;
  try { engine.restore(); } catch (error) { threw = error; }
  check("崩溃恢复不抛错", threw === null, threw?.stack);
  const listed = engine.listInstances().map((item) => item.id);
  check("活跃实例列表不含历史 Graph 实例，但保留正常实例",
    !listed.includes("legacy-graph-a") && !listed.includes("legacy-graph-b") && listed.includes(normalId), JSON.stringify(listed));
  check("readState 对历史 Graph 状态返回 null",
    engine.readState("legacy-graph-a") === null && engine.readState("legacy-graph-b") === null);
  check("正常实例被恢复流程标为 paused(host_restarted)",
    engine.readState(normalId)?.paused === true && engine.readState(normalId)?.pause_reason === "host_restarted",
    JSON.stringify(engine.readState(normalId)));
  check("旧 Graph 实例状态文件在恢复前后逐字节不变",
    fs.readFileSync(legacyA, "utf-8") === beforeA && fs.readFileSync(legacyB, "utf-8") === beforeB);

  const bySession = engine.statusOf("session-legacy-graph-a");
  check("按会话查询状态不把历史 Graph 实例当成工作流实例",
    !bySession.text.includes("legacy-graph-a"), bySession.text.slice(0, 600));
  const byId = engine.statusOf("session-legacy-graph-a", "legacy-graph-a");
  check("按实例 ID 查询只回「找不到活跃实例」",
    byId.text.includes("找不到活跃实例") && !byId.text.includes("执行中"), byId.text.slice(0, 600));
  const ui = engine.uiStatus("session-legacy-graph-a");
  check("状态流投影对历史 Graph 实例返回空状态", ui.status === null && ui.error === null, JSON.stringify(ui));

  const doctor = engine.diagnose();
  check("doctor 逐个指出历史 Graph 实例目录",
    doctor.text.includes("legacy-graph-a") && doctor.text.includes("legacy-graph-b"), doctor.text.slice(0, 1500));
  check("doctor 标为已移除功能的残留并提示可手动清理",
    doctor.text.includes("已移除功能（Graph）的残留") && doctor.text.includes("可手动删除整个目录")
      && doctor.text.includes("doctor 只报告、不删除"), doctor.text.slice(0, 1500));
  check("doctor 前后旧 Graph 状态文件逐字节不变（只报告、不删除）",
    fs.readFileSync(legacyA, "utf-8") === beforeA && fs.readFileSync(legacyB, "utf-8") === beforeB);

  // ── H3 外部状态目录里的终态记录：暂停与取消都能被宿主裁决 ────────────────
  console.log("\nH3 外部状态目录里的终态记录：暂停 / 取消都写可解析 JSON");
  const jsonPath = path.join(external, "reports", `${normalId}.json`);
  check("暂停态写出终态记录", fs.existsSync(jsonPath), jsonPath);
  const paused = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, "utf-8")) : null;
  check("暂停态 status=paused、pauseReason=host_restarted、reportPath=null",
    paused?.status === "paused" && paused.pauseReason === "host_restarted" && paused.reportPath === null,
    JSON.stringify(paused));

  const cancelled = engine.cancelInstance("session-normal-active", normalId, "回归收尾");
  check("正常实例可取消", cancelled.ok, cancelled.text);
  const cancelledRecord = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, "utf-8")) : null;
  check("取消态 status=cancelled、pauseReason 清空",
    cancelledRecord?.status === "cancelled" && cancelledRecord.pauseReason === null, JSON.stringify(cancelledRecord));
  check("取消态 reportPath 指向外部已归档报告",
    Boolean(cancelledRecord) && cancelledRecord.reportPath === path.join(external, "reports", `${normalId}.md`)
      && fs.existsSync(cancelledRecord.reportPath), JSON.stringify(cancelledRecord?.reportPath));
  check("外部状态目录外的目标仓库仍保持干净", project.status() === "", project.status());
}

delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;
cleanupTmp(project.dir);
cleanupTmp(external);
cleanupTmp(process.env.HOME);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
