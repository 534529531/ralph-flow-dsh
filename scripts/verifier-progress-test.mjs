/**
 * `verifier_progress` 验收测试（#19）。
 *
 * 站在公开接缝上取证：真实 Cordis `Context` + 引擎工厂 + stub `subagents` provider，
 * 驱动「交卷 → 独立验证」闭环，只断言真实执行日志文件里的 JSONL 行与最终报告，
 * 不调用 `verify.ts` 的私有辅助函数。
 *
 * 覆盖：
 *   P1 单 check Flow 验证期间，仅白名单事件落成 `verifier_progress`，字段齐全、kind 映射正确；
 *   P2 属主 / 其他子代理 / 未知会话与白名单外事件全部被过滤；
 *   P3 静默期不产生定时器式假活；
 *   P4 记录不泄漏工具入参、工具输出、思考正文或提示词；
 *   P5 正常完成后归档日志保留按时间序的轨迹，人类报告只保留既有指路行；
 *   P6 正常完成 / 委派抛错 / AbortSignal 中止后监听均注销；
 *   P7 缺 childId、缺事件订阅能力、日志写入抛错时验证仍返回正确判定；
 *      三条降级路径都在验证进行中真实派发四类白名单事件，负向断言不是空真，
 *      「日志抛错」用例还断言新增监听器确实尝试写过 `verifier_progress`；
 *   P8 引擎链路下执行日志不可写：只经既有 `execution_log_write_failed` 告警，
 *      验证仍返回正确判定并正常推进完成。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 运行态固定落测试工作区：宿主环境若设置了外部状态目录/无头开关，会让本用例断言的
// `instances/<id>/execution.log` 落点漂移。与其它工作区型用例同一纪律。
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;
// HOME 隔离：全局工作流目录在 ~/.dsh 下；必须在创建引擎前设置。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-home-"));
fs.mkdirSync(path.join(process.env.HOME, ".dsh"), { recursive: true });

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
const sleep = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await sleep(15); }
  return (await pred()) === true;
};
const RUN = Math.random().toString(36).slice(2, 8);
const RF = ".dsh/ralph-flow";
const wsOf = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `rf-progress-${tag}-`));
const forget = (ws) => { try { fs.rmSync(ws, { recursive: true, force: true }); } catch {} };
const logPathOf = (ws, id) => path.join(ws, RF, "instances", id, "execution.log");
const reportOf = (ws, id) => path.join(ws, RF, "reports", `${id}.md`);
const archivedLogOf = (ws, id) => path.join(ws, RF, "reports", `${id}-execution.log`);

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
const progressOf = (j) => j.lines.filter((line) => line.event === "verifier_progress");

function writeWorkflow(ws, name, yaml) {
  const dir = path.join(ws, RF, "workflows");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), yaml, "utf-8");
}
const SINGLE_CHECK_YAML = `description: verifier_progress 单 check 验收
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
function mkEngine(ws, verify) {
  const engine = createEngine(ws, {
    deliverDirective: () => true,
    deliverNotice: () => true,
    verify,
    log: () => {},
  });
  engine.ensureLayout();
  return engine;
}
function start(engine, sid) {
  engine.start("progress-probe", `验证进展验收 ${RUN}`, sid);
  return engine.listInstances().at(-1)?.id;
}
const caps = { outputSchema: true, agentPreset: true };

/**
 * 把验证委派停在「已拿到子会话标识、等待判定」的窗口里，便于在**验证进行中**派发真实事件。
 * `childId: null` 模拟 stub provider 不回子会话标识（注意用 null 而不是 undefined：
 * 参数默认值会把显式 undefined 又填回 "child-1"，负向用例就会假绿）；
 * `withOn: false` 摘掉 `on`，模拟上下文没有事件订阅能力（`emit` 仍在，负向断言才能
 * 证明「没挂监听」而不是「没派事件」）。
 */
