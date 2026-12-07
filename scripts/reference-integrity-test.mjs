#!/usr/bin/env node
/**
 * 内置资产与创建参考收敛（#35）的装配接缝。
 *
 * 只看用户可观察的结果，不读实现内部状态：
 *   A) 内置工作流恰好是 `loop` 与 `spec`；`codewiki` / `create-graph` 的资产目录与资源目录已删除；
 *   B) 动态资产发现只返回这两个内置项，已删除的资产回落到「未找到」；
 *   C) `ralphflow-create` 技能只有单一路径：正文与描述统一用「工作流资产」，不区分 Flow/Graph，
 *      不启动 `create-graph`；
 *   D) 随包写作参考只剩权威规范、许可、来源与校验清单；校验清单与实际文件一一对应；
 *   E) 现行文档与创建技能里的相对指针全部可解析，不再指向已删除的方法文档。
 *
 * 纪律：临时 HOME + 临时工作区，绝不读写真实 `~/.dsh`。
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import yaml from "js-yaml";

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "rf-ref-home-"));
process.env.DSH_HOME = path.join(process.env.HOME, ".dsh");
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });
delete process.env.RALPH_FLOW_STATE_DIR;
delete process.env.RALPH_FLOW_HEADLESS;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_DIR = path.join(REPO, "skills", "ralphflow-create");
const MATT_DIR = path.join(SKILL_DIR, "matt");
const engine = await import(pathToFileURL(path.join(REPO, "lib", "engine.js")).href);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 500)}` : ""}`); }
};
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf-8");
const entries = (dir) => fs.readdirSync(dir).sort();

/** 已删除的随包方法文档：现行文档与技能里不应再出现这些名字。 */
const REMOVED_DOCS = [
  "graph-authoring.md",
  "ralphflow-authoring.md",
  "testing-workflow.md",
  "grilling.md",
  "to-spec.md",
  "to-tickets.md",
  "SKILL-MECHANICS.md",
];

/** 现行文档（不含历史证据目录）：它们才是用户与作者会照着做的说明。 */
function currentDocs() {
  const out = [path.join(REPO, "AGENTS.md"), path.join(REPO, "README.md")];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      const rel = path.relative(REPO, p);
      if (entry.isDirectory()) {
        if (rel === path.join("docs", "v2") || rel === path.join("docs", "releases")) continue;
        walk(p);
      } else if (/\.md$/i.test(entry.name)) out.push(p);
    }
  };
  walk(path.join(REPO, "docs"));
  walk(SKILL_DIR);
  return out.filter((p) => fs.existsSync(p));
}

/** 抽出 Markdown 相对链接的目标（忽略锚点、网络地址与绝对路径）。 */
function relativeLinks(text) {
  const links = [];
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].split("#")[0];
    if (!target || /^(?:https?:|mailto:|\/)/i.test(target)) continue;
    links.push(target);
  }
  return links;
}

console.log("A) 内置资产恰好是 loop 与 spec");
{
  const workflows = entries(path.join(REPO, "workflows"));
  check("workflows/ 只有 loop 与 spec", JSON.stringify(workflows) === JSON.stringify(["loop", "spec"]), JSON.stringify(workflows));
  check("内置 create-graph 资产目录已删除", !fs.existsSync(path.join(REPO, "workflows", "create-graph")));
  check("内置 codewiki Graph 资产目录已删除", !fs.existsSync(path.join(REPO, "graphs")));
  check("BUILTIN_WORKFLOWS 恰好是 loop 与 spec",
    JSON.stringify(engine.BUILTIN_WORKFLOWS) === JSON.stringify(["loop", "spec"]), JSON.stringify(engine.BUILTIN_WORKFLOWS));
  check("builtinWorkflowPath('create-graph') 不再解析到资产", engine.builtinWorkflowPath("create-graph") === undefined);
  check("builtinWorkflowPath('codewiki') 不再解析到资产", engine.builtinWorkflowPath("codewiki") === undefined);
}

console.log("\nB) 动态资产发现只返回现存工作流");
{
  const ws = fs.mkdtempSync(path.join(process.env.HOME, "ws-"));
  const listed = engine.listWorkflowsIn(ws);
  const names = listed.map((w) => w.name).sort();
  check("listWorkflowsIn 恰好返回 loop 与 spec", JSON.stringify(names) === JSON.stringify(["loop", "spec"]), JSON.stringify(names));
  check("两个内置项都有描述（列表里不再出现「(无描述)」）",
    listed.every((w) => typeof w.desc === "string" && w.desc.trim().length > 0), JSON.stringify(listed));
}

