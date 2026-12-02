#!/usr/bin/env node
/**
 * 无头运行契约（关联 534529531/ralph-AFK#42）：
 *
 *   1. `RALPH_FLOW_STATE_DIR`（或插件配置 `stateDir`）外部化运行态：实例/报告/产出全部落外部
 *      目录，目标 Git 仓库工作区里不出现 `.dsh/`，`git status --porcelain` 保持空；
 *      默认（未设置）100% 保持 `<项目根>/.dsh/ralph-flow/`。
 *   2. 无头模式（`RALPH_FLOW_HEADLESS=1` 或配置 `ignoreWorkspaceWorkflows: true`）跳过项目级
 *      工作流资产，只认用户级与内置；同一名字时列表、校验、启动都只用用户级版本。
 *   3. 无头模式下带顶层非空 `manual_step` 的 Flow 在加载期就被拒绝（没有人能放行审查门）；
 *      有意省略 `check` / `check_voting` 的步骤照常放行。
 *
 * 测试纪律：mkdtemp + 隔离 HOME；每个场景独立项目目录；环境变量按场景显式设置/清除。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// HOME / DSH_HOME 隔离必须在导入 lib 之前完成：用户级工作流目录由它们决定。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-home-"));
process.env.DSH_HOME = path.join(process.env.HOME, ".dsh");
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;

const { createEngine } = await import("../lib/engine.js");
const { createFacade } = await import("../lib/facade.js");
const { listWorkflowsIn } = await import("../lib/engine.js");
const { globalWorkflowsDirOf } = await import("../lib/engine.js");
const { deliveryPorts } = await import("./helpers/ports.mjs");

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 700)}` : ""}`); }
};
const sleep = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const mkdir = (dir) => fs.mkdirSync(dir, { recursive: true });

const globalWorkflows = globalWorkflowsDirOf();
const globalGraphs = path.join(process.env.DSH_HOME, "ralph-flow", "graphs");

/** 每个引擎一个脚本化验证端口：`passed` 判定按需入队。 */
function makePorts(scripted = []) {
  const calls = [];
  return {
    calls,
    ports: {
      ...deliveryPorts(),
      verify: async (req) => {
        calls.push(req.step.id);
        const verdict = scripted.shift();
        return { check_index: req.checkIndex, step_id: req.step.id, ts: new Date().toISOString(), ...(verdict ?? { status: "passed", reason: "headless-test" }) };
      },
      log: () => {},
    },
  };
}

function writeFlow(dir, name, lines) {
  mkdir(dir);
  fs.writeFileSync(path.join(dir, `${name}.yaml`), `${lines.join("\n")}\n`, "utf-8");
}

/** 最小可用 Flow：单步、可选 check、可选 manual_step。 */
function flowYaml({ desc = "desc", check, manual = false, doMarker = "do-marker" }) {
  const lines = [`description: ${desc}`];
  if (manual) lines.push("manual_step: [a]");
  lines.push("steps:", "  - id: a", `    desc: ${desc}`, `    do: ${doMarker}`, "    input: 任务", "    output: 产物");
  if (check) lines.push(`    check: ${check}`);
  lines.push("    on_pass: done", "    on_fail: a", "    max_fail_count: 2");
  return lines;
}

function gitProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-git-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  execFileSync("git", ["init", "-q"], { cwd: dir, env });
  fs.writeFileSync(path.join(dir, "README.md"), "baseline\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: dir, env });
  return { dir, env };
}

function statusOf(dir, env) {
  return execFileSync("git", ["status", "--porcelain"], { cwd: dir, env, encoding: "utf-8" }).trim();
}

