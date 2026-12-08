#!/usr/bin/env node
/**
 * 查看器死样式与 v2 Graph 残余证据清理（#42）的静态接缝。
 *
 * 只看仓库里可复核的事实：
 *   A) 注入样式表里每条 `.rv-*` 选择器都能在查看器组件树的 className 里找到使用；
 *   B) 工单点名的四条死选择器不再出现；
 *   C) 仓库不再引用已删除的 Graph 截图脚本名；
 *   D) v2 归档不把 `viewer-codewiki.png` 当作现行查看器证据；保留它时必须标为历史附件；
 *   E) v2 归档索引的相对指针全部可解析。
 *
 * 为什么是静态核对：查看器样式注入在浏览器里执行，无头渲染夹具拿不到 CSS；
 * 选择器与 className 的对应关系是源码事实，直接交叉核对比启动宿主更贴近判据。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VIEWER = path.join(REPO, "src", "client", "viewer.tsx");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ""}`); }
};

/** 递归列出仓库内文件，跳过 `.git`、依赖与构建产物。 */
function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "lib") continue;
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(target);
    else yield target;
  }
}

const source = fs.readFileSync(VIEWER, "utf-8");
const cssMatch = /const css = `([\s\S]*?)`;/.exec(source);
check("viewer.tsx 里有可解析的注入样式表", Boolean(cssMatch));
const css = cssMatch?.[1] ?? "";

/** 样式表中的每个 `.rv-*` 选择器类名（声明里的 `--rv-*` 变量不带点，不会误命中）。 */
const selectorClasses = new Set([...css.matchAll(/\.(rv-[a-z0-9-]+)/g)].map((match) => match[1]));

/** 组件树里的 className 使用：去掉样式表本身后再扫 JSX。 */
const componentSource = source.replace(cssMatch?.[0] ?? "", "");
const usedClasses = new Set();
for (const match of componentSource.matchAll(/className\s*=\s*"([^"]*)"/g)) {
  for (const token of match[1].split(/\s+/).filter(Boolean)) usedClasses.add(token);
}

console.log("A) 注入样式表只保留组件树实际使用的 .rv-* 类");
{
  const dead = [...selectorClasses].filter((name) => !usedClasses.has(name)).sort();
  check("没有找不到 className 使用的 .rv-* 选择器", dead.length === 0, `无引用选择器：${dead.map((name) => `.${name}`).join(", ")}`);
  check("样式表确实解析出了选择器", selectorClasses.size > 0, JSON.stringify([...selectorClasses]));
}

console.log("\nB) 工单点名的四条死选择器已删除");
{
  for (const name of ["rv-code", "rv-list", "rv-meta-row", "rv-mono"]) {
    check(`注入样式表不再有 .${name}`, !selectorClasses.has(name));
    check(`组件树没有复活 .${name} className`, !usedClasses.has(name));
  }
}

console.log("\nC) 已删除的 Graph 截图脚本不再被引用");
{
  const REMOVED_GRAPH_SCRIPT = ["ui", "graph", "web"].join("-");
  const offenders = [];
  for (const file of walk(REPO)) {
    if (!/\.(?:md|json|mjs|mts|ts|tsx|yml|yaml)$/i.test(file)) continue;
    const text = fs.readFileSync(file, "utf-8");
    if (text.includes(REMOVED_GRAPH_SCRIPT)) offenders.push(path.relative(REPO, file));
  }
  check("仓库内没有已删除 Graph 截图脚本的引用", offenders.length === 0, offenders.join(", "));
}

console.log("\nD) v2 归档不再把 viewer-codewiki.png 当作现行证据");
{
  const shot = path.join(REPO, "docs", "v2", "evidence", "ui-viewer", "viewer-codewiki.png");
  const references = [];
  for (const file of walk(REPO)) {
    if (!/\.(?:md|json)$/i.test(file)) continue;
    const lines = fs.readFileSync(file, "utf-8").split("\n");
    lines.forEach((line, index) => {
      if (!line.includes("viewer-codewiki.png")) return;
      references.push({ file: path.relative(REPO, file), line: index + 1, text: line });
    });
  }
  if (!fs.existsSync(shot)) {
    check("截图已删除时，仓库内不再引用 viewer-codewiki.png", references.length === 0,
      references.map((ref) => `${ref.file}:${ref.line}`).join(", "));
  } else {
    const unlabelled = references.filter((ref) => !/历史/.test(ref.text));
    check("保留截图时，每处引用都标明它是历史附件", unlabelled.length === 0,
      unlabelled.map((ref) => `${ref.file}:${ref.line}`).join(", "));
  }
}

console.log("\nE) v2 归档索引的相对指针可解析");
{
  const index = path.join(REPO, "docs", "v2", "README.md");
  const text = fs.readFileSync(index, "utf-8");
  const missing = [];
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].split("#")[0];
    if (!target || /^(?:https?:|mailto:|\/)/i.test(target)) continue;
    if (!fs.existsSync(path.resolve(path.dirname(index), target))) missing.push(target);
  }
  check("v2 归档索引没有悬空相对链接", missing.length === 0, missing.join(", "));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
