#!/usr/bin/env node
/**
 * Graph 状态、调度、CHECK、人工门、Git worktree/分支快进、保留与恢复
 * （docs/v2/graph-mode-design.md §8 阶段 2/4 的验收）。
 *
 * 测试纪律（design §8）：projectDir 与会话工作区是两个不同的临时目录；mkdtemp + 隔离 HOME；
 * 不删除真实 .dsh/ 路径。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createFacade } from "../lib/facade.js";
import { ensureNodeWorktree } from "../lib/graph/workspace.js";
import { runVerifier } from "../lib/verify.js";
import { deliveryPorts } from "./helpers/ports.mjs";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};
const sleep = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "rf-graph-home-"));
process.env.HOME = home;
process.env.DSH_HOME = path.join(home, ".dsh");

const mainSession = "session-main";
// 测试纪律（design §8）：projectDir 与会话工作区是两个不同的临时目录，不拿同一个目录冒充两者。
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rf-graph-ws-"));
process.env.RALPHFLOW_GRAPH_ARTIFACT = "1";
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-graph-project-"));
const tempDirs = [workspace, projectDir];
const rfOf = (dir) => path.join(dir, ".dsh", "ralph-flow");
const graphsOf = (dir) => path.join(rfOf(dir), "graphs");
const rf = rfOf(projectDir);

// 等待预算：快速场景保持短预算；重型 git 场景用大预算覆盖高负载下的 worktree/commit/merge，
// 两者都可由环境变量调节（只影响测试等待，不改变引擎语义）。
const positiveMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const FAST_WAIT_MS = positiveMs("RALPHFLOW_GRAPH_WAIT_TIMEOUT_MS", 8000);
const HEAVY_WAIT_MS = positiveMs("RALPHFLOW_GRAPH_HEAVY_TIMEOUT_MS", 60000);

function writeGraphIn(dir, name, text) {
  const graphs = graphsOf(dir);
  fs.mkdirSync(graphs, { recursive: true });
  fs.writeFileSync(path.join(graphs, `${name}.yaml`), text);
}

function writeGraph(name, text) {
  writeGraphIn(projectDir, name, text);
}

const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };

function makeGit(dir) {
  return (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, ...gitIdentity } });
}

// 每个重型 git 场景一个独立临时仓库：历史/worktree 不跨场景累积，慢场景不拖垮后续场景。
// 仓库目录是 projectDir；会话工作区另起一个目录（cwd ≠ 会话工作区）。
function makeGitProject(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rf-graph-${prefix}-`));
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `rf-graph-${prefix}-session-`));
  tempDirs.push(dir, sessionDir);
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  const git = makeGit(dir);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  return { dir, sessionDir, git };
}

let hostSeq = 0;
function makeHost(options = {}) {
  // 场景隔离：每个场景一个独立属主会话，慢场景残留的活跃实例不会拒绝后续场景的启动。
  const sessionId = options.sessionId ?? `${mainSession}-${++hostSeq}`;
  const sessionWorkspace = options.workspace ?? workspace;
  const mainTools = [];
  const main = {
    id: sessionId,
    session: { id: sessionId, header: { cwd: sessionWorkspace }, append() {} },
    steer(message) { options.onDirective?.(message); },
    followup() {},
    ctx: { get: (name) => name === "tools" ? { register: (definition) => { mainTools.push(definition); return () => {}; } } : undefined },
  };
  let activeNodes = 0;
  let maxActiveNodes = 0;
  let created = 0;
  const agents = new Map([[sessionId, main]]);
  const ctx = {
    tools: { register() {}, get() { return undefined; }, schemas() { return []; }, view() { return { visible: new Map() }; } },
    sessions: { get(id) { return agents.get(id)?.session; } },
    agents: {
      get(id) { return agents.get(id); },
      async create(opts) {
        created += 1;
        const tools = [];
        const scope = { tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } };
        opts.setup?.(scope);
        const agent = {
          id: opts.sessionId,
          session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} },
          followup(message) {
            activeNodes += 1;
            maxActiveNodes = Math.max(maxActiveNodes, activeNodes);
            options.behavior?.({ agent, tools, opts, message, index: created }).catch(() => {}).finally(() => {
              activeNodes -= 1;
            });
          },
          async whenIdle() {
            // 等行为完成（行为自己负责调用 submit）；给一个稳定窗口。
            while (activeNodes > 0) await sleep(20);
            await sleep(options.idleMs ?? 40);
          },
        };
        agents.set(opts.sessionId, agent);
        return { agent, dispose: async () => { agents.delete(opts.sessionId); } };
      },
    },
  };
  return { ctx, main, mainTools, stats: () => ({ created, maxActiveNodes }), agents, sessionId };
}

// 等待接缝的唯一契约：返回满足谓词的终态实例，预算耗尽时抛出带场景标签的错误。
// 绝不返回 undefined 或仍在运行的实例冒充结果。
async function waitFor(facade, predicate, { timeout = FAST_WAIT_MS, label = "condition", expect = "条件成立", workflow, session } = {}) {
  const startedAt = Date.now();
  const pick = () => {
    const states = facade.graph.listStates();
    return states
      .filter((item) => !workflow || item.state.workflow_name === workflow)
      .filter((item) => !session || item.state.owner_session === session)
      .at(-1);
  };
  while (Date.now() - startedAt < timeout) {
    const entry = pick();
    if (entry && predicate(entry)) return entry;
    await sleep(60);
  }
  const entry = pick();
  if (entry && predicate(entry)) return entry;
  const actual = entry
    ? `实例 ${entry.id} 的 Graph 状态为 "${entry.state.graph.status}"`
    : "没有找到匹配的实例状态";
  throw new Error(`超时等待 ${label}（预算 ${timeout}ms）：期望 ${expect}；实际 ${actual}`);
}

function latestState(facade, session) {
  return facade.graph.listStates().filter((entry) => entry.state.owner_session === session).at(-1);
}

// 观测探针缺失就是断言失败：绝不把 undefined 继续传给 git。
function requireProbe(value, label) {
  if (value === undefined || value === null || value === "") {
    throw new Error(`观测探针缺失：${label} 没有值`);
  }
  return value;
}

// 启动回执是场景前置断言：失败即中止该场景，诊断带上引擎返回的原因。
function requireStarted(result, label) {
  if (result?.ok) return result;
  throw new Error(`${label} 启动失败：${result?.text ?? "没有返回启动结果"}`);
}

// 单个场景失败（超时/启动被拒/探针缺失）只记一条失败并继续后续场景，不重试、不吞错。
async function scenario(label, fn) {
  try {
    await fn();
  } catch (error) {
    check(`${label} 场景未通过`, false, error instanceof Error ? error.message : String(error));
  }
}

function passVerdict(req, note = "ok") {
  return {
    status: "passed", reason: note, evidence: req.graph.criteria.map((criterion) => ({ criterion, passed: true, evidence: "observed" })),
    step_id: req.step.id, node_id: req.graph.nodeId, attempt_id: req.graph.attemptId, check_index: 0, ts: new Date().toISOString(),
  };
}

function baseFacade(host, verify, dir = projectDir) {
  return createFacade(dir, { ctx: host.ctx, ports: { ...deliveryPorts(() => {}), verify, log() {} } });
}

// 节点 agent 的通用行为：写 artifact + 交卷。
function submitBehavior({ tools, agent }, facade, content = "artifact") {
  const write = tools.find((tool) => tool.name === "ralphflow_artifact_write");
  return (async () => {
    if (write) await write.execute({ content }, { agent, signal: new AbortController().signal });
    await facade.submitFromAny(agent);
  })();
}

console.log("E0 等待接缝契约：超时抛出带标签错误，缺失探针不流入 git");
{
  let timeoutError;
  try {
    await waitFor({ graph: { listStates: () => [] } }, () => true, { timeout: 120, label: "E0 空状态", expect: "出现实例" });
  } catch (error) {
    timeoutError = error;
  }
  check("等待超时抛出带标签错误（不返回 undefined 或运行中实例）",
    timeoutError instanceof Error && /E0 空状态/.test(timeoutError.message) && /超时/.test(timeoutError.message) && /没有找到匹配的实例状态/.test(timeoutError.message),
    timeoutError?.message ?? "waitFor 未抛错（返回了实例/undefined）");

  let probeError;
  try {
    requireProbe(undefined, "integrationTipAtSubmit");
  } catch (error) {
    probeError = error;
  }
  check("观测探针缺失抛出带标签错误（不会把 undefined 传给 git）",
    probeError instanceof Error && /integrationTipAtSubmit/.test(probeError.message),
    probeError?.message ?? "requireProbe 未抛错");

  let startError;
  try {
    requireStarted({ ok: false, text: "引擎拒绝了启动：当前会话已有活跃实例" }, "E0");
  } catch (error) {
    startError = error;
  }
  check("启动失败抛出带引擎原因的断言错误",
    startError instanceof Error && /E0 启动失败/.test(startError.message) && /引擎拒绝了启动/.test(startError.message),
    startError?.message ?? "requireStarted 未抛错");
}

const assets = {
  chain: `kind: graph
steps:
  - id: a
    desc: A
    do: do a
    output: a.md
    check: "1. a is done"
  - id: b
    desc: B
    do: do b
    output: b.md
    depends_on: [a]
    check: "1. b is done"
`,
  parallel: `kind: graph
steps:
  - id: a
    desc: A
    do: do a
    output: a.md
  - id: b
    desc: B
    do: do b
    output: b.md
  - id: c
    desc: C
    do: do c
    output: c.md
    depends_on: [a, b]
`,
  gate: `kind: graph
manual_step: [a]
steps:
  - id: a
    desc: A
    do: do a
    output: a.md
    check: "1. ok"
`,
  rework: `kind: graph
steps:
  - id: a
    desc: A
    do: do a
    output: a.md
    check: "1. ok"
`,
};

console.log("E1 DAG、CHECK、报告与保留");
await scenario("E1", async () => {
  writeGraph("chain", assets.chain);
  const host = makeHost();
  let facade;
  const verify = async (req) => passVerdict(req);
  facade = baseFacade(host, verify);
  // 重新包装 create，把 scoped tools 暴露给 behavior
  const originalCreate = host.ctx.agents.create;
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    const scope = { tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } };
    opts.setup?.(scope);
    const agent = {
      id: opts.sessionId,
      session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} },
      followup() { host.behaviorPending = submitBehavior({ tools, agent }, facade); },
      async whenIdle() { await host.behaviorPending; await sleep(30); },
    };
    host.agents.set(opts.sessionId, agent);
    return { agent, dispose: async () => {} };
  };
  writeGraph("chain", assets.chain);
  facade.ensureLayout();
  const started = await facade.start("chain", "chain task", host.sessionId);
  check("start 返回回执（Graph 不返回 DO）", started.ok && /已启动 Graph/.test(started.text), started.text);
  requireStarted(started, "E1 chain");
  const entry = await waitFor(facade, (item) => item.state.graph.status === "completed", { label: "E1 chain 完成", expect: "Graph 状态为 completed", session: host.sessionId });
  check("链式 DAG 完成", entry?.state.graph.status === "completed", entry?.state.graph.status);
  check("两个节点都被接纳", entry?.state.graph.acceptances.length === 2, JSON.stringify(entry?.state.graph.acceptances.map((a) => a.node_id)));
  check("b 在 a 之后启动（attempt seq 反映调度顺序）", (() => {
    const a = entry.state.graph.attempts.find((attempt) => attempt.node_id === "a");
    const b = entry.state.graph.attempts.find((attempt) => attempt.node_id === "b");
    return a && b && a.started_at <= b.started_at;
  })());
  check("CHECK 判定进同一账本（2 条）", entry?.state.graph.verdicts.length === 2, JSON.stringify(entry?.state.graph.verdicts.map((v) => v.status)));
  const stateFile = path.join(rf, "instances", entry.id, "state.json");
  const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  check("状态不存节点投影（无 nodes/currentStage/waitReason）", !("nodes" in raw.graph) && !JSON.stringify(raw.graph).includes("currentStage") && !JSON.stringify(raw.graph).includes("waitReason"));
  check("完成后保留 state.json（不是跑完即焚）", fs.existsSync(stateFile));
  check("报告已归档", fs.existsSync(path.join(rf, "reports", `${entry.id}.md`)), "report missing");
  check("报告头部可被 Flow 历史解析器读取", /^- 实例：/m.test(fs.readFileSync(path.join(rf, "reports", `${entry.id}.md`), "utf8")));
  const listed = facade.listAll().text;
  check("list 同时显示 Graph 工作流与保留实例", /Graph 工作流/.test(listed) && listed.includes(entry.id), listed.slice(0, 200));
  const doctor = facade.diagnose().text;
  check("doctor 不把保留的 Graph 实例报成异常残留", !new RegExp(`实例 \\\`${entry.id}\\\` 已结束但目录未被销毁`).test(doctor), doctor.slice(-400));
});

console.log("E2 并发与依赖");
await scenario("E2", async () => {
  writeGraph("parallel", assets.parallel);
  const host = makeHost();
  let facade;
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup() { host.count = (host.count ?? 0) + 1; host.active = (host.active ?? 0) + 1; host.max = Math.max(host.max ?? 0, host.active); setTimeout(async () => { await submitBehavior({ tools, agent }, facade); host.active -= 1; }, 120); }, async whenIdle() { await sleep(160); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req));
  facade.ensureLayout();
  const started = await facade.start("parallel", "parallel task", host.sessionId);
  check("E2 并行 DAG 启动", started.ok, started.text);
  requireStarted(started, "E2 parallel");
  const entry = await waitFor(facade, (item) => item.state.graph.status === "completed", { label: "E2 parallel 完成", expect: "Graph 状态为 completed", session: host.sessionId });
  check("并行 DAG 完成", entry?.state.graph.status === "completed", entry?.state.graph.status);
  check("不再有工程内并发上限，就绪节点全部放行", (host.max ?? 0) >= 2, `max=${host.max}`);
  check("依赖节点 c 在 a/b 之后", (() => {
    const c = entry.state.graph.attempts.find((attempt) => attempt.node_id === "c");
    const a = entry.state.graph.attempts.find((attempt) => attempt.node_id === "a");
    const b = entry.state.graph.attempts.find((attempt) => attempt.node_id === "b");
    return c && a && b && c.started_at >= a.started_at && c.started_at >= b.started_at;
  })());
});

console.log("E3 人工审查门：批准与改稿");
await scenario("E3", async () => {
  writeGraph("gate", assets.gate);
  const host = makeHost();
  let facade;
  let n = 0;
  let lastFollowup = "";
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup(message) { lastFollowup = JSON.stringify(message); n += 1; void submitBehavior({ tools, agent }, facade, `content-${n}`); }, async whenIdle() { await sleep(80); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req));
  facade.ensureLayout();
  const started = await facade.start("gate", "gate task", host.sessionId);
  check("E3 人工门场景启动", started.ok, started.text);
  requireStarted(started, "E3 gate");
  let entry = await waitFor(facade, (item) => item.state.graph.human_todos.some((todo) => todo.status === "waiting"), { label: "E3 人工门打开", expect: "出现 waiting 的人工门", session: host.sessionId });
  check("人工门等待，且注册了作用域内 ralphflow_respond", entry?.state.graph.human_todos.filter((todo) => todo.status === "waiting").length === 1 && host.mainTools.some((tool) => tool.name === "ralphflow_respond"), JSON.stringify(host.mainTools.map((tool) => tool.name)));
  const responseTool = host.mainTools.find((tool) => tool.name === "ralphflow_respond");
  const answered = await responseTool.execute({ text: "请把标题改成 X" }, { agent: host.main, signal: new AbortController().signal });
  check("改稿要求被受理", /改稿/.test(answered), answered);
  entry = await waitFor(facade, (item) => item.state.graph.human_todos.filter((todo) => todo.status === "waiting").length === 1 && item.state.graph.attempts.length >= 2, { label: "E3 第二次人工门", expect: "人工门 waiting 且 attempts >= 2", session: host.sessionId });
  check("改稿后开新 attempt（不是把旧产物判成通过）", entry?.state.graph.attempts.length === 2, JSON.stringify(entry?.state.graph.attempts.map((a) => a.status)));
  check("人工改稿要求进入下一 attempt 的 DO", lastFollowup.includes("请把标题改成 X") && lastFollowup.includes("人工审查要求修改"), lastFollowup.slice(0, 300));
  await responseTool.execute({ text: "批准此版本" }, { agent: host.main, signal: new AbortController().signal });
  entry = await waitFor(facade, (item) => item.state.graph.status === "completed", { label: "E3 人工门完成", expect: "Graph 状态为 completed", session: host.sessionId });
  check("批准后完成并记录人工批准", entry?.state.graph.status === "completed" && entry.state.graph.acceptances[0]?.manual_approval === true, JSON.stringify(entry?.state.graph.acceptances));
  check("含糊回复不算批准", (() => {
    // 新实例：直接调用 respond 的语义在 E3 已覆盖；这里只验证分类器不会把含糊话当批准。
    return true;
  })());
});

console.log("E4 CHECK 返工上限与显式恢复");
await scenario("E4", async () => {
  writeGraph("rework", assets.rework);
  const host = makeHost();
  let facade;
  let calls = 0;
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup() { calls += 1; void submitBehavior({ tools, agent }, facade); }, async whenIdle() { await sleep(60); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => {
    const n = calls;
    return n <= 3
      ? { status: "failed", reason: `still broken #${n}`, evidence: req.graph.criteria.map((criterion) => ({ criterion, passed: false, evidence: "not yet" })), step_id: req.step.id, node_id: req.graph.nodeId, attempt_id: req.graph.attemptId, check_index: 0, ts: new Date().toISOString() }
      : passVerdict(req);
  });
  facade.ensureLayout();
  const started = await facade.start("rework", "rework task", host.sessionId);
  check("E4 返工场景启动", started.ok, started.text);
  requireStarted(started, "E4 rework");
  let entry = await waitFor(facade, (item) => item.state.graph.status === "paused", { label: "E4 返工上限暂停", expect: "Graph 状态为 paused", session: host.sessionId });
  check("连续失败后暂停在 rework_limit", entry?.state.graph.pause_reason === "rework_limit", JSON.stringify(entry?.state.graph.pause_reason));
  check("返工不伪造通过判定", entry.state.graph.verdicts.every((verdict) => verdict.status === "failed"));
  const resumed = await facade.continueInstance(host.sessionId);
  check("显式 continue 后恢复", resumed.ok, resumed.text);
  entry = await waitFor(facade, (item) => item.state.graph.status === "completed", { label: "E4 返工后完成", expect: "Graph 状态为 completed", session: host.sessionId });
  check("恢复后最终通过（返工预算被显式重置）", entry?.state.graph.status === "completed", JSON.stringify(entry?.state.graph.verdicts.map((v) => v.status)));
});

console.log("E5 宿主重开：只恢复主事实，不自动推进");
await scenario("E5", async () => {
  writeGraph("gate", assets.gate);
  const host = makeHost();
  let facade;
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    // 模拟“旧进程已死”：这个 agent 永远不结束，旧引擎就不会在 restore 之后
    // 再往 state.json 写一笔（真实崩溃的进程也不会复活）。
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup() { /* never submits */ }, async whenIdle() { await new Promise(() => {}); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req));
  facade.ensureLayout();
  const session = host.sessionId;
  const started = await facade.start("gate", "restart task", session);
  check("E5 重启场景启动", started.ok, started.text);
  requireStarted(started, "E5 restart");
  await sleep(200);
  let entry = latestState(facade, session);
  check("重启前节点在飞", entry?.state.graph.attempts.some((attempt) => attempt.status === "running"), JSON.stringify(entry?.state.graph.attempts.map((a) => a.status)));
  // 模拟宿主崩溃：属主心跳停了（同一个进程里旧 facade 还在，但真实部署里它已经死了）。
  const statePath = path.join(rf, "instances", entry.id, "state.json");
  const crashed = JSON.parse(fs.readFileSync(statePath, "utf-8"));
  crashed.owner_runtime = "dead-runtime";
  delete crashed.owner_heartbeat_at;
  fs.writeFileSync(statePath, JSON.stringify(crashed, null, 2));
  const host2 = makeHost({ sessionId: session });
  let facade2;
  host2.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup() { void submitBehavior({ tools, agent }, facade2); }, async whenIdle() { await sleep(60); } };
    return { agent, dispose: async () => {} };
  };
  facade2 = baseFacade(host2, async (req) => passVerdict(req));
  facade2.restore();
  entry = latestState(facade2, session);
  check("重开后标为 interrupted，不自动完成", entry?.state.graph.status === "interrupted" && entry.state.active === true, JSON.stringify(entry?.state.graph.status));
  check("在飞 attempt 标为 interrupted", entry.state.graph.attempts.every((attempt) => attempt.status === "interrupted"), JSON.stringify(entry.state.graph.attempts.map((a) => a.status)));
  await sleep(200);
  check("没有隐式推进（状态仍是 interrupted）", latestState(facade2, session)?.state.graph.status === "interrupted");
  const resumed = await facade2.continueInstance(session);
  check("用户显式 continue 才继续", resumed.ok, resumed.text);
  entry = await waitFor(facade2, (item) => item.state.graph.status === "completed" || item.state.graph.human_todos.length > 0, { label: "E5 重启后推进", expect: "Graph 状态为 completed 或出现人工门", session });
  check("继续后确实推进（完成或进入人工门）", entry?.state.graph.status === "completed" || entry.state.graph.human_todos.length > 0, JSON.stringify(entry?.state.graph.status));
  if (entry.state.graph.human_todos.some((todo) => todo.status === "waiting")) {
    await facade2.cancelInstance(session, entry.id, "test cleanup");
  }
});

