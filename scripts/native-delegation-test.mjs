/**
 * 委派生命周期：跟随 dsh 原生能力，不设 ralphflow 自造的超时。
 *
 * 设计取舍（作者定案）：我们用的是宿主的原生委派能力，就该跟随它的契约。
 * dsh 沿革：subagent / subagent-in-process-driver / agent-loop 对整次子代理运行
 * **都不设上界**；上层只提供请求级防护（dsh-llm-deepseek 的 streamIdleTimeoutMs
 * 空闲看门狗，默认 5min，收到 chunk 即重新计时）。宿主在迭代（更完善的取消/看门狗），
 * 跟随它才能吃到迭代红利；自造超时反而会与其契约脱节。
 *
 * 本文件断言「我们与原生契约一致」的四件事：
 *   1. 委派只传 dsh 要求的取消句柄（signal），不注入自造超时；
 *   2. 取消（cancel/实例结束）能真正中止在飞验证者：发布后经 `dispose()`，启动窗口期在句柄返回时立即销毁；
 *   3. 验证者结果原样交给判定解析（structured 优先，文本兜底，fail-closed）；
 *   4. 后端按配置名解析、按能力校验（全新上下文 + Agent Preset），绝不落到 `fork` 或旧版身份通道。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine, voterCountOf } from "../lib/engine.js";
import { runVerifier, parseVerdict, selectBackend, VERIFIER_PERSONA, VERIFIER_PRESET_ID } from "../lib/verify.js";
import { verifierPresetDefinition } from "../lib/verifier-preset.js";

import { deliveryPorts } from "./helpers/ports.mjs";
// HOME 隔离（任务书 §4 工作协议）：测试绝不读写真实 ~/.dsh（索引/全局工作流目录都在这里）。
// 必须在 createEngine / apply 之前设置，因为引擎在创建时解析 os.homedir()。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ralphflow-home-"));
fs.mkdirSync(path.join(process.env.HOME, ".dsh"), { recursive: true });


let pass = 0, fail = 0;
const check = (n, c, e = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.error(`  ✗ ${n} ${e}`); } };
const sleep = (ms = 60) => new Promise((r) => setTimeout(r, ms));

console.log("D1 委派请求只带 dsh 契约字段，不注入自造超时");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-native-"));
  let captured = null;
  const ctx = {
    subagents: {
      getProvider: () => ({ capabilities: { outputSchema: true, agentPreset: true }, inheritsParentContext: false }),
      startActivation: async (spec) => {
        captured = spec;
        return { childId: "child", result: Promise.resolve({ output: [], structured: { passed: true, reason: "ok" }, stopReason: "completed" }) };
      },
    },
    tools: { schemas: () => [{ name: "read" }] },
    agents: { get: () => undefined },
  };
  const e = createEngine(ws, { ...deliveryPorts(), verify: (r) => runVerifier({ ctx }, r), log: () => {} });
  e.ensureLayout();
  const startRes = e.start("loop", "原生字段", "d1");

  // ── §1.7 产出目录：DO 与 CHECK 提示词都注入，且验证者按相对路径读得到 ──────
  // 目录名 = 任务摘要 slug + instId 尾段，可能含中文/emoji，故用宽松的相对路径正则。
  const relRe = /\.dsh\/ralph-flow\/artifacts\/[^/`\s]+/;
  check("DO 提示词含落点行 + 工作区相对路径", startRes.text.includes("## 落点") && relRe.test(startRes.text), startRes.text.slice(-260));
  const relFromDo = startRes.text.match(relRe)?.[0];
  // 先把真实产出写进去，再交卷 —— 它必须在实例销毁后原样存活。
  if (relFromDo) fs.writeFileSync(path.join(ws, relFromDo, "summary.md"), "verified-by-check\n", "utf-8");

  e.onSubmit("d1", "完成");
  await sleep(120);

  check("委派已发出", !!captured);
  check("带 dsh 要求的取消句柄 signal", captured?.signal instanceof AbortSignal);
  check("未注入自造超时字段（timeoutMs/deadline/timeout）",
    !("timeoutMs" in (captured ?? {})) && !("deadline" in (captured ?? {})) && !("timeout" in (captured ?? {})) && !("controller" in (captured ?? {})),
    JSON.stringify(Object.keys(captured ?? {})));

  // 验证契约只有工作流步骤一种：结构化判定字段只有 passed / reason，逐条证据与节点/尝试标识已删除。
  const schema = captured?.request?.outputSchema;
  check("结构化判定 schema 只要求 passed / reason",
    schema?.type === "object" && JSON.stringify(schema.required) === JSON.stringify(["passed", "reason"]) &&
      Object.keys(schema.properties ?? {}).sort().join(",") === "passed,reason" &&
      !("evidence" in (schema?.properties ?? {})) && !("nodeId" in (schema?.properties ?? {})) && !("attemptId" in (schema?.properties ?? {})),
    JSON.stringify(schema));

  const prompt = captured?.request?.prompt?.[0]?.text ?? "";
  check("CHECK 提示词含本步上下文与落点行", prompt.includes("## 本步上下文") && prompt.includes("## 落点"));
  check("CHECK 提示词含交付物（DO 的 output 承诺）", prompt.includes("交付物") && prompt.includes("实现的代码/文件"), prompt.slice(0, 400));
  // 回归：验证者曾被副本带偏（RA2 取证原文把「产出目录 summary.md 与仓库 summary.md 逐字节相同」
  // 判成了正确）。CHECK 必须写明落点边界，并明说工作目录里的副本是落点错误、不算满足。
  check("CHECK 提示词写明过程记录/交付物落点边界",
    prompt.includes("过程记录") && prompt.includes("交付物") && prompt.includes("明确路径"), prompt.slice(0, 600));
  check("CHECK 提示词明说工作目录里的副本不算满足",
    prompt.includes("副本") && prompt.includes("不算满足"), prompt.slice(0, 600));
  const rel = prompt.match(relRe)?.[0];
  check("CHECK 提示词含工作区相对产出路径", !!rel, prompt.slice(0, 300));
  check("DO/CHECK 指向同一个产出目录", !!rel && rel === relFromDo, JSON.stringify({ rel, relFromDo }));
  if (rel) {
    const abs = path.join(ws, rel);
    const seen = fs.readFileSync(path.join(abs, "summary.md"), "utf-8");
    check("验证者按该相对路径读得到产出（继承会话工作区，无需额外权限）", seen.includes("verified-by-check"));
    check("实例销毁后非空产出目录与文件原样保留", fs.existsSync(path.join(abs, "summary.md")));
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log("\nD2 取消能真正中止在飞验证者（原生取消语义）");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-cancel-"));
  let aborted = false;
  let resolveVerify;
  const e = createEngine(ws, {
    ...deliveryPorts(),
    verify: (req) => new Promise((resolve) => {
      resolveVerify = resolve;
      req.signal.addEventListener("abort", () => { aborted = true; resolve({ check_index: req.checkIndex, step_id: req.step.id, ts: new Date().toISOString(), status: "infra", reason: "已中止" }); });
    }),
    log: () => {},
  });
  e.ensureLayout();
  const sid = "d2";
  e.start("loop", "取消中止", sid);
  const iid = e.listInstances().at(-1).id;
  e.onSubmit(sid, "完成");
  await sleep(80);
  // 内置 loop 是多验证者投票步：一次交卷并发 N 笔委派（每票一笔），取消要**全部**传播
  check("验证在飞（每票一笔并发委派）", e.readState(iid).delegations.length === voterCountOf(e.loadWorkflow("loop").def.steps[0]));

  e.cancelInstance(sid, undefined, "用户中止");
  await sleep(80);
  check("取消真正传播到在飞验证者（signal aborted）", aborted);
  const reportPath = path.join(ws, ".dsh", "ralph-flow", "reports", `${iid}.md`);
  const report = fs.readFileSync(reportPath, "utf-8");
  check("实例已取消并销毁", e.readState(iid) === null && !fs.existsSync(e.instanceDir(iid)));
  check("取消报告已归档且状态为「取消」", /状态：\*\*取消\*\*/.test(report), report.slice(0, 200));
  check("取消后不再出现在活跃实例列表", !e.listInstances().some((i) => i.id === iid));
  void resolveVerify;
  // 单根模型：取消即从本工作区的 instances/ 消失（上面已断言），没有索引要复核
  check("取消后本工作区实例目录已消失", !fs.existsSync(e.instanceDir(iid)));
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log("\nD3 判定解析：structured 优先，文本兜底，解析不出 → infra（fail-closed）");
{
  const sid = "loop";
  const v1 = parseVerdict({ structured: { passed: false, reason: "证据不足" } }, sid, 0);
  check("structured 优先且尊重 passed=false", v1.status === "failed" && v1.reason === "证据不足");

  const v2 = parseVerdict({ output: [{ type: "text", text: "取证过程…\n<promise-check>true</promise-check>" }] }, sid, 0);
  check("文本标签兜底（原生 structured 不可用时）", v2.status === "passed", v2.status);

  const v3 = parseVerdict({ output: [{ type: "text", text: "我觉得还行吧" }] }, sid, 0);
  check("解析不出判定 → infra（绝不默认通过）", v3.status === "infra", v3.status);

  const v4 = parseVerdict({ output: [], stopReason: "aborted" }, sid, 0);
  check("中止/无输出 → infra", v4.status === "infra", v4.status);
}