function pendingContext({ childId = "child-1", withOn = true } = {}) {
  let release;
  const ctx = new Context();
  ctx.provide("subagents", {
    getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
    startActivation: async () => ({
      ...(childId === null ? {} : { childId }),
      result: new Promise((resolve) => { release = resolve; }),
    }),
  });
  ctx.provide("tools", { schemas: () => [] });
  ctx.provide("agents", { get: () => undefined });
  if (!withOn) Object.defineProperty(ctx, "on", { value: undefined, configurable: true });
  return { ctx, release: (value) => release(value) };
}
const session = (id) => ({ id });
const ev = (type, data) => ({ type, data, seq: 1, time: Date.now() });
const reqOf = (signal, logEvent) => ({
  instId: "t",
  step: { id: "work", check: "核对真实产出", do: "做事", on_pass: "done" },
  workflow: { name: "progress-probe", steps: [], manual_step: [] },
  userTask: "验证进展验收",
  checkIndex: 0,
  artifactsRelDir: ".dsh/ralph-flow/artifacts/t",
  signal,
  ...(logEvent ? { logEvent } : {}),
});
/** 每条日志记录独立一行，便于直接数 `verifier_progress`。 */
const fileLogger = (file) => (level, event, extra) => {
  fs.appendFileSync(file, `${JSON.stringify({ level, event, ...extra })}\n`, "utf-8");
};
function seededContext() {
  let release;
  let childId = "child-live";
  const ctx = new Context();
  ctx.provide("subagents", {
    getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
    startActivation: async () => ({
      childId,
      result: new Promise((resolve) => { release = resolve; }),
    }),
  });
  ctx.provide("tools", { schemas: () => [] });
  ctx.provide("agents", { get: () => undefined });
  return { ctx, release: (value) => release(value), setChildId: (value) => { childId = value; } };
}