// ── 1) 默认布局：未设置环境变量时保持 `<项目根>/.dsh/ralph-flow/` ─────────────
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-default-"));
  const { ports } = makePorts();
  const engine = createEngine(ws, ports);
  check("默认布局：root = <项目根>/.dsh/ralph-flow", engine.root === path.join(ws, ".dsh", "ralph-flow"), engine.root);
  check("默认布局：instances / reports 都在项目根",
    engine.instancesDir === path.join(ws, ".dsh", "ralph-flow", "instances")
    && engine.reportsDir === path.join(ws, ".dsh", "ralph-flow", "reports"), engine.reportsDir);
  engine.ensureLayout();
  check("默认布局：ensureLayout 建出工作流目录", fs.existsSync(engine.workflowsDir));
  check("默认布局：产出/报告路径给工作区相对路径",
    engine.artifactsDisplayDirOf("inst-1") === ".dsh/ralph-flow/artifacts/inst-1"
    && engine.reportPathOf("inst-1") === ".dsh/ralph-flow/reports/inst-1.md",
    `${engine.artifactsDisplayDirOf("inst-1")} | ${engine.reportPathOf("inst-1")}`);
}

// ── 2) RALPH_FLOW_STATE_DIR：运行态全部外部化，仓库零污染 ──────────────────────
{
  const { dir: ws, env } = gitProject();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-state-"));
  process.env.RALPH_FLOW_STATE_DIR = external;
  const { calls, ports } = makePorts();
  const engine = createEngine(ws, ports);
  check("外部状态目录：root = 外部目录", engine.root === external, engine.root);
  check("外部状态目录：instances / reports 都在外部目录下",
    engine.instancesDir === path.join(external, "instances") && engine.reportsDir === path.join(external, "reports"),
    `${engine.instancesDir} | ${engine.reportsDir}`);
  check("外部状态目录：产出/报告路径给绝对路径",
    engine.artifactsDisplayDirOf("inst-1") === path.join(external, "artifacts", "inst-1")
    && engine.reportPathOf("inst-1") === path.join(external, "reports", "inst-1.md"),
    `${engine.artifactsDisplayDirOf("inst-1")} | ${engine.reportPathOf("inst-1")}`);

  engine.ensureLayout();
  check("外部状态目录：ensureLayout 建出外部 instances/reports/artifacts",
    fs.existsSync(path.join(external, "instances")) && fs.existsSync(path.join(external, "reports")) && fs.existsSync(path.join(external, "artifacts")));
  check("外部状态目录：项目根下没有 .dsh/", !fs.existsSync(path.join(ws, ".dsh")));

  const sid = "session-external";
  const started = engine.start("loop", "外部状态目录回归任务", sid);
  check("外部状态目录：Flow 可以启动", started.ok, started.text?.slice(0, 400));
  const instId = engine.listInstances()[0]?.id;
  check("外部状态目录：实例目录落外部目录", instId && fs.existsSync(path.join(external, "instances", instId)), instId);
  const artifactsName = instId ? engine.readState(instId).artifacts_dir_name : "";
  check("外部状态目录：产出目录落外部目录", Boolean(artifactsName) && fs.existsSync(path.join(external, "artifacts", artifactsName)), artifactsName);
  check("外部状态目录：DO 提示词给出可读的绝对产出目录", started.text.includes(path.join(external, "artifacts", artifactsName)), started.text?.slice(0, 500));
  // 模拟执行者写下的过程记录：完成后必须保留（销毁只删空目录）。
  if (artifactsName) fs.writeFileSync(path.join(external, "artifacts", artifactsName, "summary.md"), "过程记录\n");

  calls.length = 0;
  const submitted = engine.onSubmit(sid, "完成");
  check("外部状态目录：交卷受理", submitted.ok, submitted.text);
  await sleep(120);
  check("外部状态目录：三张验证票都在外部实例上完成", calls.length === 3, `verify 调用 ${calls.length} 次`);
  const reportFile = path.join(external, "reports", `${instId}.md`);
  check("外部状态目录：报告归档到外部 reports/", fs.existsSync(reportFile), reportFile);
  check("外部状态目录：实例目录已销毁", !fs.existsSync(path.join(external, "instances", instId)));
  check("外部状态目录：产出目录与过程记录保留", fs.existsSync(path.join(external, "artifacts", artifactsName, "summary.md")));
  check("外部状态目录：项目根下仍没有 .dsh/", !fs.existsSync(path.join(ws, ".dsh")));

  const report = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, "utf-8") : "";
  const artifactsLine = /^- 产出目录：`(.*)`$/m.exec(report)?.[1]?.replace(/\/$/, "");
  const logLine = /^- 执行日志：`(.*)`$/m.exec(report)?.[1];
  check("外部状态目录：报告里的产出目录是外部绝对路径", artifactsLine === path.join(external, "artifacts", artifactsName), artifactsLine);
  check("外部状态目录：报告里的产出目录真实可读", Boolean(artifactsLine) && fs.existsSync(artifactsLine));
  check("外部状态目录：报告里的执行日志是外部绝对路径", Boolean(logLine) && path.isAbsolute(logLine) && logLine.startsWith(external), logLine ?? "（报告里没有执行日志行）");
  check("外部状态目录：报告里的执行日志真实可读", Boolean(logLine) && fs.existsSync(logLine), logLine ?? "");
  const history = engine.listHistory().find((entry) => entry.id === instId);
  check("外部状态目录：历史从外部报告解析出产出目录名", history?.artifactsDirName === artifactsName, JSON.stringify(history));
  check("外部状态目录：目标 Git 仓库工作区保持干净（git status --porcelain 为空）", statusOf(ws, env) === "", statusOf(ws, env));

  delete process.env.RALPH_FLOW_STATE_DIR;
}

