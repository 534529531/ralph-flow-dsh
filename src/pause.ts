/**
 * 暂停原因：工作流实例**共用一套词表与中文标签**。
 *
 * 为什么单独一层：引擎把暂停原因写进状态，但**用户看到的必须是同一句话**。
 * 统一说法：同一个暂停动作不因实例来源而有两种文案。
 *
 * 边界：纯映射，不读写状态、不产生副作用。`host_restarted` 之类不是"暂停"而是"中断"，
 * 由状态层的 `interrupted` 表达，但恢复路径相同，仍放进这张表。
 */
export const PAUSE_REASONS = [
  "user_stop",
  "host_restarted",
  "max_failures",
  "no_submit",
  "check_infra",
] as const;

export type PauseReason = typeof PAUSE_REASONS[number];

const PAUSE_LABELS: Record<PauseReason, string> = {
  // 唯一的"用户主动"暂停：点发送键旁边的方块停止当前回合。
  user_stop: "你停止了运行",
  // 属主运行时不在了（崩溃/重启）。不是用户主动暂停，但恢复路径相同。
  host_restarted: "属主运行时失联",
  max_failures: "返工达到上限",
  no_submit: "连续没有动作",
  check_infra: "验证或定义故障",
};

/** 把暂停原因翻成用户能读懂的一行；未知原因原样透出，不吞事实。 */
export function pauseLabel(reason: string | undefined): string {
  if (!reason) return "原因未知";
  return PAUSE_LABELS[reason as PauseReason] ?? reason;
}
