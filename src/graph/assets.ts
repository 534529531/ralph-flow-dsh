/**
 * Graph 资产的发现与加载（`graphs/` 目录 + 内置）。
 *
 * 与 Flow 的关系：**目录先分派、再看 kind**（design §2.3）。`workflows/` 只按 Flow 校验，
 * `graphs/` 只按 Graph 校验；`kind` 与目录不一致、或同一名字跨类别出现，都是加载期硬错误，
 * 不做“先找到哪个算哪个”的隐式解析。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { RALPH_FLOW_DIR } from "../engine.js";
import { assetSearchDirs, headlessModeEnabled, userRalphFlowDir, type RuntimeOptions } from "../paths.js";
import { GRAPH_ENTRY_FILE, assetCandidates, discoverAssetsIn } from "../asset-path.js";
import { validateGraphAsset, type GraphAsset } from "./asset.js";

export const GRAPH_DIRNAME = "graphs";
export const BUILTIN_GRAPHS = ["codewiki"] as const;

export interface GraphWorkflowEntry {
  name: string;
  desc: string;
  invalid: boolean;
  problems: string[];
  warnings: string[];
  path?: string;
  source: "workspace" | "global" | "builtin";
  nodes: number;
  id?: string;
}

export interface GraphLoadResult {
  def: GraphAsset | null;
  problems: string[];
  warnings: string[];
  path?: string;
}

export interface DiscoveredYaml {
  kind: "flow" | "graph" | "conflict" | "unknown";
  problems: string[];
  nodes: number;
}

/**
 * 无头运行拒绝人工审查门的统一解释。
 *
 * 与 Flow 同一条纪律：没有会话能执行 `/ralphflow-continue`，Graph 会停在 `waiting_review`
 * 等一个永远不会出现的确认。加载期拒绝，让启动失败得响亮。
 */
function headlessGateProblem(name: string, gates: readonly string[]): string {
  return `Graph 工作流 \`${name}\` 声明了人工审查门（\`manual_step\`：${gates.map((gate) => `\`${gate}\``).join("、")}），但本次是无头运行：没有会话能执行 \`/ralphflow-continue\` 放行它。`
    + `无头运行只接受没有审查门的 Graph：请删掉顶层 \`manual_step\`，让节点由独立 CHECK 的判定自动推进；需要人工审查的工作流放到交互式会话里运行。`;
}

/** 项目级 Graph 资产目录：`<项目根>/.dsh/ralph-flow/graphs/` */
export function graphWorkspaceDir(workspace: string): string {
  return path.join(workspace, RALPH_FLOW_DIR, GRAPH_DIRNAME);
}

/** 用户级 Graph 资产目录：`<DSH_HOME|~/.dsh>/ralph-flow/graphs/` */
export function graphGlobalDir(): string {
  return userRalphFlowDir(GRAPH_DIRNAME);
}

/** 内置 Graph 资产路径（不落盘，随包发布；`lib/graph/assets.js` → `<pkg>/graphs/<name>/graph.yaml`）。 */
export function builtinGraphPath(name: string): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...assetCandidates(path.resolve(here, "..", "..", GRAPH_DIRNAME), name, GRAPH_ENTRY_FILE),
    ...assetCandidates(path.resolve(here, "..", "..", "..", GRAPH_DIRNAME), name, GRAPH_ENTRY_FILE),
  ];
  return candidates.find((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  });
}

/**
 * 只看顶层结构，判断一份 YAML 属于哪类资产。**不替代完整校验**：它只负责在把文件交给
 * Flow 或 Graph 校验器之前，先发现“无 kind 的 nodes”“kind 与结构冲突”“两类结构同写”。
 */
