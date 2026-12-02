/**
 * 结构化终态 JSON：Flow 进入终态（`done` / `cancelled`）或暂停态（`paused`）时，在生效状态
 * 目录的 `reports/<instanceId>.json` 落一份**机器可读**的事实。
 *
 * 为什么要有它：无头宿主（`dsh --profile headless`）退出后必须 100% 确定性地裁定真实终态。
 * 人类可读的 Markdown 报告是中文散文，用正则解析它既脆弱又会在文案微调时静默出错；
 * 这份 JSON 是同一个状态的机器投影，宿主只读字段。
 *
 * 契约（`schemaVersion: 1`）：
 *   - 字段固定为七个：`schemaVersion` / `instanceId` / `workflow` / `status` /
 *     `pauseReason` / `reportPath` / `updatedAt`；
 *   - `status === "paused"` 带 `pauseReason`（统一 `PauseReason` 词表）；`done` / `cancelled`
 *     为 `null`；
 *   - `reportPath` 是**已归档** Markdown 报告的绝对路径；尚未归档的暂停态为 `null`；
 *   - `updatedAt` 是这份记录最后一次被写的 ISO 时间戳。
 *
 * 单一事实源：记录只由 `state.json` / 报告的落盘结果推导，绝不反过来影响引擎判定。
 * 恢复运行后旧的 `paused` 记录必须消失（否则它会继续冒充“当前已暂停”）。
 *
 * 原子写：同目录临时文件 + `rename`，读者永远看不到半写文件。写失败抛出，由调用方决定
 * 告警口径（终态记录是派生事实，不阻塞实例销毁）。
 */
import fs from "node:fs";
import path from "node:path";
import type { PauseReason } from "./pause.js";

/** 契约版本：宿主按这个字段判断解析规则；形状不兼容时才升。 */
export const TERMINAL_RECORD_SCHEMA_VERSION = 1;

/** 记录的三种状态：终态（done / cancelled）与暂停态（paused）。 */
export type TerminalRecordStatus = "done" | "cancelled" | "paused";

/** 两个**终态**（会归档报告并销毁实例）；暂停态不在其中。 */
export type ArchiveStatus = Exclude<TerminalRecordStatus, "paused">;

/** 一份结构化终态记录（磁盘上的 `reports/<instanceId>.json`）。 */
export interface TerminalRecord {
  schemaVersion: typeof TERMINAL_RECORD_SCHEMA_VERSION;
  instanceId: string;
  workflow: string;
  status: TerminalRecordStatus;
  /** 暂停原因：仅 `status === "paused"` 时有值；引擎所有暂停路径都会写入原因。 */
  pauseReason: PauseReason | null;
  /** 已归档 Markdown 报告的绝对路径；未归档暂停态为 `null`。 */
  reportPath: string | null;
  updatedAt: string;
}

/** 终态记录的文件路径：与 Markdown 报告同目录（`reports/`），按实例一份。 */
function terminalRecordPath(reportsDir: string, instanceId: string): string {
  return path.join(reportsDir, `${instanceId}.json`);
}

/**
 * 原子写一份终态记录；失败**抛出**（临时文件已清理）。
 * 调用方负责把失败变成一条告警，而不是让实例卡在销毁前。
 */
export function writeTerminalRecord(reportsDir: string, instanceId: string, record: TerminalRecord): void {
  fs.mkdirSync(reportsDir, { recursive: true });
  const file = terminalRecordPath(reportsDir, instanceId);
  const tmp = path.join(reportsDir, `.${instanceId}.json.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

/**
 * 移除某个实例的终态记录（不存在是正常情况：运行中的实例本就不该有记录）。
 * 删除失败**抛出**：留着一份过期的 `paused` 会冒充真实状态，调用方必须把它变成告警。
 */
export function removeTerminalRecord(reportsDir: string, instanceId: string): void {
  fs.rmSync(terminalRecordPath(reportsDir, instanceId), { force: true });
}
