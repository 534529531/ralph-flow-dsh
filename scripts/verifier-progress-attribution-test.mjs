/**
 * `verifier_progress` 归属验收测试（#21）。
 *
 * 站在公开接缝 `runVerifier(deps, req)` 与引擎工厂上取证：只断言真实执行日志
 * JSONL 里的 `verifier_progress` 行、归档日志与判定结果，不调用 `verify.ts` 的
 * 私有辅助函数。
 *
 * 覆盖：
 *   P1 Graph 节点 CHECK 的进展记录从 `VerifyRequest.graph` 带出节点与 attempt 标识；
 *      Flow 步骤记录不带这两个键（两类工作流轨迹可区分）；
 *   P2 两票并发投票：交错派发的子会话事件各带自己的检查序号与子会话标识，
 *      无串台、无丢行，日志顺序与派发顺序一致；
 *   P3 投票验证与另一实例验证同进程并发：各实例执行日志只含本实例验证子会话；
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 运行态固定落测试工作区：宿主环境若设置了外部状态目录/无头开关，会让本用例断言的
// `instances/<id>/execution.log` 落点漂移。与其它工作区型用例同一纪律。
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-attr-home-"));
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
const wsOf = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `rf-attr-${tag}-`));
const forget = (ws) => { try { fs.rmSync(ws, { recursive: true, force: true }); } catch {} };
const logPathOf = (ws, id) => path.join(ws, RF, "instances", id, "execution.log");
const archivedLogOf = (ws, id) => path.join(ws, RF, "reports", `${id}-execution.log`);
const reportOf = (ws, id) => path.join(ws, RF, "reports", `${id}.md`);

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
const fileLogger = (file) => (level, event, extra) => {
  fs.appendFileSync(file, `${JSON.stringify({ level, event, ...extra })}\n`, "utf-8");
};
const caps = { outputSchema: true, agentPreset: true };

/** 把一次验证停在「已拿到子会话标识、等待判定」的窗口里，便于派发验证进行中的真实事件。 */
function pendingContext(childId) {
  let release;
  const ctx = new Context();
  ctx.provide("subagents", {
    getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
    startActivation: async () => ({ childId, result: new Promise((resolve) => { release = resolve; }) }),
  });
  ctx.provide("tools", { schemas: () => [] });
  ctx.provide("agents", { get: () => undefined });
  return { ctx, release: (value) => release(value) };
}
const session = (id) => ({ id });
const ev = (type, data) => ({ type, data, seq: 1, time: Date.now() });
const flowReq = (signal, logEvent) => ({
  instId: "t-flow",
  step: { id: "work", check: "核对真实产出", do: "做事", on_pass: "done" },
  workflow: { name: "attribution-probe", steps: [], manual_step: [] },
  userTask: "验证归属验收",
  checkIndex: 0,
  artifactsRelDir: ".dsh/ralph-flow/artifacts/t-flow",
  signal,
  ...(logEvent ? { logEvent } : {}),
});
const graphReq = (signal, logEvent, { nodeId = "node-a", attemptId = "attempt-7", checkIndex = 0, childIdLabel = "" } = {}) => ({
  instId: "t-graph",
  step: { id: nodeId, do: "执行节点", check: "核对节点产物", on_pass: "done" },
  workflow: { name: "graph-attribution-probe", steps: [], manual_step: [] },
  userTask: `验证归属验收${childIdLabel}`,
  checkIndex,
  artifactsRelDir: `.dsh/ralph-flow/artifacts/t-graph/nodes/${nodeId}/${attemptId}`,
  signal,
  ...(logEvent ? { logEvent } : {}),
  graph: {
    nodeId,
    attemptId,
    doInstruction: "执行节点",
    artifact: { path: "artifacts/node-a.md", sha256: "0".repeat(64), size: 12 },
    inputs: [],
    criteriaText: "1. 产物真实存在",
    criteria: ["产物真实存在"],
    checkMode: "custom",
    checkVersion: "sha256:" + "0".repeat(64),
  },
});