console.log("\nD4 验证者判定通道：原生 structured 优先，文本标记仅在降级时要求；角色说明经 Agent Preset 的 persona 行传入");
{
  let captured = null;
  const ALL = { outputSchema: true, agentPreset: true };
  const mk = (caps = ALL) => ({
    subagents: {
      getProvider: () => ({ capabilities: caps, inheritsParentContext: false }),
      startActivation: async (spec) => {
        captured = spec;
        return { childId: "c", result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }) };
      },
    },
    tools: { schemas: () => [{ name: "read" }] },
    agents: { get: () => undefined },
  });
  const wf = { name: "loop", steps: [{ id: "s", check: "核对 X" }], manual_step: [], warnings: [] };
  const req = () => ({ instId: "t", step: wf.steps[0], workflow: wf, userTask: "u", checkIndex: 0, artifactsRelDir: ".dsh/ralph-flow/artifacts/t", signal: new AbortController().signal });

  await runVerifier({ ctx: mk({ outputSchema: true, agentPreset: true }) }, req());
  const p1 = captured.request.prompt[0].text;
  check("structured 可用 → 传 outputSchema", !!captured.request.outputSchema);
  check("structured 可用 → 要求 structured_output 工具", /structured_output/.test(p1));
  check("structured 可用 → **不再**要求 <promise-check> 文本标记", !/promise-check/.test(p1));

  await runVerifier({ ctx: mk({ outputSchema: false, agentPreset: true, agentOptions: true, depthLimit: true }) }, req());
  const p2 = captured.request.prompt[0].text;
  check("structured 不可用 → 不传 outputSchema", !captured.request.outputSchema);
  check("structured 不可用 → 降级要求文本标记", /promise-check/.test(p2));

  // 角色说明只有一份、且经 Agent Preset 的 persona 行传入；任务消息正文只留事实
  await runVerifier({ ctx: mk() }, req());
  const p3 = captured.request.prompt[0].text;
  check("委派选择 ralphflow-verifier preset（0.2.1-rc.2+ 的 persona/工具面通道）", captured.request.agentPreset === VERIFIER_PRESET_ID, String(captured.request.agentPreset));
  check("不再逐请求传 persona/toolFilter（宿主已删除这两个入口）", !("persona" in captured.request) && !("toolFilter" in captured.request), JSON.stringify(Object.keys(captured.request)));
  const preset = verifierPresetDefinition();
  const personaRow = preset.plugins.find((row) => row.id === "persona");
  check("preset 的 persona 行承载验证者角色说明（单一来源）", personaRow?.config?.prefix === VERIFIER_PERSONA, JSON.stringify(personaRow?.config).slice(0, 80));
  const fsRow = preset.plugins.find((row) => row.id === "tool-fs");
  check("preset 不提供 write/edit（只读工具面）", fsRow?.config?.write === false && fsRow?.config?.edit === false && fsRow?.config?.read === true, JSON.stringify(fsRow?.config));
  check("preset 不挂任何写工具行", !preset.plugins.some((row) => /tool-fs|tool-bash|tool-pwsh/.test(row.id) && row.config?.write === true) &&
    preset.plugins.some((row) => row.id === "tool-bash") && preset.plugins.some((row) => row.id === "tool-fs-search"), JSON.stringify(preset.plugins.map((row) => row.id)));
  check("任务消息正文不再拼入角色说明（不重复表达）", !p3.includes(VERIFIER_PERSONA) && !p3.includes("你是严格、独立、对抗性的检查者"), p3.slice(0, 100));
  check("步骤 check 仍完整到达验证者", p3.includes("## 检查依据") && p3.includes("核对 X"), p3.slice(0, 200));
  check("验证请求不含执行者交卷摘要", !("submitSummary" in captured.request) && !/执行者交卷摘要/.test(p3), JSON.stringify(Object.keys(captured.request)));
  // 模型覆盖经 DSH 原生 agentOptions 传给验证者；没有覆盖时不传（宿主继承父级 = 发起会话当前模型）
  await runVerifier({ ctx: mk() }, { ...req(), model: { providerID: "openai", modelID: "gpt-5" } });
  check("模型覆盖经原生 agentOptions 传递（不由提示词要求模型自切）", captured.request.agentOptions?.provider === "openai" && captured.request.agentOptions?.model === "gpt-5", JSON.stringify(captured.request.agentOptions));
  await runVerifier({ ctx: mk() }, req());
  check("没有模型覆盖 → 不传 agentOptions（宿主 resolveChildAgentOptions 继承父级）", !("agentOptions" in captured.request), JSON.stringify(Object.keys(captured.request)));
  // 旧版 persona/toolFilter 通道已随宿主移除：只声明旧能力 → fail-closed，绝不回退。
  {
    let legacyStarts = 0;
    const legacyCtx = mk({ outputSchema: true, persona: true, toolFilter: true });
    legacyCtx.subagents.startActivation = undefined;
    legacyCtx.subagents.start = async () => {
      legacyStarts += 1;
      return { id: "legacy", result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }) };
    };
    const v = await runVerifier({ ctx: legacyCtx }, req());
    check("旧版 persona/toolFilter 后端（无 agentPreset）→ infra，不产生通过判定", v.status === "infra", JSON.stringify(v));
    check("旧版后端 → 不再调用已删除的 start 入口（零次）", legacyStarts === 0, `legacyStarts=${legacyStarts}`);
    check("infra 理由点名缺失的 agentPreset 能力", /agentPreset/.test(v.reason), v.reason);
  }
  // 已删除的 `tools.schemas()` 绝不能再被调用：测试替身调用即抛错。
  {
    let schemaCalls = 0;
    const noSchemas = mk();
    noSchemas.tools = { schemas: () => { schemaCalls += 1; throw new Error("tools.schemas() 已随宿主移除，不得调用"); } };
    const v = await runVerifier({ ctx: noSchemas }, req());
    check("验证委派不再调用宿主已移除的 tools.schemas()", schemaCalls === 0, `schemaCalls=${schemaCalls}`);
    check("缺少 schemas 时仍能正常委派", v.status === "passed", JSON.stringify(v));
  }
}

