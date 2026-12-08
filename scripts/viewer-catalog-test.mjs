#!/usr/bin/env node
/**
 * 查看器资产目录（#32）：工作流引擎直接产出的只读步骤链目录。
 *
 * 判据只看 `engine.viewerCatalog()` 的公开返回值与它旁边的状态流：
 *   V1 目录为每个工作流资产给出步骤 ID / 描述 / DO / **全部** CHECK / input / output /
 *      onPass / onFail / 人工门标记，且不含类别判别、节点与依赖结构；
 *   V2 目录是短周期缓存：5 秒内返回同一份结果（资产改动不会立刻穿透），过期后重新读取；
 *   V3 资产损坏、入口文件权限错误、引用的资产目录缺失时，坏资产以 `invalid: true` + `problems`
 *      留在目录中、`steps` 为空，内置与有效项目级资产照常可见，且状态流仍可用；
 *   V4 项目级资产与内置同名且损坏时，该名字只出现一次 `invalid` 条目（不额外补内置同名条目）。
 *
 * 测试从**真实工作流资产**读目录，不读引擎内部字段；失败场景用真实的坏 YAML、
 * EACCES 与已删除目录注入，缓存用可控时钟验证。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.js";
import { deliveryPorts } from "./helpers/ports.mjs";

let passed = 0, failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 700)}` : ""}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "rf-viewer-catalog-home-"));
process.env.HOME = home;
process.env.DSH_HOME = path.join(home, ".dsh");
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;

const newWorkspace = () => fs.mkdtempSync(path.join(os.tmpdir(), "rf-viewer-catalog-ws-"));
const writeFlow = (dir, name, lines = []) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), `${lines.join("\n")}\n`, "utf-8");
};
const mkEngine = (ws) => createEngine(ws, {
  ...deliveryPorts(),
  verify: async (req) => ({
    status: "passed", reason: "viewer-catalog-test",
    check_index: req.checkIndex, step_id: req.step.id, ts: new Date().toISOString(),
  }),
  log() {},
});

const VALID_STEP = [
  "steps:",
  "  - id: only",
  "    desc: 唯一一步",
  "    do: 写出结果。",
  "    input: 任务",
  "    output: 结果",
  "    check: 结果存在",
  "    on_pass: done",
  "    on_fail: only",
  "    max_fail_count: 2",
];

/** 一份把 ViewerAssetStep 每个字段都写满的真实资产：单 check + 三票 check_voting + 审查门。 */
const RICH_FLOW = [
  "description: 查看器目录字段探针",
  "manual_step: [review]",
  "steps:",
  "  - id: build",
  "    desc: 构建产物",
  "    do: 写出 build.md。",
  "    input: 任务说明",
  "    output: build.md",
  "    check: build.md 存在且非空",
  "    on_pass: verify",
  "    on_fail: build",
  "    max_fail_count: 2",
  "  - id: verify",
  "    desc: 三票验证",
  "    do: 逐条取证并写出 verify.md。",
  "    input: build.md",
  "    output: verify.md",
  "    check_voting:",
  "      - check: 判据一 产物存在",
  "      - check: 判据二 内容与任务一致",
  "      - check: 判据三 没有残留调试代码",
  "    on_pass: review",
  "    on_fail: build",
  "    max_fail_count: 3",
  "  - id: review",
  "    desc: 人工放行",
  "    do: 等审查门放行。",
  "    input: verify.md",
  "    output: review.md",
  "    check: 人工复核通过",
  "    on_pass: done",
  "    on_fail: review",
  "    max_fail_count: 1",
];

const EXPECTED_STEP_KEYS = ["checks", "description", "do", "id", "input", "manual", "onFail", "onPass", "output"];
const EXPECTED_ASSET_KEYS = ["description", "invalid", "name", "problems", "steps"];

