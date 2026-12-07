#!/usr/bin/env node
/**
 * 资产目录（skill 式文件夹）回归：
 *
 *   1. **目录形态** `workflows/<name>/workflow.yaml` 可被发现、可加载；
 *   2. DO 提示词与 CHECK 提示词带**同一个**参考根（入口文件所在目录）；
 *   3. 参考根来自引擎投递的提示词与验证请求，下游按这个根真的读得到同目录资源；
 *   4. **单文件形态** `<name>.yaml` 仍可加载，参考根退化为它所在的目录；
 *   5. `ralphflow_doctor` 的路径参数接受入口文件**与资产目录**，内置资产按入口路径识别；
 *   6. 内置 loop / spec 从新布局可发现、可启动，且只有这两个内置项；
 *   7. **子工作流**展开后的步骤带子资产自己的参考根（不是调用点的）；
 *   8. **符号链接**到目录或 YAML 的资产同样被 list / doctor 发现；
 *   9. 资产目录只解析**资产资源**；要写出的交付物按 `output` / 产出目录的落点。
 *      提示词里提到的资源名（`notes.md` / `spec.md` / `format.md`）必须能用注入根真实读到 ——
 *      验证「短指针可解析」，而不是测试自己另拼一条路径。
 *
 * 判据只看引擎实际投递的文本与 verify 端口实际收到的请求 —— 不读实现内部状态。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_WORKFLOWS, createEngine, listWorkflowsIn } from "../lib/engine.js";
import { buildCheckPrompt } from "../lib/verify.js";
import { deliveryPorts } from "./helpers/ports.mjs";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 400)}` : ""}`); }
};
const sleep = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 从提示词里取「资产目录」一节给的根；取不到返回 undefined。 */
function injectedRoot(text) {
  return /## 资产目录\n`([^`]+)`/.exec(text)?.[1];
}
/** 下游视角：只拿到提示词里的根，按相对路径读文件。 */
function readRelative(root, relative) {
  return fs.readFileSync(path.join(root, relative), "utf-8");
}
/**
 * 提示词里提到的、能在注入根下真实读到的资产资源（反引号里的相对名）。
 *
 * 这是「短指针闭环」的机械判据：提示词说 `notes.md`，验证者只拿注入根就能打开它；
 * 不是测试另外记住项目路径再读一遍。
 */
