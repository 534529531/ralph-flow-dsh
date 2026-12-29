/**
 * v2.7.0 发布验收（#22）：把已实现的 `verifier_progress` 能力作为一次向后兼容的
 * minor 版本交付给下游。发布说明与能力属于 v2.7.0；包版本在后续发版里继续递增，
 * 所以「当前包版本」从根 `package.json` 动态读取，「v2.7.0 发布说明内容」仍按键归档断言。
 *
 * 验收面选在**发布接缝**上，不碰引擎内部：
 *   1. 从根 `package.json` 动态读取当前版本（校验为合法非空 semver），并校验
 *      `package-lock.json` 与打包产物逐字一致；公开契约与 2.6.0 逐项一致
 *      （工具/命令/工作流 YAML 方言不在本测试里重验，由既有 `*-test.mjs` 套件钉住）；
 *   2. 面向使用者的文档说明 `verifier_progress` 事件、字段与精简元数据约束，并与既有
 *      执行日志文档互链；
 *   3. 发布说明包含新增事件、兼容性结论与下游 `ralph-AFK` 可升锁的精确版本；
 *   4. `npm pack` 的包名版本化，解包后的构建产物（`lib/`）可检索到该能力。
 *
 * 为什么发布也要有测试：验收条件里「无破坏性变更」「包里有能力」都是可机读的事，
 * 靠人记得逐条核对就会漂。这里把它们变成 fail-closed 的断言。
 */