console.log("P1 Graph 进展带节点与 attempt 标识；Flow 记录不带（两类轨迹可区分）");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-attr-p1-"));
  const graphFile = path.join(dir, "graph.log");
  const graph = pendingContext("child-graph");
  const graphRunning = runVerifier({ ctx: graph.ctx }, graphReq(new AbortController().signal, fileLogger(graphFile)));
  check("Graph 用例：验证确已启动并停在等待判定窗口", await waitFor(() => !!graph.release), "委派未发生");
  await sleep(30); // 让「拿到回执 → 订阅事件」这段同步接线先跑完，再派发事件。
  graph.ctx.emit("session/event", session("child-graph"), ev("step/start", { turn: 1, step: 1 }));
  const graphPs = progressOf(parseJsonl(graphFile));
  check("Graph 记录带 node 标识", graphPs[0]?.node === "node-a", JSON.stringify(graphPs[0]));
  check("Graph 记录带 attempt 标识", graphPs[0]?.attempt === "attempt-7", JSON.stringify(graphPs[0]));
  check("Graph 记录仍带步骤/节点、检查序号与子会话标识",
    graphPs[0]?.step === "node-a" && graphPs[0]?.checkIndex === 0 && graphPs[0]?.childId === "child-graph",
    JSON.stringify(graphPs[0]));
  graph.release({
    structured: { passed: true, reason: "graph-ok", evidence: [{ criterion: "产物真实存在", passed: true, evidence: "已读产物" }] },
    output: [], stopReason: "completed",
  });
  const graphVerdict = await graphRunning;
  check("Graph 判定不受进展记录影响", graphVerdict.status === "passed" && graphVerdict.reason === "graph-ok", JSON.stringify(graphVerdict));

  const flowFile = path.join(dir, "flow.log");
  const flow = pendingContext("child-flow");
  const flowRunning = runVerifier({ ctx: flow.ctx }, flowReq(new AbortController().signal, fileLogger(flowFile)));
  check("Flow 用例：验证确已启动并停在等待判定窗口", await waitFor(() => !!flow.release), "委派未发生");
  await sleep(30);
  flow.ctx.emit("session/event", session("child-flow"), ev("tool/call", { turn: 1, step: 1, name: "read" }));
  const flowPs = progressOf(parseJsonl(flowFile));
  check("Flow 记录不带 node / attempt 键", flowPs[0] && !("node" in flowPs[0]) && !("attempt" in flowPs[0]),
    JSON.stringify(flowPs[0]));
  check("Flow 记录仍带步骤、检查序号与子会话标识",
    flowPs[0]?.step === "work" && flowPs[0]?.checkIndex === 0 && flowPs[0]?.childId === "child-flow",
    JSON.stringify(flowPs[0]));
  flow.release({ structured: { passed: true, reason: "flow-ok" }, output: [], stopReason: "completed" });
  const flowVerdict = await flowRunning;
  check("Flow 判定不受进展记录影响", flowVerdict.status === "passed" && flowVerdict.reason === "flow-ok", JSON.stringify(flowVerdict));
  forget(dir);
}

