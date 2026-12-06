/**
 * `verifier_progress` 跨轮转与外部状态目录验收测试（#20）。
 *
 * 站在公开接缝上取证：真实 Cordis `Context` + 引擎工厂 + stub `subagents` provider，
 * 只断言真实执行日志文件（运行期与归档）里的 JSONL 行、报告与 `git status`，不调用
 * `verify.ts` / 引擎的私有辅助函数。
 *
 * 覆盖：
 *   R1 注入小轮转阈值后派发足量真实事件：出现 `.log.1`，当前文件不超阈值，
 *      轮转前后每行都是合法 JSONL，`verifier_progress` 顺序与派发顺序一致；
 *      归档日志把轮转保留份按时间序拼回，验证轨迹不因轮转丢失；
 *   R2 插件 `config.stateDir` 外部化：进展落外部实例日志，项目工作区零污染，
 *      归档后外部 `reports/<id>-execution.log` 保留轨迹；
 *   R3 环境变量外部化：同上，且不回流工作区；
 *   R4 外部状态目录里的执行日志不可写：只走既有 `execution_log_write_failed` 告警，
 *      判定与推进语义不变。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// HOME / DSH_HOME 隔离：用户级工作流目录由它们决定；工作区型用例必须在 import lib 前落定。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-progress-state-home-"));
process.env.DSH_HOME = path.join(process.env.HOME, ".dsh");
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;
delete process.env.RALPHFLOW_LOG_MAX_BYTES;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, "..", "lib");
const { createEngine } = await import(path.join(LIB, "engine.js"));
const { runVerifier } = await import(path.join(LIB, "verify.js"));
const { Context } = await import("@deepseek-ai/cordis");

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await sleep(15); }
  return (await pred()) === true;
};
const RUN = Math.random().toString(36).slice(2, 8);
const RF = ".dsh/ralph-flow";
const wsOf = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `rf-progress-state-${tag}-`));
const externalOf = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `rf-progress-state-${tag}-external-`));
const forget = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };

/** 解析 JSONL：`bad` 非空即存在坏行。 */
function parseJsonl(file) {
  const out = { exists: false, lines: [], bad: null };
  if (!fs.existsSync(file)) return out;
  out.exists = true;
  for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try { out.lines.push(JSON.parse(line)); }
    catch (error) { out.bad = `${line.slice(0, 120)} :: ${error.message}`; }
  }
  return out;
}
const progressOf = (parsed) => parsed.lines.filter((line) => line.event === "verifier_progress");
/** 运行期日志的「时间序」：最旧保留份 → 当前文件。 */
function rotatedLogsOf(instLog, rotations = 3) {
  return [...Array.from({ length: rotations }, (_, i) => `${instLog}.${rotations - i}`), instLog]
    .filter((file) => fs.existsSync(file));
}
function readProgressAcross(instLog, rotations = 3) {
  const out = { lines: [], bad: null, files: rotatedLogsOf(instLog, rotations) };
  for (const file of out.files) {
    const parsed = parseJsonl(file);
    if (parsed.bad) out.bad = `${path.basename(file)}: ${parsed.bad}`;
    out.lines.push(...progressOf(parsed));
  }
  return out;
}
const progressPathHasAll = (file) => {
  const parsed = parseJsonl(file);
  return { parsed, progress: progressOf(parsed) };
};

const SINGLE_CHECK_YAML = `description: verifier_progress 轮转与外部状态目录验收
steps:
  - id: work
    input: 验收输入
    output: 验收产出
    desc: 单 check 工作步
    do: 做事
    check: 核对真实产出
    on_pass: done
    on_fail: work
    max_fail_count: 1
`;
function writeGlobalFlow(name, yaml) {
  const dir = path.join(process.env.HOME, ".dsh", "ralph-flow", "workflows");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), yaml, "utf-8");
}
writeGlobalFlow("progress-state-probe", SINGLE_CHECK_YAML);

const caps = { outputSchema: true, agentPreset: true };
/** 把验证停在「已拿到 childId、等待判定」的窗口里。 */
function seededContext() {
  let release;
  const ctx = new Context();
  ctx.provide("subagents", {
    getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
    startActivation: async () => ({ childId: "child-state", result: new Promise((resolve) => { release = resolve; }) }),
  });
  ctx.provide("tools", { schemas: () => [] });
  ctx.provide("agents", { get: () => undefined });
  return { ctx, release: (value) => release(value) };
}
const session = (id) => ({ id });
const event = (type, data) => ({ type, data, seq: 1, time: Date.now() });

