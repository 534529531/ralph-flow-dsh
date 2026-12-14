/**
 * Ralph Flow for dsh v2 — 验证者只读工具面收口
 *
 * 为什么不在 `ralphflow-verifier` preset 的作用域里收紧工具：preset 自己的工具行
 * 就注册在那里，对该作用域调用 `tools.restrict()` 会把这批注册当成「自身贡献」而
 * 无法按白名单裁剪；Web 全局层禁用基础工具时，白名单里的名字也不是该作用域可继承
 * 的工具，`restrict()` 会直接抛错。
 *
 * 正确落点是**子代理自身作用域**：preset 作用域是它的父作用域，preset 的工具对它
 * 而言是「可继承工具」，`restrict({ allow })` 正好按白名单保留它们、裁掉宿主全局层
 * 的写工具、`ralphflow_*` 控制工具、团队协作工具与外部 MCP 工具。子代理自身注册的
 * `structured_output` 属于「自身贡献」，天然不受限制。
 *
 * 白名单按运行环境动态生成：文件读取与搜索固定；取证 shell 按平台二选一；只有挂载
 * 了附件服务时才纳入读图工具。宿主没注册某个可选工具时只裁剪白名单，不因缺工具
 * 让验证子代理启动失败。
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { VERIFIER_PRESET_ID } from "./verify.js";

/** 验证者始终需要的只读文件工具：读取与搜索。 */
export const VERIFIER_READ_TOOLS = ["read", "grep", "glob"] as const;

/** 附件服务可用时才纳入白名单的读图工具。 */
export const VERIFIER_IMAGE_TOOL = "read_image";

/** 动态白名单的输入：平台与附件能力都是运行环境事实，不是静态声明。 */
export interface VerifierToolAllowOptions {
  /** `process.platform` 的值；测试可显式传入以覆盖宿主平台。 */
  platform?: string;
  /** 宿主是否挂载了附件服务（决定 `read_image` 是否可用）。 */
  attachments?: boolean;
}

/**
 * 构造验证者的只读工具白名单。
 *
 * 只列出「验证者应当看见」的工具；宿主实际可继承哪些由 {@link restrictVerifierAgent}
 * 与工具服务求交，避免把不存在的名字交给 `tools.restrict()` 抛错。
 */
export function verifierToolAllow(options: VerifierToolAllowOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const shell = platform === "win32" ? "pwsh" : "bash";
  return [
    ...VERIFIER_READ_TOOLS,
    shell,
    ...(options.attachments === true ? [VERIFIER_IMAGE_TOOL] : []),
  ];
}

interface ToolListing {
  name: string;
}

interface AgentToolService {
  getAll(scope?: unknown): readonly ToolListing[];
  restrict(filter: { allow: string[] }): () => void;
}

function toolServiceOf(ctx: Context): AgentToolService | undefined {
  try {
    const tools = (ctx as unknown as { tools?: AgentToolService }).tools;
    return tools && typeof tools.restrict === "function" && typeof tools.getAll === "function" ? tools : undefined;
  } catch {
    return undefined;
  }
}

/** 附件服务是否已挂载：缺失是正常部署形态，不抛错。 */
function attachmentsMounted(ctx: Context): boolean {
  try {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get;
    return typeof get === "function" && get.call(ctx, "attachments") !== undefined;
  } catch {
    return false;
  }
}

/** 读取子代理当前可见工具名；宿主根注册表不可用时退回白名单本身。 */
function visibleNamesOf(tools: AgentToolService, agent: Agent, wanted: string[]): Set<string> {
  try {
    return new Set(tools.getAll(agent).map((tool) => tool.name));
  } catch {
    return new Set(wanted);
  }
}

/**
 * 把只读白名单落到一个子代理自身作用域。
 *
 * @param agent - 刚创建的子代理；仅当它的会话绑定 `ralphflow-verifier` preset 时处理。
 * @returns 是否实际施加了限制；非验证者、缺少工具服务或限制失败时为 `false`。
 */
export function restrictVerifierAgent(agent: Agent): boolean {
  try {
    if (agent.session.header.agentPreset !== VERIFIER_PRESET_ID) return false;
    const ctx = agent.ctx;
    const tools = toolServiceOf(ctx);
    if (!tools) return false;
    const wanted = verifierToolAllow({ attachments: attachmentsMounted(ctx) });
    const visible = visibleNamesOf(tools, agent, wanted);
    const allow = wanted.filter((name) => visible.has(name));
    try {
      tools.restrict({ allow });
      return true;
    } catch {
      // 附件服务存在但宿主没注册 read_image（或类似的可选工具）时，只收窄可选项重试：
      // 缺失工具不应让验证子代理启动失败，其余只读边界仍必须生效。
      const fallback = allow.filter((name) => name !== VERIFIER_IMAGE_TOOL);
      try {
        tools.restrict({ allow: fallback });
        return true;
      } catch {
        return false;
      }
    }
  } catch {
    return false;
  }
}

interface LifecycleContext {
  on?: (name: string, listener: (payload: { agent: Agent }) => void, options?: { global?: boolean }) => unknown;
  logger?: { warn?: (...args: unknown[]) => void };
}

/**
 * 接入 `agent/created` 生命周期事件：只对绑定验证者 preset 的子代理收口。
 *
 * `global: true` 保证绑定验证者 preset 的子代理无论由哪个作用域创建都能收到事件；
 * 监听随插件 fiber 注销。同一子代理重复收到事件时只施加一次限制。
 *
 * @param ctx - 插件作用域（宿主生命周期事件来源）。
 * @returns 事件监听注销器（由 Cordis 自动管理，通常无需手动调用）。
 */
export function installVerifierToolRestriction(ctx: Context): () => void {
  const host = ctx as unknown as LifecycleContext;
  const restricted = new WeakSet<object>();
  const listener = ({ agent }: { agent: Agent }): void => {
    if (!agent || restricted.has(agent)) return;
    if (restrictVerifierAgent(agent)) {
      restricted.add(agent);
      return;
    }
    // 非验证者子代理不是错误；只在验证者 preset 已绑定却没能施加限制时留下诊断。
    try {
      if (agent.session.header.agentPreset === VERIFIER_PRESET_ID) {
        host.logger?.warn?.(`[ralphflow] 验证者只读工具白名单未能施加：${String(agent.id)}`);
      }
    } catch {}
  };
  const dispose = host.on?.("agent/created", listener, { global: true });
  return typeof dispose === "function" ? (dispose as () => void) : () => {};
}