// ── 3) 插件配置 stateDir：不设环境变量也能外部化，且门面两个引擎共用同一个根 ──
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-config-"));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-config-state-"));
  const { ports } = makePorts();
  const engine = createEngine(ws, ports, { stateDir: external });
  check("配置 stateDir：引擎 root = 配置目录", engine.root === external, engine.root);

  const facade = createFacade(ws, { ctx: {}, ports, stateDir: external });
  check("配置 stateDir：门面 root = 配置目录", facade.root === external, facade.root);
  check("配置 stateDir：Graph 实例目录同根", facade.graph.instancesDir === path.join(external, "instances"), facade.graph.instancesDir);
  facade.ensureLayout();
  check("配置 stateDir：项目根下没有 .dsh/", !fs.existsSync(path.join(ws, ".dsh")));
}

// ── 4) 无头来源隔离：项目级同名资产被完全忽略 ─────────────────────────────────
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-iso-"));
  const projectFlows = path.join(ws, ".dsh", "ralph-flow", "workflows");
  // 同名项目版本：内容有效但描述不同（证明「用哪个」），另有一个坏定义（证明「连校验都不用」）。
  writeFlow(projectFlows, "iso", flowYaml({ desc: "PROJECT-VERSION", doMarker: "project-do" }));
  fs.writeFileSync(path.join(projectFlows, "broken.yaml"), "steps: []\n");
  // 同名用户级版本：坏定义的反例——用户级有效。
  writeFlow(globalWorkflows, "iso", flowYaml({ desc: "GLOBAL-VERSION", doMarker: "global-do" }));
  writeFlow(globalWorkflows, "broken", flowYaml({ desc: "GLOBAL-BROKEN-REPLACEMENT", doMarker: "global-do" }));

  // 默认（非无头）：项目根优先，这是既有行为，必须保持。
  {
    const { ports } = makePorts();
    const engine = createEngine(ws, ports);
    const entry = engine.listWorkflows().find((item) => item.name === "iso");
    check("默认模式：项目级同名资产遮蔽用户级（既有优先级不变）", entry?.desc === "PROJECT-VERSION", JSON.stringify(entry));
    check("默认模式：项目级坏定义按无效报出", engine.listWorkflows().find((item) => item.name === "broken")?.invalid === true);
    check("默认模式：listWorkflowsIn 同样项目根优先", listWorkflowsIn(ws).find((item) => item.name === "iso")?.desc === "PROJECT-VERSION");
  }

  // 无头（环境变量）：只认用户级与内置。
  process.env.RALPH_FLOW_HEADLESS = "1";
  {
    const { ports } = makePorts();
    const engine = createEngine(ws, ports);
    const listed = engine.listWorkflows();
    const iso = listed.find((item) => item.name === "iso");
    const broken = listed.find((item) => item.name === "broken");
    check("无头环境变量：列表只加载用户级版本", iso?.invalid === false && iso?.desc === "GLOBAL-VERSION", JSON.stringify(iso));
    check("无头环境变量：项目级坏定义不参与校验", broken?.invalid === false && broken?.desc === "GLOBAL-BROKEN-REPLACEMENT", JSON.stringify(broken));
    check("无头环境变量：加载面同样只用用户级版本", engine.loadWorkflow("iso").def?.description === "GLOBAL-VERSION");
    check("无头环境变量：listWorkflowsIn 同样只用用户级版本", listWorkflowsIn(ws).find((item) => item.name === "iso")?.desc === "GLOBAL-VERSION");

    const started = engine.start("iso", "隔离任务", "session-headless-iso");
    check("无头环境变量：启动加载的是用户级版本", started.ok && started.text.includes("global-do") && !started.text.includes("project-do"), started.text?.slice(0, 500));
    check("无头环境变量：缺省工作流仍可从内置加载", engine.loadWorkflow("loop").def !== null);
    engine.cancelInstance("session-headless-iso");
  }

  // 无头（插件配置）：不设环境变量，效果相同。
  delete process.env.RALPH_FLOW_HEADLESS;
  {
    const { ports } = makePorts();
    const engine = createEngine(ws, ports, { ignoreWorkspaceWorkflows: true });
    check("无头配置：列表只加载用户级版本", engine.listWorkflows().find((item) => item.name === "iso")?.desc === "GLOBAL-VERSION");
    check("无头配置：启动加载的是用户级版本",
      engine.start("iso", "隔离任务", "session-headless-config").text.includes("global-do"));
    engine.cancelInstance("session-headless-config");

    const facade = createFacade(ws, { ctx: {}, ports, ignoreWorkspaceWorkflows: true });
    check("无头配置：门面清单只加载用户级版本", facade.listAssets().find((item) => item.name === "iso")?.desc === "GLOBAL-VERSION");
    const byPath = facade.diagnose(path.join(projectFlows, "iso.yaml"));
    check("无头配置：按项目级路径诊断也被拒绝（校验面与加载面同一来源）", !byPath.ok && /忽略项目级工作流资产/.test(byPath.text), byPath.text?.slice(0, 400));
    const facadeStart = await facade.start("iso", "门面隔离任务", "session-headless-facade");
    check("无头配置：门面启动加载的是用户级版本", facadeStart.ok && facadeStart.text.includes("global-do"), facadeStart.text?.slice(0, 400));
    await facade.cancelInstance("session-headless-facade");
  }
}