console.log("\nD4B 双形状载荷：rc.3 只读顶层、rc.5 只读 request，同一份 spec 两端都能启动");
{
  const wf = { name: "loop", steps: [{ id: "s", check: "核对 X" }], manual_step: [], warnings: [] };
  const parentAgent = { id: "session-owner" };
  const req = () => ({
    instId: "t", step: wf.steps[0], workflow: wf, userTask: "u", checkIndex: 0,
    artifactsRelDir: ".dsh/ralph-flow/artifacts/t", signal: new AbortController().signal,
    ownerSession: parentAgent.id,
    model: { providerID: "openai", modelID: "gpt-5" },
  });
  const CAPS = { outputSchema: true, agentPreset: true, agentOptions: true };
  /**
   * 假宿主：`read(spec)` 模拟对应版本的 startActivation —— rc.3 只读 spec 顶层，
   * rc.5 只读 spec.request。它**不**把另一形状当回退，这样测试才能证明两端各自够用。
   */
  const host = (read) => {
    let full = null;
    let seen = null;
    const ctx = {
      subagents: {
        getProvider: () => ({ capabilities: CAPS, inheritsParentContext: false }),
        startActivation: async (spec) => {
          full = spec;
          seen = read(spec);
          return { childId: "c", result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }) };
        },
      },
      tools: { schemas: () => [{ name: "read" }] },
      agents: { get: (id) => (id === parentAgent.id ? parentAgent : undefined) },
    };
    return { ctx, seen: () => seen, full: () => full };
  };
  const complete = (r) => r?.parent === parentAgent &&
    r?.prompt?.[0]?.text?.includes("## 检查依据") &&
    r?.agentPreset === VERIFIER_PRESET_ID &&
    r?.outputSchema?.type === "object" &&
    r?.agentOptions?.provider === "openai" && r?.agentOptions?.model === "gpt-5";
  const fields = ({ parent, prompt, agentPreset, outputSchema, agentOptions }) =>
    ({ parent, prompt, agentPreset, outputSchema, agentOptions });

  // rc.3 形状：宿主只读 spec 顶层（0.2.2-rc.3 把 request 拍平后的签名）。
  const rc3 = host((spec) => fields(spec));
  const v3 = await runVerifier({ ctx: rc3.ctx }, req());
  check("rc.3 形状宿主（只读顶层）拿到完整参数并成功启动",
    v3.status === "passed" && complete(rc3.seen()), JSON.stringify({ status: v3.status, seen: Object.keys(rc3.seen() ?? {}) }));

  // rc.5 形状：宿主只读 spec.request（0.2.1-rc.5 的嵌套签名）。
  const rc5 = host((spec) => spec.request);
  const v5 = await runVerifier({ ctx: rc5.ctx }, req());
  check("rc.5 形状宿主（只读 request）拿到完整参数并成功启动",
    v5.status === "passed" && complete(rc5.seen()), JSON.stringify({ status: v5.status, seen: Object.keys(rc5.seen() ?? {}) }));

  // 同一份载荷的顶层与 request 必须逐项一致：以后新增字段只改一处会被这里抓住。
  const top = fields(rc5.full() ?? {});
  const nested = fields(rc5.full()?.request ?? {});
  const fieldNames = ["parent", "prompt", "agentPreset", "outputSchema", "agentOptions"];
  check("payload 顶层与 request 内的任务字段逐项一致",
    fieldNames.every((k) => JSON.stringify(top[k]) === JSON.stringify(nested[k])),
    JSON.stringify({ top: Object.keys(top), nested: Object.keys(nested) }));

  // 外层身份/生命周期字段只出现一次；childId/result 用法不变（两版 SubagentActivation 相同）。
  const spec = rc5.full() ?? {};
  check("provider/label/signal/delivery 保持在 spec 外层，不复制进 request",
    spec.provider === "spawn" && typeof spec.label === "string" &&
    spec.signal instanceof AbortSignal && spec.delivery === "caller" &&
    !("provider" in (spec.request ?? {})) && !("label" in (spec.request ?? {})) &&
    !("signal" in (spec.request ?? {})) && !("delivery" in (spec.request ?? {})),
    JSON.stringify(Object.keys(spec)));
}