function makeEngine(ws, { runtime, logMaxBytes, log } = {}) {
  const ctx = seededContext();
  const engine = createEngine(ws, {
    deliverDirective: () => true,
    deliverNotice: () => true,
    verify: (req) => runVerifier({ ctx: ctx.ctx }, req),
    log: log ?? (() => {}),
    ...(logMaxBytes ? { logMaxBytes } : {}),
  }, runtime);
  engine.ensureLayout();
  return { engine, ...ctx };
}
function startAndSubmit(engine, sid) {
  engine.start("progress-state-probe", `验证进展验收 ${RUN}`, sid);
  const id = engine.listInstances().at(-1)?.id;
  engine.onSubmit(sid, "完成");
  return id;
}
/** 验证订阅在 `startActivation` 返回后同步接线；等一小段再派发，避免与接线竞态。 */
async function waitVerifierStarted(stub) {
  const ok = await waitFor(() => !!stub.release, 2000);
  await sleep(80);
  return ok;
}
function gitProject() {
  const dir = wsOf("git");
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
const statusOf = (dir, env) => execFileSync("git", ["status", "--porcelain"], { cwd: dir, env, encoding: "utf-8" }).trim();

console.log("R1 轮转：小阈值下真实事件持续写入当前日志，归档拼回完整轨迹");
{
  const ws = wsOf("rotate");
  const stub = makeEngine(ws, { logMaxBytes: 1024 });
  const sid = `rotate-${RUN}`;
  const id = startAndSubmit(stub.engine, sid);
  check("R1 验证已启动并拿到子会话标识", await waitVerifierStarted(stub), "委派未发生");
  const instLog = path.join(stub.engine.root, "instances", id, "execution.log");

  // 足量真实事件：每条一行，先派 7 条；若当前文件仍达到阈值，再派 1 条触发轮转。
  const emitted = Array.from({ length: 7 }, (_, i) => `tool-${i}`);
  for (const tool of emitted) stub.ctx.emit("session/event", session("child-state"), event("tool/call", { turn: 1, step: 1, name: tool }));
  if (fs.existsSync(instLog) && fs.statSync(instLog).size >= 1024) {
    emitted.push("tool-7");
    stub.ctx.emit("session/event", session("child-state"), event("tool/call", { turn: 1, step: 1, name: "tool-7" }));
  }

  check("R1 出现轮转文件 .log.1", fs.existsSync(`${instLog}.1`));
  check("R1 当前执行日志大小不超过注入上限 1024 B",
    fs.existsSync(instLog) && fs.statSync(instLog).size < 1024,
    `size=${fs.existsSync(instLog) ? fs.statSync(instLog).size : -1}`);

  const runtime = readProgressAcross(instLog);
  check("R1 轮转前后所有保留份的每一行都可 JSON.parse（无半行）", runtime.bad === null, runtime.bad ?? "");
  check("R1 verifier_progress 条数等于派发条数（轮转未丢行）", runtime.lines.length === emitted.length,
    JSON.stringify({ got: runtime.lines.length, want: emitted.length, files: runtime.files.map((f) => path.basename(f)) }));
  check("R1 verifier_progress 序列与派发顺序一致",
    JSON.stringify(runtime.lines.map((line) => line.tool)) === JSON.stringify(emitted),
    JSON.stringify(runtime.lines.map((line) => line.tool)));
  check("R1 每条都带步骤、检查序号与子会话标识",
    runtime.lines.every((line) => line.step === "work" && line.checkIndex === 0 && line.childId === "child-state" && line.kind === "tool_call"));
  check("R1 至少一条进展在轮转发生时被切进 .log.1",
    progressOf(parseJsonl(`${instLog}.1`)).length > 0,
    JSON.stringify(progressOf(parseJsonl(`${instLog}.1`)).map((line) => line.tool)));
  check("R1 轮转后的新事件继续写入当前日志文件",
    progressOf(parseJsonl(instLog)).at(-1)?.tool === emitted.at(-1),
    JSON.stringify(progressOf(parseJsonl(instLog)).map((line) => line.tool)));

  stub.release({ structured: { passed: true, reason: "rotation-ok" }, output: [], stopReason: "completed" });
  await waitFor(() => stub.engine.readState(id) === null);
  const archived = progressPathHasAll(path.join(stub.engine.root, "reports", `${id}-execution.log`));
  check("R1 归档日志存在且无坏行", archived.parsed.exists && archived.parsed.bad === null, archived.parsed.bad ?? "(缺文件)");
  check("R1 归档日志保留轮转前的全部 verifier_progress（不因轮转丢失轨迹）",
    archived.progress.length === emitted.length, JSON.stringify({ got: archived.progress.length, want: emitted.length }));
  check("R1 归档日志中的进展与派发顺序一致",
    JSON.stringify(archived.progress.map((line) => line.tool)) === JSON.stringify(emitted),
    JSON.stringify(archived.progress.map((line) => line.tool)));
  forget(ws);
}

console.log("R2 插件 config.stateDir：进展落外部实例日志，项目工作区零污染");
{
  const { dir: ws, env } = gitProject();
  const external = externalOf("config");
  const stub = makeEngine(ws, { runtime: { stateDir: external } });
  const sid = `config-${RUN}`;
  const id = startAndSubmit(stub.engine, sid);
  check("R2 验证已启动并拿到子会话标识", await waitVerifierStarted(stub), "委派未发生");
  const instLog = path.join(external, "instances", id, "execution.log");
  for (const kind of ["step/start", "tool/call", "step/end"]) {
    stub.ctx.emit("session/event", session("child-state"), event(kind, { turn: 1, step: 1, ...(kind === "tool/call" ? { name: "bash" } : {}) }));
  }
  const runtime = readProgressAcross(instLog);
  check("R2 verifier_progress 出现在外部状态目录的实例执行日志中", runtime.lines.length === 3,
    JSON.stringify({ log: instLog, got: runtime.lines.length }));
  check("R2 项目工作区没有 .dsh/（零污染）", !fs.existsSync(path.join(ws, ".dsh")));
  check("R2 项目工作区 git status --porcelain 为空", statusOf(ws, env) === "", statusOf(ws, env));

  stub.release({ structured: { passed: true, reason: "config-state-ok" }, output: [], stopReason: "completed" });
  await waitFor(() => stub.engine.readState(id) === null);
  const archived = progressPathHasAll(path.join(external, "reports", `${id}-execution.log`));
  check("R2 归档后外部 reports/<id>-execution.log 保留验证轨迹", archived.progress.length === 3,
    JSON.stringify(archived.progress.map((line) => line.kind)));
  check("R2 归档后项目工作区仍保持零污染", !fs.existsSync(path.join(ws, ".dsh")) && statusOf(ws, env) === "");
  forget(ws);
  forget(external);
}

console.log("R3 环境变量 RALPH_FLOW_STATE_DIR：进展落外部状态目录，不回流工作区");
{
  const { dir: ws, env } = gitProject();
  const external = externalOf("env");
  process.env.RALPH_FLOW_STATE_DIR = external;
  const stub = makeEngine(ws);
  delete process.env.RALPH_FLOW_STATE_DIR;
  const sid = `env-${RUN}`;
  const id = startAndSubmit(stub.engine, sid);
  check("R3 验证已启动并拿到子会话标识", await waitVerifierStarted(stub), "委派未发生");
  const instLog = path.join(external, "instances", id, "execution.log");
  for (const kind of ["step/start", "tool/result", "step/end"]) {
    stub.ctx.emit("session/event", session("child-state"), event(kind, { turn: 1, step: 1, ...(kind === "tool/result" ? { message: { isError: false } } : {}) }));
  }
  const runtime = readProgressAcross(instLog);
  check("R3 环境变量启用外部状态目录后进展仍落外部实例日志", runtime.lines.length === 3,
    JSON.stringify({ log: instLog, got: runtime.lines.length }));
  check("R3 进展不回流工作区（项目下没有 .dsh/）", !fs.existsSync(path.join(ws, ".dsh")));
  check("R3 项目工作区 git status --porcelain 为空", statusOf(ws, env) === "", statusOf(ws, env));

  stub.release({ structured: { passed: true, reason: "env-state-ok" }, output: [], stopReason: "completed" });
  await waitFor(() => stub.engine.readState(id) === null);
  const archived = progressPathHasAll(path.join(external, "reports", `${id}-execution.log`));
  check("R3 归档后外部归档执行日志保留验证轨迹", archived.progress.length === 3,
    JSON.stringify(archived.progress.map((line) => line.kind)));
  forget(ws);
  forget(external);
}

console.log("R4 外部状态目录中的执行日志不可写：判定与推进语义不变");
{
  const { dir: ws } = gitProject();
  const external = externalOf("readonly");
  const warns = [];
  const stub = makeEngine(ws, {
    runtime: { stateDir: external },
    log: (level, event, data) => { if (level === "warn") warns.push({ event, data }); },
  });
  const sid = `readonly-${RUN}`;
  const id = startAndSubmit(stub.engine, sid);
  check("R4 验证已启动并拿到子会话标识", await waitVerifierStarted(stub), "委派未发生");
  // 把外部实例执行日志换成同名目录：appendFileSync 稳定抛 EISDIR（不依赖运行用户权限）。
  const instLog = path.join(external, "instances", id, "execution.log");
  fs.rmSync(instLog, { force: true });
  fs.mkdirSync(instLog, { recursive: true });
  stub.ctx.emit("session/event", session("child-state"), event("step/start", { turn: 1, step: 1 }));
  check("R4 日志不可写只经既有 execution_log_write_failed 告警",
    warns.some((w) => w.event === "execution_log_write_failed" && w.data?.event === "verifier_progress"),
    JSON.stringify(warns));
  stub.release({ structured: { passed: true, reason: "readonly-log-ok" }, output: [], stopReason: "completed" });
  check("R4 验证仍返回正确判定并正常推进到完成", await waitFor(() => stub.engine.readState(id) === null), "实例未完成");
  const report = path.join(external, "reports", `${id}.md`);
  const text = fs.existsSync(report) ? fs.readFileSync(report, "utf-8") : "";
  check("R4 人类报告正常生成且判定为通过", text.includes("- 状态：**完成**") && text.includes("[passed] work"), text.slice(0, 200));
  forget(ws);
  forget(external);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
