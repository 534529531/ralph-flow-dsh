/**
 * 验证者只读工具白名单动态收口。
 *
 * 取证接缝：
 *  - `verifierToolAllow()` 是白名单的唯一来源，按平台与附件能力生成；
 *  - `restrictVerifierAgent()` 在**子代理自身作用域**调用真实 `ToolsService.restrict({allow})`；
 *  - `installVerifierToolRestriction()` 只在 `agent/created` 识别绑定 `ralphflow-verifier` preset 的子代理。
 *
 * 断言只读外部可观察行为：真实工具作用域解析后「哪些工具名可见」，以及 preset 作用域自身
 * 的注册没有被误过滤。
 */
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { apply as installNativeRegistry } from "@deepseek-ai/dsh-tool-registry-native";
import { bindScopeParent, createScope } from "@deepseek-ai/dsh-scope";
import {
  installVerifierToolRestriction,
  restrictVerifierAgent,
  VERIFIER_IMAGE_TOOL,
  verifierToolAllow,
} from "../lib/verifier-tools.js";
import { VERIFIER_PRESET_ID } from "../lib/verify.js";

let pass = 0;
let fail = 0;
const check = (name, condition, detail = "") => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.error(`  ✗ ${name} ${detail}`);
  }
};
const names = (tools) => tools.map((tool) => tool.name).sort();
const has = (list, name) => list.includes(name);

function mkTool(name) {
  return {
    name,
    description: `test tool ${name}`,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [] },
    execute: async () => ({ ok: true }),
  };
}

/** 真实 Cordis + 真实 ToolsService + 真实作用域链的宿主替身。 */
function mkHost({ globalTools = [], presetTools = [], ownTools = [], attachments = false } = {}) {
  const root = new Context();
  root.provide("systemPrompt", {
    tools() {},
    section() {},
    context() {},
    getSectionOrder() { return 0; },
    getContextOrder() { return 0; },
  });
  new ToolsService(root);
  installNativeRegistry(root);
  if (attachments) root.provide("attachments", {});

  const globalDefs = new Map();
  for (const toolName of globalTools) {
    const definition = mkTool(toolName);
    globalDefs.set(toolName, definition);
    root.tools.register(definition);
  }

  const presetKey = {};
  const preset = createScope(root, presetKey);
  const presetDefs = new Map();
  for (const toolName of presetTools) {
    const definition = mkTool(toolName);
    presetDefs.set(toolName, definition);
    preset.ctx.tools.register(definition);
  }

  /** 与宿主同形：preset 作用域是子代理作用域的父作用域，子代理对象本身就是 scope key。 */
  const mkAgent = (id, presetId, own = []) => {
    const agent = {
      id,
      session: { header: presetId === undefined ? {} : { agentPreset: presetId } },
      ctx: undefined,
    };
    bindScopeParent(agent, presetKey);
    const scope = createScope(root, agent);
    agent.ctx = scope.ctx;
    for (const toolName of own) scope.ctx.tools.register(mkTool(toolName));
    return agent;
  };

  return { root, presetKey, presetDefs, globalDefs, mkAgent };
}

const verifierVisible = (host, agent) => names(host.root.tools.getAll(agent));

console.log("W1 白名单按平台与附件能力动态生成");
{
  const linux = verifierToolAllow({ platform: "linux", attachments: false });
  check("固定包含文件读取与搜索", ["read", "grep", "glob"].every((name) => has(linux, name)), JSON.stringify(linux));
  check("非 Windows 选择 bash、不含 pwsh", has(linux, "bash") && !has(linux, "pwsh"), JSON.stringify(linux));
  check("未挂载附件服务 → 不含读图工具", !has(linux, VERIFIER_IMAGE_TOOL), JSON.stringify(linux));
  const win = verifierToolAllow({ platform: "win32", attachments: false });
  check("Windows 选择 pwsh、不含 bash", has(win, "pwsh") && !has(win, "bash"), JSON.stringify(win));
  const withImages = verifierToolAllow({ platform: "linux", attachments: true });
  check("已挂载附件服务 → 含读图工具", has(withImages, VERIFIER_IMAGE_TOOL), JSON.stringify(withImages));
}