console.log("P1–P5 单 check Flow：真实事件总线 → 执行日志 → 归档报告");
{
  const ws = wsOf("flow");
  writeWorkflow(ws, "progress-probe", SINGLE_CHECK_YAML);
  const stub = seededContext();
  const engine = mkEngine(ws, (req) => runVerifier({ ctx: stub.ctx }, req));
  const sid = `owner-${RUN}`;
  const id = start(engine, sid);
  engine.onSubmit(sid, "完成");

  check("验证已启动并拿到子会话标识", await waitFor(() => !!stub.release), "委派未发生");
  const rt0 = parseJsonl(logPathOf(ws, id));
  check("首个真实事件之前没有 verifier_progress 行", rt0.exists && progressOf(rt0).length === 0, JSON.stringify(rt0.lines.map((l) => l.event)));

  // 白名单之外：属主、其他子代理、未知会话 + 高频无关事件都不得落盘。
  const noise = [
    [session(sid), ev("step/start", { turn: 1, step: 1 })],
    [session("other-child"), ev("tool/call", { turn: 1, step: 1, name: "bash", arguments: "OTHER" })],
    [session("unknown"), ev("step/end", { turn: 1, step: 1 })],
    [session("child-live"), ev("assistant/attempt", { turn: 1, step: 1, stream: [{ type: "text", text: "THINKING-NOISE" }] })],
    [session("child-live"), ev("assistant/message", { turn: 1, step: 1, message: { content: "MESSAGE-NOISE" } })],
    [session("child-live"), ev("user/message", { content: "USER-NOISE" })],
  ];
  for (const [s, e] of noise) stub.ctx.emit("session/event", s, e);
  await sleep(180); // 静默期：验证子会话没有真实事件，绝不能出现定时器式假活。
  const rtNoise = parseJsonl(logPathOf(ws, id));
  check("属主 / 其他子代理 / 未知会话与白名单外高频事件不产生任何记录", progressOf(rtNoise).length === 0,
    JSON.stringify(progressOf(rtNoise)));
  check("验证子会话静默 180ms：没有定时器式心跳", progressOf(rtNoise).length === 0,
    JSON.stringify(progressOf(rtNoise)));

  const ARG_PAYLOAD_SENTINEL = "ARG-PAYLOAD-DO-NOT-LOG";
  const OUTPUT_PAYLOAD_SENTINEL = "OUTPUT-PAYLOAD-DO-NOT-LOG";
  const THINKING_PAYLOAD_SENTINEL = "THINKING-PAYLOAD-DO-NOT-LOG";
  const live = session("child-live");
  const emitted = [
    ev("step/start", { turn: 2, step: 7 }),
    ev("tool/call", { turn: 2, step: 7, callId: "c1", name: "bash", arguments: ARG_PAYLOAD_SENTINEL }),
    ev("tool/result", { turn: 2, step: 7, message: { role: "tool", toolCallId: "c1", isError: false, content: [{ type: "text", text: OUTPUT_PAYLOAD_SENTINEL }] } }),
    ev("tool/call", { turn: 2, step: 7, callId: "c2", name: "read", arguments: ARG_PAYLOAD_SENTINEL }),
    ev("tool/result", { turn: 2, step: 7, message: { role: "tool", toolCallId: "c2", isError: true, content: [{ type: "text", text: THINKING_PAYLOAD_SENTINEL }] } }),
    ev("step/end", { turn: 2, step: 7 }),
  ];
  for (const e of emitted) stub.ctx.emit("session/event", live, e);

  const rt = parseJsonl(logPathOf(ws, id));
  const ps = progressOf(rt);
  check("运行期执行日志出现合法 JSONL（无坏行）", rt.exists && rt.bad === null, rt.bad ?? "(缺文件)");
  check("四条白名单事件按序落成 6 条 verifier_progress（两次工具调用与结果各一条）", ps.length === 6,
    JSON.stringify(ps.map((line) => line.kind)));
  check("kind 映射正确", JSON.stringify(ps.map((line) => line.kind)) ===
    JSON.stringify(["step_start", "tool_call", "tool_result", "tool_call", "tool_result", "step_end"]),
    JSON.stringify(ps.map((line) => line.kind)));
  check("统一 event=verifier_progress / level=info", ps.every((line) => line.event === "verifier_progress" && line.level === "info"));
  check("每条都带步骤、检查序号、子会话标识", ps.every((line) => line.step === "work" && line.checkIndex === 0 && line.childId === "child-live"),
    JSON.stringify(ps[0]));
  check("四条白名单事件都带 turn 与 stepNumber", ps.every((line) => line.turn === 2 && line.stepNumber === 7),
    JSON.stringify(ps));
  check("tool 仅出现在 tool_call", ps[1]?.tool === "bash" && ps[3]?.tool === "read" &&
    !("tool" in (ps[0] ?? {})) && !("tool" in (ps[2] ?? {})) && !("tool" in (ps[4] ?? {})) && !("tool" in (ps[5] ?? {})));
  check("isError 仅出现在 tool_result 且为布尔", ps[2]?.isError === false && ps[4]?.isError === true &&
    !("isError" in (ps[0] ?? {})) && !("isError" in (ps[1] ?? {})) && !("isError" in (ps[3] ?? {})) && !("isError" in (ps[5] ?? {})));
  const progressText = JSON.stringify(ps);
  check("记录不含工具入参、工具输出正文、思考正文或提示词", !progressText.includes(ARG_PAYLOAD_SENTINEL) &&
    !progressText.includes(OUTPUT_PAYLOAD_SENTINEL) && !progressText.includes(THINKING_PAYLOAD_SENTINEL) &&
    ps.every((line) => !("arguments" in line) && !("output" in line) && !("prompt" in line) && !("content" in line)));

  stub.release({ structured: { passed: true, reason: "progress-ok" }, output: [], stopReason: "completed" });
  await waitFor(() => engine.readState(id) === null, 3000);
  const arch = parseJsonl(archivedLogOf(ws, id));
  const archPs = progressOf(arch);
  const report = fs.existsSync(reportOf(ws, id)) ? fs.readFileSync(reportOf(ws, id), "utf-8") : "";
  check("正常完成并归档：报告状态为完成", report.includes("- 状态：**完成**"), report.slice(0, 200));
  check("归档日志含本次验证按时间序排列的完整轨迹", arch.exists && arch.bad === null &&
    JSON.stringify(archPs.map((line) => line.kind)) === JSON.stringify(ps.map((line) => line.kind)),
    JSON.stringify(archPs.map((line) => line.kind)));
  check("人类可读报告仍只保留既有的执行日志指路行",
    (report.match(/^- 执行日志：/gm) ?? []).length === 1 &&
    report.includes(`reports/${id}-execution.log`) && !report.includes("verifier_progress"));
  forget(ws);
}