{
  const wf = { name: "loop", steps: [{ id: "s", check: "核对 X" }], manual_step: [], warnings: [] };
  const req = () => ({ instId: "t", step: wf.steps[0], workflow: wf, userTask: "u", checkIndex: 0, artifactsRelDir: ".dsh/ralph-flow/artifacts/t", signal: new AbortController().signal });
  const ALL = { outputSchema: true, agentPreset: true };
  const FRESH = (caps = ALL) => ({ name: "p", capabilities: caps, inheritsParentContext: false });
  /**
   * providers: { 名字: provider 描述 } —— 模拟 rc.3 的 `ctx.subagents`：**只有 getProvider**，
   * 没有已删除的 `list()`。`emit` 用来模拟 provider 稍后注册的 `subagent/provider-added`。
   */
  const mk = (providers) => {
    let startCalls = 0;
    const started = [];
    const listeners = new Map();
    const ctx = {
      subagents: {
        getProvider: (n) => providers[n],
        startActivation: async (spec) => {
          startCalls++;
          started.push(spec.provider);
          return { childId: "c", result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }) };
        },
        start: async (name) => {
          startCalls++;
          started.push(name);
          return { id: "c", result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }) };
        },
      },
      tools: { schemas: () => [{ name: "read" }] },
      agents: { get: () => undefined },
      on(name, listener) {
        const set = listeners.get(name) ?? new Set();
        listeners.set(name, set);
        set.add(listener);
        return () => { set.delete(listener); return true; };
      },
    };
    const emit = (name, payload) => { for (const listener of listeners.get(name) ?? []) listener(payload); };
    return { ctx, startCalls: () => startCalls, started, emit };
  };

  // ⓪ rc.3 形状：host 删掉了 list()，选择只能按配置名 + getProvider + provider-added。
  {
    const m = mk({ spawn: { ...FRESH(), name: "spawn" } });
    const v = await runVerifier({ ctx: m.ctx, providerName: "spawn" }, req());
    check("subagents 面只有 getProvider、没有 list → 仍能按配置名选出后端",
      !("list" in m.ctx.subagents) && v.status === "passed" && m.started[0] === "spawn", JSON.stringify({ s: v.status, n: m.started }));
  }
  // ① 配置名指向继承上下文的后端 → infra，且 start **一次都没被调用**
  {
    const m = mk({ fork: { name: "fork", capabilities: ALL, inheritsParentContext: true } });
    const v = await runVerifier({ ctx: m.ctx, providerName: "fork" }, req());
    check("配置名 fork（inheritsParentContext=true）→ infra", v.status === "infra", JSON.stringify(v));
    check("fork → start 一次都没被调用（不是先委派后判定）", m.startCalls() === 0, `startCalls=${m.startCalls()}`);
    check("infra 理由点名配置键与 provider 名，并写明缺全新上下文",
      v.reason.includes("verifierProvider") && v.reason.includes("fork") && /本部署没有全新上下文的委派后端/.test(v.reason), v.reason);
  }
  // ② 配置名指向全新上下文的后端 → 正常选中；部署里同时有 fork 也不影响
  {
    const m = mk({
      fork: { name: "fork", capabilities: ALL, inheritsParentContext: true },
      fresh: { ...FRESH(), name: "fresh" },
    });
    const v = await runVerifier({ ctx: m.ctx, providerName: "fresh" }, req());
    check("配置名 fresh → 选中 fresh（跳过继承上下文的 fork）", v.status === "passed" && m.started[0] === "fresh", JSON.stringify({ s: v.status, n: m.started }));
  }
  {
    const m = mk({ spawn: { ...FRESH(), name: "spawn" }, fork: { name: "fork", capabilities: ALL, inheritsParentContext: true } });
    const v = await runVerifier({ ctx: m.ctx }, req());
    check("未配置 provider 名 → 默认解析 spawn", v.status === "passed" && m.started[0] === "spawn", JSON.stringify({ s: v.status, n: m.started }));
  }
  // ③ 配置名稍后才注册：等 subagent/provider-added（有上限），不是立刻判 infra
  {
    const m = mk({});
    setTimeout(() => m.emit("subagent/provider-added", { ...FRESH(), name: "spawn" }), 20);
    const v = await runVerifier({ ctx: m.ctx, providerName: "spawn" }, req());
    check("provider 稍后经 subagent/provider-added 注册 → 仍能委派",
      v.status === "passed" && m.started[0] === "spawn", JSON.stringify({ s: v.status, n: m.started }));
  }
  // ④ 名字始终不出现：短暂等待后 infra，理由必须可操作（配置键 + 期望名字 + 缺哪些能力）
  {
    const m = mk({});
    const selected = await selectBackend(m.ctx, "late", 25);
    check("provider 始终不注册 → 等待有上限后 infra", !selected.name && !!selected.reason, JSON.stringify(selected));
    check("超时理由点名配置键、期望 provider 名与当前读不到的能力",
      selected.reason.includes("verifierProvider") && selected.reason.includes("late") &&
      /agentPreset/.test(selected.reason) && /inheritsParentContext/.test(selected.reason),
      selected.reason);
  }
  // ⑤ 全新上下文但缺能力 → infra，理由点名缺哪个，且不调用 start
  {
    const m = mk({ spawn: { name: "spawn", capabilities: { outputSchema: true }, inheritsParentContext: false } });
    const v = await runVerifier({ ctx: m.ctx, providerName: "spawn" }, req());
    check("全新后端缺少 agentPreset 能力 → infra", v.status === "infra", JSON.stringify(v));
    check("理由点名配置键、provider 与缺失的 agentPreset 能力",
      v.reason.includes("verifierProvider") && v.reason.includes("spawn") && /agentPreset/.test(v.reason), v.reason);
    check("缺能力时不调用 start（不等抛 UNSUPPORTED_CAPABILITY）", m.startCalls() === 0, `startCalls=${m.startCalls()}`);
  }
  {
    // 只声明旧版 persona/toolFilter 的后端不再被接受：稳定 infra，且一次委派都不发。
    const m = mk({ legacy: { name: "legacy", capabilities: { outputSchema: true, persona: true, toolFilter: true }, inheritsParentContext: false } });
    const v = await runVerifier({ ctx: m.ctx, providerName: "legacy" }, req());
    check("只有旧版 persona/toolFilter 能力的全新后端 → infra（不再走 legacy）", v.status === "infra", JSON.stringify({ s: v.status, n: m.started }));
    check("旧版后端 → startActivation 零调用（不是先委派后判故障）", m.startCalls() === 0, `startCalls=${m.startCalls()}`);
  }
  // ⑥ `agent` 字段已从公开契约删除：写进 YAML 也不再影响后端选择
  {
    const m = mk({ fork: { name: "fork", capabilities: ALL, inheritsParentContext: true }, fresh: { ...FRESH(), name: "fresh" } });
    const v = await runVerifier({ ctx: m.ctx, providerName: "fresh" }, { ...req(), workflow: { ...wf, adversarial_check: { agent: "fork" } } });
    check("adversarial_check.agent 不再影响后端选择（仍选配置名 fresh，绝不落到 fork）", v.status === "passed" && m.started[0] === "fresh", JSON.stringify({ s: v.status, n: m.started }));
  }
}