function promptResources(text, root) {
  const found = [];
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const rel = match[1].trim();
    if (!rel || path.isAbsolute(rel) || rel.startsWith("..") || rel.includes("<")) continue;
    try {
      if (fs.statSync(path.join(root, rel)).isFile()) found.push(rel);
    } catch {}
  }
  return [...new Set(found)];
}
/** 取提示词里某个 `## ` 节（标题 → 正文；正文不含下一个标题行）。 */
function sectionOf(text, title) {
  const heads = [...text.matchAll(/^## (.+)$/gm)].map((m) => ({ title: m[1].trim(), start: m.index, end: m.index + m[0].length }));
  const at = heads.findIndex((h) => h.title === title);
  if (at < 0) return undefined;
  const stop = at + 1 < heads.length ? heads[at + 1].start : text.length;
  return text.slice(heads[at].end, stop);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "rf-assetdir-home-"));
process.env.HOME = home;
process.env.DSH_HOME = path.join(home, ".dsh");

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rf-assetdir-ws-"));
const rf = path.join(ws, ".dsh", "ralph-flow");
const workflowsDir = path.join(rf, "workflows");
const sid = "session-assetdir";

const FLOW_STEPS = [
  "steps:",
  "  - id: only",
  "    desc: 唯一一步",
  "    input: 任务",
  "    output: 结果",
  "    check: 产物与 `notes.md` 的约定一致",
  "    on_pass: done",
  "    on_fail: only",
  "    max_fail_count: 2",
  "    do: 读同目录的 `notes.md`，按它写出结果。",
].join("\n");

// 目录形态的 Flow：入口 + 同目录资源
const flowDir = path.join(workflowsDir, "folder-flow");
fs.mkdirSync(flowDir, { recursive: true });
fs.writeFileSync(path.join(flowDir, "workflow.yaml"), `description: 目录形态的 Flow\n${FLOW_STEPS}\n`);
fs.writeFileSync(path.join(flowDir, "notes.md"), "# 约定\n\n产物只写一行。\n");

// 单文件形态的 Flow（兼容形态）
fs.writeFileSync(path.join(workflowsDir, "single-file.yaml"), `description: 单文件形态的 Flow\n${FLOW_STEPS}\n`);
fs.writeFileSync(path.join(workflowsDir, "single-resource.md"), "# 单文件 Flow 的共享资源\n");
// 名字恰好撞上固定入口名的单文件资产：`workflows/workflow.yaml` 是名字为 `workflow`
// 的单文件工作流，不是名为 `workflows` 的目录。doctor 按路径诊断时必须和
// `start("workflow")` 解析出同一个名字。
fs.writeFileSync(path.join(workflowsDir, "workflow.yaml"), `description: 名字恰为 workflow 的单文件工作流\n${FLOW_STEPS}\n`);
const emptyAssetDir = path.join(workflowsDir, "empty-asset");
fs.mkdirSync(emptyAssetDir, { recursive: true });

// 用户级（全局）目录形态：参考根与来源无关，仍取入口文件所在目录。
const globalRf = path.join(home, ".dsh", "ralph-flow");
const globalFlowDir = path.join(globalRf, "workflows", "global-flow");
fs.mkdirSync(globalFlowDir, { recursive: true });
fs.writeFileSync(path.join(globalFlowDir, "workflow.yaml"), `description: 用户级目录形态的 Flow\n${FLOW_STEPS}\n`);
fs.writeFileSync(path.join(globalFlowDir, "notes.md"), "# 全局约定\n\n产物只写一行。\n");

// doctor 的路径参数必须诊断**所给文件本身**：项目级同名有效资产不能遮蔽用户级坏文件。
const dupProjectDir = path.join(workflowsDir, "dup");
fs.mkdirSync(dupProjectDir, { recursive: true });
fs.writeFileSync(path.join(dupProjectDir, "workflow.yaml"), `description: 项目级有效同名资产\n${FLOW_STEPS}\n`);
const dupGlobalDir = path.join(globalRf, "workflows", "dup");
fs.mkdirSync(dupGlobalDir, { recursive: true });
const dupGlobalFile = path.join(dupGlobalDir, "workflow.yaml");
fs.writeFileSync(dupGlobalFile, "description: 用户级无效同名资产\nsteps: []\n");
// 旧 Graph 资产：v3.0 起在加载期硬拒绝，doctor 按路径诊断也必须给出同一条移除错误。
const legacyGraphFile = path.join(rf, "graphs", "legacy", "graph.yaml");
fs.mkdirSync(path.dirname(legacyGraphFile), { recursive: true });
fs.writeFileSync(legacyGraphFile, "kind: graph\nnodes: []\n");
// 子工作流：父级唯一一步委托给 child-flow；子目录有自己的 notes.md。
const childFlowDir = path.join(workflowsDir, "child-flow");
fs.mkdirSync(childFlowDir, { recursive: true });
fs.writeFileSync(path.join(childFlowDir, "workflow.yaml"), [
  "description: 子工作流（目录形态）",
  "steps:",
  "  - id: only",
  "    desc: 子工作流的唯一一步",
  "    input: 任务",
  "    output: 结果",
  "    do: 读同目录的 `notes.md`，按它写出结果。",
  "    check: 产物与同目录 `notes.md` 的约定一致",
  "    on_pass: done",
  "    on_fail: only",
  "    max_fail_count: 2",
  "",
].join("\n"));
fs.writeFileSync(path.join(childFlowDir, "notes.md"), "# 子工作流约定\n\n产物只写一行。\n");
const parentFlowDir = path.join(workflowsDir, "parent-flow");
fs.mkdirSync(parentFlowDir, { recursive: true });
fs.writeFileSync(path.join(parentFlowDir, "workflow.yaml"), [
  "description: 父工作流（调用子工作流）",
  "steps:",
  "  - id: call",
  "    desc: 委托子工作流",
  "    input: 任务",
  "    output: 结果",
  "    workflow: child-flow",
  "    on_pass: done",
  "    on_fail: call",
  "    max_fail_count: 2",
  "",
].join("\n"));
fs.writeFileSync(path.join(parentFlowDir, "notes.md"), "# 父工作流约定\n\n只给父级自己的步骤用。\n");

// 符号链接资产：目录与单文件两种形态都必须在发现面（list / doctor）可见。
const linkedFlowSource = path.join(ws, "linked-source-flow");
fs.mkdirSync(linkedFlowSource, { recursive: true });
fs.writeFileSync(path.join(linkedFlowSource, "workflow.yaml"), `description: 软链目录形态的 Flow\n${FLOW_STEPS}\n`);
fs.writeFileSync(path.join(linkedFlowSource, "notes.md"), "# 软链约定\n\n产物只写一行。\n");
fs.symlinkSync(linkedFlowSource, path.join(workflowsDir, "linked-flow"), "dir");
const linkedSingleSource = path.join(ws, "linked-single-source.yaml");
fs.writeFileSync(linkedSingleSource, `description: 软链单文件形态的 Flow\n${FLOW_STEPS}\n`);
fs.symlinkSync(linkedSingleSource, path.join(workflowsDir, "linked-single.yaml"), "file");
async function waitFor(predicate, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await sleep(50);
  }
  return false;
}

