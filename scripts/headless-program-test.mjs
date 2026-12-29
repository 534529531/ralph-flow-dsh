// #60：真实的一次性 dsh 进程。只替换模型 HTTP 端点，保留宿主退出和 spawn 子会话生命周期。
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const cli = path.resolve(import.meta.dirname, "../node_modules/@deepseek-ai/dsh/lib/bin.js");
const plugin = path.resolve(import.meta.dirname, "../lib/index.js");
const verdict = "独立验证已核对交付物";

// Messages SSE，继续工具返回后主会话用一条文本结束回合。
function reply(res, model, id, name, input, text = "已恢复") {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  emit("message_start", { message: {
    id: `msg_${id}`, type: "message", role: "assistant", model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 },
  } });
  if (name) {
    emit("content_block_start", { index: 0, content_block: { type: "tool_use", id: `call_${id}`, name, input: {} } });
    emit("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
  } else {
    emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    emit("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  }
  emit("content_block_stop", { index: 0 });
  emit("message_delta", { delta: { stop_reason: name ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
  emit("message_stop");
  res.end();
}

async function run(t, command, checks, { previous, overlay = [] } = {}) {
  const root = previous?.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "rf-headless-"));
  const cwd = path.join(root, "repo");
  const home = path.join(root, "home");
  const workflows = path.join(home, "ralph-flow", "workflows");
  const stateDir = path.join(root, "state");
  const patch = path.join(root, "overlay.yml");
  const marker = path.join(cwd, "checked");
  if (!previous) {
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
  } else {
    fs.unlinkSync(marker);
  }
  fs.mkdirSync(workflows, { recursive: true });
  fs.writeFileSync(path.join(workflows, "build.yaml"), JSON.stringify({ steps: [{
    id: "implement", desc: "实现", do: "完成任务后交卷。", input: "任务", output: "交付物",
    check_command: command, on_pass: "done", on_fail: "implement", max_fail_count: 1, ...checks,
  }] }));
  fs.writeFileSync(patch, JSON.stringify([
    { id: "session-title-llm", disabled: true },
    ...overlay,
    { insert: [{ id: "ralphflow", name: plugin, config: { ignoreWorkspaceWorkflows: true, stateDir } }] },
  ]));

  const calls = [];
  const server = http.createServer(async (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, tools, messages } = JSON.parse(body);
    const names = (tools ?? []).map(tool => tool.name);
    const verifier = JSON.stringify(messages).includes("<promise-check>") && !names.includes("ralphflow_start");
    if (previous && !verifier && calls.length) {
      reply(res, model, "end");
      return;
    }
    if (verifier && calls.length < 5) {
      calls.push({ name: "verifier", checked: fs.existsSync(marker) });
      reply(res, model, calls.length, undefined, undefined, `${verdict}\n<promise-check>true</promise-check>`);
      return;
    }
    const [name, input] = previous ? ["ralphflow_continue", { instance: previous.terminal.instanceId }]
      : calls.length === 0 ? ["ralphflow_start", { workflow: "build", task: "测试交卷" }]
      : ["ralphflow_submit", { unfinished: [] }];
    if (!names.includes(name) || calls.length >= 5) {
      res.writeHead(400).end("unexpected request");
      return;
    }
    calls.push({ name, checked: fs.existsSync(marker) });
    reply(res, model, calls.length, name, input);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, "--profile", "headless", "--patch", patch, "--json", previous ? "继续 build" : "启动 build 并交卷",
  ], {
    cwd, timeout: 30000,
    env: {
      HOME: root, DSH_HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}`, DEEPSEEK_API_KEY: "test-only",
    },
  });
  const reports = path.join(stateDir, "reports");
  const files = fs.readdirSync(reports).filter(f => f.endsWith(".json"));
  assert.equal(files.length, 1, stdout);
  const terminal = JSON.parse(fs.readFileSync(path.join(reports, files[0]), "utf8"));
  const initial = previous ? ["ralphflow_continue"] : ["ralphflow_start", "ralphflow_submit"];
  assert.deepEqual(calls.slice(0, initial.length).map(c => c.name), initial);
  if (command) assert.equal(fs.readFileSync(marker, "utf8"), "ran");
  return { root, terminal, requests: calls.slice(initial.length) };
}

function assertCompleted(terminal) {
  assert.equal(terminal.status, "done");
  assert.equal(terminal.pauseReason, null);
  assert.ok(fs.readFileSync(terminal.reportPath, "utf8").includes(verdict));
}

const check = { check: "核对交付物。" };
const voting = { check_voting: [{ check: "核对功能。" }, { check: "核对边界。" }] };
const writeMarker = 'require("node:fs").writeFileSync("checked", "ran")';

test("单次无头交卷：程序写入标记后发起独立验证，报告包含其判定", async t => {
  const { terminal, requests } = await run(t, [process.execPath, "-e", writeMarker], check);
  assert.deepEqual(requests, [{ name: "verifier", checked: true }], JSON.stringify(terminal));
  assertCompleted(terminal);
});

test("程序非零退出：达到一次失败上限即暂停，本轮不委派验证者", async t => {
  const { terminal, requests } = await run(t, [process.execPath, "-e", writeMarker + "; process.exit(2)"], check);
  assert.deepEqual(requests, []);
  assert.equal(terminal.status, "paused");
  assert.equal(terminal.pauseReason, "max_failures");
  assert.equal(terminal.reportPath, null);
});

test("仅配置 check：独立验证仍能在同一进程中完成", async t => {
  const { terminal, requests } = await run(t, undefined, check);
  assert.deepEqual(requests, [{ name: "verifier", checked: false }]);
  assertCompleted(terminal);
});

test("程序通过后交给两位独立验证者投票", async t => {
  const { terminal, requests } = await run(t, [process.execPath, "-e", writeMarker], voting);
  assert.deepEqual(requests, Array(2).fill({ name: "verifier", checked: true }));
  assertCompleted(terminal);
});

test("程序失败后返工重交，仅为通过的第二轮发起独立验证", async t => {
  const once = `if (!require("node:fs").existsSync("checked")) { ${writeMarker}; process.exit(1); }`;
  const { terminal, requests } = await run(t, [process.execPath, "-e", once], { ...check, max_fail_count: 2 });
  assert.deepEqual(requests, [
    { name: "ralphflow_submit", checked: true },
    { name: "verifier", checked: true },
  ]);
  assertCompleted(terminal);
});

test("暂停后在新进程继续：等重跑的程序交接后再结束主回合", async t => {
  const paused = await run(t, [process.execPath, "-e", writeMarker + "; process.exit(1)"], check);
  assert.equal(paused.terminal.pauseReason, "max_failures");
  const retry = [process.execPath, "-e", `setTimeout(() => { ${writeMarker} }, 250)`];
  const { terminal, requests } = await run(t, retry, check, { previous: paused });
  assert.deepEqual(requests, [{ name: "verifier", checked: true }], JSON.stringify(terminal));
  assert.equal(terminal.instanceId, paused.terminal.instanceId);
  assertCompleted(terminal);
});

for (const command of [undefined, [process.execPath, "-e", writeMarker]]) {
  test(`子会话限额为 1 时，两张票都能完成（${command ? "带程序验证" : "仅投票"}）`, async t => {
    const overlay = [{ id: "subagent", config: { maxActiveSubagents: 1 } }];
    const { terminal, requests } = await run(t, command, voting, { overlay });
    assert.deepEqual(requests, Array(2).fill({ name: "verifier", checked: !!command }), JSON.stringify(terminal));
    assertCompleted(terminal);
  });
}