console.log("P6 正常完成 / 委派抛错 / AbortSignal 中止后监听注销");
{
  async function lifecycle(label, settle) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `rf-progress-${label}-`)), "execution.log");
    let child = null;
    let release = null;
    const controller = new AbortController();
    const ctx = new Context();
    ctx.provide("subagents", {
      getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
      startActivation: async (spec) => {
        child = `${label}-child`;
        const result = new Promise((resolve, reject) => { release = { resolve, reject }; });
        spec.signal?.addEventListener("abort", () => release?.resolve({ output: [], stopReason: "aborted" }), { once: true });
        return { childId: child, result };
      },
    });
    ctx.provide("tools", { schemas: () => [] });
    ctx.provide("agents", { get: () => undefined });
    const running = runVerifier({ ctx }, reqOf(controller.signal, fileLogger(file)));
    await waitFor(() => !!release, 1000);
    ctx.emit("session/event", session(child), ev("step/start", { turn: 1, step: 1 }));
    const before = progressOf(parseJsonl(file)).length;
    await settle({ release, controller, running });
    const after = progressOf(parseJsonl(file)).length;
    ctx.emit("session/event", session(child), ev("step/end", { turn: 1, step: 1 }));
    const later = progressOf(parseJsonl(file)).length;
    return { before, after, later, file };
  }

  const normal = await lifecycle("normal", async ({ release, running }) => {
    release.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" });
    const verdict = await running;
    return verdict;
  });
  check("正常完成后已注销：再派发同子会话事件不新增日志", normal.before === 1 && normal.after === 1 && normal.later === 1,
    JSON.stringify(normal));

  const failed = await lifecycle("error", async ({ release, running }) => {
    release.reject(new Error("delegation exploded"));
    const verdict = await running;
    check("委派抛错时判定为 infra（不改变既有失败语义）", verdict.status === "infra", JSON.stringify(verdict));
    return verdict;
  });
  check("委派抛错后已注销：再派发同子会话事件不新增日志", failed.before === 1 && failed.after === 1 && failed.later === 1,
    JSON.stringify(failed));

  const aborted = await lifecycle("abort", async ({ controller, running }) => {
    controller.abort();
    const verdict = await running;
    check("AbortSignal 中止时判定为 infra（不改变既有中止语义）", verdict.status === "infra", JSON.stringify(verdict));
    return verdict;
  });
  check("AbortSignal 中止后已注销：再派发同子会话事件不新增日志", aborted.before === 1 && aborted.after === 1 && aborted.later === 1,
    JSON.stringify(aborted));
}