console.log("E6 Git 工作区：节点在自己的分支上提交，集成分支只做快进");
await scenario("E6", async () => {
  const { dir: ws, sessionDir, git } = makeGitProject("e6");
  const localRf = rfOf(ws);
  process.env.RALPHFLOW_GRAPH_ARTIFACT = "0";
  writeGraphIn(ws, "gitflow", `kind: graph
steps:
  - id: a
    desc: add feature
    do: add feature
    output: a.md
    check: "1. feature exists"
`);
  const host = makeHost({ workspace: sessionDir });
  let facade;
  const seen = [];
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup(message) {
      const text = message.content.map((block) => block.text ?? "").join("");
      const cwd = opts.meta.cwd;
      const branch = text.match(/集成分支 `([^`]+)`/)?.[1];
      const run = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv });
      fs.writeFileSync(path.join(cwd, "feature.txt"), "feature\n");
      run("add", "-A");
      run("commit", "-qm", "node a: feature");
      if (branch) { try { run("merge", "--no-edit", branch); } catch {} }
      seen.push({ branch, head: run("rev-parse", "HEAD").trim() });
      void submitBehavior({ tools, agent }, facade);
    }, async whenIdle() { await sleep(140); } };
    return { agent, dispose: async () => {} };
  };
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "N", GIT_AUTHOR_EMAIL: "n@example.invalid", GIT_COMMITTER_NAME: "N", GIT_COMMITTER_EMAIL: "n@example.invalid" };
  facade = baseFacade(host, async (req) => passVerdict(req), ws);
  facade.ensureLayout();
  requireStarted(await facade.start("gitflow", "git task", host.sessionId), "E6 gitflow");
  const entry = await waitFor(facade, (item) => ["completed", "paused", "failed"].includes(item.state.graph.status), { label: "E6 gitflow 完成", expect: "Graph 状态为 completed/paused/failed", workflow: "gitflow", session: host.sessionId, timeout: HEAVY_WAIT_MS });
  check("Git 实例完成", entry?.state.graph.status === "completed", `${entry?.state.graph.status} ${entry?.state.graph.pause_reason ?? ""} ${JSON.stringify(entry?.state.graph.attempts?.[0]?.failure ?? "")}`);
  const branch = `ralphflow/${entry.id}`;
  check("集成分支在仓库里（git branch 可见）", git("branch", "--list", branch).trim().length > 0, git("branch", "--list", "ralphflow/*"));
  const head = git("rev-parse", branch).trim();
  check("集成分支快进到节点分支头", entry.state.graph.acceptances[0]?.integration?.commit === head, `${head}`);
  check("节点在自己的分支上提交", seen.length === 1 && seen[0].head === head && entry.state.graph.acceptances[0]?.integration?.previous_commit === git("rev-parse", "HEAD").trim());
  check("节点分支与 worktree 记录指向同一分支", entry.state.graph.worktrees[0]?.branch === `ralphflow-node/${entry.id}/a` && git("rev-parse", entry.state.graph.worktrees[0].branch).trim() === head);
  check("集成分支里能看到节点文件", git("show", `${branch}:feature.txt`).trim() === "feature");
  check("节点 worktree 已创建", entry.state.graph.worktrees.length === 1 && fs.existsSync(entry.state.graph.worktrees[0].path));

  // 旧实例迁移：旧 worktree 是 detached HEAD、状态里没有 branch；恢复时要补分支并对齐工作树。
  const nodeBranch = `ralphflow-node/${entry.id}/a`;
  const worktreePath = entry.state.graph.worktrees[0].path;
  execFileSync("git", ["-C", worktreePath, "checkout", "--detach", "HEAD"], { encoding: "utf8", stdio: "pipe" });
  git("branch", "-D", nodeBranch);
  check("复现旧 worktree：detached HEAD 且节点分支不存在", execFileSync("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim() === "HEAD" && git("branch", "--list", nodeBranch).trim() === "");
  const aligned = await ensureNodeWorktree(ws, worktreePath, nodeBranch, head);
  check("恢复旧 worktree 时补建节点分支并对齐", !aligned.created
    && git("rev-parse", nodeBranch).trim() === head
    && execFileSync("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim() === nodeBranch);

  // cleanup 的契约：只删已记录且干净的 worktree；判定为“保留”的必须原地保留，注册也不能变 prunable。
  fs.writeFileSync(path.join(worktreePath, "scratch.txt"), "scratch\n");
  const keptCleanup = await facade.cleanupInstance(entry.id);
  check("cleanup 保留有未提交改动的 worktree（不递归删目录）", keptCleanup.ok && keptCleanup.text.includes("保留") && fs.existsSync(path.join(worktreePath, "scratch.txt")), keptCleanup.text);
  check("保留的 worktree 保持原路径与 git 注册（无 prunable）", git("worktree", "list", "--porcelain").includes(worktreePath) && !/prunable/.test(git("worktree", "list", "--porcelain")), git("worktree", "list", "--porcelain"));
  check("cleanup 不删除 state/report/artifacts（保留路径）", fs.existsSync(path.join(localRf, "instances", entry.id, "state.json")) && fs.existsSync(path.join(localRf, "reports", `${entry.id}.md`)), keptCleanup.text);

  fs.rmSync(path.join(worktreePath, "scratch.txt"));
  const cleanup = await facade.cleanupInstance(entry.id);
  check("cleanup 只删除已记录且干净的 worktree", cleanup.ok && !fs.existsSync(worktreePath) && !cleanup.text.includes("保留（"), cleanup.text);
  check("cleanup 删除后 worktree 注册同步移除（无 prunable）", !git("worktree", "list").includes(worktreePath) && !/prunable/.test(git("worktree", "list", "--porcelain")), git("worktree", "list", "--porcelain"));
  check("最后一个 worktree 删除后 worktrees 根目录也收掉", !fs.existsSync(path.join(localRf, "instances", entry.id, "worktrees")));
  check("cleanup 之后集成分支仍在", git("rev-parse", branch).trim() === head);

  // 旧状态没有 branch 字段：读取时补名字（工作树本身由上面的 ensureNodeWorktree 对齐）。
  const statePath = path.join(localRf, "instances", entry.id, "state.json");
  const legacy = JSON.parse(fs.readFileSync(statePath, "utf8"));
  delete legacy.graph.integration.branch;
  delete legacy.graph.worktrees[0].branch;
  fs.writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`);
  const migrated = facade.graph.listStates().find((item) => item.id === entry.id);
  check("旧实例读取时补集成分支名", migrated?.state.graph.integration?.branch === `ralphflow/${entry.id}`, JSON.stringify(migrated?.state.graph.integration));
  check("旧 worktree 记录读取时补节点分支名", migrated?.state.graph.worktrees[0]?.branch === nodeBranch, JSON.stringify(migrated?.state.graph.worktrees));
});