console.log("P2 两票并发投票：交错事件各归其票，无串台、无丢行，时间序与派发序一致");
{
  const VOTING_YAML = `description: 多验证者投票归属验收
steps:
  - id: work
    input: 验收输入
    output: 验收产出
    desc: 两票并发工作步
    do: 做事
    check_voting:
      - check: 核对第一条检查依据
      - check: 核对第二条检查依据
    on_pass: done
    on_fail: work
    max_fail_count: 1
`;
  const ws = wsOf("voting");
  const wfDir = path.join(ws, RF, "workflows");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(path.join(wfDir, "attribution-probe.yaml"), VOTING_YAML, "utf-8");

  const activations = [];
  const ctx = new Context();
  ctx.provide("subagents", {
    getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
    startActivation: async (spec) => {
      const label = String(spec?.label ?? "");
      const m = /\[(\d+)\/(\d+)\]/.exec(label);
      const vote = m ? Number(m[1]) - 1 : activations.length;
      const childId = `child-v${vote}`;
      let resolve;
      const result = new Promise((r) => { resolve = r; });
      activations.push({ childId, vote, label, resolve });
      return { childId, result };
    },
  });
  ctx.provide("tools", { schemas: () => [] });
  ctx.provide("agents", { get: () => undefined });
  const engine = createEngine(ws, {
    deliverDirective: () => true,
    deliverNotice: () => true,
    verify: (req) => runVerifier({ ctx }, req),
    log: () => {},
  });
  engine.ensureLayout();
  const sid = `owner-vote-${RUN}`;
  engine.start("attribution-probe", `投票归属验收 ${RUN}`, sid);
  const id = engine.listInstances().at(-1)?.id;
  engine.onSubmit(sid, "完成");
  check("两票都被发起（并行取证）", await waitFor(() => activations.length === 2, 3000), JSON.stringify(activations.map((a) => a.childId)));
  check("每票拿到独立子会话标识", new Set(activations.map((a) => a.childId)).size === 2, JSON.stringify(activations.map((a) => a.childId)));
  await sleep(50); // 让两笔委派的订阅接线都完成，再交错派发。

  // 严格交错：每一票的 4 个推进边界都与另一票的事件交替到达。
  const dispatch = [
    [0, ev("step/start", { turn: 1, step: 1 })],
    [1, ev("step/start", { turn: 1, step: 1 })],
    [0, ev("tool/call", { turn: 1, step: 1, callId: "c0", name: "read", arguments: "ARG-SECRET" })],
    [1, ev("tool/call", { turn: 1, step: 1, callId: "c1", name: "grep", arguments: "ARG-SECRET" })],
    [0, ev("tool/result", { turn: 1, step: 1, message: { isError: false, content: "OUTPUT-SECRET" } })],
    [1, ev("tool/result", { turn: 1, step: 1, message: { isError: true, content: "OUTPUT-SECRET" } })],
    [0, ev("step/end", { turn: 1, step: 1 })],
    [1, ev("step/end", { turn: 1, step: 1 })],
  ];
  for (const [vote, event] of dispatch) ctx.emit("session/event", session(`child-v${vote}`), event);

  const live = parseJsonl(logPathOf(ws, id));
  const ps = progressOf(live);
  check("交错派发的 8 个白名单事件全部落盘（无丢行）", ps.length === 8, JSON.stringify(ps.map((line) => line.kind)));
  check("两票轨迹按步骤标识 + 检查序号可区分",
    ps.every((line) => line.step === "work" && (line.checkIndex === 0 || line.checkIndex === 1)),
    JSON.stringify(ps.map((line) => ({ i: line.checkIndex, c: line.childId }))));
  check("每票只带自己的检查序号与子会话标识（无串台）",
    ps.every((line) => line.childId === `child-v${line.checkIndex}`),
    JSON.stringify(ps.map((line) => ({ i: line.checkIndex, c: line.childId }))));
  check("记录顺序与事件派发顺序一致",
    JSON.stringify(ps.map((line) => `${line.checkIndex}:${line.kind}`)) ===
      JSON.stringify(dispatch.map(([vote, event]) => `${vote}:${({
        "step/start": "step_start", "tool/call": "tool_call", "tool/result": "tool_result", "step/end": "step_end",
      })[event.type]}`)),
    JSON.stringify(ps.map((line) => `${line.checkIndex}:${line.kind}`)));
  const ts = ps.map((line) => Date.parse(line.ts));
  check("记录时间序与派发顺序一致（时间单调不减）", ts.every((value, i) => i === 0 || value >= ts[i - 1]), JSON.stringify(ts));
  check("进展记录不泄漏工具入参或输出正文", !JSON.stringify(ps).includes("ARG-SECRET") && !JSON.stringify(ps).includes("OUTPUT-SECRET"));
  const stateRaw = fs.readFileSync(path.join(ws, RF, "instances", id, "state.json"), "utf-8");
  check("进展标识只出现在日志载荷，不进 state.json",
    !stateRaw.includes("child-v0") && !stateRaw.includes("verifier_progress"), stateRaw.slice(0, 200));

  const prompts = live.lines.filter((line) => line.event === "verifier_prompt");
  check("两票各自拿到自己的检查依据（提示词不串票）",
    prompts.length === 2 &&
      prompts.some((line) => line.checkIndex === 0 && String(line.prompt).includes("核对第一条检查依据") && !String(line.prompt).includes("核对第二条检查依据")) &&
      prompts.some((line) => line.checkIndex === 1 && String(line.prompt).includes("核对第二条检查依据") && !String(line.prompt).includes("核对第一条检查依据")),
    JSON.stringify(prompts.map((line) => ({ i: line.checkIndex, hasFirst: String(line.prompt).includes("核对第一条检查依据"), hasSecond: String(line.prompt).includes("核对第二条检查依据") }))));
  check("进展标识不进入验证提示词", prompts.every((line) => !String(line.prompt).includes("child-v")), JSON.stringify(prompts.map((line) => String(line.prompt).match(/child-v\d/g))));

  activations.find((a) => a.vote === 0).resolve({ structured: { passed: true, reason: "vote-0-ok" }, output: [], stopReason: "completed" });
  activations.find((a) => a.vote === 1).resolve({ structured: { passed: true, reason: "vote-1-ok" }, output: [], stopReason: "completed" });
  check("两票全过后实例完成", await waitFor(() => engine.readState(id) === null, 5000), "实例未完成");

  const archived = parseJsonl(archivedLogOf(ws, id));
  const archPs = progressOf(archived);
  check("归档日志保留全部并行验证轨迹（8 条，顺序不变）",
    JSON.stringify(archPs.map((line) => `${line.checkIndex}:${line.kind}`)) ===
      JSON.stringify(ps.map((line) => `${line.checkIndex}:${line.kind}`)),
    JSON.stringify(archPs.map((line) => `${line.checkIndex}:${line.kind}`)));
  check("排障者可按检查序号复盘每一票的最后一步",
    [0, 1].every((vote) => {
      const lines = archPs.filter((line) => line.checkIndex === vote);
      return lines.length === 4 && lines.at(-1)?.kind === "step_end" && lines.every((line) => line.childId === `child-v${vote}`);
    }),
    JSON.stringify(archPs.map((line) => `${line.checkIndex}:${line.kind}`)));
  const report = fs.existsSync(reportOf(ws, id)) ? fs.readFileSync(reportOf(ws, id), "utf-8") : "";
  check("报告完成且不掺入验证进展记录", report.includes("- 状态：**完成**") && !report.includes("verifier_progress"), report.slice(0, 160));
  forget(ws);
}