console.log("P7 缺 childId / 缺事件订阅能力 / 日志抛错时静默降级（验证进行中派发四类事件）");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-progress-degrade-"));
  const file = path.join(dir, "execution.log");
  // 四类白名单事件：只要监听器被错误挂上且按子会话匹配不严，这些事件就会落成 verifier_progress。
  const whitelist = () => [
    ev("step/start", { turn: 1, step: 1 }),
    ev("tool/call", { turn: 1, step: 1, name: "bash", arguments: "DEGRADE-ARG" }),
    ev("tool/result", { turn: 1, step: 1, message: { isError: false, content: "DEGRADE-OUT" } }),
    ev("step/end", { turn: 1, step: 1 }),
  ];
  const emitAll = (ctx, id) => { for (const e of whitelist()) ctx.emit("session/event", session(id), e); };

  // 缺 childId：启动回执没有子会话标识 → 不订阅；进行中派发四类事件也不得落盘。
  {
    const handle = pendingContext({ childId: null });
    const running = runVerifier({ ctx: handle.ctx }, reqOf(new AbortController().signal, fileLogger(file)));
    check("缺 childId 用例：验证确已启动并停在等待判定窗口", await waitFor(() => !!handle.release, 1000), "委派未发生");
    await sleep(30); // 让「拿到回执 → 决定订阅」这段同步接线先跑完，再派事件。
    emitAll(handle.ctx, "child-1");
    check("stub provider 不返回子会话标识：进行中派发四类白名单事件也不新增 verifier_progress",
      progressOf(parseJsonl(file)).length === 0, JSON.stringify(progressOf(parseJsonl(file))));
    handle.release({ structured: { passed: true, reason: "progress-ok" }, output: [], stopReason: "completed" });
    const v1 = await running;
    check("stub provider 不返回子会话标识：验证仍返回正确判定", v1.status === "passed" && v1.reason === "progress-ok", JSON.stringify(v1));
    check("stub provider 不返回子会话标识：结束后仍无 verifier_progress", progressOf(parseJsonl(file)).length === 0);
  }

  // 无事件订阅能力：真实 Context 上摘掉 `on`；往同一条总线派发四类事件也不得落盘。
  {
    const handle = pendingContext({ withOn: false });
    check("上下文确实没有事件订阅能力（on 不存在）", typeof handle.ctx.on === "undefined");
    const running = runVerifier({ ctx: handle.ctx }, reqOf(new AbortController().signal, fileLogger(file)));
    check("无订阅能力用例：验证确已启动并停在等待判定窗口", await waitFor(() => !!handle.release, 1000), "委派未发生");
    await sleep(30);
    emitAll(handle.ctx, "child-live");
    check("上下文没有事件订阅能力：进行中派发四类白名单事件也不新增 verifier_progress",
      progressOf(parseJsonl(file)).length === 0, JSON.stringify(progressOf(parseJsonl(file))));
    handle.release({ structured: { passed: true, reason: "progress-ok" }, output: [], stopReason: "completed" });
    const v2 = await running;
    check("上下文没有事件订阅能力：验证仍返回正确判定", v2.status === "passed" && v2.reason === "progress-ok", JSON.stringify(v2));
    check("上下文没有事件订阅能力：结束后仍无 verifier_progress", progressOf(parseJsonl(file)).length === 0);
  }

  // 执行日志不可写（公开接缝）：监听器必须真的尝试写 verifier_progress、吞掉异常、判定不变。
  {
    const handle = pendingContext();
    const attempts = [];
    const throwing = (level, event, extra) => {
      attempts.push({ level, event, extra });
      throw new Error("execution.log is read-only");
    };
    const running = runVerifier({ ctx: handle.ctx }, reqOf(new AbortController().signal, throwing));
    check("日志抛错用例：验证确已启动并停在等待判定窗口", await waitFor(() => !!handle.release, 1000), "委派未发生");
    await sleep(30);
    emitAll(handle.ctx, "child-1");
    const progressAttempts = attempts.filter((a) => a.event === "verifier_progress");
    check("日志抛错时新增监听器确实尝试写 verifier_progress（四类事件各一次）",
      progressAttempts.length === 4 &&
      progressAttempts.every((a) => a.level === "info") &&
      progressAttempts[0]?.extra?.kind === "step_start" && progressAttempts[0]?.extra?.childId === "child-1" &&
      JSON.stringify(progressAttempts.map((a) => a.extra?.kind)) ===
        JSON.stringify(["step_start", "tool_call", "tool_result", "step_end"]),
      JSON.stringify(progressAttempts.map((a) => a.extra)));
    check("日志抛错时 verifier_progress 记录只带精简元数据（无入参 / 输出 / 提示词正文）",
      progressAttempts.every((a) => {
        const extra = a.extra ?? {};
        return !("arguments" in extra) && !("output" in extra) && !("prompt" in extra) && !("content" in extra);
      }), JSON.stringify(progressAttempts.map((a) => a.extra)));
    handle.release({ structured: { passed: true, reason: "progress-ok" }, output: [], stopReason: "completed" });
    const v3 = await running;
    check("单条日志写入抛错被吞掉：验证仍返回正确判定", v3.status === "passed" && v3.reason === "progress-ok", JSON.stringify(v3));
    check("日志抛错没有额外失败路径（验证返回 passed，没有转 infra）", v3.status === "passed", JSON.stringify(v3));
  }

  // 没有 logEvent 端口：监听器照常过滤，零写入副作用、零失败路径，判定不变。
  {
    const handle = pendingContext();
    const running = runVerifier({ ctx: handle.ctx }, reqOf(new AbortController().signal));
    check("无 logEvent 端口用例：验证确已启动并停在等待判定窗口", await waitFor(() => !!handle.release, 1000), "委派未发生");
    await sleep(30);
    emitAll(handle.ctx, "child-1");
    handle.release({ structured: { passed: true, reason: "progress-ok" }, output: [], stopReason: "completed" });
    const v4 = await running;
    check("没有 logEvent 端口：验证仍返回正确判定", v4.status === "passed" && v4.reason === "progress-ok", JSON.stringify(v4));
  }
  forget(dir);
}