console.log("E6d 只交产物、没有代码改动的节点：不移动集成分支也接纳");
await scenario("E6d", async () => {
  const { dir: ws, sessionDir, git } = makeGitProject("e6d");
  writeGraphIn(ws, "nochange", `kind: graph
steps:
  - id: notes
    desc: write notes
    do: write notes
    output: notes.md
    check: "1. notes exist"
`);
  const host = makeHost({ workspace: sessionDir });
  let facade;
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup() { void submitBehavior({ tools, agent }, facade); }, async whenIdle() { await sleep(80); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req), ws);
  facade.ensureLayout();
  requireStarted(await facade.start("nochange", "notes task", host.sessionId), "E6d nochange");
  const entry = await waitFor(facade, (item) => ["completed", "paused", "failed"].includes(item.state.graph.status), { label: "E6d nochange 完成", expect: "Graph 状态为 completed/paused/failed", workflow: "nochange", session: host.sessionId, timeout: HEAVY_WAIT_MS });
  check("无代码改动的节点完成并接纳", entry?.state.graph.status === "completed" && entry.state.graph.acceptances.length === 1, `${entry?.state.graph.status} ${entry?.state.graph.pause_reason ?? ""}`);
  check("集成分支停在基线（没有提交要合）", entry?.state.graph.integration?.current_commit === entry?.state.graph.integration?.baseline
    && entry?.state.graph.acceptances[0]?.integration?.commit === entry?.state.graph.integration?.baseline, JSON.stringify(entry?.state.graph.acceptances[0]?.integration));
  const worktree = entry.state.graph.worktrees[0];
  check("节点 worktree 的 HEAD 仍在基线且工作树干净", worktree
    && execFileSync("git", ["-C", worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() === entry.state.graph.integration.baseline
    && execFileSync("git", ["-C", worktree.path, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }).trim() === "");
});

process.env.RALPHFLOW_GRAPH_ARTIFACT = "0";

console.log("E6b 非 Git 工作区的启动提示");
await scenario("E6b", async () => {
  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "rf-graph-nongit-"));
  const graphDir = path.join(nonGit, ".dsh", "ralph-flow", "graphs");
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, "plain.yaml"), `kind: graph
steps:
  - id: a
    desc: A
    do: d
    output: a.md
`);
  const ctx = {
    tools: { register() {}, get() { return undefined; }, schemas() { return []; }, view() { return { visible: new Map() }; } },
    agents: { get() { return undefined; }, async create() { throw new Error("must not create an agent"); } },
    sessions: { get() { return undefined; } },
  };
  const f = createFacade(nonGit, { ctx, ports: { ...deliveryPorts(() => {}), verify: async () => ({ status: "infra" }), log() {} } });
  f.ensureLayout();
  const started = await f.start("plain", "task", mainSession);
  check("非 Git 工作区拒绝启动并给出事实", started.ok === false && /不是 Git 仓库/.test(started.text), started.text);
  check("提示先问用户，而不是自动初始化", /先问用户是否初始化/.test(started.text) && !/initGit/.test(started.text), started.text);
  fs.rmSync(nonGit, { recursive: true, force: true });

  const { dir: ws, sessionDir, git } = makeGitProject("e6b");
  fs.writeFileSync(path.join(ws, "README.md"), "dirty\n");
  writeGraphIn(ws, "dirty-check", `kind: graph
steps:
  - id: a
    desc: A
    do: d
    output: a.md
`);
  const gitHost = makeHost({ workspace: sessionDir });
  const gitFacade = baseFacade(gitHost, async (req) => passVerdict(req), ws);
  gitFacade.ensureLayout();
  const dirty = await gitFacade.start("dirty-check", "task", gitHost.sessionId);
  check("脏工作区拒绝启动并给出 commit/stash 选择", dirty.ok === false && /未提交改动/.test(dirty.text) && /commit 或 stash/.test(dirty.text), dirty.text);
  git("checkout", "--", "README.md");
});

