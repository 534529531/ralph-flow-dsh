/**
 * ralphflow 自己的消息来源 kind（插件播报与 reset 交接稿都用它）。
 *
 * dsh 0.2 起 `MessageSourceMap` 是 merge-extensible 的 sum type：每个生产者**在自己的
 * 模块里**声明自己的 kind，内置的 `plugin` 这个 catch-all 被删除。类型文档原话：
 * *each producer declares its own `kind` in its own module; there is no shared catch-all
 * `plugin` kind.* 这里照 `dsh-user-approval` 的模板声明我们自己的。
 *
 * 只按**当前** dsh 的这套写法写，不为任何更老的 dsh 留分支 —— dsh 的破坏性改动是常态，
 * 我们的立场是跟着最新版走（作者定案）。
 *
 * Chat 呈现沿用 dsh 宿主默认：非 user 来源的 append 消息不再整行过滤，由宿主默认的
 * 上下文行或回合触发行呈现。`form: "notice"` + summary 只是人类可读摘要的来源标记。
 * 本包客户端另注册 `ralphflow-notice` 私有节点与渲染器，读取 append 日志并显式定位
 * 会话级；该节点对 `form: "notice"` 的 append 返回 `exclusive: true` 独占 Chat 目标的
 * 事件生成，因此每条播报恰好一条可见记录，不与宿主 context 行双份。非 notice 的
 * ralphflow append 指令不做额外拦截，交给宿主默认呈现；reset 的模型面替换不会抹掉
 * 这条人类记录。
 */
import type { ContextFormed } from "@deepseek-ai/dsh-llm/types";

declare module "@deepseek-ai/dsh-llm/types" {
  interface MessageSourceMap {
    ralphflow: { kind: "ralphflow"; uiRef?: WorkflowUiRef } & ContextFormed;
  }
}

/** 本插件消息的来源 kind。用户可见的播报另带 `form: "notice"` + `summary`。 */
export const RALPHFLOW_SOURCE_KIND = "ralphflow" as const;

/** Index on existing terminal notices; never changes model content or sends another event. */
export interface WorkflowUiRef { v: 1; runId: string; reportRef: string; ended: "done" | "cancelled" }