console.log("P3 同进程投票验证 + 另一实例验证并发：执行日志互不污染");
{
  const VOTING_YAML = `description: 并发隔离投票实例
steps:
  - id: work
    input: 验收输入
    output: 验收产出
    desc: 两票并发工作步
    do: 做事
    check_voting:
      - check: 核对并发隔离第一条
      - check: 核对并发隔离第二条
    on_pass: done
    on_fail: work
    max_fail_count: 1
`;
  const SOLO_YAML = `description: 并发隔离单 check 实例
steps:
  - id: solo
    input: 验收输入
    output: 验收产出
    desc: 单 check 工作步
    do: 做事
    check: 核对单验证产出
    on_pass: done
    on_fail: solo
    max_fail_count: 1
`;
  const wsVote = wsOf("iso-vote");
  const wsSolo = wsOf("iso-solo");
  for (const [ws, yaml] of [[wsVote, VOTING_YAML], [wsSolo, SOLO_YAML]]) {
    const dir = path.join(ws, RF, "workflows");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "attribution-probe.yaml"), yaml, "utf-8");
  }

  const activations = [];
  const ctx = new Context();
  ctx.provide("subagents", {
    getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
    startActivation: async (spec) => {
      const label = String(spec?.label ?? "");
      const vote = /\[(\d+)\/(\d+)\]/.exec(label);
      const childId = vote ? `child-v${Number(vote[1]) - 1}` : "child-solo";
      let resolve;
      const result = new Promise((r) => { resolve = r; });
      activations.push({ childId, label, resolve });
      return { childId, result };
    },
  });
  ctx.provide("tools", { schemas: () => [] });
  ctx.provide("agents", { get: () => undefined });
  const mk = (ws) => {
    const engine = createEngine(ws, {
      deliverDirective: () => true,
      deliverNotice: () => true,
      verify: (req) => runVerifier({ ctx }, req),
      log: () => {},
    });
    engine.ensureLayout();
    return engine;
  };
  const voteEngine = mk(wsVote);
  const soloEngine = mk(wsSolo);
  const voteSid = `owner-iso-vote-${RUN}`;
  const soloSid = `owner-iso-solo-${RUN}`;
  voteEngine.start("attribution-probe", `投票隔离验收 ${RUN}`, voteSid);
  const voteId = voteEngine.listInstances().at(-1)?.id;
  voteEngine.onSubmit(voteSid, "完成");
  soloEngine.start("attribution-probe", `单验证隔离验收 ${RUN}`, soloSid);
  const soloId = soloEngine.listInstances().at(-1)?.id;
  soloEngine.onSubmit(soloSid, "完成");

  check("三个验证子会话都在同进程内启动", await waitFor(() => activations.length === 3, 4000), JSON.stringify(activations.map((a) => a.childId)));
  await sleep(50);

  const dispatch = [
    ["child-v0", ev("step/start", { turn: 1, step: 1 })],
    ["child-solo", ev("step/start", { turn: 1, step: 1 })],
    ["child-v1", ev("step/start", { turn: 1, step: 1 })],
    ["child-solo", ev("tool/call", { turn: 1, step: 1, name: "read" })],
    ["child-v0", ev("tool/call", { turn: 1, step: 1, name: "grep" })],
    ["child-v1", ev("tool/call", { turn: 1, step: 1, name: "glob" })],
    ["child-solo", ev("step/end", { turn: 1, step: 1 })],
    ["child-v0", ev("step/end", { turn: 1, step: 1 })],
    ["child-v1", ev("step/end", { turn: 1, step: 1 })],
  ];
  for (const [child, event] of dispatch) ctx.emit("session/event", session(child), event);

  const votePs = progressOf(parseJsonl(logPathOf(wsVote, voteId)));
  const soloPs = progressOf(parseJsonl(logPathOf(wsSolo, soloId)));
  check("投票实例日志只含两票子会话的记录（无单验证实例污染）",
    votePs.length === 6 && votePs.every((line) => line.childId === "child-v0" || line.childId === "child-v1"),
    JSON.stringify(votePs.map((line) => line.childId)));
  check("另一实例日志只含自己验证子会话的记录（无投票实例污染）",
    soloPs.length === 3 && soloPs.every((line) => line.childId === "child-solo"),
    JSON.stringify(soloPs.map((line) => line.childId)));
  check("两条执行日志各自的 instId 只指向本实例",
    votePs.every((line) => line.instId === voteId) && soloPs.every((line) => line.instId === soloId),
    JSON.stringify({ vote: [...new Set(votePs.map((line) => line.instId))], solo: [...new Set(soloPs.map((line) => line.instId))] }));
  check("投票实例的每票仍只带自己的检查序号",
    votePs.every((line) => line.childId === `child-v${line.checkIndex}`),
    JSON.stringify(votePs.map((line) => ({ i: line.checkIndex, c: line.childId }))));

  activations.find((a) => a.childId === "child-v0").resolve({ structured: { passed: true, reason: "vote-0-ok" }, output: [], stopReason: "completed" });
  activations.find((a) => a.childId === "child-v1").resolve({ structured: { passed: true, reason: "vote-1-ok" }, output: [], stopReason: "completed" });
  activations.find((a) => a.childId === "child-solo").resolve({ structured: { passed: true, reason: "solo-ok" }, output: [], stopReason: "completed" });
  check("两个实例都正常完成", await waitFor(() =>
    voteEngine.readState(voteId) === null && soloEngine.readState(soloId) === null, 5000), "实例未完成");
  check("归档后仍各自只保留本实例验证轨迹",
    progressOf(parseJsonl(archivedLogOf(wsVote, voteId))).every((line) => line.childId.startsWith("child-v")) &&
    progressOf(parseJsonl(archivedLogOf(wsSolo, soloId))).every((line) => line.childId === "child-solo"));
  forget(wsVote);
  forget(wsSolo);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