console.log("\nD6 兜底配方退役：无 check 的步骤不得被委派（fail-closed，绝不静默生成通用配方）");
{
  const ALL = { outputSchema: true, agentPreset: true };
  let startCalls = 0;
  const ctx = {
    subagents: {
      getProvider: () => ({ capabilities: ALL, inheritsParentContext: false }),
      startActivation: async () => {
        startCalls++;
        return { childId: "c", result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }) };
      },
    },
    tools: { schemas: () => [{ name: "read" }] },
    agents: { get: () => undefined },
  };
  const wf = { name: "skip", steps: [{ id: "a", do: "X" }], manual_step: [], warnings: [] };
  const v = await runVerifier({ ctx }, {
    instId: "t", step: wf.steps[0], workflow: wf, userTask: "u", checkIndex: 0,
    artifactsRelDir: ".dsh/ralph-flow/artifacts/t", signal: new AbortController().signal,
  });
  check("无 check 的步骤 → 判定为 infra（fail-closed，绝不是 passed）", v.status === "infra", JSON.stringify(v));
  check("infra 理由点名 check（明确失败，不静默）", /check/.test(v.reason), v.reason);
  check("无 check 的步骤 → 委派一次都没发生（start 调用为 0）", startCalls === 0, `startCalls=${startCalls}`);
}