console.log("\nW2 无头运行：全局写/委派/工作流工具被拦截，只读工具与 structured_output 保留");
{
  const host = mkHost({
    globalTools: [
      "read", "grep", "glob", "bash", "pwsh", "read_image",
      "write", "edit", "apply_patch",
      "subagent_task", "ralphflow_start", "ralphflow_continue", "team_send", "mcp__vendor__danger",
    ],
    // preset 的只读工具面：Linux 上只挂 bash（tool-pwsh 行 disabled）。
    presetTools: ["read", "grep", "glob", "bash"],
    ownTools: ["structured_output"],
  });
  const agent = host.mkAgent("verifier-headless", VERIFIER_PRESET_ID, ["structured_output"]);
  const applied = restrictVerifierAgent(agent);
  check("对验证子代理实际施加限制", applied === true);

  const visible = verifierVisible(host, agent);
  check("可见文件读取与搜索", ["read", "grep", "glob"].every((name) => has(visible, name)), JSON.stringify(visible));
  check("可见取证 shell（bash）", has(visible, "bash"), JSON.stringify(visible));
  check("保留自身作用域注册的 structured_output", has(visible, "structured_output"), JSON.stringify(visible));
  check("看不到写文件工具", !has(visible, "write"), JSON.stringify(visible));
  check("看不到编辑工具", !has(visible, "edit"), JSON.stringify(visible));
  check("看不到补丁工具", !has(visible, "apply_patch"), JSON.stringify(visible));
  check("看不到子代理委派工具", !has(visible, "subagent_task"), JSON.stringify(visible));
  check("看不到工作流控制工具", !has(visible, "ralphflow_start") && !has(visible, "ralphflow_continue"), JSON.stringify(visible));
  check("看不到团队协作工具", !has(visible, "team_send"), JSON.stringify(visible));
  check("看不到外部 MCP 工具", !has(visible, "mcp__vendor__danger"), JSON.stringify(visible));
  check("未挂载附件时看不到读图工具", !has(visible, VERIFIER_IMAGE_TOOL), JSON.stringify(visible));

  // preset 作用域自己的注册不受子代理作用域限制影响（这正是「不在 preset 作用域做限制」的理由）。
  const presetVisible = names(host.root.tools.getAll(host.presetKey));
  check("preset 自身注册未被误过滤", ["read", "grep", "glob", "bash"].every((name) => has(presetVisible, name)), JSON.stringify(presetVisible));
  check("preset 内 read 仍解析到同一注册", host.root.tools.get("read", host.presetKey) === host.presetDefs.get("read"));
}

console.log("\nW3 Web 模式：全局基础工具受限时仍能收口且不抛错");
{
  const host = mkHost({
    // Web 全局层禁用基础工具：全局没有 read/grep/glob/bash，只留必须拦截的控制面。
    globalTools: ["write", "ralphflow_list", "team_send", "mcp__vendor__danger"],
    presetTools: ["read", "grep", "glob", "bash"],
    ownTools: ["structured_output"],
  });
  const agent = host.mkAgent("verifier-web", VERIFIER_PRESET_ID, ["structured_output"]);
  let threw = null;
  try {
    check("Web 下施加限制不抛错（预置注册可被白名单保留）", restrictVerifierAgent(agent) === true);
  } catch (error) {
    threw = error;
  }
  check("restrict 未向调用方抛错", threw === null, String(threw));
  const visible = verifierVisible(host, agent);
  check("仍可使用只读文件、搜索、取证 shell 与结构化判定",
    ["read", "grep", "glob", "bash", "structured_output"].every((name) => has(visible, name)), JSON.stringify(visible));
  check("看不到全局 ralphflow_* / 团队 / MCP / 写工具",
    !["ralphflow_list", "team_send", "mcp__vendor__danger", "write"].some((name) => has(visible, name)), JSON.stringify(visible));
}