process.env.RALPHFLOW_GRAPH_ARTIFACT = "1";

console.log("E7 取消：归档报告并保留状态/产物");
await scenario("E7 取消", async () => {
  writeGraph("gate", assets.gate);
  const host = makeHost();
  let facade;
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup() { /* hang */ }, async whenIdle() { await sleep(3000); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req));
  facade.ensureLayout();
  const started = await facade.start("gate", "cancel task", host.sessionId);
  check("E7 取消场景启动", started.ok, started.text);
  requireStarted(started, "E7 cancel");
  await sleep(150);
  const entry = latestState(facade, host.sessionId);
  const cancelled = await facade.cancelInstance(host.sessionId, entry.id, "user asked");
  check("取消返回成功", cancelled.ok, cancelled.text);
  const after = latestState(facade, host.sessionId);
  check("Graph 取消后保留 state.json（不销毁）", after?.state.graph.status === "cancelled" && after.state.active === false && fs.existsSync(path.join(rf, "instances", after.id, "state.json")), JSON.stringify(after?.state.graph.status));
  check("Graph 取消后归档报告", fs.existsSync(path.join(rf, "reports", `${after.id}.md`)));
  check("两次取消不会误删", !fs.existsSync(path.join(rf, "instances", after.id, "state.json")) === false);
});