export function classifyYamlDocument(doc: unknown): DiscoveredYaml {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { kind: "unknown", problems: ["内容不是一个 YAML 映射。"], nodes: 0 };
  }
  const record = doc as Record<string, unknown>;
  const problems: string[] = [];
  const hasSteps = Object.prototype.hasOwnProperty.call(record, "steps");
  const hasNodes = Object.prototype.hasOwnProperty.call(record, "nodes");
  const kind = record.kind;
  if (kind !== undefined && kind !== "flow" && kind !== "graph") problems.push("`kind` 只能是 `flow` 或 `graph`。");
  if (hasSteps && hasNodes) problems.push("资产同时写了 `steps` 和 `nodes`：Flow 与 Graph 字段不混用。");
  // 新格式：Graph 也用 Flow 风格的 steps；只有「两类结构同写」才是冲突。
  if (kind === "flow" && hasNodes) problems.push("声明了 `kind: flow` 却写了 `nodes`：Flow 资产必须是 `steps`。");
  if (kind === undefined && hasNodes) problems.push("Graph 资产（`nodes`）必须显式声明 `kind: graph`；无 kind 的 nodes 资产不会被猜测成 Graph。");
  if (problems.length > 0) {
    return { kind: "conflict", problems, nodes: Array.isArray(record.nodes) ? record.nodes.length : 0 };
  }
  if (kind === "graph" || (kind === undefined && hasSteps)) {
    return {
      kind: kind === "graph" ? "graph" : "flow",
      problems: [],
      nodes: Array.isArray(record.nodes) ? record.nodes.length : Array.isArray(record.steps) ? record.steps.length : 0,
    };
  }
  if (hasSteps) return { kind: "flow", problems: [], nodes: 0 };
  return { kind: "unknown", problems: ["没有 `steps` 或 `nodes`：无法判断工作流类别。"], nodes: 0 };
}