console.log("D7 子代理池满：验证委派排队等槽，不把判定打成 infra");
{
  const step = { id: "s", desc: "d", do: "do it", check: "ok", input: "i", output: "o", on_pass: "done", on_fail: "s", max_fail_count: 1 };
  const wf = { name: "wf", steps: [step], warnings: [] };
  const req = () => ({
    instId: "x", step, workflow: wf, userTask: "task", checkIndex: 0,
    artifactsRelDir: ".dsh/ralph-flow/artifacts/x", signal: new AbortController().signal,
  });
  let attempts = 0;
  const poolFull = {
    subagents: {
      getProvider: () => ({ capabilities: { outputSchema: true, agentPreset: true }, inheritsParentContext: false }),
      startActivation: async () => {
        attempts += 1;
        if (attempts <= 2) {
          const error = new Error("subagent limit reached (active child limit: 8); wait for an existing child to finish");
          error.code = "ACTIVATION_LIMIT_REACHED";
          throw error;
        }
        return { childId: "child", result: Promise.resolve({ output: [], structured: { passed: true, reason: "ok" }, stopReason: "completed" }) };
      },
    },
    tools: { schemas: () => [{ name: "read" }] },
    agents: { get: () => undefined },
  };
  const verdict = await runVerifier({ ctx: poolFull }, req());
  check("槽位满时等待重试，最终拿到判定（不报 infra）", attempts === 3 && verdict.status === "passed", JSON.stringify({ attempts, status: verdict.status }));

  let boomCount = 0;
  const boom = {
    subagents: {
      getProvider: () => ({ capabilities: { outputSchema: true, agentPreset: true }, inheritsParentContext: false }),
      startActivation: async () => { boomCount += 1; throw new Error("provider exploded"); },
    },
    tools: { schemas: () => [{ name: "read" }] },
    agents: { get: () => undefined },
  };
  const failed = await runVerifier({ ctx: boom }, req());
  check("非槽位错误不重试，fail-closed 成 infra", boomCount === 1 && failed.status === "infra", JSON.stringify({ boomCount, status: failed.status }));
}