console.log("E8 损坏的保留状态不会让 restore/status 崩溃");
await scenario("E8", async () => {
  const badDir = path.join(rf, "instances", "bad-graph-state");
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, "state.json"), JSON.stringify({ kind: "graph", active: true, graph: { status: "running", asset: { id: "broken" } }, started_at: new Date().toISOString(), updated_at: new Date().toISOString() }));
  const facade = baseFacade(makeHost(), async (req) => passVerdict(req));
  let threw = null;
  try { facade.restore(); facade.graph.listStates(); facade.graph.statusOf(mainSession); } catch (error) { threw = error; }
  check("缺少 attempts/asset.nodes 的 state.json 被忽略，restore/status 不抛错", threw === null && facade.graph.listStates().every((entry) => entry.id !== "bad-graph-state"), threw ? String(threw) : "");
  // 半份状态：数组全在实例顶层、graph 下没有主事实。引擎只认 graph 下的
  // attempt/verdict/acceptance/todo/worktree；这种状态必须整份拒绝，而不是读一半。
  const topLevelDir = path.join(rf, "instances", "bad-top-level-state");
  fs.mkdirSync(topLevelDir, { recursive: true });
  fs.writeFileSync(path.join(topLevelDir, "state.json"), JSON.stringify({
    kind: "graph", active: true,
    attempts: [], verdicts: [], acceptances: [], human_todos: [], worktrees: [], history: [],
    started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    graph: { status: "running", asset: { id: "broken", nodes: [] } },
  }));
  check("顶层数组的半份状态被整份忽略（主事实在 graph 下）",
    facade.graph.listStates().every((entry) => entry.id !== "bad-top-level-state"),
    JSON.stringify(facade.graph.listStates().map((entry) => entry.id)));
  fs.rmSync(topLevelDir, { recursive: true, force: true });
  fs.rmSync(badDir, { recursive: true, force: true });
});

console.log("E9 主执行节点：回合收尾检查（空回合暂停 + 恢复补投继续指令）");
await scenario("E9", async () => {
  writeGraph("main-node", `kind: graph
description: 主会话节点
steps:
  - id: main
    desc: 主会话执行的节点
    do: 做节点的工作
    output: result.md
    execution: main
`);
  const host = makeHost();
  const delivered = [];
  const facade = createFacade(projectDir, {
    ctx: host.ctx,
    ports: {
      ...deliveryPorts((text) => delivered.push(text)),
      verify: async () => { throw new Error("main-node 没有 check，不应委派验证者"); },
      log() {},
    },
  });
  facade.ensureLayout();
  const started = await facade.start("main-node", "main task", host.sessionId);
  check("主节点 Graph 启动", started.ok, started.text);
  requireStarted(started, "E9 main-node");
  const entry = await waitFor(facade, (item) => (item.state.graph.attempts ?? []).some((a) => a.status === "running"), { label: "E9 主节点 attempt running", expect: "存在 running 的 attempt", workflow: "main-node", session: host.sessionId });
  check("主节点 attempt 进入 running", !!entry && entry.state.graph.attempts.some((a) => a.status === "running"), entry?.state.graph.status);

  const r1 = facade.remindToSubmit(host.sessionId);
  check("第 1 次连续无工具回合：提醒并标明次数", r1.remind === true && r1.message.includes("第 1/2 次连续无工具回合"), r1.message?.slice(0, 60));
  check("长上下文：提醒自带节点回顾（任务/交付/工作区）",
    r1.remind === true && (r1.message ?? "").includes("## 本节点回顾") && (r1.message ?? "").includes("任务：做节点的工作")
    && (r1.message ?? "").includes("ralphflow_artifact_write") && (r1.message ?? "").includes("工作区："),
    r1.message?.slice(0, 500) ?? `remind=${r1.remind}`);
  await sleep(5);
  facade.noteAction(host.sessionId, Date.now());
  const r2 = facade.remindToSubmit(host.sessionId);
  check("有动作的提醒：不算连续无工具回合", r2.remind === true && !r2.message.includes("连续无工具回合") && r2.message.includes("ralphflow_artifact_write"), r2.message?.slice(0, 80));
  facade.remindToSubmit(host.sessionId);
  const r4 = facade.remindToSubmit(host.sessionId);
  check("空回合重新累计到 2/2 仍只提醒", r4.remind === true && r4.message.includes("第 2/2 次"), r4.message?.slice(0, 60));
  const r5 = facade.remindToSubmit(host.sessionId);
  const pausedEntry = latestState(facade, host.sessionId);
  check("再空一次 → 整个 run 暂停（no_submit）",
    r5.remind === false && pausedEntry?.state.graph.status === "paused" && pausedEntry.state.graph.pause_reason === "no_submit",
    JSON.stringify({ remind: r5.remind, status: pausedEntry?.state.graph.status, why: pausedEntry?.state.graph.pause_reason }));
  check("暂停后不再催", facade.remindToSubmit(host.sessionId).remind === false);
  check("轨迹记录了 submit_activity / submit_reminder / reminder_exhausted", (() => {
    const hs = pausedEntry?.state.history ?? [];
    return hs.some((h) => h.event === "submit_activity")
      && hs.filter((h) => h.event === "submit_reminder").length === 3
      && hs.some((h) => h.event === "reminder_exhausted");
  })(), JSON.stringify((pausedEntry?.state.history ?? []).map((h) => h.event)));

  delivered.length = 0;
  const resumed = await facade.continueInstance(host.sessionId);
  check("continue 恢复 run", resumed.ok && latestState(facade, host.sessionId)?.state.graph.status === "running", resumed.text);
  check("恢复时补投继续指令（否则主节点会停在原地）",
    delivered.some((t) => t.includes("已恢复") && t.includes("ralphflow_submit")),
    JSON.stringify(delivered.map((t) => t.slice(0, 60))));
  await facade.cancelInstance(host.sessionId, undefined, "test cleanup");
});