console.log("V1 目录字段：步骤链的全部元数据都来自真实资产");
{
  const ws = newWorkspace();
  const engine = mkEngine(ws);
  engine.ensureLayout();
  writeFlow(engine.workflowsDir, "viewer-fields", RICH_FLOW);

  const catalog = engine.viewerCatalog();
  const asset = catalog.find((item) => item.name === "viewer-fields");
  check("目录包含该项目级工作流资产", Boolean(asset), catalog.map((item) => item.name).join(","));
  if (asset) {
    check("资产名/描述/有效标记/问题列表来自资产",
      asset.name === "viewer-fields" && asset.description === "查看器目录字段探针"
        && asset.invalid === false && Array.isArray(asset.problems) && asset.problems.length === 0,
      JSON.stringify({ name: asset.name, description: asset.description, invalid: asset.invalid, problems: asset.problems }));
    check("目录资产的公开字段集合封闭（没有类别判别、节点或依赖结构）",
      same(Object.keys(asset).sort(), EXPECTED_ASSET_KEYS), Object.keys(asset).join(","));
    check("目录只返回步骤链，不含节点与依赖结构", !("nodes" in asset) && !("kind" in asset), JSON.stringify(Object.keys(asset)));
    check("三个步骤按资产顺序给出", same(asset.steps.map((step) => step.id), ["build", "verify", "review"]),
      JSON.stringify(asset.steps.map((step) => step.id)));

    const build = asset.steps.find((step) => step.id === "build");
    check("单 check 步骤的字段逐项映射（含 DO / input / output / onPass / onFail）",
      same(build, {
        id: "build",
        description: "构建产物",
        do: "写出 build.md。",
        checks: ["build.md 存在且非空"],
        input: "任务说明",
        output: "build.md",
        onPass: "verify",
        onFail: "build",
        manual: false,
      }), JSON.stringify(build));
    check("每个步骤的公开字段集合封闭（没有 node / check 单数等旧字段）",
      same(Object.keys(build).sort(), EXPECTED_STEP_KEYS), Object.keys(build).join(","));

    const verify = asset.steps.find((step) => step.id === "verify");
    check("check_voting 的全部判据按票序进入 checks（不是只取第一条）",
      same(verify?.checks, ["判据一 产物存在", "判据二 内容与任务一致", "判据三 没有残留调试代码"]),
      JSON.stringify(verify?.checks));
    check("投票步骤的 onPass / onFail / input / output 仍然完整",
      verify?.onPass === "review" && verify?.onFail === "build" && verify?.input === "build.md" && verify?.output === "verify.md",
      JSON.stringify(verify));

    const review = asset.steps.find((step) => step.id === "review");
    check("manual_step 标记只落在声明的人工门步骤上",
      review?.manual === true && build?.manual === false && verify?.manual === false,
      JSON.stringify(asset.steps.map((step) => [step.id, step.manual])));
  }

  console.log("V2 短周期缓存：5 秒内复用同一份目录，过期后重新读取");
  const realNow = Date.now;
  let fakeNow = realNow();
  const cacheFile = path.join(engine.workflowsDir, "viewer-fields.yaml");
  const original = fs.readFileSync(cacheFile, "utf-8");
  try {
    Date.now = () => fakeNow;
    // 先跨过 V1 留下的缓存窗口，拿到一份以 fakeNow 为基准的新缓存，再验证 5 秒窗口。
    fakeNow += 6000;
    const first = engine.viewerCatalog();
    writeFlow(engine.workflowsDir, "viewer-fields", RICH_FLOW.map((line) =>
      line === "    desc: 构建产物" ? "    desc: 构建产物（缓存刷新后）" : line));
    fakeNow += 4999;
    const cached = engine.viewerCatalog();
    check("5 秒内命中缓存：返回同一份目录，资产改动不立即穿透",
      cached === first && cached.find((item) => item.name === "viewer-fields")?.steps[0].description === "构建产物",
      JSON.stringify({ sameRef: cached === first, desc: cached.find((item) => item.name === "viewer-fields")?.steps[0].description }));
    fakeNow += 2;
    const refreshed = engine.viewerCatalog();
    check("超过 5 秒重新读取：目录反映资产改动且不是旧引用",
      refreshed !== first && refreshed.find((item) => item.name === "viewer-fields")?.steps[0].description === "构建产物（缓存刷新后）",
      JSON.stringify({ sameRef: refreshed === first, desc: refreshed.find((item) => item.name === "viewer-fields")?.steps[0].description }));
  } finally {
    Date.now = realNow;
    fs.writeFileSync(cacheFile, original, "utf-8");
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

/**
 * 失败场景的公共判据：坏资产以 invalid 条目留在目录中，内置与有效项目级资产照常可见，
 * 同一引擎的状态流照常工作。每个场景用独立工作区，避免缓存与坏资产互相污染。
 */
async function failureScenario(title, badName, setup) {
  const ws = newWorkspace();
  const engine = mkEngine(ws);
  engine.ensureLayout();
  writeFlow(engine.workflowsDir, "only-flow", [
    "description: 状态流仍然可用",
    ...VALID_STEP,
  ]);
  setup(engine.workflowsDir);
  const catalog = engine.viewerCatalog();
  const find = (name) => catalog.find((item) => item.name === name);
  const bad = find(badName);

  check(`${title}：坏资产以 invalid 条目留在目录中（目录不为空）`,
    Array.isArray(catalog) && catalog.length > 0 && bad !== undefined && bad.invalid === true,
    JSON.stringify(catalog.map((item) => ({ name: item.name, invalid: item.invalid }))));
  check(`${title}：坏资产的 problems 非空、steps 为空、字段集合不变`,
    Array.isArray(bad?.problems) && bad.problems.length > 0 && same(bad?.steps, [])
      && same(Object.keys(bad ?? {}).sort(), EXPECTED_ASSET_KEYS),
    JSON.stringify(bad && { problems: bad.problems.slice(0, 2), steps: bad.steps, keys: Object.keys(bad) }));
  check(`${title}：内置 loop / spec 与有效项目级资产照常可见`,
    find("loop")?.invalid === false && find("spec")?.invalid === false
      && find("only-flow")?.invalid === false && (find("only-flow")?.steps.length ?? 0) > 0,
    JSON.stringify(catalog.map((item) => ({ name: item.name, invalid: item.invalid, steps: item.steps.length }))));

  const sid = `session-${title}`;
  const started = engine.start("only-flow", "查看器读取失败时状态流仍可用", sid);
  const status = engine.uiStatus(sid).status;
  check(`${title}：状态流仍然可用（正常资产可启动且能读到状态）`,
    started.ok === true && status?.workflow === "only-flow" && status?.id === engine.listInstances()[0]?.id,
    JSON.stringify({ ok: started.ok, text: started.text?.slice(0, 200), status: status && { workflow: status.workflow, stage: status.stage } }));
  await engine.cancelInstance(sid);
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log("V3 读取失败：坏资产 invalid 暴露 + 有效资产可见 + 状态流可用");
await failureScenario("资产损坏（YAML 解析失败）", "broken-yaml", (dir) => {
  writeFlow(dir, "broken-yaml", ["description: 坏资产", "steps: ["]);
});

await failureScenario("入口文件权限错误（EACCES）", "unreadable", (dir) => {
  const entry = path.join(dir, "unreadable.yaml");
  writeFlow(dir, "unreadable", ["description: 不可读资产", ...VALID_STEP]);
  fs.chmodSync(entry, 0o000);
  // 高权限运行（root）下 chmod 挡不住读取：用同一个 EACCES 注入，保证判据在任何 uid 下都成立。
  try {
    fs.readFileSync(entry);
    const realRead = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file) === entry) {
        const error = new Error("EACCES: permission denied");
        error.code = "EACCES";
        throw error;
      }
      return realRead(file, ...args);
    };
    process.once("exit", () => { fs.readFileSync = realRead; });
  } catch {
    // 权限确实生效：引擎的读取会 EACCES。
  }
  process.once("exit", () => { try { fs.chmodSync(entry, 0o600); } catch {} });
});