console.log("\nD8 发布后取消闭环：dispose + 监听移除（dsh 0.3 的 caller 取消契约）");
{
  const wf = { name: "loop", steps: [{ id: "s", check: "核对 X" }], manual_step: [], warnings: [] };
  const req = (signal) => ({
    instId: "t", step: wf.steps[0], workflow: wf, userTask: "u", checkIndex: 0,
    artifactsRelDir: ".dsh/ralph-flow/artifacts/t", signal,
  });
  /** 可观测的 AbortSignal 替身：记录监听增删，并按需触发中止。 */
  const observableSignal = () => {
    const state = { aborted: false, added: 0, removed: 0, listeners: new Set() };
    const signal = {
      get aborted() { return state.aborted; },
      addEventListener(type, fn) { if (type === "abort") { state.added += 1; state.listeners.add(fn); } },
      removeEventListener(type, fn) { if (type === "abort" && state.listeners.delete(fn)) state.removed += 1; },
      throwIfAborted() { if (state.aborted) { const e = new Error("aborted"); e.name = "AbortError"; throw e; } },
    };
    return {
      state,
      signal,
      abort() { state.aborted = true; for (const fn of [...state.listeners]) fn(); },
    };
  };
  const provider = (startActivation) => ({
    subagents: {
      getProvider: () => ({ capabilities: { outputSchema: true, agentPreset: true }, inheritsParentContext: false }),
      startActivation,
    },
    agents: { get: () => undefined },
  });

  // 正常完成：不 dispose、监听移除
  {
    const s = observableSignal();
    let disposed = 0;
    const ctx = provider(async () => ({
      childId: "ok",
      dispose: async () => { disposed += 1; },
      result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }),
    }));
    const v = await runVerifier({ ctx }, req(s.signal));
    check("正常完成 → 判定照常解析", v.status === "passed", JSON.stringify(v));
    check("正常完成 → 不调用 dispose", disposed === 0, `disposed=${disposed}`);
    check("正常完成 → 中止监听已移除（无泄漏）",
      s.state.added === 1 && s.state.removed === 1 && s.state.listeners.size === 0,
      JSON.stringify({ added: s.state.added, removed: s.state.removed, left: s.state.listeners.size }));
  }

  // 发布后取消：dispose 立即调用，判定收口为 infra
  {
    const s = observableSignal();
    let disposed = 0;
    let resolveResult;
    const ctx = provider(async () => ({
      childId: "inflight",
      dispose: async () => { disposed += 1; },
      result: new Promise((resolve) => { resolveResult = resolve; }),
    }));
    const running = runVerifier({ ctx }, req(s.signal));
    await sleep(20);
    check("startActivation 返回后绑定中止监听（未取消时不销毁）",
      s.state.added === 1 && s.state.listeners.size === 1 && disposed === 0,
      JSON.stringify({ added: s.state.added, left: s.state.listeners.size, disposed }));
    s.abort();
    check("取消 → 已发布验证子会话立刻 dispose", disposed === 1, `disposed=${disposed}`);
    resolveResult({ output: [], stopReason: "aborted" });
    const v = await running;
    check("取消 → 判定为 infra（不是失败，更不是通过）", v.status === "infra", JSON.stringify(v));
    check("取消 → 中止监听已移除（无泄漏）",
      s.state.listeners.size === 0, JSON.stringify({ left: s.state.listeners.size, removed: s.state.removed }));
  }

  // 启动窗口期取消：句柄返回后立刻销毁，不残留孤儿
  {
    const s = observableSignal();
    let disposed = 0;
    let resolveStart;
    const ctx = provider(() => new Promise((resolve) => { resolveStart = resolve; }));
    const running = runVerifier({ ctx }, req(s.signal));
    await sleep(20);
    s.abort();
    check("启动窗口期：句柄未返回前没有监听可触发", s.state.added === 0, `added=${s.state.added}`);
    resolveStart({
      childId: "late",
      dispose: async () => { disposed += 1; },
      result: Promise.resolve({ structured: { passed: true, reason: "ok" }, output: [], stopReason: "completed" }),
    });
    const v = await running;
    check("启动窗口期取消 → 句柄返回后立即 dispose（不留孤儿）", disposed === 1, `disposed=${disposed}`);
    check("启动窗口期取消 → 判定为 infra（不采信可能已返回的通过）", v.status === "infra", JSON.stringify(v));
  }

  // 委派抛错：同样移除监听
  {
    const s = observableSignal();
    let disposed = 0;
    const ctx = provider(async () => ({
      childId: "boom",
      dispose: async () => { disposed += 1; },
      result: Promise.reject(new Error("provider exploded")),
    }));
    const v = await runVerifier({ ctx }, req(s.signal));
    check("委派抛错 → infra", v.status === "infra", JSON.stringify(v));
    check("委派抛错 → 不调用 dispose", disposed === 0, `disposed=${disposed}`);
    check("委派抛错 → 中止监听已移除（无泄漏）",
      s.state.added === 1 && s.state.removed === 1 && s.state.listeners.size === 0,
      JSON.stringify({ added: s.state.added, removed: s.state.removed, left: s.state.listeners.size }));
  }
}