async function main() {
  const verifyRequests = [];
  const engine = createEngine(ws, {
    ...deliveryPorts(() => {}),
    verify: async (req) => {
      verifyRequests.push(req);
      return {
        status: "passed",
        reason: "ok",
        check_index: req.checkIndex,
        step_id: req.step.id,
        ts: new Date().toISOString(),
      };
    },
    log() {},
  });
  engine.ensureLayout();

  /** 等实例落定；仍在跑就取消，避免下一段被「本会话已有活跃实例」挡住。 */
  async function settle() {
    if (await waitFor(() => engine.activeInstanceOfSession(sid) === undefined, 3000)) return;
    await engine.cancelInstance(sid);
    await waitFor(() => engine.activeInstanceOfSession(sid) === undefined, 4000);
  }

  console.log("A) 目录形态的 Flow");
  let flowDo = "";
  {
    const listed = engine.listAll().text;
    check("list 能发现目录形态的 Flow（名字取目录名）", listed.includes("folder-flow"), listed.slice(0, 300));
    const started = await engine.start("folder-flow", "写一行", sid);
    flowDo = String(started.text);
    check("目录形态的 Flow 可启动", started.ok === true, flowDo);
    check("DO 提示词带「资产目录」一节", flowDo.includes("## 资产目录"), flowDo.slice(0, 400));
    const doRoot = injectedRoot(flowDo);
    check("DO 注入的参考根是资产目录", doRoot === flowDir, doRoot);
    check("执行者按 DO 的参考根读得到同目录资源",
      readRelative(doRoot, "notes.md").includes("产物只写一行"), doRoot);
    check("DO 里提到的资产资源（notes.md）能用注入根直接解析",
      promptResources(flowDo, doRoot).includes("notes.md"), JSON.stringify(promptResources(flowDo, doRoot)));
    const assetSec = sectionOf(flowDo, "资产目录") ?? "";
    const outSec = sectionOf(flowDo, "落点") ?? "";
    check("资产目录一节把参考根限定为资产自己的资源（按它解析 + 需要时再读）",
      assetSec.includes("本资产资源的基准目录") && assetSec.includes("按它解析") && assetSec.includes("需要时再读"), assetSec);
    check("资产目录一节不重复落点规则（过程记录 / 交付物由 ## 落点 说）",
      assetSec.includes("资产资源") && !assetSec.includes("交付物") && !assetSec.includes("过程记录"), assetSec);
    check("资产目录一节不把「裸文件名」当成过程文档的判据（短指针 format.md 也是资源）",
      assetSec.length > 0 && !assetSec.includes("裸文件名"), assetSec);
    check("资产目录与落点两节同时存在，各管一类信息",
      assetSec.length > 0 && outSec.includes("过程记录") && outSec.includes("交付物"), outSec);

    await engine.onSubmit(sid, "写好了");
    const got = await waitFor(() => verifyRequests.some((item) => item.workflow?.name === "folder-flow"));
    const req = verifyRequests.find((item) => item.workflow?.name === "folder-flow");
    check("CHECK 走到独立验证者", got && Boolean(req));
    if (req) {
      check("验证请求带资产的入口文件路径（由引擎给出）", req.assetPath === path.join(flowDir, "workflow.yaml"), req.assetPath);
      const checkText = buildCheckPrompt(req, true);
      const checkRoot = injectedRoot(checkText);
      check("CHECK 注入同一个参考根", checkRoot === flowDir, checkRoot);
      check("验证者按 CHECK 的参考根读得到同一份资源",
        readRelative(checkRoot, "notes.md").includes("产物只写一行"), checkRoot);
      check("CHECK 里提到的资产资源（notes.md）能用同一参考根直接解析",
        promptResources(checkText, checkRoot).includes("notes.md"), JSON.stringify(promptResources(checkText, checkRoot)));
    }
    await settle();
  }

  console.log("B) 单文件形态的 Flow（兼容）");
  {
    const started = await engine.start("single-file", "写一行", sid);
    const doText = String(started.text);
    check("单文件形态仍可启动", started.ok === true, doText.slice(0, 300));
    const doRoot = injectedRoot(doText);
    check("单文件的参考根是它所在的目录", doRoot === workflowsDir, doRoot);
    check("单文件形态下按参考根也读得到共享资源",
      readRelative(doRoot, "single-resource.md").includes("共享资源"), doRoot);
    // 收尾：交卷并等它落定，否则下一个实例会被「本会话已有活跃实例」挡住。
    await engine.onSubmit(sid, "写好了");
    await waitFor(() => verifyRequests.some((item) => item.workflow?.name === "single-file"));
    await settle();
  }

  console.log("E) doctor 的路径参数：入口文件与资产目录");
  {
    const cases = [
      { label: "入口文件", target: path.relative(ws, path.join(flowDir, "workflow.yaml")), name: "folder-flow" },
      { label: "资产目录", target: path.relative(ws, flowDir), name: "folder-flow" },
      { label: "单文件资产", target: path.join(workflowsDir, "single-file.yaml"), name: "single-file" },
      { label: "名字恰为 workflow 的单文件资产", target: path.join(workflowsDir, "workflow.yaml"), name: "workflow" },
      { label: "内置入口（新布局）", target: path.join(REPO, "workflows", "loop", "workflow.yaml"), name: "loop" },
      { label: "内置目录", target: path.join(REPO, "workflows", "loop"), name: "loop" },
      { label: "用户级入口", target: path.join(globalFlowDir, "workflow.yaml"), name: "global-flow" },
    ];
    for (const item of cases) {
      const result = engine.diagnose(item.target);
      check(`${item.label}：按新布局识别为工作流资产 ${item.name}`,
        result.ok === true && result.text.includes("工作流资产诊断") && result.text.includes(`\`${item.name}\``),
        result.text.slice(0, 500));
    }
    const empty = engine.diagnose(emptyAssetDir);
    check("目录缺少固定入口：报错并说清合法入口名",
      empty.ok === false && empty.text.includes("workflow.yaml"), empty.text);
    // 路径入口的诊断目标是**所给文件本身**：同名项目级资产存在且有效时，
    // 用户级坏文件仍必须被读出来并报错，而不是被按名字重查后的项目级资产掩盖。
    const shadowed = engine.diagnose(dupGlobalFile);
    check("同名项目级有效资产不遮蔽用户级路径：诊断读取所给文件本身",
      shadowed.ok === false && shadowed.text.includes(dupGlobalFile) && shadowed.text.includes("缺少非空的 steps 列表"),
      shadowed.text);
    check("同一名称按项目级路径仍诊断项目级有效资产",
      engine.diagnose(path.join(dupProjectDir, "workflow.yaml")).ok === true,
      engine.diagnose(path.join(dupProjectDir, "workflow.yaml")).text);
    // 旧 Graph 资产的路径入口拿到的是加载期同一条 v3.0 移除硬错误，而不是“未找到工作流”。
    const legacyGraph = engine.diagnose(legacyGraphFile);
    check("旧 Graph 资产按路径诊断给出 v3.0 移除硬错误",
      legacyGraph.ok === false && legacyGraph.text.includes("Graph 已在 v3.0 移除")
        && !legacyGraph.text.includes("未找到工作流"), legacyGraph.text);
    // 旧 Graph 资产原本以 `<graphs>/<名字>/graph.yaml` 目录形态存在；按目录诊断
    // （规范形态）同样必须给出 #34 的 v3.0 移除硬错误，而不是“没有 workflow.yaml”。
    const legacyGraphDir = path.dirname(legacyGraphFile);
    const legacyGraphByDir = engine.diagnose(legacyGraphDir);
    check("旧 Graph 资产按目录诊断给出 v3.0 移除硬错误",
      legacyGraphByDir.ok === false && legacyGraphByDir.text.includes("Graph 已在 v3.0 移除")
        && !legacyGraphByDir.text.includes("没有 `workflow.yaml`"), legacyGraphByDir.text);
    const byName = engine.diagnose("folder-flow");
    check("工作流名参数仍可诊断", byName.ok === true && byName.text.includes("`folder-flow`"), byName.text.slice(0, 300));
    // doctor 的路径参数与 start 的名字必须解析出同一个资产：固定入口名恰好是资产名的前缀时
    // 也不例外（`workflows/workflow.yaml` 是名字 `workflow` 的单文件资产）。
    for (const [name, target] of [["workflow", path.join(workflowsDir, "workflow.yaml")]]) {
      const diagnosed = engine.diagnose(target);
      const started = await engine.start(name, "写一行", sid);
      check(`名字恰为 ${name} 的单文件资产：doctor 路径与 start 名字一致`,
        diagnosed.ok === true && diagnosed.text.includes(`\`${name}\``) && started.ok === true,
        `${diagnosed.text.slice(0, 300)} || ${String(started.text).slice(0, 200)}`);
      await settle();
    }
  }

  console.log("F) 内置资产从新布局可发现、可启动");
  {
    const names = ["loop", "spec"];
    const listed = engine.listAll().text;
    for (const name of names) check(`list 发现内置 ${name}`, listed.includes(`**${name}**`), listed.slice(0, 400));
    for (const name of names) {
      const started = await engine.start(name, "启动检查", sid);
      check(`内置 ${name} 从新布局可启动`, started.ok === true, started.text);
      const expectedRoot = path.join(REPO, "workflows", name);
      check(`内置 ${name} 的参考根取目录形态（兼容单文件不遮蔽目录）`,
        injectedRoot(String(started.text)) === expectedRoot, injectedRoot(String(started.text)));
      await settle();
    }
  }

  console.log("G) 用户级资产也用同一条参考根规则");
  {
    const started = await engine.start("global-flow", "写一行", sid);
    const doText = String(started.text);
    check("用户级目录形态的 Flow 可启动", started.ok === true, doText.slice(0, 300));
    const doRoot = injectedRoot(doText);
    check("用户级 Flow 的参考根是它自己的资产目录", doRoot === globalFlowDir, doRoot);
    check("用户级 Flow 按参考根读得到同目录资源",
      readRelative(doRoot, "notes.md").includes("产物只写一行"), doRoot);
    await engine.onSubmit(sid, "写好了");
    await waitFor(() => verifyRequests.some((item) => item.workflow?.name === "global-flow"));
    const req = verifyRequests.find((item) => item.workflow?.name === "global-flow");
    check("用户级 Flow 的 CHECK 也拿到同一个参考根",
      Boolean(req) && injectedRoot(buildCheckPrompt(req, true)) === globalFlowDir, req?.assetPath);
    await settle();
  }

  console.log("H) 内置资产收敛为 loop 与 spec");
  {
    const names = fs.readdirSync(path.join(REPO, "workflows")).sort();
    check("workflows/ 只有 loop 与 spec 两个内置资产目录",
      JSON.stringify(names) === JSON.stringify(["loop", "spec"]), JSON.stringify(names));
    for (const name of names) {
      check(`内置 ${name} 的目录形态入口存在`,
        fs.statSync(path.join(REPO, "workflows", name, "workflow.yaml")).isFile());
    }
    const builtinWs = fs.mkdtempSync(path.join(os.tmpdir(), "rf-builtin-"));
    const builtinNames = listWorkflowsIn(builtinWs).map((item) => item.name).sort();
    fs.rmSync(builtinWs, { recursive: true, force: true });
    check("内置工作流清单恰好是 loop 与 spec",
      JSON.stringify(BUILTIN_WORKFLOWS) === JSON.stringify(["loop", "spec"]), JSON.stringify(BUILTIN_WORKFLOWS));
    check("内置发现包含 loop 与 spec",
      builtinNames.includes("loop") && builtinNames.includes("spec"), JSON.stringify(builtinNames));
  }

  console.log("I) 子工作流展开后的步骤带子资产参考根");
  {
    const before = verifyRequests.length;
    const started = await engine.start("parent-flow", "写一行", sid);
    const doText = String(started.text);
    check("父工作流可启动并展开子工作流", started.ok === true && doText.includes("call/only"), doText.slice(0, 500));
    const doRoot = injectedRoot(doText);
    check("子步骤 DO 的参考根是子资产目录（不是调用点）", doRoot === childFlowDir, doRoot);
    check("子步骤执行者按参考根读得到子目录的 notes.md",
      readRelative(doRoot, "notes.md").includes("子工作流约定"), doRoot);

    await engine.onSubmit(sid, "写好了");
    const got = await waitFor(() => verifyRequests.slice(before).some((item) => item.workflow?.name === "parent-flow"));
    const req = verifyRequests.slice(before).find((item) => item.workflow?.name === "parent-flow");
    check("子步骤 CHECK 请求带子资产的入口文件",
      got && req.assetPath === path.join(childFlowDir, "workflow.yaml"), req?.assetPath);
    if (req) {
      const checkText = buildCheckPrompt(req, true);
      check("子步骤 CHECK 与 DO 拿到同一个子资产参考根", injectedRoot(checkText) === childFlowDir, injectedRoot(checkText));
      check("子步骤验证者按参考根读得到同一份 notes.md",
        readRelative(childFlowDir, "notes.md").includes("子工作流约定"), childFlowDir);
    }
    await settle();
  }

  console.log("J) 符号链接资产：发现面与加载面同一条口径");
  {
    const listed = engine.listAll().text;
    for (const name of ["linked-flow", "linked-single"]) {
      check(`list 发现软链资产 ${name}`, listed.includes(`**${name}**`), listed.slice(0, 600));
    }
    const skillAssets = listWorkflowsIn(ws);
    check("动态技能发现同样列出软链资产",
      ["linked-flow", "linked-single"].every((name) => skillAssets.some((asset) => asset.name === name)),
      JSON.stringify(skillAssets.map((asset) => asset.name)));
    for (const target of [
      path.join(workflowsDir, "linked-flow"),
      path.join(workflowsDir, "linked-single.yaml"),
    ]) {
      const result = engine.diagnose(target);
      check(`doctor 按软链路径诊断 ${path.basename(target)}`, result.ok === true, result.text.slice(0, 400));
    }

    const started = await engine.start("linked-flow", "写一行", sid);
    check("软链目录形态的 Flow 可启动", started.ok === true, started.text.slice(0, 300));
    check("软链目录形态的参考根是链接所在目录", injectedRoot(String(started.text)) === path.join(workflowsDir, "linked-flow"),
      injectedRoot(String(started.text)));
    await engine.onSubmit(sid, "写好了");
    await waitFor(() => verifyRequests.some((item) => item.workflow?.name === "linked-flow"));
    await settle();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => { console.error(error); process.exit(1); });