import host from "@deepseek-ai/dsh/package.json" with { type: "json" };
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPackedPackageInfo } from "./helpers/packed-package-info.mjs";
import { isSemver } from "./helpers/semver.mjs";
import { evaluatePluginCompatibility } from "@deepseek-ai/dsh-app-boot";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 发布说明对应的版本（v2.7.0 引入 verifier_progress）；发布说明按它归档。 */
const RELEASE_VERSION = "2.7.0";
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf-8"));
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf-8");

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name} ${extra}`); }
}

/** 与键顺序无关的 JSON 比较，避免测试锁死 `package.json` 的书写顺序。 */
function sameJson(a, b) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
    }
    return v;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
/** 当前包版本：由根 `package.json` 动态给出，package.json / lock / 打包产物三处必须逐字一致。 */
const VERSION = pkg.version;

// ── 1. 版本 ────────────────────────────────────────────────────────────────
check("package.json 版本为合法非空 semver", isSemver(VERSION), `实际 ${JSON.stringify(VERSION)}`);
check("package-lock.json 顶层版本与 package.json 一致", lock.version === VERSION, `实际 ${lock.version}，期望 ${VERSION}`);
check("package-lock.json 根包版本与 package.json 一致", lock.packages?.[""]?.version === VERSION, `实际 ${lock.packages?.[""]?.version}，期望 ${VERSION}`);

// ── 2. 公开契约无破坏性变化 ──────────────────────────────────────────────────
check("运行时依赖仍只有 js-yaml（零新增依赖）", sameJson(pkg.dependencies, { "js-yaml": "^4.1.1" }), JSON.stringify(pkg.dependencies));

const EXPECTED_EXPORTS = {
  ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
  "./package.json": "./package.json",
  "./client": { types: "./lib/client/index.d.ts", default: "./lib/client.js" },
  "./typert": { types: "./lib/typert.d.ts", default: "./lib/typert.js" },
};
check("exports 公开入口未变", sameJson(pkg.exports, EXPECTED_EXPORTS), JSON.stringify(pkg.exports));
check("main / types 未变", pkg.main === "lib/index.js" && pkg.types === "lib/index.d.ts", `${pkg.main} / ${pkg.types}`);

// #37 发布包表面收敛：files 清单移除已删除的 `graphs` 资产目录，只保留构建产物与单一工作流资产。
const EXPECTED_FILES = ["lib", "workflows", "cordis.patch.yml", "README.md", "skills"];
check("发布 files 清单收敛为构建产物 + 单一工作流资产", sameJson([...(pkg.files ?? [])].sort(), [...EXPECTED_FILES].sort()), JSON.stringify(pkg.files));

/** Current host line this package targets; no legacy 0.x branch is kept. */
const HOST_VERSION = host.version;
const DSH_PEER_RANGE = HOST_VERSION;
const EXPECTED_PEERS = [
  "@deepseek-ai/cordis", "@deepseek-ai/dsh-agent", "@deepseek-ai/dsh-llm", "@deepseek-ai/dsh-tools",
  "@deepseek-ai/dsh-subagent", "@deepseek-ai/dsh-session", "@deepseek-ai/dsh-compaction",
  "@deepseek-ai/dsh-commands", "@deepseek-ai/dsh-skill", "@deepseek-ai/dsh-home-paths",
  "@deepseek-ai/dsh-client-ui-chat", "@deepseek-ai/dsh-client-ui-conversation",
  "@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-session-panel", "@deepseek-ai/dsh-typert-protocol",
  "@deepseek-ai/dsh-typert-registry", "@deepseek-ai/dsh-api-gateway", "@deepseek-ai/dsh-session-query",
  "@deepseek-ai/dsh-client-ui-primitives", "@deepseek-ai/dsh-client-ui-sidebar-right",
];
check("peer 依赖包集合未变", sameJson(Object.keys(pkg.peerDependencies ?? {}).sort(), [...EXPECTED_PEERS].sort()), JSON.stringify(Object.keys(pkg.peerDependencies ?? {})));
check("cordis peer 范围对齐 0.4 宿主线", pkg.peerDependencies?.["@deepseek-ai/cordis"] === "^4.3.0", pkg.peerDependencies?.["@deepseek-ai/cordis"]);
check(`其余宿主 peer 范围对齐 ${HOST_VERSION}`, EXPECTED_PEERS.filter((n) => n !== "@deepseek-ai/cordis").every((n) => pkg.peerDependencies?.[n] === DSH_PEER_RANGE));
check("全部 peer 仍标记 optional（不触发自动补装）", Object.values(pkg.peerDependenciesMeta ?? {}).every((m) => m?.optional === true) && Object.keys(pkg.peerDependenciesMeta ?? {}).length === EXPECTED_PEERS.length);

const EXPECTED_INJECT = [
  "@deepseek-ai/dsh-client-ui-chat", "@deepseek-ai/dsh-client-ui-conversation",
  "@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-session-panel", "@deepseek-ai/dsh-api-gateway",
  "@deepseek-ai/dsh-client-ui-primitives", "@deepseek-ai/dsh-client-ui-sidebar-right",
];
check("dsh 客户端插件装配面保持注入集合，external 只走 UI 原语 ./client 子路径",
  sameJson(pkg.dsh?.client?.inject, EXPECTED_INJECT)
  && sameJson(pkg.dsh?.client?.external, ["react", "@deepseek-ai/dsh-api-gateway/client", "@deepseek-ai/dsh-client-ui-primitives/client"])
  && pkg.dsh?.client?.platform === "web",
  JSON.stringify(pkg.dsh?.client));

// 0.4 宿主准入：engines.dsh 是唯一判据，必须接受目标宿主、拒绝旧 0.2 宿主并给出最低版本原因。
check("engines.dsh 声明 0.4 宿主线", pkg.engines?.dsh === `^${HOST_VERSION}`, JSON.stringify(pkg.engines));
check("宿主兼容门禁接受已安装的 dsh", evaluatePluginCompatibility(pkg, {}, HOST_VERSION) === undefined);
const admittedLegacy = evaluatePluginCompatibility(pkg, {}, "0.2.1-rc.5");
check("宿主兼容门禁拒绝 dsh 0.2.x 并给出 engines.dsh 最低版本原因",
  admittedLegacy?.requirements?.["engines.dsh"] === `^${HOST_VERSION}`,
  JSON.stringify(admittedLegacy));
check("全部宿主 devDependency 与 peerDependency 对齐已安装的 dsh",
  [...Object.keys(pkg.peerDependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
    .filter((n) => n.startsWith("@deepseek-ai/dsh-"))
    .every((n) => (pkg.peerDependencies?.[n] ?? pkg.devDependencies?.[n]) === HOST_VERSION),
  JSON.stringify({ peers: pkg.peerDependencies, dev: pkg.devDependencies }));
check("dsh bundle patch 未变", pkg.dsh?.bundle?.patch === "./cordis.patch.yml", pkg.dsh?.bundle?.patch);

// ── 3. 面向使用者的文档 ─────────────────────────────────────────────────────
const commands = readText("docs/commands.md");
const howItWorks = readText("docs/how-it-works.md");
const readme = readText("README.md");

check("commands.md 的事件一览列出 verifier_progress", /\|\s*`verifier_progress`\s*\|/.test(commands));
check("commands.md 用独立小节解释该事件与字段", /###\s+verifier_progress/.test(commands));
const DOC_FIELDS = ["step", "checkIndex", "childId", "kind", "turn", "stepNumber", "tool", "isError", "node", "attempt"];
check("commands.md 字段说明覆盖完整元数据", DOC_FIELDS.every((f) => commands.includes(`\`${f}\``)), DOC_FIELDS.filter((f) => !commands.includes(`\`${f}\``)).join(","));
check("commands.md 写明四类真实推进边界", ["step_start", "tool_call", "tool_result", "step_end"].every((k) => commands.includes(`\`${k}\``)));
check("commands.md 写明只记精简元数据、不落盘输出与推理正文", /不落盘/.test(commands) && /工具输出/.test(commands) && /推理正文/.test(commands));
check("commands.md 指向既有执行日志文档", /how-it-works\.md#日志/.test(commands));
check("how-it-works.md 的日志节提到 verifier_progress", howItWorks.includes("verifier_progress"));
check("how-it-works.md 互链到命令参考的事件字段", /commands\.md#verifier_progress/.test(howItWorks));
check("README 能力表向使用者提到 verifier_progress", /日志与报告[^\n]*verifier_progress/.test(readme));

// ── 4. 发布说明 ─────────────────────────────────────────────────────────────
const NOTES_REL = `docs/releases/v${RELEASE_VERSION}.md`;
const notes = fs.existsSync(path.join(ROOT, NOTES_REL)) ? readText(NOTES_REL) : "";
check(`发布说明 docs/releases/v${RELEASE_VERSION}.md 已准备`, notes.length > 0);
check("发布说明写明新增 verifier_progress 事件", notes.includes("verifier_progress"));
check("发布说明列出关键字段与精简元数据约束", ["checkIndex", "kind", "tool", "isError"].every((f) => notes.includes(f)) && /不落盘|不记录/.test(notes) && /工具输出/.test(notes) && /推理正文/.test(notes));
check("发布说明给出向后兼容结论", /无破坏性变更|向后兼容/.test(notes));
check("发布说明给出下游 ralph-AFK 精确升锁版本", /ralph-AFK/.test(notes) && notes.includes(RELEASE_VERSION));
check("发布说明给出发布后版本校验命令", notes.includes(`npm view ralphflow-dsh@${RELEASE_VERSION} version`));
check("发布说明如实列出 2.6.0 以来的运行期变更（含归档拼回保留份）", /自 v2\.6\.0 以来的运行期变更/.test(notes) && /归档/.test(notes) && /(拼回|轮转保留份)/.test(notes));
check("发布说明不再声称本版本仅提升版本或归档机制未变", !/仅提升包版本/.test(notes) && !/归档机制未变/.test(notes));
check("发布说明可从文档入口找到", readText("docs/README.md").includes(`releases/v${RELEASE_VERSION}.md`));

// ── 5. 发布包由构建产物组成且包含本能力 ──────────────────────────────────────
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("npm_config_") && !k.startsWith("npm_package_") && k !== "npm_lifecycle_event" && k !== "npm_lifecycle_script"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rf-release-"));
try {
  const packed = spawnSync(NPM, ["pack", "--json", "--pack-destination", tmp], { cwd: ROOT, encoding: "utf-8", env: cleanEnv });
  check("npm pack 成功", packed.status === 0, (packed.stderr || "").slice(-300));
  const info = readPackedPackageInfo(packed.stdout);
  check("npm pack --json 返回可识别的包信息（filename 与 files）", Boolean(info), (packed.stdout || "").slice(0, 200));

  const expectedTgz = `ralphflow-dsh-${VERSION}.tgz`;
  const tgz = path.basename(info?.filename ?? "");
  check(`包名为 ${expectedTgz}`, tgz === expectedTgz, tgz);

  const UNPACK_CHECKS = [
    "解包发布包成功",
    "包内 package.json 版本与根 package.json 一致",
    "包内是构建产物 lib/（不含 src/）",
    "构建产物可检索到 verifier_progress 能力",
    "包内包含使用者文档与内置资产",
  ];
  /** 包信息不可用时逐条记失败，绝不拿空文件名去解包后抛未捕获异常。 */
  const failChecks = (names, detail) => {
    for (const name of names) { fail++; console.error(`  ✗ ${name}\n      ${detail}`); }
  };

  if (tgz !== expectedTgz) {
    failChecks(UNPACK_CHECKS, `包信息不可识别或文件名不可用：filename=${JSON.stringify(info?.filename)}`);
  } else {
    const unpack = path.join(tmp, "unpack");
    fs.mkdirSync(unpack);
    const tar = spawnSync("tar", ["-xzf", path.join(tmp, tgz), "-C", unpack], { encoding: "utf-8", env: cleanEnv });
    check("解包发布包成功", tar.status === 0, (tar.stderr || "").slice(-300));
    const unpackedManifest = path.join(unpack, "package", "package.json");
    if (tar.status !== 0 || !fs.existsSync(unpackedManifest)) {
      failChecks(UNPACK_CHECKS.slice(1), "解包失败或包内缺少 package.json");
    } else {
      const packedPkg = JSON.parse(fs.readFileSync(unpackedManifest, "utf-8"));
      check("包内 package.json 版本与根 package.json 一致", packedPkg.name === "ralphflow-dsh" && packedPkg.version === VERSION, `${packedPkg.name}@${packedPkg.version}，期望 ${VERSION}`);
      check("包内是构建产物 lib/（不含 src/）", fs.existsSync(path.join(unpack, "package", "lib", "index.js")) && !fs.existsSync(path.join(unpack, "package", "src")));

      const verifyJs = path.join(unpack, "package", "lib", "verify.js");
      const verifyText = fs.existsSync(verifyJs) ? fs.readFileSync(verifyJs, "utf-8") : "";
      check("构建产物可检索到 verifier_progress 能力", verifyText.includes("verifier_progress") && verifyText.includes("session/event"));

      const packedFiles = info.files.map((f) => f.path);
      check("包内包含使用者文档与内置资产", packedFiles.includes("README.md") && packedFiles.some((p) => p.startsWith("workflows/")) && packedFiles.some((p) => p.startsWith("skills/")));
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
