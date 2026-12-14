#!/usr/bin/env node
/**
 * 状态流的两种结局（工单 #55，User Story 22）。
 *
 * 判据：
 * 1. 宿主正常关闭状态流（终结 EOF）→ 连接进入终结离线，文案不再宣称“正在重新同步”；
 * 2. 可重连的物理断连 → 保留最后状态，文案明确“正在重新同步”，重连后恢复实时；
 * 3. 两种结局共用 `connectionNotice` 的同一判定，不靠错误字符串猜状态。
 *
 * 接缝：真实 `RemoteStream` / `RemoteSnapshotStream` + 受控 `ralphflowStatus.watch`
 * 生成器；只替换宿主 opener，不 mock 连接生命周期本身。
 */
import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { RemoteStream } from "../node_modules/@deepseek-ai/dsh-api-gateway/lib/types/client/remote-stream.js";
import { RemoteSnapshotStream } from "../node_modules/@deepseek-ai/dsh-api-gateway/lib/types/client/snapshot-stream.js";
import { RemoteStreamSocketLostError } from "../node_modules/@deepseek-ai/dsh-api-gateway/lib/types/client/stream-client.js";
import { connectionNotice } from "../lib/client/connection.js";

const bundle = await build({ entryPoints: ["src/client/status-source.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", external: ["@deepseek-ai/dsh-api-gateway/client"] });
const module = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, AbortController, AbortSignal,
  require: () => ({ RemoteSnapshotStream }) });
const { createStatusSource } = module.exports;

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const status = (failures) => ({ id: "run", workflow: "loop", task: "验收", step: "a", stage: "executing", hint: "等待交卷",
  failures, maxFailures: 3, updatedAt: "now", report: null, steps: [], votes: [], recent: [] });
const frame = (kind, failures) => ({ kind, sessionId: "owner", status: status(failures), error: null });

/**
 * One host stream opener under explicit control: it can end normally, lose its
 * physical socket, or deliver another frame. The generation source lets a
 * socket-loss retry wait for the replacement generation like the real host.
 */
function harness() {
  let latest = frame("snapshot", 0);
  let opened = 0;
  let mode = "wait";
  let wake;
  let generation = "host";
  const listeners = new Set();
  const queues = [];
  const generationSource = {
    getSnapshot: () => generation,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const ctx = {
    remote: {
      $stream: (options) => new RemoteStream({ generation: generationSource }, options),
      ralphflowStatus: {
        async *watch(sid, signal) {
          assert.equal(sid, "owner");
          opened++;
          yield latest;
          const pending = [];
          queues.push({ push(value) { pending.push(value); wake?.(); } });
          while (!signal.aborted) {
            if (mode === "end") return;
            if (mode === "drop") {
              mode = "wait";
              throw new RemoteStreamSocketLostError("socket lost", generation);
            }
            if (!pending.length) await new Promise((resolve) => { wake = resolve; if (signal.aborted) resolve(); });
            wake = undefined;
            if (signal.aborted) return;
            if (mode === "end") return;
            if (mode === "drop") {
              mode = "wait";
              throw new RemoteStreamSocketLostError("socket lost", generation);
            }
            if (pending.length) yield pending.shift();
          }
        },
      },
    },
  };
  return {
    source: createStatusSource(ctx, "owner"),
    setMode: (next) => { mode = next; },
    wake: () => wake?.(),
    setLatest: (next) => { latest = next; },
    queues,
    opened: () => opened,
    advanceGeneration() {
      generation = "host-2";
      for (const listener of listeners) listener();
    },
  };
}

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

console.log("A 宿主正常关闭状态流（终结 EOF）");
{
  const run = harness();
  const off = run.source.subscribe(() => {});
  await tick();
  check("起流后处于实时", () => assert.equal(run.source.getSnapshot().connection, "live"));
  run.setMode("end");
  run.wake();
  await tick(40);
  check("终结 EOF 后进入终结离线，不停留在连接中", () => {
    assert.equal(run.source.getSnapshot().connection, "ended");
    assert.equal(connectionNotice(run.source.getSnapshot().connection).terminal, true);
  });
  check("终结文案明确流已结束，不再说正在重新同步", () => {
    const notice = connectionNotice(run.source.getSnapshot().connection);
    assert.match(notice.message, /状态流已结束/);
    assert.doesNotMatch(notice.message, /重新同步/);
  });
  check("终结后保留最后确认状态", () => assert.equal(run.source.getSnapshot().status.failures, 0));
  off(); run.source.dispose(); await tick();
}

console.log("B 可重连断连继续重同步，并在新宿主代际恢复");
{
  const run = harness();
  const off = run.source.subscribe(() => {});
  await tick();
  assert.equal(run.source.getSnapshot().connection, "live");
  run.setMode("drop");
  run.wake();
  await tick(40);
  check("物理断连进入可恢复离线", () => {
    assert.equal(run.source.getSnapshot().connection, "offline");
    assert.equal(connectionNotice(run.source.getSnapshot().connection).reconnecting, true);
  });
  check("可恢复断连显示正在重新同步", () => {
    assert.match(connectionNotice(run.source.getSnapshot().connection).message, /正在重新同步/);
  });
  check("断连期间保留最后确认状态", () => assert.equal(run.source.getSnapshot().status.failures, 0));
  run.advanceGeneration();
  await tick(60);
  check("新代际到达后恢复实时", () => assert.equal(run.source.getSnapshot().connection, "live"));
  run.queues.at(-1).push(frame("update", 1));
  await tick();
  check("恢复后继续接收增量", () => assert.equal(run.source.getSnapshot().status.failures, 1));
  off(); run.source.dispose(); await tick();
}

console.log("C 两处横幅共用同一判定");
{
  check("offline 与 ended 是互斥结局", () => {
    const offline = connectionNotice("offline");
    const ended = connectionNotice("ended");
    assert.equal(offline.terminal, false);
    assert.equal(ended.reconnecting, false);
    assert.notEqual(offline.message, ended.message);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
