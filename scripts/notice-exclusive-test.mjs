/**
 * Chat 播报独占验收 —— **真实打包客户端 bundle + 真实 dsh 0.3 Conversation 装配**。
 *
 * 判据（对应工单 #51 的验收条件）：
 *   1. 一条 `form: "notice"` 的 ralphflow append 播报在 Chat 目标上只产生一个可见记录：
 *      私有节点 `ralphflow-notice` 以 `exclusive: true` 认领事件，宿主 `input-message`
 *      （非 user 来源 → context 行）不再同时生成第二份；负对照摘掉独占后必然双份。
 *   2. 播报节点定位**会话级**且 `visible`：即使事件落在回合/步骤内，回合过程折叠也吞不掉它；
 *      上下文重置的 replace 事件之后，人类可读记录仍在。
 *   3. 非 `notice` 的 ralphflow append 指令不匹配私有节点，交给宿主默认的 context 行呈现；
 *      私有节点只携带 `summary` / `text`，不把内部来源字段带进 Chat。
 *
 * 载入方式：`loadNoticeClient()` 执行打包产出的 `lib/client.js`，拿到其真实注册的
 * Definition；`loadAssembler()` 执行已安装的 `dsh-client-ui-conversation` 客户端 bundle，
 * 拿到宿主真实的 `ConversationNodeAssembler` 派发引擎。OS 级无副作用。
 */
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { isAppendSurfaceEvent } from "@deepseek-ai/dsh-session/types";
import { loadNoticeClient, isVisibleChatNode } from "./helpers/notice-client.mjs";