// ── 5) 无头 manual_step fail-fast；no_check 步骤照常放行 ──────────────────────
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-headless-gate-"));
  writeFlow(globalWorkflows, "gated", flowYaml({ desc: "有人工门", check: "验收", manual: true }));
  writeFlow(globalWorkflows, "plain", flowYaml({ desc: "无 check 步骤" }));
  writeFlow(globalGraphs, "gated-graph", [
    "kind: graph",
    "description: 有人工门的 Graph",
    "manual_step: [a]",
    "steps:",
    "  - id: a",
    "    desc: 节点 A",
    "    do: 做 A",
    "    output: a.md",
  ]);
  // 子工作流里的审查门：父级加载期就拒绝，报错要指向真正声明门的那一层。
  writeFlow(globalWorkflows, "gate-child", flowYaml({ desc: "子工作流有人工门", check: "验收", manual: true }));
  writeFlow(globalWorkflows, "gate-parent", [
    "description: 调用带审查门的子工作流",
    "steps:",
    "  - id: call",
    "    desc: 调用子工作流",
    "    input: 任务",
    "    output: 产物",
    "    workflow: gate-child",
    "    on_pass: done",
    "    on_fail: call",
    "    max_fail_count: 1",
  ]);

  process.env.RALPH_FLOW_HEADLESS = "1";
  {
    const { ports } = makePorts();
    const engine = createEngine(ws, ports);
    const loaded = engine.loadWorkflow("gated");
    const problemText = loaded.problems.join("\n");
    check("无头 fail-fast：带顶层 manual_step 的 Flow 加载被拒", loaded.def === null && loaded.problems.length > 0, JSON.stringify(loaded.problems));
    check("无头 fail-fast：报错点明人工审查门与无头运行", /人工审查门/.test(problemText) && /无头/.test(problemText), problemText);
    check("无头 fail-fast：列表把该工作流标为无效", engine.listWorkflows().find((item) => item.name === "gated")?.invalid === true);
    const started = engine.start("gated", "不该启动", "session-gated");
    check("无头 fail-fast：启动直接拒绝并给出同一条原因", !started.ok && /人工审查门/.test(started.text), started.text?.slice(0, 500));

    const plain = engine.loadWorkflow("plain");
    check("无头放行：无 check / check_voting 的步骤仍可加载", plain.def !== null && plain.problems.length === 0, JSON.stringify(plain.problems));
    const plainStart = engine.start("plain", "无检查任务", "session-plain");
    check("无头放行：无 check 的 Flow 可以启动", plainStart.ok && plainStart.text.includes("跳过对抗性验证"), plainStart.text?.slice(0, 500));
    const submitted = engine.onSubmit("session-plain", "完成");
    await sleep(60);
    check("无头放行：无 check 的 Flow 交卷后自动结束", submitted.ok && engine.listInstances().length === 0, submitted.text);

    const facade = createFacade(ws, { ctx: {}, ports, ignoreWorkspaceWorkflows: true });
    const listedGraph = facade.graph.listWorkflows().find((item) => item.name === "gated-graph");
    check("无头 fail-fast：带 manual_step 的 Graph 同样在列表里标为无效", listedGraph?.invalid === true && /人工审查门/.test(listedGraph.problems.join("\n")), JSON.stringify(listedGraph));
    const graphStart = await facade.start("gated-graph", "不该启动", "session-gated-graph");
    check("无头 fail-fast：Graph 启动同样被拒绝", !graphStart.ok && /人工审查门/.test(graphStart.text), graphStart.text?.slice(0, 500));

    const parent = engine.loadWorkflow("gate-parent");
    const parentProblems = parent.problems.join("\n");
    check("无头 fail-fast：子工作流里的审查门也会拒绝父级加载", parent.def === null && parentProblems.includes("gate-child") && /人工审查门/.test(parentProblems), parentProblems);
    check("无头 fail-fast：报错指向声明门的那一层（调用链完整）", parentProblems.includes("gate-parent → gate-child"), parentProblems);
  }

  // 非无头：同一份定义正常加载并保留审查门（默认行为不变）。
  delete process.env.RALPH_FLOW_HEADLESS;
  {
    const { ports } = makePorts();
    const engine = createEngine(ws, ports);
    const loaded = engine.loadWorkflow("gated");
    check("默认模式：带 manual_step 的 Flow 照常加载", loaded.def !== null && loaded.def.manual_step.includes("a"), JSON.stringify(loaded.problems));
    const facade = createFacade(ws, { ctx: {}, ports });
    check("默认模式：带 manual_step 的 Graph 照常加载", facade.graph.loadWorkflow("gated-graph").def?.manual_step.includes("a") === true);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