await failureScenario("资产目录缺失（引用的子工作流目录被删除）", "needs-child", (dir) => {
  const childDir = path.join(dir, "removed-child");
  writeFlow(childDir, "workflow", ["description: 稍后被删除的子工作流", ...VALID_STEP]);
  writeFlow(dir, "needs-child", [
    "description: 引用已删除的子工作流",
    "steps:",
    "  - id: call",
    "    desc: 调用子工作流",
    "    input: 任务",
    "    output: 结果",
    "    workflow: removed-child",
    "    on_pass: done",
    "    on_fail: call",
    "    max_fail_count: 2",
  ]);
  fs.rmSync(childDir, { recursive: true, force: true });
});

console.log("V4 同名遮蔽：损坏的项目级资产只留一个 invalid 条目");
{
  const ws = newWorkspace();
  const engine = mkEngine(ws);
  engine.ensureLayout();
  writeFlow(engine.workflowsDir, "only-flow", [
    "description: 有效项目级资产",
    ...VALID_STEP,
  ]);
  writeFlow(engine.workflowsDir, "loop", ["description: 项目级 loop 坏资产", "steps: ["]);

  const catalog = engine.viewerCatalog();
  const loops = catalog.filter((item) => item.name === "loop");
  check("损坏的项目级 loop 只出现一次且为 invalid（不为内置补出第二个同名条目）",
    loops.length === 1 && loops[0].invalid === true && loops[0].problems.length > 0 && loops[0].steps.length === 0,
    JSON.stringify({ loops: loops.map((item) => ({ invalid: item.invalid, problems: item.problems.slice(0, 2) })), catalog: catalog.map((item) => item.name) }));
  check("同名遮蔽不影响其他内置与有效资产",
    catalog.find((item) => item.name === "spec")?.invalid === false
      && catalog.find((item) => item.name === "only-flow")?.invalid === false,
    JSON.stringify(catalog.map((item) => ({ name: item.name, invalid: item.invalid }))));
  fs.rmSync(ws, { recursive: true, force: true });
}

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
