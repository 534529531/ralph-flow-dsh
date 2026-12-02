#!/usr/bin/env node
/**
 * 结构化终态 JSON（关联 534529531/ralph-AFK#42）：
 *
 * Flow 实例进入**终态**（done / cancelled）或**暂停态**（paused）时，在生效状态目录的
 * `reports/<instanceId>.json` 落一份机器可读、原子写入的终态事实，供无头宿主在
 * `dsh --profile headless` 退出后确定性地裁定真实终态，不必用正则解析中文 Markdown 报告。
 *
 * 本文件覆盖：
 *   T1 done：schemaVersion / instanceId / workflow / status / reportPath / updatedAt 完整准确，
 *     未归档暂停态 reportPath 为 null，运行中不落盘，原子写不残留临时文件；
 *   T2 cancelled：取消时落 status=cancelled 并携带对应报告路径；
 *   T3 paused(max_failures)：pauseReason 与引擎真实原因一致；恢复后旧记录消失，再次完成时
 *     同一文件被更新为 done（单一事实源与真实状态一致）；
 *   T4 paused(check_infra) / paused(no_submit) / paused(user_stop) / paused(host_restarted)；
 *   T5 暂停后直接取消：记录被更新为 cancelled；
 *   T6 RALPH_FLOW_STATE_DIR：终态 JSON 只写外部状态目录，目标 Git 仓库工作区零污染。
 *
 * 纪律：mkdtemp + 隔离 HOME；每个场景独立工作区；环境变量按场景显式设置/清除。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// HOME / DSH_HOME 隔离必须在导入 lib 之前完成：用户级工作流目录由它们决定。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-terminal-home-"));
process.env.DSH_HOME = path.join(process.env.HOME, ".dsh");
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;

const { createEngine, SUBMIT_REMINDER_STALL_LIMIT } = await import("../lib/engine.js");
const { OWNER_HEARTBEAT_TTL_MS } = await import("../lib/owner.js");
const { deliveryPorts } = await import("./helpers/ports.mjs");

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? `\n      ${String(extra).slice(0, 700)}` : ""}`); }
};
const sleep = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

/** 每个引擎一个脚本化验证端口：`scripted` 里的判定按交卷顺序出队。 */
function makeEngine(ws, scripted = [], logs = []) {
  const calls = [];
  const engine = createEngine(ws, {
    ...deliveryPorts([]),
    verify: async (req) => {
      calls.push(req.step.id);
      const verdict = scripted.shift();
      if (!verdict) throw new Error("no scripted verdict");
      return { check_index: req.checkIndex, step_id: req.step.id, ts: new Date().toISOString(), ...verdict };
    },
    log: (level, event, data) => logs.push({ level, event, data }),
  });
  return { engine, calls, logs };
}

const jsonPathOf = (engine, id) => path.join(engine.reportsDir, `${id}.json`);
const mdPathOf = (engine, id) => path.join(engine.reportsDir, `${id}.md`);
const readJson = (engine, id) => JSON.parse(fs.readFileSync(jsonPathOf(engine, id), "utf-8"));
const newest = (engine) => engine.listInstances().at(-1)?.id;
/** 内置 loop 是 3 票投票步：一轮交卷要投满 3 张通过判定才会完成。 */
const passVotes = (count) => Array.from({ length: count }, (_, index) => ({ status: "passed", reason: `通过 ${index + 1}` }));
const isIso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);

function writeFlow(engine, name, lines) {
  fs.mkdirSync(engine.workflowsDir, { recursive: true });
  fs.writeFileSync(path.join(engine.workflowsDir, `${name}.yaml`), `${lines.join("\n")}\n`, "utf-8");
}

/** 单步 + 单 check 的最小 Flow（可调 max_fail_count）。 */
function singleCheckFlow(maxFailCount = 2) {
  return [
    "description: 终态 JSON 用例",
    "steps:",
    "  - id: only",
    "    desc: 唯一一步",
    "    do: 干活",
    "    input: 上游产出",
    "    output: 本步产出",
    "    check: 检查产物",
    "    on_pass: done",
    "    on_fail: only",
    `    max_fail_count: ${maxFailCount}`,
  ];
}