console.log("P8 引擎链路下执行日志不可写：只经既有 execution_log_write_failed 告警，验证照常推进");
{
  const ws = wsOf("readonly");
  writeWorkflow(ws, "progress-probe", SINGLE_CHECK_YAML);
  const stub = seededContext();
  const warns = [];
  const engine = createEngine(ws, {
    deliverDirective: () => true,
    deliverNotice: () => true,
    verify: (req) => runVerifier({ ctx: stub.ctx }, req),
    log: (level, event, data) => { if (level === "warn") warns.push({ event, data }); },
  });
  engine.ensureLayout();
  const sid = `owner-ro-${RUN}`;
  const id = start(engine, sid);
  engine.onSubmit(sid, "完成");
  check("P8 验证已启动并拿到子会话标识", await waitFor(() => !!stub.release, 2000), "委派未发生");
  await sleep(50); // 让「拿到回执 → 决定订阅」这段同步接线先跑完，再破坏日志文件。
  // 让 appendFileSync 稳定抛错：把执行日志文件换成同名目录（不依赖运行用户的读写权限）。
  const logFile = logPathOf(ws, id);
  fs.rmSync(logFile, { force: true });
  fs.mkdirSync(logFile, { recursive: true });
  stub.ctx.emit("session/event", session("child-live"), ev("step/start", { turn: 1, step: 1 }));
  check("执行日志不可写：既有告警通道记录 execution_log_write_failed（event=verifier_progress）",
    warns.some((w) => w.event === "execution_log_write_failed" && w.data?.event === "verifier_progress"),
    JSON.stringify(warns));
  check("执行日志不可写：verifier_progress 的失败告警只带实例与事件名，不改变判定",
    warns.filter((w) => w.data?.event === "verifier_progress").length === 1, JSON.stringify(warns));
  stub.release({ structured: { passed: true, reason: "progress-ok" }, output: [], stopReason: "completed" });
  check("执行日志不可写：验证仍返回正确判定并正常推进到完成",
    await waitFor(() => engine.readState(id) === null, 3000), "实例未完成");
  const report = fs.existsSync(reportOf(ws, id)) ? fs.readFileSync(reportOf(ws, id), "utf-8") : "";
  check("执行日志不可写：人类报告仍正常生成并标记完成", report.includes("- 状态：**完成**"), report.slice(0, 160));
  forget(ws);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