console.log("\nD9 实例取消 → 在飞验证子会话 dispose（引擎 + 真实 runVerifier）");
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-dispose-cancel-"));
  let disposed = 0;
  let startedCount = 0;
  const ctx = {
    subagents: {
      getProvider: () => ({ capabilities: { outputSchema: true, agentPreset: true }, inheritsParentContext: false }),
      startActivation: async (spec) => {
        startedCount += 1;
        const signal = spec.signal;
        return {
          childId: `child-${startedCount}`,
          dispose: async () => { disposed += 1; },
          result: new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ output: [], stopReason: "aborted" }), { once: true });
          }),
        };
      },
    },
    agents: { get: () => undefined },
  };
  const e = createEngine(ws, { ...deliveryPorts(), verify: (r) => runVerifier({ ctx }, r), log: () => {} });
  e.ensureLayout();
  const sid = "d9";
  e.start("loop", "取消闭环", sid);
  const iid = e.listInstances().at(-1).id;
  e.onSubmit(sid, "完成");
  await sleep(120);
  const voteCount = voterCountOf(e.loadWorkflow("loop").def.steps[0]);
  check("验证在飞（每票一笔并发委派）", e.readState(iid).delegations.length === voteCount, `delegations=${e.readState(iid).delegations.length}, voteCount=${voteCount}`);
  e.cancelInstance(sid, undefined, "用户中止");
  await sleep(120);
  check("取消实例 → 每笔在飞验证子会话都已 dispose", disposed === voteCount, `disposed=${disposed}, voteCount=${voteCount}`);
  check("取消实例 → 实例已取消销毁，判定不落成步骤失败", e.readState(iid) === null);
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