const require = createRequire(import.meta.url);
let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name} ${extra}`); }
}

/** Instantiate the installed host's real Conversation dispatch engine from its client bundle. */
function loadAssembler() {
  let record;
  const code = fs.readFileSync(new URL(
    "../node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js", import.meta.url), "utf8");
  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load: (loaded) => { record = loaded; } } },
  });
  if (record === undefined) throw new Error("host Conversation client bundle did not register a module");
  const inert = () => new Proxy(function () {}, {
    get: (_target, key) => key === Symbol.toPrimitive ? () => "" : inert(),
    apply: () => inert(),
    construct: () => inert(),
  });
  const exports = record.factory((id) => {
    if (id === "react") return require("react");
    if (id === "react/jsx-runtime") return require("react/jsx-runtime");
    return inert();
  });
  if (typeof exports.ConversationNodeAssembler !== "function") {
    throw new Error("installed host does not export ConversationNodeAssembler");
  }
  return exports.ConversationNodeAssembler;
}

const ConversationNodeAssembler = loadAssembler();
const client = loadNoticeClient();
const noticeDefinition = client.definitions.find((definition) => definition.kind === "ralphflow-notice");
check("打包客户端 bundle 注册了唯一私有播报节点（target=chat）",
  client.definitions.length === 1 && noticeDefinition?.target === "chat",
  JSON.stringify(client.definitions.map((definition) => ({ kind: definition.kind, target: definition.target }))));

/** One user/message event, shaped like the real Session append log. */
function message(seq, { form, surfaceOp = "append", summary = "⏳ 独立验证中", text = "播报正文", id = `m${seq}`, source: sourceOverride } = {}) {
  const source = sourceOverride ?? {
    kind: "ralphflow",
    ...(form === undefined ? {} : { form }),
    ...(form === "notice" ? { summary } : {}),
  };
  return { seq, time: seq, type: "user/message", surfaceOp, data: { id, content: [{ type: "text", text }], source } };
}
const turnStart = (seq, turn = 0) => ({ seq, time: seq, type: "turn/start", data: { turn } });
const stepStart = (seq, turn = 0, step = 0) => ({ seq, time: seq, type: "step/start", data: { turn, step } });
const stepEnd = (seq, turn = 0, step = 0) => ({ seq, time: seq, type: "step/end", data: { turn, step } });
const turnEnd = (seq, turn = 0) => ({ seq, time: seq, type: "turn/end", data: { turn } });

/** Host `input-message` stand-in: 0.3 把一切 append 的 user/message 都收成 Chat context 行。 */
function hostInputMessage(calls) {
  return {
    kind: "input-message",
    target: "chat",
    match(event) {
      if (event.type !== "user/message" || !isAppendSurfaceEvent(event)) return null;
      return { id: String(event.data.id), role: "start" };
    },
    start: (_context, match) => {
      calls.hostContext.push(match.event.seq);
      return { kind: "context", seq: match.event.seq, time: match.event.time,
        content: match.event.data.content, source: match.event.data.source };
    },
    update: (context) => context.state,
    buildViewNode: (context) => context.state === undefined ? null : {
      key: context.key, kind: "input-message", id: context.id, target: "chat",
      anchorSeq: context.start.event.seq, location: { kind: "session" }, visibility: "visible", data: context.state,
    },
  };
}

/** Host unmatched-event fallback stand-in: 只在目标上没有 Definition 匹配时运行。 */
function hostFallback(calls) {
  return {
    kind: "unknown-surface",
    target: "chat",
    match(event) {
      calls.fallback.push(event.seq);
      return isAppendSurfaceEvent(event) ? { id: String(event.seq), role: "start" } : null;
    },
    start: (_context, match) => ({ kind: "unknown", seq: match.event.seq }),
    update: (context) => context.state,
    buildViewNode: (context) => context.state === undefined ? null : {
      key: context.key, kind: "unknown-surface", id: context.id, target: "chat",
      anchorSeq: context.start.event.seq, location: { kind: "session" }, visibility: "visible", data: context.state,
    },
  };
}

/** Run one event window through the real host assembler and read the materialized Chat target. */
function assemble(definition, events) {
  const calls = { hostContext: [], fallback: [] };
  const eventDefinitions = {
    entries: () => [definition, hostInputMessage(calls)],
    fallbackEntry: () => hostFallback(calls),
  };
  const viewDefinitions = {
    entries: () => [{
      target: "chat",
      create: () => ({
        empty: [],
        replace: ({ nodes }) => nodes,
        apply: ({ upserts }) => upserts,
      }),
    }],
  };
  const assembler = new ConversationNodeAssembler(eventDefinitions, viewDefinitions);
  assembler.replaceWindow(events.map((event) => ({ type: "event", event })), false);
  assembler.activateTarget("chat");
  return { nodes: assembler.snapshot("chat"), calls,
    visible: assembler.snapshot("chat").filter(isVisibleChatNode) };
}
/** Identity-equal clone without the exclusive claim: the pre-fix client behaviour. */
function withoutExclusive(definition) {
  return { ...definition, match(event) {
    const match = definition.match(event);
    return match === null ? null : { id: match.id, role: match.role };
  } };
}

console.log("A. Definition 契约：独占只在 notice append 上声明");
{
  const notice = message(3, { form: "notice" });
  const matched = noticeDefinition.match(notice);
  check("notice append 返回 exclusive: true", matched?.exclusive === true, JSON.stringify(matched));
  check("notice append 身份仍是事件 seq", matched?.id === "3" && matched?.role === "start", JSON.stringify(matched));
  check("非 notice 的 ralphflow append 指令不再匹配私有节点", noticeDefinition.match(message(4)) === null);
  check("ralphflow 的 replace 交接稿不匹配私有节点",
    noticeDefinition.match(message(5, { surfaceOp: { op: "replace", startSeq: 1, endSeq: 4 } })) === null);
  check("非 ralphflow 来源的 notice 不匹配私有节点",
    noticeDefinition.match(message(6, { form: "notice", source: { kind: "user", form: "notice", summary: "s" } })) === null);
}

console.log("B. 0.3 Chat 装配：一条 notice 播报只有一个可见记录");
{
  const notice = message(3, { form: "notice", summary: "🧪 验证者 1/3 · 不通过", text: "检查依据：…" });
  const { nodes, calls, visible } = assemble(noticeDefinition, [notice]);
  check("Chat 目标只生成一个节点", nodes.length === 1, JSON.stringify(nodes.map((node) => node.kind)));
  check("唯一节点是私有播报节点", nodes[0]?.kind === "ralphflow-notice", JSON.stringify(nodes[0]?.kind));
  check("唯一节点贡献一个可见记录", visible.length === 1 && isVisibleChatNode(nodes[0]));
  check("宿主 context 行没有同时生成（独占生效）", calls.hostContext.length === 0, JSON.stringify(calls.hostContext));
  check("宿主 fallback 未运行（独占不依赖 fallback）", calls.fallback.length === 0, JSON.stringify(calls.fallback));
  check("私有节点只暴露 summary / text",
    JSON.stringify(Object.keys(nodes[0]?.data ?? {}).sort()) === JSON.stringify(["summary", "text"]),
    JSON.stringify(Object.keys(nodes[0]?.data ?? {})));
}

console.log("C. 负对照：摘掉独占后同一装配必然出现双份（证明用例有鉴别力）");
{
  const notice = message(3, { form: "notice" });
  const { nodes, visible } = assemble(withoutExclusive(noticeDefinition), [notice]);
  check("无独占时私有节点 + 宿主 context 行双份",
    JSON.stringify(nodes.map((node) => node.kind).sort()) === JSON.stringify(["input-message", "ralphflow-notice"]),
    JSON.stringify(nodes.map((node) => node.kind)));
  check("双份各自都是可见记录", visible.length === 2, `visible=${visible.length}`);
}

console.log("D. 非 notice 指令交给宿主默认呈现，不被私有节点吞掉");
{
  const directive = message(7, { text: "内部指令：继续执行本步", id: "d7" });
  const { nodes, calls } = assemble(noticeDefinition, [directive]);
  check("指令生成宿主默认 context 行", nodes.length === 1 && nodes[0]?.kind === "input-message",
    JSON.stringify(nodes.map((node) => node.kind)));
  check("私有播报节点没有吞掉指令", !nodes.some((node) => node.kind === "ralphflow-notice"));
  check("指令走宿主 context 行而非 fallback", calls.hostContext.length === 1 && calls.fallback.length === 0,
    JSON.stringify(calls));
}

console.log("E. 会话级定位：回合内播报不被折叠，重置后人类记录仍在");
{
  const notice = message(3, { form: "notice", summary: "⏳ 验证中", text: "播报正文" });
  const handoff = message(6, { surfaceOp: { op: "replace", startSeq: 1, endSeq: 5 }, text: "ralphflow 交接稿", id: "h6" });
  handoff.sourceEventSeqs = [1, 2, 3, 4, 5];
  // 播报落在回合/步骤过程中（turn/end 之前），reset 随后整段 replace。
  const { nodes } = assemble(noticeDefinition, [turnStart(1), stepStart(2), notice, stepEnd(4), turnEnd(5), handoff]);
  const noticeNodes = nodes.filter((node) => node.kind === "ralphflow-notice");
  check("重置后播报节点仍恰好一个", noticeNodes.length === 1, JSON.stringify(nodes.map((node) => node.kind)));
  const node = noticeNodes[0];
  check("播报定位会话级（不随回合折叠）", node?.location?.kind === "session", JSON.stringify(node?.location));
  check("播报保持 visible", node?.visibility === "visible" && isVisibleChatNode(node));
  check("播报锚定原始 append 事件 seq", node?.anchorSeq === 3, String(node?.anchorSeq));
}

console.log("F. 浏览器首次加载打包客户端时，输入区提示与播报共用有效样式");
{
  const styles = [];
  const document = {
    createElement: () => ({ dataset: {} }),
    head: { appendChild: (style) => styles.push(style) },
    querySelector: (selector) => selector === "style[data-ralphflow-status-css]"
      ? styles.find((style) => "ralphflowStatusCss" in style.dataset) ?? null : null,
  };
  const browser = loadNoticeClient({ document });
  const sheet = () => document.querySelector("style[data-ralphflow-status-css]")?.textContent ?? "";
  check("首条播报出现前输入区提示已有样式", sheet().includes(".ralphflow-status-action "));
  browser.visible(message(3, { form: "notice" }));
  check("播报正文保留换行", /\.ralphflow-notice-text\s*\{[^}]*white-space:\s*pre-wrap/.test(sheet()));
  check("播报与提示只挂载一份样式", styles.length === 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
