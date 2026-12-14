/**
 * 连接状态的唯一判据与文案。
 *
 * 为什么单独一层：查看器横幅与工作流活动详情的连接状态横幅必须说同一句话。
 * 状态流有两个非实时结局：可重连断连（宿主会继续重开）和终结关闭（宿主正常
 * 结束流，或协议/会话校验失败，不会再重连）。把它们混成一个“离线”会让人
 * 误以为还在重同步，所以状态与文案都在这里一次定义。
 *
 * 边界：纯函数，不读流、不碰时间、不产生副作用；界面只负责画。
 */
export type ConnectionState = "connecting" | "live" | "offline" | "ended";

export interface ConnectionNotice {
  /** 紧凑控件的后缀；实时时为空串。 */
  label: string;
  /** 完整横幅文案；实时时为 null。 */
  message: string | null;
  /** 仍可能自动恢复（连接中或可重连断连）。 */
  reconnecting: boolean;
  /** 宿主已终结流，不会再自动恢复。 */
  terminal: boolean;
}

/**
 * 把连接状态翻成用户可见的一句话。
 *
 * `offline` 是宿主仍会重开的物理断连，必须继续给出重同步预期；
 * `ended` 是终结 EOF（或终态协议错误），只保留最后状态并明确不会自动恢复。
 */
export function connectionNotice(connection: ConnectionState): ConnectionNotice {
  switch (connection) {
    case "live":
      return { label: "", message: null, reconnecting: false, terminal: false };
    case "connecting":
      return { label: "同步中", message: "正在连接状态流。", reconnecting: true, terminal: false };
    case "offline":
      return { label: "同步中", message: "连接中断，显示最后状态；正在重新同步。", reconnecting: true, terminal: false };
    case "ended":
      return { label: "已离线", message: "状态流已结束，显示最后状态；不会自动重同步。", reconnecting: false, terminal: true };
  }
}