console.log("\nC) ralphflow-create 只有单一路径");
{
  const raw = read("skills/ralphflow-create/SKILL.md");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  const meta = match ? yaml.load(match[1]) : null;
  const body = (match?.[2] ?? "").trim();
  check("SKILL.md 是合法文件技能（frontmatter 有 name / description）",
    meta?.name === "ralphflow-create" && typeof meta?.description === "string", JSON.stringify(meta));
  check("描述使用「工作流资产」术语，不区分 Flow/Graph/DAG",
    /工作流资产/.test(meta?.description ?? "") && !/\bFlow\b|\bGraph\b|\bDAG\b/.test(meta?.description ?? ""), meta?.description);
  check("正文只有工作流创建一条路径（不出现 Flow/Graph/DAG 分支）",
    body.length > 0 && !/\bFlow\b|\bGraph\b|\bDAG\b/.test(body), body.slice(0, 300));
  check("正文不启动 create-graph", !body.includes("create-graph") && !body.includes("ralphflow_start"), body.slice(0, 300));
  check("正文覆盖目标与验收条件 → 写作指南 → 写出资产 → doctor → 交路径",
    ["目标", "验收条件", "workflow-authoring.md", "matt/writing-for-agents.md", "ralphflow_doctor", "工作流资产"]
      .every((needle) => body.includes(needle)), body.slice(0, 400));
}

console.log("\nD) 随包写作参考只剩权威规范、许可、来源与校验清单");
{
  check("创建技能资源只剩 SKILL.md + workflow-authoring.md + matt/",
    JSON.stringify(entries(SKILL_DIR)) === JSON.stringify(["SKILL.md", "matt", "workflow-authoring.md"]),
    JSON.stringify(entries(SKILL_DIR)));
  const matt = entries(MATT_DIR);
  check("matt/ 只剩 LICENSE / SHA256SUMS / SOURCE.md / writing-for-agents.md",
    JSON.stringify(matt) === JSON.stringify(["LICENSE", "SHA256SUMS", "SOURCE.md", "writing-for-agents.md"]),
    JSON.stringify(matt));
  for (const rel of REMOVED_DOCS) {
    check(`已删除 ${rel}`, !fs.existsSync(path.join(SKILL_DIR, rel)) && !fs.existsSync(path.join(MATT_DIR, rel)));
  }
  const manifest = read("skills/ralphflow-create/matt/SHA256SUMS").split(/\r?\n/).filter((line) => line.trim());
  const listedFiles = manifest.map((line) => line.replace(/^[a-f0-9]{64} {2}/, ""));
  const shipped = matt.filter((f) => f !== "SHA256SUMS" && f !== "SOURCE.md").sort();
  check("SHA256SUMS 与实际随包文件一一对应（许可 + 权威规范）",
    JSON.stringify([...listedFiles].sort()) === JSON.stringify(shipped), JSON.stringify({ listedFiles, shipped }));
  let hashesOk = true;
  for (const line of manifest) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
    if (!match) { hashesOk = false; continue; }
    const actual = createHash("sha256").update(fs.readFileSync(path.join(MATT_DIR, match[2]))).digest("hex");
    if (actual !== match[1]) hashesOk = false;
  }
  check("校验清单里每个哈希都与实际文件一致", hashesOk);
  const verified = spawnSync(process.execPath, [path.join(REPO, "scripts", "verify-matt.mjs")], { encoding: "utf-8", cwd: REPO });
  check("随包参考完整性校验脚本通过（npm run verify 的同一条入口）",
    verified.status === 0 && /一致/.test(verified.stdout ?? ""), `${verified.status} ${verified.stdout} ${verified.stderr}`);
}

console.log("\nE) 现行文档与技能指针没有悬空链接");
{
  const docs = currentDocs();
  check("扫到了现行文档（不是空集）", docs.length > 0, String(docs.length));
  const dangling = [];
  const stale = [];
  for (const file of docs) {
    const text = fs.readFileSync(file, "utf-8");
    for (const needle of REMOVED_DOCS) {
      if (text.includes(needle)) stale.push(`${path.relative(REPO, file)} → ${needle}`);
    }
    for (const link of relativeLinks(text)) {
      const target = path.resolve(path.dirname(file), link);
      if (!fs.existsSync(target)) dangling.push(`${path.relative(REPO, file)} → ${link}`);
    }
  }
  check("现行文档不再引用已删除的方法文档", stale.length === 0, stale.join(" | "));
  check("现行文档里的相对链接全部可解析（无悬空指针）", dangling.length === 0, dangling.join(" | "));

  const skillLinks = [];
  for (const file of docs.filter((p) => p.startsWith(SKILL_DIR))) {
    skillLinks.push(...relativeLinks(fs.readFileSync(file, "utf-8")).map((link) => ({ file, link })));
  }
  check("创建技能正文与写作指南的相对指针都能落到真实文件",
    skillLinks.every(({ file, link }) => fs.existsSync(path.resolve(path.dirname(file), link))),
    skillLinks.map(({ file, link }) => `${path.relative(REPO, file)} → ${link}`).join(" | "));
}

fs.rmSync(process.env.HOME, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
