import assert from "node:assert/strict";
import { test, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "../lib/engine.js";
import { deliveryPorts } from "./helpers/ports.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "rf-program-"));
process.env.DSH_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const assets = path.join(home, "ralph-flow", "workflows");
fs.mkdirSync(assets, { recursive: true });
const sid = "owner";
function define(fields, options = {}, name = "build") {
  const step = { id: "test", desc: "测试", do: "修复项目。", input: "需求", output: "代码",
    on_pass: "done", on_fail: "test", max_fail_count: 2, ...fields };
  fs.writeFileSync(path.join(assets, name + ".yaml"), JSON.stringify({ steps: [step], ...options }));
}
function project(t, ports = {}, runtime = {}) {
  const root = fs.mkdtempSync(path.join(home, "repo-"));
  const messages = [];
  const engine = createEngine(root, { ...deliveryPorts(messages), ...ports }, runtime);
  t.after(() => { if (engine.activeInstanceOfSession(sid)) engine.cancelInstance(sid); });
  return { root, messages, engine };
}

test("加载时拒绝错误命令与超时，调用点告警并保留子步骤的命令", t => {
  const { engine } = project(t);
  for (const check_command of ["npm test", [], null, [" "], ["node", 1], ["a\0b"]]) {
    define({ check_command });
    assert.match(engine.loadWorkflow("build").problems.join(), /check_command/);
  }
  for (const check_command_timeout of [-1, 0, null, 1.1, "10"]) {
    define({ check_command: ["node"], check_command_timeout });
    assert.match(engine.loadWorkflow("build").problems.join(), /check_command_timeout/);
  }
  define({ check_command_timeout: 5 });
  assert.equal(engine.loadWorkflow("build").def, null);
  define({ check_command: ["npm", "test"], check_command_timeout: 5 }, {}, "child");
  define({ workflow: "child", check_command: ["ignored"] });
  const { def, warnings } = engine.loadWorkflow("build");
  assert.deepEqual(def.steps[0].check_command, ["npm", "test"]);
  assert.equal(def.steps[0].check_command_timeout, 5);
  assert.match(warnings.join(), /调用点.*check_command.*子工作流/);
  assert.doesNotMatch(warnings.join(), /直接进入下一步/);
});

async function until(predicate) {
  for (let i = 0; i < 250; i++) {
    if (predicate()) return;
    await sleep(20);
  }
  assert.fail("未等到 " + predicate);
}
function start(engine) {
  const result = engine.start("build", "任务", sid);
  assert.ok(result.ok, result.text);
  return engine.uiStatus(sid).status.id;
}
const node = code => [process.execPath, "-e", code];

test("同一无头资产在两个项目运行，失败只退回本项目，修正后重新验证", async t => {
  const calls = [];
  const repo = () => project(t, {
    verify: async ({ step }) => {
      calls.push(step.id);
      return { status: "passed", reason: "符合要求" };
    },
  }, { ignoreWorkspaceWorkflows: true });
  const a = repo(), b = repo();
  define({ check_command: [...node(`
    const fs = require("node:fs");
    fs.appendFileSync("runs", process.argv[1]);
    if (!fs.existsSync("fixed")) {
      console.log("first" + "x".repeat(5000) + "全部通过");
      console.error("actual failure");
      process.exitCode = 1;
    }`), "a b;$HOME"], check: "核对需求。", reset: true });
  const id = start(a.engine);
  start(b.engine);
  fs.writeFileSync(path.join(b.root, "fixed"), "");
  a.engine.diagnose("build");
  a.engine.onSubmit(sid, "", ["待修改"]);
  assert.equal(fs.existsSync(path.join(a.root, "runs")), false);
  assert.ok(a.engine.onSubmit(sid, "初稿").ok);
  assert.ok(b.engine.onSubmit(sid, "初稿").ok);
  await until(() => !b.engine.activeInstanceOfSession(sid) && a.engine.uiStatus(sid).status?.failures === 1);
  assert.deepEqual(calls, ["test"]);
  const feedback = a.messages.find(m => m.includes("程序输出（已截断"));
  assert.match(feedback, /退出码.*1/);
  assert.match(feedback, /截断/);
  assert.doesNotMatch(feedback.split("程序输出（已截断")[1], /first/);
  assert.match(feedback, /actual failure\n/);
  fs.writeFileSync(path.join(a.root, "fixed"), "");
  a.engine.onSubmit(sid, "修正");
  await until(() => !a.engine.activeInstanceOfSession(sid));
  assert.deepEqual(calls, ["test", "test"]);
  assert.equal(fs.readFileSync(path.join(a.root, "runs"), "utf8"), "a b;$HOME".repeat(2));
  assert.equal(fs.readFileSync(path.join(b.root, "runs"), "utf8"), "a b;$HOME");
  const report = fs.readFileSync(path.join(a.engine.reportsDir, id + ".md"), "utf8");
  assert.match(report, /失败轮数：1/);
  assert.match(report, /程序验证通过/);
});

test("仅程序验证也须交卷、通过再放行，改稿重交重跑，进度不触发", async t => {
  const { engine, root } = project(t);
  define({ check_command: node('require("fs").appendFileSync("hits","X")') }, { manual_step: ["test"] });
  start(engine);
  assert.equal(engine.continueInstance(sid).ok, false);
  assert.ok(engine.onSubmit(sid, "初稿").ok);
  assert.equal(engine.continueInstance(sid).ok, false);
  await until(() => engine.uiStatus(sid).status?.stage === "gate");
  assert.deepEqual(engine.uiStatus(sid).status.votes, []);
  engine.onSubmit(sid, "修改中", ["进行中"]);
  assert.equal(engine.uiStatus(sid).status.stage, "executing");
  assert.equal(engine.continueInstance(sid).ok, false);
  assert.ok(engine.onSubmit(sid, "修改后").ok);
  await until(() => engine.uiStatus(sid).status?.stage === "gate");
  assert.ok(engine.continueInstance(sid).ok);
  assert.equal(engine.activeInstanceOfSession(sid), undefined);
  assert.equal(fs.readFileSync(path.join(root, "hits"), "utf8"), "XX");
});

test("无法启动直接暂停，恢复用新命令，失败上限后继续仍需重跑", async t => {
  const { engine, messages, root } = project(t);
  define({ check_command: ["./missing-command"] });
  start(engine);
  engine.onSubmit(sid);
  await until(() => engine.uiStatus(sid).status?.stage === "paused");
  assert.equal(engine.uiStatus(sid).status.failures, 0);
  assert.match(messages.join(), /无法启动.*missing-command/);
  define({ check_command: node("process.exit(127)"), max_fail_count: 1 });
  assert.ok(engine.continueInstance(sid).ok);
  await until(() => engine.uiStatus(sid).status?.stage === "paused");
  assert.equal(engine.uiStatus(sid).status.failures, 1);
  assert.match(messages.join(), /退出码 127/);
  define({ check_command: node('require("fs").writeFileSync("verified","")') });
  engine.continueInstance(sid);
  await until(() => !engine.activeInstanceOfSession(sid));
  assert.ok(fs.existsSync(path.join(root, "verified")));
});

test("取消实例终止入口及其子进程，停止回合与重复继续不影响检查", async t => {
  const { engine, root } = project(t);
  const delayed = 'setTimeout(()=>require("fs").writeFileSync("late",""), 450)';
  define({ check_command: node(`
    const child = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(delayed)}]);
    require("fs").writeFileSync("ready", "yes");
    setTimeout(()=>require("fs").writeFileSync("late-parent",""), 450);`) });
  const id = start(engine);
  engine.onSubmit(sid);
  await until(() => fs.existsSync(path.join(root, "ready")));
  assert.equal(engine.pauseForUserStop(sid).ok, false);
  assert.equal(engine.continueInstance(sid).ok, false);
  assert.ok(engine.cancelInstance(sid).ok);
  await sleep(800);
  for (const file of ["late", "late-parent"]) assert.ok(!fs.existsSync(path.join(root, file)), file);
  assert.equal(JSON.parse(fs.readFileSync(path.join(engine.reportsDir, id + ".json"))).status, "cancelled");
});

test("程序超时按基础设施故障暂停，不触发返工", async t => {
  const { engine, messages } = project(t);
  define({ check_command: node("setTimeout(()=>{}, 2000)"), check_command_timeout: 1 });
  start(engine);
  engine.onSubmit(sid);
  await until(() => engine.uiStatus(sid).status?.stage === "paused" || !engine.activeInstanceOfSession(sid));
  assert.equal(engine.uiStatus(sid).status?.failures, 0);
  assert.match(messages.join(), /程序验证.*超时.*1/);
});

test("状态区分程序与投票，恢复时沿用已通过的命令与票，审查门放行不重跑", async t => {
  const { parseStatusFrame } = await import("../lib/status-contract.js");
  const { flowPhaseChips } = await import("../lib/client/phase.js");
  const votes = [];
  let recovered = false;
  const { engine } = project(t, { verify: async ({ checkIndex }) => {
    votes.push(checkIndex);
    return { status: checkIndex === 1 && !recovered ? "infra" : "passed", reason: "test" };
  } });
  const voting = { check_voting: [{ check: "验收1" }, { check: "验收2" }] };
  const gate = { manual_step: ["test"] };
  const argv = node("console.log('check-output')");
  define({ check_command: argv, ...voting }, gate);
  assert.match(engine.start("build", "任务", sid).text, /程序验证.*check-output/);
  engine.onSubmit(sid);
  const frame = () => parseStatusFrame({ kind: "snapshot", sessionId: sid, ...engine.uiStatus(sid), catalog: engine.viewerCatalog() });
  const { status, catalog } = frame();
  assert.equal(status.stage, "program");
  assert.equal(status.votes.length, 2);
  assert.ok(status.votes.every(v => v.status === "pending"));
  assert.match(flowPhaseChips(status).map(c => c.label).join(), /程序验证中/);
  assert.match(engine.statusOf(sid).text, /程序验证中/);
  assert.equal(catalog.find(w => w.name === "build").steps[0].command, JSON.stringify(argv));
  await until(() => engine.uiStatus(sid).status?.stage === "paused");
  assert.equal(frame().status.program.status, "passed");
  define({ check_command: ["changed-command"], ...voting }, gate);
  recovered = true;
  engine.continueInstance(sid);
  await until(() => engine.uiStatus(sid).status?.stage === "gate");
  assert.equal(frame().status.program.command, JSON.stringify(argv));
  assert.deepEqual(votes, [0, 1, 1, 1]);
  assert.ok(engine.continueInstance(sid).ok);
  assert.ok(!engine.activeInstanceOfSession(sid));
});

test("无头运行按名字和子工作流解析都只接受允许的来源", t => {
  const { engine, root } = project(t, {}, { ignoreWorkspaceWorkflows: true });
  const local = path.join(root, ".dsh/ralph-flow/workflows");
  fs.mkdirSync(local, { recursive: true });
  define({ check_command: ["node", "--version"] }, {}, "local");
  const file = path.join(local, "local.yaml");
  fs.renameSync(path.join(assets, "local.yaml"), file);
  assert.equal(engine.start("local", "任务", sid).ok, false);
  assert.equal(engine.start(path.relative(assets, file.slice(0, -5)), "任务", sid).ok, false);
  if (process.platform !== "win32") {
    fs.symlinkSync(file, path.join(assets, "linked.yaml"));
    define({ workflow: "linked" });
    assert.equal(engine.start("build", "任务", sid).ok, false);
  }
});

test("未配置程序验证的用户级链接资产仍可加载", t => {
  if (process.platform === "win32") return t.skip();
  const { engine } = project(t, {}, { ignoreWorkspaceWorkflows: true });
  define({ check: "验收" }, {}, "before");
  const outside = path.join(home, "shared.yaml");
  fs.renameSync(path.join(assets, "before.yaml"), outside);
  fs.symlinkSync(outside, path.join(assets, "before.yaml"));
  assert.ok(engine.loadWorkflow("before").def);
});