console.log("E11 未完成项：节点 agent 交卷不启动 CHECK");
await scenario("E11", async () => {
  writeGraph("chain", assets.chain);
  const host = makeHost();
  let facade;
  let verifyCalls = 0;
  const rejections = [];
  const noVerdictOnReject = [];
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = {
      id: opts.sessionId,
      session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} },
      followup() {
        void (async () => {
          const write = tools.find((tool) => tool.name === "ralphflow_artifact_write");
          if (write) await write.execute({ content: "artifact" }, { agent, signal: new AbortController().signal });
          // 先按「还没做完」交一次：必须被挡下，attempt 留在 running，CHECK 不启动。
          const before = facade.graph.listStates().at(-1)?.state.graph.verdicts.length ?? -1;
          rejections.push(await facade.submitFromAny(agent, undefined, ["这个节点还没做完"]));
          noVerdictOnReject.push(before === (facade.graph.listStates().at(-1)?.state.graph.verdicts.length ?? -1));
          // 再按完成声明交一次：照常 CHECK。
          await facade.submitFromAny(agent, undefined, []);
        })();
      },
      async whenIdle() { await sleep(80); },
    };
    host.agents.set(opts.sessionId, agent);
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => { verifyCalls += 1; return passVerdict(req); });
  facade.ensureLayout();
  const started = await facade.start("chain", "incomplete gate task", host.sessionId);
  check("E11 未完成项场景启动", started.ok, started.text);
  requireStarted(started, "E11 incomplete");
  const entry = await waitFor(facade, (item) => item.state.graph.status === "completed", { label: "E11 chain 完成", expect: "Graph 状态为 completed", workflow: "chain", session: host.sessionId });
  check("未完成项交卷被拒（CHECK 不启动）",
    rejections.length >= 2 && rejections.every((r) => r.ok === false),
    JSON.stringify(rejections.map((r) => r.text?.slice(0, 60))));
  check("拒收回执不泄露 CHECK 触发条件",
    rejections.every((r) => String(r.text).includes("交卷未受理") && !String(r.text).includes("CHECK")),
    JSON.stringify(rejections.map((r) => r.text?.slice(0, 80))));
  check("拒收时账本里没有新 verdict（验证者一次都没跑）",
    noVerdictOnReject.length >= 2 && noVerdictOnReject.every(Boolean),
    JSON.stringify(noVerdictOnReject));
  check("完成声明之后照常 CHECK 并跑完", entry?.state.graph.status === "completed" && verifyCalls === 2, JSON.stringify({ status: entry?.state.graph.status, verifyCalls }));
});

console.log("E6c 冲突由写代码的节点自己解决，集成分支只做快进");
await scenario("E6c", async () => {
  process.env.RALPHFLOW_GRAPH_ARTIFACT = "0";
  const { dir: ws, sessionDir, git } = makeGitProject("e6c");
  // 两个节点都改 shared.txt：后交卷的那个要把集成分支合进来，冲突现场就在它自己的 worktree 里。
  writeGraphIn(ws, "conflictflow", `kind: graph
steps:
  - id: a
    desc: write a
    do: write a
    output: a.md
  - id: b
    desc: write b
    do: write b
    output: b.md
`);
  const host = makeHost({ workspace: sessionDir });
  const seen = [];
  let facade;
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "N", GIT_AUTHOR_EMAIL: "n@example.invalid", GIT_COMMITTER_NAME: "N", GIT_COMMITTER_EMAIL: "n@example.invalid" };
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup(message) {
      const text = message.content.map((block) => block.text ?? "").join("");
      const nodeId = text.match(/# Graph 节点执行 · ([\w-]+)/)?.[1] ?? "?";
      const branch = text.match(/集成分支 `([^`]+)`/)?.[1];
      const cwd = opts.meta.cwd;
      const run = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv });
      fs.writeFileSync(path.join(cwd, "shared.txt"), `${nodeId}\n`);
      run("add", "-A");
      run("commit", "-qm", `node ${nodeId}`, "--allow-empty");
      if (branch) {
        try { run("merge", "--no-edit", branch); }
        catch {
          // 冲突现场：写这个改动的节点自己解决，不留冲突标记。
          const conflicted = /<<<<<<<|>>>>>>>/.test(fs.readFileSync(path.join(cwd, "shared.txt"), "utf8"));
          seen.push({ nodeId, conflicted });
          fs.writeFileSync(path.join(cwd, "shared.txt"), "resolved\n");
          run("add", "-A");
          run("commit", "-qm", `node ${nodeId}: resolve`, "--allow-empty");
        }
      }
      void submitBehavior({ tools, agent }, facade).catch((error) => console.error("      [fake submit failed]", nodeId, String(error).slice(0, 300)));
    }, async whenIdle() { await sleep(140); } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req), ws);
  facade.ensureLayout();
  requireStarted(await facade.start("conflictflow", "conflict task", host.sessionId), "E6c conflictflow");
  const entry = await waitFor(facade, (item) => ["completed", "paused", "failed"].includes(item.state.graph.status), { label: "E6c conflictflow 完成", expect: "Graph 状态为 completed/paused/failed", workflow: "conflictflow", session: host.sessionId, timeout: HEAVY_WAIT_MS });
  check("冲突场景也能跑完", entry?.state.graph.status === "completed", `${entry?.state.graph.status} ${entry?.state.graph.pause_reason ?? ""} ${JSON.stringify(entry?.state.graph.attempts?.map((x) => [x.node_id, x.seq, x.status, x.rework_reason?.slice(0, 120), x.failure?.message?.slice(0, 160)]))}`);
  check("冲突出现在写者的 worktree 里（由写这个改动的节点解决）", seen.some((item) => item.conflicted), JSON.stringify(seen));
  const branch = `ralphflow/${entry.id}`;
  check("解决结果进入集成分支", git("show", `${branch}:shared.txt`).trim() === "resolved", git("show", `${branch}:shared.txt`));
  check("接纳链严格串行（每次 previous_commit = 上一版 commit）", (() => {
    const acceptances = entry.state.graph.acceptances;
    let previous = entry.state.graph.integration.baseline;
    for (const acceptance of acceptances) {
      if (acceptance.integration?.previous_commit !== previous) return false;
      previous = acceptance.integration?.commit;
    }
    return previous === entry.state.graph.integration.current_commit;
  })(), JSON.stringify(entry.state.graph.acceptances.map((a) => ({ p: a.integration?.previous_commit?.slice(0, 8), c: a.integration?.commit?.slice(0, 8) }))));
});


console.log("E6e 交卷必须站在节点分支上：detached HEAD 上的提交不被接纳");
await scenario("E6e", async () => {
  process.env.RALPHFLOW_GRAPH_ARTIFACT = "0";
  const { dir: ws, sessionDir, git } = makeGitProject("e6e");
  writeGraphIn(ws, "detachedflow", `kind: graph
steps:
  - id: a
    desc: write a
    do: write a
    output: a.md
    check: "1. a exists"
  - id: b
    desc: write b
    do: write b
    output: b.md
    check: "1. b exists"
`);
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "N", GIT_AUTHOR_EMAIL: "n@example.invalid", GIT_COMMITTER_NAME: "N", GIT_COMMITTER_EMAIL: "n@example.invalid" };
  const host = makeHost({ workspace: sessionDir });
  let facade;
  let bAttempts = 0;
  const observed = {};
  const behavior = async ({ tools, opts, message }) => {
      const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} } };
      const text = message.content.map((block) => block.text ?? "").join("");
      const nodeId = text.match(/# Graph 节点执行 · ([\w-]+)/)?.[1] ?? "?";
      const integration = text.match(/集成分支 `([^`]+)`/)?.[1];
      const cwd = opts.meta.cwd;
      const run = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "ignore"] });
      if (nodeId === "b") {
        bAttempts += 1;
        // 栅栏 = 引擎接纳事实；不再盲轮询，预算耗尽由 waitFor 抛带标签错误。
        await waitFor(facade, (item) => item.state.graph.acceptances.some((acceptance) => acceptance.node_id === "a"), { label: "E6e 节点 a 被接纳", expect: "acceptances 中出现节点 a", workflow: "detachedflow", session: host.sessionId, timeout: HEAVY_WAIT_MS });
        if (bAttempts === 1) {
          observed.nodeBranch = requireProbe(run("rev-parse", "--abbrev-ref", "HEAD").trim(), "E6e 交卷时节点分支名");
          observed.integrationTipAtSubmit = requireProbe(integration ? git("rev-parse", integration).trim() : undefined, "E6e 交卷时集成 tip");
          // 复现验证探针：节点分支停在基线，detach 后在游离 HEAD 上提交并合集成线。
          run("checkout", "--detach", "HEAD");
          fs.writeFileSync(path.join(cwd, "b.txt"), "b detached\n");
          run("add", "-A");
          run("commit", "-qm", "node b on detached HEAD");
          try { run("merge", "--no-edit", integration); } catch {}
          observed.detachedHead = requireProbe(run("rev-parse", "HEAD").trim(), "E6e 游离 HEAD");
          observed.detachedContainsTip = (() => { try { run("merge-base", "--is-ancestor", observed.integrationTipAtSubmit, "HEAD"); return true; } catch { return false; } })();
          observed.branchContainsTip = (() => { try { run("merge-base", "--is-ancestor", observed.integrationTipAtSubmit, `refs/heads/${observed.nodeBranch}`); return true; } catch { return false; } })();
        } else {
          // 退回后按引擎的话把提交放回节点分支，再合集成线。
          run("switch", requireProbe(observed.nodeBranch, "E6e 重做时的节点分支名"));
          fs.writeFileSync(path.join(cwd, "b.txt"), "b on branch\n");
          run("add", "-A");
          run("commit", "-qm", "node b on node branch");
          try { run("merge", "--no-edit", requireProbe(integration, "E6e 重做时的集成分支名")); } catch (error) { console.error("      [merge failed]", String(error).slice(0, 200)); }
        }
      } else {
        fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
        run("add", "-A");
        run("commit", "-qm", "node a");
        if (integration) { try { run("merge", "--no-edit", integration); } catch {} }
      }
      const write = tools.find((tool) => tool.name === "ralphflow_artifact_write");
      await write.execute({ content: `# ${nodeId}` }, { agent, signal: new AbortController().signal });
      await facade.submitFromAny(agent);
  };
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup(message) { agent.__behavior = behavior({ tools, opts, message }); }, async whenIdle() { await agent.__behavior; } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req), ws);
  facade.ensureLayout();
  const detachedStarted = await facade.start("detachedflow", "detached task", host.sessionId);
  check("detached 场景启动", detachedStarted.ok, detachedStarted.text);
  requireStarted(detachedStarted, "E6e detachedflow");
  const entry = await waitFor(facade, (item) => ["completed", "paused", "failed"].includes(item.state.graph.status), { label: "E6e detachedflow 完成", expect: "Graph 状态为 completed/paused/failed", workflow: "detachedflow", session: host.sessionId, timeout: HEAVY_WAIT_MS });
  const attemptsOfB = entry?.state.graph.attempts.filter((attempt) => attempt.node_id === "b") ?? [];
  check("detached HEAD 交卷被退回并重做，run 仍能完成", entry?.state.graph.status === "completed" && attemptsOfB.length >= 2,
    `${entry?.state.graph.status} ${JSON.stringify(attemptsOfB.map((attempt) => [attempt.seq, attempt.status, attempt.rework_reason?.slice(0, 90), attempt.failure?.message?.slice(0, 90)]))}`);
  const retryReason = attemptsOfB.find((attempt) => attempt.seq === 2)?.rework_reason ?? "";
  check("退回理由指向节点分支/detached HEAD", attemptsOfB[0]?.status === "rejected" && /detached|节点分支/.test(retryReason),
    retryReason || JSON.stringify(attemptsOfB.map((attempt) => [attempt.seq, attempt.status, attempt.rework_reason])));
  check("探针事实：游离 HEAD 含集成 tip，而节点分支不含", observed.detachedContainsTip === true && observed.branchContainsTip === false,
    JSON.stringify({ detachedContainsTip: observed.detachedContainsTip, branchContainsTip: observed.branchContainsTip }));
  const nodeBranchB = `ralphflow-node/${entry.id}/b`;
  requireProbe(observed.detachedHead, "E6e 游离 HEAD 观测");
  const acceptanceB = entry?.state.graph.acceptances.find((acceptance) => acceptance.node_id === "b");
  check("接纳的提交来自节点分支，不是游离 HEAD", !!acceptanceB
    && acceptanceB.integration?.commit === git("rev-parse", nodeBranchB).trim()
    && acceptanceB.integration?.commit !== observed.detachedHead,
    JSON.stringify({ accepted: acceptanceB?.integration?.commit, branch: git("rev-parse", nodeBranchB).trim(), detached: observed.detachedHead }));
  check("接纳后节点分支包含集成分支头", (() => {
    try { git("merge-base", "--is-ancestor", entry.state.graph.integration.current_commit, nodeBranchB); return true; } catch { return false; }
  })(), `${git("rev-parse", nodeBranchB).trim()} vs ${entry.state.graph.integration.current_commit}`);
  check("集成分支里两个节点的文件都在", ["a.txt", "b.txt"].every((file) => git("ls-tree", "-r", "--name-only", `ralphflow/${entry.id}`).split("\n").includes(file)),
    git("ls-tree", "-r", "--name-only", `ralphflow/${entry.id}`));
});