console.log("\nW4 附件能力缺失或工具缺失时验证子代理照常启动");
{
  const noAttachments = mkHost({
    globalTools: ["write", "read_image"],
    presetTools: ["read", "grep", "glob", "bash"],
    ownTools: ["structured_output"],
  });
  const a1 = noAttachments.mkAgent("verifier-no-attachments", VERIFIER_PRESET_ID, ["structured_output"]);
  check("未挂载附件服务：施加限制成功", restrictVerifierAgent(a1) === true);
  check("未挂载附件服务：看不到读图工具",
    !has(verifierVisible(noAttachments, a1), VERIFIER_IMAGE_TOOL), JSON.stringify(verifierVisible(noAttachments, a1)));

  const attachmentsWithoutTool = mkHost({
    globalTools: ["write"],
    presetTools: ["read", "grep", "glob", "bash"],
    ownTools: ["structured_output"],
    attachments: true,
  });
  const a2 = attachmentsWithoutTool.mkAgent("verifier-missing-image", VERIFIER_PRESET_ID, ["structured_output"]);
  let threw = null;
  try {
    check("附件服务存在但读图工具缺失：施加限制成功", restrictVerifierAgent(a2) === true, "restrict did not apply");
  } catch (error) {
    threw = error;
  }
  check("工具缺失不向启动链路抛错", threw === null, String(threw));
  const visible = verifierVisible(attachmentsWithoutTool, a2);
  check("工具缺失时其余只读边界仍生效", !has(visible, "write") && has(visible, "read"), JSON.stringify(visible));
}

console.log("\nW5 只作用于验证者预置的子代理");
{
  const host = mkHost({
    globalTools: ["read", "grep", "glob", "bash", "write", "edit", "subagent_task"],
    presetTools: ["read", "grep", "glob", "bash"],
    ownTools: ["structured_output"],
  });
  const plainAgent = host.mkAgent("ordinary-subagent", undefined);
  check("非验证者子代理不施加限制", restrictVerifierAgent(plainAgent) === false);
  const visible = verifierVisible(host, plainAgent);
  check("其它子代理工具面不受影响（仍可见写/编辑/委派）",
    ["write", "edit", "subagent_task"].every((name) => has(visible, name)), JSON.stringify(visible));

  // 绑定到其它 preset 的子代理同样不受影响。
  const otherPresetAgent = host.mkAgent("other-preset-subagent", "someone-else");
  check("其它 preset 的子代理不施加限制", restrictVerifierAgent(otherPresetAgent) === false);
  check("其它 preset 子代理仍可见写工具", has(verifierVisible(host, otherPresetAgent), "write"));
}

console.log("\nW6 生命周期接线：agent/created 识别预置并只施加一次");
{
  const host = mkHost({
    globalTools: ["read", "grep", "glob", "bash", "write", "ralphflow_start"],
    presetTools: ["read", "grep", "glob", "bash"],
    ownTools: ["structured_output"],
  });
  const calls = [];
  const listenerHost = {
    on(name, listener, options) {
      calls.push({ name, listener, options });
      return () => {};
    },
    logger: { warn() {} },
  };
  const dispose = installVerifierToolRestriction(listenerHost);
  check("监听宿主 agent/created 生命周期事件", calls.length === 1 && calls[0].name === "agent/created", JSON.stringify(calls.map((c) => c.name)));
  check("以 global 方式接收所有子代理创建", calls[0]?.options?.global === true, JSON.stringify(calls[0]?.options));

  const verifier = host.mkAgent("verifier-event", VERIFIER_PRESET_ID, ["structured_output"]);
  const plain = host.mkAgent("plain-event", undefined);
  calls[0].listener({ agent: verifier });
  calls[0].listener({ agent: plain });
  check("事件到达后验证者工具面被收口",
    !has(verifierVisible(host, verifier), "write") && has(verifierVisible(host, verifier), "structured_output"),
    JSON.stringify(verifierVisible(host, verifier)));
  check("事件不影响普通子代理", has(verifierVisible(host, plain), "write"), JSON.stringify(verifierVisible(host, plain)));
  calls[0].listener({ agent: verifier });
  check("重复事件不破坏已收口工具面",
    !has(verifierVisible(host, verifier), "ralphflow_start") && has(verifierVisible(host, verifier), "read"));
  check("返回生命周期注销器", typeof dispose === "function");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