const TERMINAL_KEYS = ["instanceId", "pauseReason", "reportPath", "schemaVersion", "status", "updatedAt", "workflow"];

/** 每份终态记录都必须满足的公共契约：字段集固定、schemaVersion=1、时间戳 ISO。 */
function checkShape(label, record) {
  check(`${label}：字段集固定（${TERMINAL_KEYS.join(" / ")}）`,
    JSON.stringify(Object.keys(record).sort()) === JSON.stringify(TERMINAL_KEYS), JSON.stringify(record));
  check(`${label}：schemaVersion=1`, record.schemaVersion === 1, JSON.stringify(record.schemaVersion));
  check(`${label}：updatedAt 是 ISO 时间戳`, isIso(record.updatedAt), JSON.stringify(record.updatedAt));
}

function checkNoTempLeftover(label, engine) {
  let leftovers = [];
  try { leftovers = fs.readdirSync(engine.reportsDir).filter((f) => f.endsWith(".tmp")); } catch {}
  check(`${label}：原子写不残留临时文件`, leftovers.length === 0, JSON.stringify(leftovers));
}

// ── T1 完成：机器可读终态 JSON 落盘 ────────────────────────────────────────────
console.log("T1 done：完成时落结构化终态 JSON（schemaVersion / 三个身份字段 / 报告路径 / 时间戳）");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-done-"));
  const { engine } = makeEngine(ws, passVotes(3));
  engine.ensureLayout();
  const sid = "terminal-done";
  const r = engine.start("loop", "终态 JSON 完成用例", sid);
  check("启动成功", r.ok, r.text.slice(0, 300));
  const id = newest(engine);
  check("运行中不落终态 JSON（只有终态/暂停态才写）", !fs.existsSync(jsonPathOf(engine, id)), jsonPathOf(engine, id));

  engine.onSubmit(sid, "完成");
  await sleep(120);

  check("完成后实例已销毁", engine.readState(id) === null);
  check("完成：终态 JSON 已落盘", fs.existsSync(jsonPathOf(engine, id)));
  const record = readJson(engine, id);
  checkShape("完成", record);
  check("完成：status=done", record.status === "done", JSON.stringify(record.status));
  check("完成：instanceId 准确", record.instanceId === id, JSON.stringify({ want: id, got: record.instanceId }));
  check("完成：workflow 准确", record.workflow === "loop", JSON.stringify(record.workflow));
  check("完成：done 不带 pauseReason（空）", record.pauseReason === null, JSON.stringify(record.pauseReason));
  check("完成：reportPath 是已归档报告的绝对路径", record.reportPath === mdPathOf(engine, id) && path.isAbsolute(record.reportPath), JSON.stringify(record.reportPath));
  check("完成：reportPath 指向的文件真实存在", fs.existsSync(record.reportPath));
  checkNoTempLeftover("完成", engine);
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── T2 取消：落 status=cancelled ──────────────────────────────────────────────
console.log("\nT2 cancelled：取消时落 status=cancelled 并携带报告路径");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-cancel-"));
  const { engine } = makeEngine(ws);
  engine.ensureLayout();
  const sid = "terminal-cancel";
  engine.start("loop", "终态 JSON 取消用例", sid);
  const id = newest(engine);
  check("运行中不落终态 JSON", !fs.existsSync(jsonPathOf(engine, id)));

  const r = engine.cancelInstance(sid, undefined, "用户中止");
  check("取消成功", r.ok, r.text);
  const record = readJson(engine, id);
  checkShape("取消", record);
  check("取消：status=cancelled", record.status === "cancelled", JSON.stringify(record.status));
  check("取消：workflow 与 instanceId 准确", record.workflow === "loop" && record.instanceId === id, JSON.stringify(record));
  check("取消：不带 pauseReason", record.pauseReason === null, JSON.stringify(record.pauseReason));
  check("取消：reportPath 指向已归档报告", record.reportPath === mdPathOf(engine, id) && fs.existsSync(record.reportPath), JSON.stringify(record.reportPath));
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── T3 paused(max_failures) → 恢复 → done：同一文件更新为最新状态 ──────────────
console.log("\nT3 paused(max_failures)：暂停原因准确；恢复后旧记录消失；再完成时更新为 done");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-maxfail-"));
  const scripted = [
    { status: "failed", reason: "第一次没过" },
    { status: "failed", reason: "第二次没过" },
    ...passVotes(1),
  ];
  const { engine, calls } = makeEngine(ws, scripted);
  engine.ensureLayout();
  writeFlow(engine, "only-check", singleCheckFlow(2));
  const sid = "terminal-maxfail";
  engine.start("only-check", "返工到上限的任务", sid);
  const id = newest(engine);

  engine.onSubmit(sid, "第一次交卷");
  await sleep(60);
  engine.onSubmit(sid, "第二次交卷");
  await sleep(80);

  const paused = engine.readState(id);
  check("前置：达到 max_fail_count → paused(max_failures)",
    paused?.paused === true && paused?.pause_reason === "max_failures", JSON.stringify({ paused: paused?.paused, reason: paused?.pause_reason }));
  check("前置：验证端口确实跑了两轮", calls.length === 2, JSON.stringify(calls));
  const pausedRecord = readJson(engine, id);
  checkShape("暂停(max_failures)", pausedRecord);
  check("暂停：status=paused", pausedRecord.status === "paused", JSON.stringify(pausedRecord.status));
  check("暂停：pauseReason 与引擎真实原因一致", pausedRecord.pauseReason === "max_failures", JSON.stringify(pausedRecord.pauseReason));
  check("暂停：未归档时 reportPath 为 null", pausedRecord.reportPath === null, JSON.stringify(pausedRecord.reportPath));
  check("暂停：此时还没有 Markdown 报告", !fs.existsSync(mdPathOf(engine, id)));

  // 恢复：实例重新在跑，旧暂停记录不能继续冒充真实状态。
  const resumed = engine.continueInstance(sid);
  check("恢复成功", resumed.ok, resumed.text);
  check("恢复后旧 paused 记录被移除（运行中不再有终态 JSON）",
    !fs.existsSync(jsonPathOf(engine, id)), jsonPathOf(engine, id));

  engine.onSubmit(sid, "修好了，重新交卷");
  await sleep(100);
  const doneRecord = readJson(engine, id);
  checkShape("恢复后完成", doneRecord);
  check("恢复后完成：同一文件更新为 done", doneRecord.status === "done", JSON.stringify(doneRecord.status));
  check("恢复后完成：pauseReason 清空", doneRecord.pauseReason === null, JSON.stringify(doneRecord.pauseReason));
  check("恢复后完成：reportPath 换成已归档报告",
    doneRecord.reportPath === mdPathOf(engine, id) && fs.existsSync(doneRecord.reportPath), JSON.stringify(doneRecord.reportPath));
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── T4 其余主要 paused 分支：原因与真实暂停一致 ────────────────────────────────
console.log("\nT4 paused 分支：check_infra / no_submit / user_stop / host_restarted");
{
  // check_infra：验证端口连续故障（引擎自动重试一次，仍故障才暂停）
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-infra-"));
  const { engine } = makeEngine(ws, [
    { status: "infra", reason: "验证者起不来" },
    { status: "infra", reason: "验证者起不来" },
  ]);
  engine.ensureLayout();
  writeFlow(engine, "only-check", singleCheckFlow(2));
  const sid = "terminal-infra";
  engine.start("only-check", "验证基础设施故障用例", sid);
  const id = newest(engine);
  engine.onSubmit(sid, "交卷");
  await sleep(100);
  const st = engine.readState(id);
  check("check_infra：引擎确实进入 paused(check_infra)", st?.paused === true && st?.pause_reason === "check_infra", JSON.stringify({ p: st?.paused, r: st?.pause_reason }));
  const record = readJson(engine, id);
  check("check_infra：status=paused 且 pauseReason=check_infra", record.status === "paused" && record.pauseReason === "check_infra", JSON.stringify(record));
  check("check_infra：reportPath 为 null（尚未归档）", record.reportPath === null);
  fs.rmSync(ws, { recursive: true, force: true });
}
{
  // no_submit：连续空回合到上限
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-nosubmit-"));
  const { engine } = makeEngine(ws);
  engine.ensureLayout();
  writeFlow(engine, "only-check", singleCheckFlow(2));
  const sid = "terminal-nosubmit";
  engine.start("only-check", "反复空转用例", sid);
  const id = newest(engine);
  for (let i = 0; i < SUBMIT_REMINDER_STALL_LIMIT + 1; i++) engine.remindToSubmit(sid);
  const st = engine.readState(id);
  check("no_submit：引擎确实进入 paused(no_submit)", st?.paused === true && st?.pause_reason === "no_submit", JSON.stringify({ p: st?.paused, r: st?.pause_reason }));
  const record = readJson(engine, id);
  check("no_submit：status=paused 且 pauseReason=no_submit", record.status === "paused" && record.pauseReason === "no_submit", JSON.stringify(record));
  fs.rmSync(ws, { recursive: true, force: true });
}
{
  // user_stop：停止按钮
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-userstop-"));
  const { engine } = makeEngine(ws);
  engine.ensureLayout();
  const sid = "terminal-userstop";
  engine.start("loop", "用户停止用例", sid);
  const id = newest(engine);
  const r = engine.pauseForUserStop(sid);
  check("user_stop：暂停受理", r.ok, r.text);
  const record = readJson(engine, id);
  check("user_stop：status=paused 且 pauseReason=user_stop", record.status === "paused" && record.pauseReason === "user_stop", JSON.stringify(record));
  fs.rmSync(ws, { recursive: true, force: true });
}
{
  // host_restarted：上一个进程已死（心跳过期），新引擎 restore() 标中断
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-restarted-"));
  const { engine } = makeEngine(ws);
  engine.ensureLayout();
  const sid = "terminal-restarted";
  const id = "restarted-inst";
  const iso = new Date().toISOString();
  const dir = path.join(engine.instancesDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    active: true, workflow_name: "loop", current_step: "loop", user_task: "宿主重启用例",
    fail_counts: {}, incomplete_counts: {}, round_reset_marks: {}, paused: false, do_submitted: false,
    owner_session: sid, owner_runtime: "dead-runtime",
    owner_heartbeat_at: Date.now() - OWNER_HEARTBEAT_TTL_MS - 5_000,
    delegations: [], verdicts: [], history: [], started_at: iso, updated_at: iso, artifacts_dir_name: id,
  }, null, 2));
  check("host_restarted：restore 前没有终态 JSON", !fs.existsSync(jsonPathOf(engine, id)));
  engine.restore();
  const st = engine.readState(id);
  check("host_restarted：引擎确实进入 paused(host_restarted)", st?.paused === true && st?.pause_reason === "host_restarted", JSON.stringify({ p: st?.paused, r: st?.pause_reason }));
  const record = readJson(engine, id);
  check("host_restarted：status=paused 且 pauseReason=host_restarted", record.status === "paused" && record.pauseReason === "host_restarted", JSON.stringify(record));
  check("host_restarted：instanceId / workflow 来自 state", record.instanceId === id && record.workflow === "loop", JSON.stringify(record));
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── T5 暂停后取消：记录更新为 cancelled ───────────────────────────────────────
console.log("\nT5 paused → cancelled：暂停后直接取消，终态记录更新为 cancelled");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-cancel-paused-"));
  const { engine } = makeEngine(ws);
  engine.ensureLayout();
  const sid = "terminal-cancel-paused";
  engine.start("loop", "暂停后取消用例", sid);
  const id = newest(engine);
  engine.pauseForUserStop(sid);
  check("前置：先落 paused 记录", readJson(engine, id).status === "paused");
  const r = engine.cancelInstance(sid, undefined, "暂停后取消");
  check("取消成功", r.ok, r.text);
  const record = readJson(engine, id);
  check("取消后：同一文件更新为 cancelled", record.status === "cancelled", JSON.stringify(record));
  check("取消后：pauseReason 清空、reportPath 指向报告",
    record.pauseReason === null && record.reportPath === mdPathOf(engine, id) && fs.existsSync(record.reportPath), JSON.stringify(record));
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── T6 外部状态目录：只写外部目录，目标 Git 仓库零污染 ────────────────────────
console.log("\nT6 RALPH_FLOW_STATE_DIR：终态 JSON 只写外部状态目录，git status 保持空");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-git-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  execFileSync("git", ["init", "-q"], { cwd: ws, env });
  fs.writeFileSync(path.join(ws, "README.md"), "baseline\n");
  execFileSync("git", ["add", "-A"], { cwd: ws, env });
  execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: ws, env });
  const gitStatus = () => execFileSync("git", ["status", "--porcelain"], { cwd: ws, env, encoding: "utf-8" }).trim();

  const external = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-external-"));
  process.env.RALPH_FLOW_STATE_DIR = external;
  const { engine } = makeEngine(ws, passVotes(3));
  check("外部状态目录：reports 根在外部目录", engine.reportsDir === path.join(external, "reports"), engine.reportsDir);
  engine.ensureLayout();
  const sid = "terminal-external";
  engine.start("loop", "外部状态目录终态用例", sid);
  const id = newest(engine);
  engine.onSubmit(sid, "完成");
  await sleep(120);

  check("外部状态目录：终态 JSON 落外部 reports/", fs.existsSync(jsonPathOf(engine, id)), jsonPathOf(engine, id));
  const record = readJson(engine, id);
  check("外部状态目录：reportPath 指向外部报告", record.reportPath === path.join(external, "reports", `${id}.md`) && fs.existsSync(record.reportPath), JSON.stringify(record.reportPath));
  check("外部状态目录：项目根下没有 .dsh/", !fs.existsSync(path.join(ws, ".dsh")));
  check("外部状态目录：目标 Git 工作区零污染（git status --porcelain 为空）", gitStatus() === "", gitStatus());
  delete process.env.RALPH_FLOW_STATE_DIR;
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(external, { recursive: true, force: true });
}