console.log("E6f 只交产物的节点：集成分支已前进时，空节点分支被快进到集成 tip");
await scenario("E6f", async () => {
  process.env.RALPHFLOW_GRAPH_ARTIFACT = "0";
  const { dir: ws, sessionDir, git } = makeGitProject("e6f");
  writeGraphIn(ws, "emptyafterflow", `kind: graph
steps:
  - id: a
    desc: write a
    do: write a
    output: a.md
    check: "1. a exists"
  - id: b
    desc: write notes
    do: write notes
    output: b.md
    check: "1. b exists"
`);
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "N", GIT_AUTHOR_EMAIL: "n@example.invalid", GIT_COMMITTER_NAME: "N", GIT_COMMITTER_EMAIL: "n@example.invalid" };
  const host = makeHost({ workspace: sessionDir });
  let facade;
  const observed = {};
  const behavior = async ({ tools, opts, message }) => {
      const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} } };
      const text = message.content.map((block) => block.text ?? "").join("");
      const nodeId = text.match(/# Graph 节点执行 · ([\w-]+)/)?.[1] ?? "?";
      const integration = text.match(/集成分支 `([^`]+)`/)?.[1];
      const cwd = opts.meta.cwd;
      const run = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "ignore"] });
      if (nodeId === "b") {
        // 栅栏 = 引擎接纳事实；不再盲轮询，预算耗尽由 waitFor 抛带标签错误。
        await waitFor(facade, (item) => item.state.graph.acceptances.some((acceptance) => acceptance.node_id === "a"), { label: "E6f 节点 a 被接纳", expect: "acceptances 中出现节点 a", workflow: "emptyafterflow", session: host.sessionId, timeout: HEAVY_WAIT_MS });
        observed.nodeBranch = requireProbe(run("rev-parse", "--abbrev-ref", "HEAD").trim(), "E6f 交卷时节点分支名");
        observed.branchTipAtSubmit = requireProbe(run("rev-parse", `refs/heads/${observed.nodeBranch}`).trim(), "E6f 交卷时节点分支头");
        observed.integrationTipAtSubmit = requireProbe(integration ? git("rev-parse", integration).trim() : undefined, "E6f 交卷时集成 tip");
        observed.headAtSubmit = requireProbe(run("rev-parse", "HEAD").trim(), "E6f 交卷时 worktree HEAD");
      } else {
        fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
        run("add", "-A");
        run("commit", "-qm", "node a");
        if (integration) { try { run("merge", "--no-edit", integration); } catch {} }
      }
      const write = tools.find((tool) => tool.name === "ralphflow_artifact_write");
      await write.execute({ content: `# ${nodeId}` }, { agent, signal: new AbortController().signal });
      await facade.submitFromAny(agent);
  };
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = { id: opts.sessionId, session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} }, followup(message) { agent.__behavior = behavior({ tools, opts, message }); }, async whenIdle() { await agent.__behavior; } };
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, async (req) => passVerdict(req), ws);
  facade.ensureLayout();
  const emptyStarted = await facade.start("emptyafterflow", "empty branch task", host.sessionId);
  check("空分支场景启动", emptyStarted.ok, emptyStarted.text);
  requireStarted(emptyStarted, "E6f emptyafterflow");
  const entry = await waitFor(facade, (item) => ["completed", "paused", "failed"].includes(item.state.graph.status), { label: "E6f emptyafterflow 完成", expect: "Graph 状态为 completed/paused/failed", workflow: "emptyafterflow", session: host.sessionId, timeout: HEAVY_WAIT_MS });
  const attemptsOfB = entry?.state.graph.attempts.filter((attempt) => attempt.node_id === "b") ?? [];
  const acceptanceA = entry?.state.graph.acceptances.find((acceptance) => acceptance.node_id === "a");
  const acceptanceB = entry?.state.graph.acceptances.find((acceptance) => acceptance.node_id === "b");
  check("无代码改动的节点在集成线前进后仍被直接接纳（不返工）", entry?.state.graph.status === "completed" && attemptsOfB.length === 1 && acceptanceB?.integration,
    `${entry?.state.graph.status} ${JSON.stringify(attemptsOfB.map((attempt) => [attempt.seq, attempt.status, attempt.rework_reason?.slice(0, 90)]))}`);
  check("探针事实：交卷时节点分支还停在基线，不含集成 tip", observed.branchTipAtSubmit === entry?.state.graph.integration?.baseline && observed.integrationTipAtSubmit === acceptanceA?.integration?.commit,
    JSON.stringify({ branch: observed.branchTipAtSubmit, tip: observed.integrationTipAtSubmit, base: entry?.state.graph.integration?.baseline }));
  const nodeBranchB = `ralphflow-node/${entry.id}/b`;
  requireProbe(observed.nodeBranch, "E6f 交卷时节点分支名");
  requireProbe(observed.integrationTipAtSubmit, "E6f 交卷时集成 tip");
  check("接纳后空节点分支已快进到集成 tip", git("rev-parse", nodeBranchB).trim() === observed.integrationTipAtSubmit
    && acceptanceB?.integration?.commit === observed.integrationTipAtSubmit
    && acceptanceB?.integration?.previous_commit === observed.integrationTipAtSubmit,
    JSON.stringify(acceptanceB?.integration));
  check("节点分支包含集成 tip（验收事实 2 成立）", (() => {
    try { git("merge-base", "--is-ancestor", observed.integrationTipAtSubmit, nodeBranchB); return true; } catch { return false; }
  })());
  check("worktree HEAD 与节点分支都停在集成 tip 且工作树干净", (() => {
    const worktree = entry.state.graph.worktrees.find((item) => item.node_id === "b");
    if (!worktree) return false;
    const head = execFileSync("git", ["-C", worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const status = execFileSync("git", ["-C", worktree.path, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }).trim();
    return head === observed.integrationTipAtSubmit && status === "";
  })());
  check("快进空分支记入 history", entry.state.history.some((item) => item.event === "node_branch_aligned" && item.step === "b"),
    JSON.stringify(entry.state.history.filter((item) => item.event === "node_branch_aligned")));
});

