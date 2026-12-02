/**
 * 运行态布局：**项目根 / 用户根 / 外部状态根**。
 *
 * 规则与 `@deepseek-ai/dsh-skill-filesystem` 的 Skill 根一致（源码在
 * `findProjectRoot` 与 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome`）：
 *
 * - 项目根：从目录向上找到最近的**含 `.git`** 的祖先目录；一个都没有就用该目录本身
 *   （原生 Skill 的 `<projectRoot>/.dsh/skills` 就是这条规则）。
 * - 用户根：`resolveDshHome()` —— 显式配置 > `$DSH_HOME`（支持 `~`，空值视为未设置）
 *   > `~/.dsh`。
 *
 * 插件的项目级数据（资产 + 实例/报告/产出）默认全部挂在项目根；用户级资产挂在用户根。
 * 无人值守运行时可以把**运行态**（实例、报告、产出）搬出项目根（`RALPH_FLOW_STATE_DIR`），
 * 并让工作流来源只认用户级与内置（`RALPH_FLOW_HEADLESS`）。两件事都在这里解析成一份布局，
 * Flow 与 Graph 共用，绝不各自拼路径。
 *
 * 这里只解析路径，不建目录、不校验内容。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";

/** 插件命名空间：项目内 `.dsh/ralph-flow/`，用户级 `<DSH_HOME>/ralph-flow/`。 */
export const RALPH_FLOW_NAME = "ralph-flow";

/**
 * 项目内的运行时根目录。**项目根 dot-dir**（§1.8）：项目根 = 最近的含 `.git` 的祖先目录，
 * 与原生 Skill 的 `<projectRoot>/.dsh/skills` 用同一条规则；用户级命名空间
 * `<DSH_HOME>/ralph-flow/` 由本文件解析。
 *
 * 注意：这里是**项目根相对路径**（含 `/`），`path.join(projectRoot, RALPH_FLOW_DIR)` 仍成立。
 */
export const RALPH_FLOW_DIR = ".dsh/ralph-flow";

/** 运行态外部化：设置后 instances/reports/artifacts 全部落这个目录（支持 `~`）。 */
export const RALPH_FLOW_STATE_DIR_ENV = "RALPH_FLOW_STATE_DIR";
/** 无头模式开关：为真时忽略项目级工作流资产，并拒绝带人工审查门的 Flow / Graph。 */
export const RALPH_FLOW_HEADLESS_ENV = "RALPH_FLOW_HEADLESS";

/** 运行态选项：环境变量的显式版本（插件配置 > 环境变量 > 默认）。 */
export interface RuntimeOptions {
  /** 外部状态目录（等价于 `$RALPH_FLOW_STATE_DIR`）。 */
  stateDir?: string;
  /** 无头模式（等价于 `$RALPH_FLOW_HEADLESS=1`）。 */
  ignoreWorkspaceWorkflows?: boolean;
}

/** 一份解析好的运行态布局：Flow 与 Graph 的所有运行目录都从这里取。 */
export interface RalphFlowLayout {
  /** 运行态根：默认 `<项目根>/.dsh/ralph-flow`；外部化时 = 外部目录。 */
  root: string;
  /** 项目级资产目录：始终 `<项目根>/.dsh/ralph-flow/workflows`（只读发现用）。 */
  workflowsDir: string;
  instancesDir: string;
  reportsDir: string;
  artifactsDir: string;
  /** 外部化：运行态不在项目根下，报告/提示词里的路径要给绝对路径。 */
  external: boolean;
  /** 无头：发现与加载跳过项目级资产目录，Flow / Graph 的人工审查门在加载期拒绝。 */
  headless: boolean;
}

/**
 * 项目根：最近的含 `.git` 的祖先目录；没有就用 `dir` 本身。
 *
 * `.git` 既可以是目录也可以是文件（worktree/submodule），`existsSync` 两种都算。
 */
export function projectRootOf(dir: string): string {
  const start = path.resolve(dir);
  let current = start;
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

/** 用户根：`$DSH_HOME` 或 `~/.dsh`（与原生 Skill 用户根同一套解析）。 */
export function dshUserRoot(): string {
  return resolveDshHome();
}

/** 用户级插件目录：`<DSH_HOME|~/.dsh>/ralph-flow[/...]`。 */
export function userRalphFlowDir(...segments: string[]): string {
  return path.join(dshUserRoot(), RALPH_FLOW_NAME, ...segments);
}

/**
 * 一类资产的搜索目录，顺序 = 优先级：项目级优先，用户级兜底；无头运行只剩用户级。
 * 资产类型的目录名（`workflows/` / `graphs/`）只在这里拼一次。
 */
export function assetSearchDirs(workspace: string, kind: "workflows" | "graphs", headless: boolean): string[] {
  const userDir = userRalphFlowDir(kind);
  return headless ? [userDir] : [path.join(path.resolve(workspace), RALPH_FLOW_DIR, kind), userDir];
}

/**
 * 报告与提示词里的路径写法：外部化时给绝对路径（工作区里读不到它），否则给项目根相对路径。
 * Flow 的报告/产出与 Graph 的报告共用这一条规则。
 */
export function displayPath(projectRoot: string, absolute: string, external: boolean): string {
  return external ? absolute : path.relative(path.resolve(projectRoot), absolute).split(path.sep).join("/");
}

/** 展开 `~` / `~/...`（与 `$DSH_HOME` 的解析口径一致）；其余原样返回。 */
export function expandHomePath(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : undefined;
}

/** 环境变量里的布尔开关：空值与 `0/false/no/off` 算关闭，其余非空值算开启。 */
function truthyEnv(name: string): boolean {
  const raw = process.env[name];
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return value !== "" && value !== "0" && value !== "false" && value !== "no" && value !== "off";
}

/** 无头模式是否开启：插件配置显式开启，或 `$RALPH_FLOW_HEADLESS` 非空且不为假值。 */
export function headlessModeEnabled(explicit?: boolean): boolean {
  return explicit === true || truthyEnv(RALPH_FLOW_HEADLESS_ENV);
}

/**
 * 解析运行态布局。`stateDir` 非空即外部化（显式配置优先于环境变量）；
 * 相对路径按项目根解析 —— 插件只有一个项目根，写相对路径的人指的就是项目旁边。
 */
export function resolveRalphFlowLayout(projectRoot: string, options: RuntimeOptions = {}): RalphFlowLayout {
  const project = path.resolve(projectRoot);
  const configured = nonEmpty(options.stateDir) ?? nonEmpty(process.env[RALPH_FLOW_STATE_DIR_ENV]);
  const externalRoot = configured ? path.resolve(project, expandHomePath(configured)) : undefined;
  const root = externalRoot ?? path.join(project, RALPH_FLOW_DIR);
  return {
    root,
    workflowsDir: path.join(project, RALPH_FLOW_DIR, "workflows"),
    instancesDir: path.join(root, "instances"),
    reportsDir: path.join(root, "reports"),
    artifactsDir: path.join(root, "artifacts"),
    external: externalRoot !== undefined,
    headless: headlessModeEnabled(options.ignoreWorkspaceWorkflows),
  };
}