// ── T7 报告归档失败：落真实终态，不留下冒充的 paused 记录 ─────────────────────
console.log("\nT7 报告归档失败：仍落真实终态（reportPath=null），旧 paused 记录不得冒充当前状态");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-terminal-archive-fail-"));
  const { engine } = makeEngine(ws);
  engine.ensureLayout();
  const sid = "terminal-archive-fail";
  engine.start("loop", "报告归档失败用例", sid);
  const id = newest(engine);
  engine.pauseForUserStop(sid);
  check("前置：已有 paused 记录", readJson(engine, id).status === "paused");
  // 用同名目录占位报告文件 → writeFileSync 必 EISDIR；与权限无关，任何用户都能注入。
  fs.mkdirSync(mdPathOf(engine, id));
  const r = engine.cancelInstance(sid, undefined, "归档失败后取消");
  check("归档失败：取消动作仍返回（不抛）", r.ok === true, r.text);
  check("归档失败：实例保留为未销毁的残留（active=false）", engine.readState(id)?.active === false, JSON.stringify(engine.readState(id)?.active));
  const record = readJson(engine, id);
  check("归档失败：终态记录是 cancelled，不是过期的 paused", record.status === "cancelled", JSON.stringify(record));
  check("归档失败：reportPath 为 null（报告确实没归档）", record.reportPath === null, JSON.stringify(record.reportPath));
  check("归档失败：pauseReason 清空", record.pauseReason === null, JSON.stringify(record.pauseReason));
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