function readYamlFile(file: string): { doc?: unknown; problem?: string } {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf-8"); } catch (error) {
    return { problem: `${file} 读取失败：${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    return { doc: yaml.load(raw.replace(/^\uFEFF/, "")) };
  } catch (error) {
    return { problem: `${file} YAML 解析失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

function withGraphIdentity(doc: unknown, name: string): unknown {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return doc;
  const record = doc as Record<string, unknown>;
  return { ...record, id: record.id ?? name, name: record.name ?? name };
}

/** Graph 资产的搜索目录（项目级优先；无头运行只剩用户级），带来源标签。 */
function graphSearchDirs(workspace: string, headless: boolean): Array<{ dir: string; source: "workspace" | "global" }> {
  const globalDir = graphGlobalDir();
  return assetSearchDirs(workspace, GRAPH_DIRNAME, headless)
    .map((dir) => ({ dir, source: dir === globalDir ? "global" as const : "workspace" as const }));
}

function graphCandidatePaths(workspace: string, name: string, headless: boolean): Array<{ file: string; source: GraphWorkflowEntry["source"] }> {
  const out: Array<{ file: string; source: GraphWorkflowEntry["source"] }> = [];
  for (const { dir, source } of graphSearchDirs(workspace, headless)) {
    for (const file of assetCandidates(dir, name, GRAPH_ENTRY_FILE)) out.push({ file, source });
  }
  const builtin = builtinGraphPath(name);
  if (builtin) out.push({ file: builtin, source: "builtin" });
  return out;
}

/**
 * 某工作区里所有 Graph 资产的发现结果（工作区遮蔽全局/内置；不建目录）。
 *
 * 无头运行跳过项目级 `graphs/`：受管仓库里的同名定义不能覆盖工厂内置的 Graph。
 */
export function listGraphWorkflows(workspace: string, runtime: RuntimeOptions = {}): GraphWorkflowEntry[] {
  const headless = headlessModeEnabled(runtime.ignoreWorkspaceWorkflows);
  const found = new Map<string, { file: string; source: GraphWorkflowEntry["source"] }>();
  const addDir = (dir: string, source: GraphWorkflowEntry["source"]): void => {
    for (const [name, file] of discoverAssetsIn(dir, GRAPH_ENTRY_FILE)) {
      if (!found.has(name)) found.set(name, { file, source });
    }
  };
  for (const { dir, source } of graphSearchDirs(workspace, headless)) addDir(dir, source);
  for (const name of BUILTIN_GRAPHS) {
    if (found.has(name)) continue;
    const file = builtinGraphPath(name);
    if (file) found.set(name, { file, source: "builtin" });
  }
  return [...found.entries()].map(([name, { file, source }]) => {
    const { doc, problem } = readYamlFile(file);
    if (problem) return { name, desc: "", invalid: true, problems: [problem], warnings: [], path: file, source, nodes: 0 };
    const classified = classifyYamlDocument(doc);
    if (classified.kind === "flow") {
      return {
        name, desc: "", invalid: true,
        problems: [`${file} 是 Flow 资产（steps），却放在 graphs/ 目录：Flow 资产只放 workflows/。`],
        warnings: [], path: file, source, nodes: 0,
      };
    }
    if (classified.kind !== "graph") {
      return { name, desc: "", invalid: true, problems: classified.problems, warnings: [], path: file, source, nodes: classified.nodes };
    }
    const validation = validateGraphAsset(withGraphIdentity(doc, name));
    if (validation.asset && headless && validation.asset.manual_step.length > 0) {
      return {
        name,
        desc: validation.asset.description ?? "",
        invalid: true,
        problems: [headlessGateProblem(name, validation.asset.manual_step)],
        warnings: validation.warnings,
        path: file,
        source,
        nodes: validation.asset.nodes.length,
        id: validation.asset.id,
      };
    }
    return {
      name,
      desc: validation.asset?.description ?? "",
      invalid: validation.asset === null,
      problems: validation.errors.map((error) => `${error.path || "/"}：${error.message}`),
      warnings: validation.warnings,
      path: file,
      source,
      nodes: validation.asset?.nodes.length ?? classified.nodes,
      ...(validation.asset ? { id: validation.asset.id } : {}),
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

/** 加载一份 Graph 资产（工作区 → 全局 → 内置）；目录/kind 不一致是硬错误。 */
export function loadGraphWorkflow(workspace: string, name: string, runtime: RuntimeOptions = {}): GraphLoadResult {
  const problems: string[] = [];
  const warnings: string[] = [];
  const headless = headlessModeEnabled(runtime.ignoreWorkspaceWorkflows);
  const candidates = graphCandidatePaths(workspace, name, headless);
  // 工作区里的同名文件遮蔽全局/内置：只取第一个存在的候选，但**继续检查**是否还有别的
  // 类别（Flow）用了同一个名字 —— 跨类别同名由 listAssetsIn/doctor 统一报。
  let chosen: { file: string; source: GraphWorkflowEntry["source"] } | undefined;
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate.file).isFile()) { chosen = candidate; break; }
    } catch {}
  }
  if (!chosen) {
    const dir = headless ? graphGlobalDir() : graphWorkspaceDir(workspace);
    problems.push(`未找到 Graph 工作流 "${name}"。把资产放到 ${dir}/<name>/graph.yaml（目录形态；单文件 ${dir}/<name>.yaml 也识别）即可被加载。`);
    return { def: null, problems, warnings };
  }
  const { doc, problem } = readYamlFile(chosen.file);
  if (problem) return { def: null, problems: [problem], warnings, path: chosen.file };
  const classified = classifyYamlDocument(doc);
  if (classified.kind === "flow") {
    problems.push(`${chosen.file} 是 Flow 资产（steps），却放在 graphs/ 目录：Flow 资产只放 workflows/。`);
    return { def: null, problems, warnings, path: chosen.file };
  }
  if (classified.kind !== "graph") {
    problems.push(...classified.problems);
    return { def: null, problems, warnings, path: chosen.file };
  }
  const validation = validateGraphAsset(withGraphIdentity(doc, name));
  warnings.push(...validation.warnings);
  if (!validation.asset) {
    problems.push(...validation.errors.map((error) => `${error.path || "/"}：${error.message}`));
    return { def: null, problems, warnings, path: chosen.file };
  }
  const asset = validation.asset;
  if (headless && asset.manual_step.length > 0) {
    return { def: null, problems: [headlessGateProblem(name, asset.manual_step)], warnings, path: chosen.file };
  }
  if (asset.id !== name) {
    // 启动名与技能名来自目录名（单文件形态是文件名），id 是资产自身标识；不一致会让“报告里的 id”
    // 与“启动的名字”分叉。
    warnings.push(`资产 id "${asset.id}" 与启动名 "${name}" 不一致：启动名以资产名（目录名）为准，报告会同时记录两者。`);
  }
  return { def: asset, problems, warnings, path: chosen.file };
}

/** 跨类别同名：返回同时出现在 Flow 与 Graph 里的名字（doctor/list/start 都据此拒绝）。 */
export function crossKindNameConflicts(flowNames: readonly string[], graphEntries: readonly GraphWorkflowEntry[]): Array<{ name: string; kind: "flow-graph" }> {
  const graphNames = new Set(graphEntries.map((entry) => entry.name));
  return [...new Set(flowNames)].filter((name) => graphNames.has(name)).sort().map((name) => ({ name, kind: "flow-graph" as const }));
}

/** 供测试与 doctor 用：列出候选文件（不读内容）。 */
export function graphAssetFiles(workspace: string, runtime: RuntimeOptions = {}): string[] {
  const files: string[] = [];
  for (const { dir } of graphSearchDirs(workspace, headlessModeEnabled(runtime.ignoreWorkspaceWorkflows))) {
    files.push(...discoverAssetsIn(dir, GRAPH_ENTRY_FILE).values());
  }
  for (const name of BUILTIN_GRAPHS) {
    const file = builtinGraphPath(name);
    if (file) files.push(file);
  }
  return files;
}