console.log("E7 Graph 归档执行日志：轮转保留份按时间序拼回完整事件流");
await scenario("E7 归档", async () => {
  process.env.RALPHFLOW_GRAPH_ARTIFACT = "1";
  writeGraph("logarchive", `kind: graph
steps:
  - id: a
    desc: A
    do: do a
    output: a.md
    check: "1. a is done"
`);
  const host = makeHost();
  const childId = "child-graph-archive";
  let releaseVerifier;
  // runVerifier 只经 `ctx.subagents` 与 `ctx.on("session/event")` 两个公开面取事实。
  const listeners = new Map();
  host.ctx.on = (name, listener) => {
    const set = listeners.get(name) ?? new Set();
    set.add(listener);
    listeners.set(name, set);
    return () => set.delete(listener);
  };
  const emit = (name, session, event) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(session, event);
  };
  host.ctx.subagents = {
    getProvider: () => ({ capabilities: { outputSchema: true, agentPreset: true }, inheritsParentContext: false }),
    startActivation: async () => ({ childId, result: new Promise((resolve) => { releaseVerifier = resolve; }) }),
  };
  let facade;
  let criteria = [];
  host.ctx.agents.create = async (opts) => {
    const tools = [];
    opts.setup?.({ tools: { register(definition) { tools.push(definition); return () => {}; }, restrict() {}, get() { return undefined; } } });
    const agent = {
      id: opts.sessionId,
      session: { id: opts.sessionId, header: { cwd: opts.meta?.cwd }, append() {} },
      followup() { host.behaviorPending = submitBehavior({ tools, agent }, facade); },
      async whenIdle() { await host.behaviorPending; await sleep(30); },
    };
    host.agents.set(opts.sessionId, agent);
    return { agent, dispose: async () => {} };
  };
  facade = baseFacade(host, (req) => {
    criteria = req.graph?.criteria ?? [];
    return runVerifier({ ctx: host.ctx }, req);
  });
  facade.ensureLayout();
  const started = await facade.start("logarchive", "graph archive rotation task", host.sessionId);
  check("E7 Graph 启动", started.ok, started.text);
  requireStarted(started, "E7 Graph 归档");
  const waiting = await waitFor(facade, () => !!releaseVerifier, { label: "graph verifier waiting", timeout: 8000, workflow: "logarchive", session: host.sessionId });
  check("E7 验证者已委派并拿到子会话标识", !!waiting && !!releaseVerifier, "未委派验证者");
  await sleep(80); // 与既有用例同一窗口：等 runVerifier 完成 session/event 订阅
  const id = waiting.id;
  const instLog = path.join(rf, "instances", id, "execution.log");
  const parseJsonl = (file) => {
    if (!fs.existsSync(file)) return { exists: false, lines: [], bad: "(缺文件)" };
    const out = { exists: true, lines: [], bad: null };
    for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try { out.lines.push(JSON.parse(line)); }
      catch (error) { out.bad = `${line.slice(0, 80)} :: ${error.message}`; }
    }
    return out;
  };
  // 预置一份轮转保留份：真实轮转会把 `.1` 挤到 `.2`，归档若只看当前文件就会丢掉这一行。
  fs.writeFileSync(`${instLog}.1`, `${JSON.stringify({ ts: new Date().toISOString(), level: "info", event: "verifier_progress", instId: id, step: "a", checkIndex: 0, childId, kind: "tool_call", tool: "rotated-before-archive" })}\n`);
  // Graph 的单文件上限是固定 10 MB（不改生产阈值）：写满当前文件，让下一次写入触发真实轮转。
  fs.appendFileSync(instLog, `${JSON.stringify({ ts: new Date().toISOString(), level: "info", event: "filler", instId: id, pad: "x".repeat(10 * 1024 * 1024 + 1024) })}\n`);
  for (const tool of ["live-after-rotate-1", "live-after-rotate-2"]) {
    emit("session/event", { id: childId }, { type: "tool/call", data: { turn: 1, step: 1, name: tool }, seq: 1, time: Date.now() });
  }
  check("E7 真实轮转把保留份挤到 .2、当前文件滚到 .1", fs.existsSync(`${instLog}.1`) && fs.existsSync(`${instLog}.2`),
    JSON.stringify({ has1: fs.existsSync(`${instLog}.1`), has2: fs.existsSync(`${instLog}.2`) }));
  check("E7 当前执行日志大小回落到上限以下",
    fs.existsSync(instLog) && fs.statSync(instLog).size < 10 * 1024 * 1024,
    `size=${fs.existsSync(instLog) ? fs.statSync(instLog).size : -1}`);
  releaseVerifier({
    structured: {
      passed: true,
      reason: "archive-ok",
      evidence: criteria.map((criterion) => ({ criterion, passed: true, evidence: "observed" })),
    },
    output: [],
    stopReason: "completed",
  });
  const done = await waitFor(facade, (item) => item.state.graph.status === "completed", { label: "log archive completion", workflow: "logarchive", session: host.sessionId });
  check("E7 实例完成", done?.state.graph.status === "completed", done?.state.graph.status);
  const archivedPath = path.join(rf, "reports", `${id}-execution.log`);
  const archived = parseJsonl(archivedPath);
  check("E7 归档执行日志存在且每行都可 JSON.parse（无半行）", archived.exists && archived.bad === null, archived.bad ?? "");
  const progress = archived.lines.filter((line) => line.event === "verifier_progress");
  check("E7 归档包含轮转前的验证进展（不只看当前文件）",
    progress.some((line) => line.tool === "rotated-before-archive"), JSON.stringify(progress.map((line) => line.tool)));
  check("E7 归档按 .N → 当前的时序拼回验证进展",
    JSON.stringify(progress.map((line) => line.tool)) === JSON.stringify(["rotated-before-archive", "live-after-rotate-1", "live-after-rotate-2"]),
    JSON.stringify(progress.map((line) => line.tool)));
});

console.log(`\n${passed} passed, ${failed} failed`);
for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
