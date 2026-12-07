/**
 * 暂停原因词表验收（#33）：只保留工作流真实会触发的五种原因。
 *
 * 站在公开接缝 `pauseLabel` 上取证：断言词表恰好五项、每项有中文文案，
 * 未知原因（含已删除的 Graph 专属原因）按原文透出，不吞事实。
 */
import { PAUSE_REASONS, pauseLabel } from "../lib/pause.js";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name} ${extra}`); }
}

const EXPECTED = {
  user_stop: "你停止了运行",
  host_restarted: "属主运行时失联",
  max_failures: "返工达到上限",
  no_submit: "连续没有动作",
  check_infra: "验证或定义故障",
};

check("词表恰好五种原因（顺序即公开清单）",
  JSON.stringify(PAUSE_REASONS) === JSON.stringify(Object.keys(EXPECTED)), JSON.stringify(PAUSE_REASONS));
for (const [reason, label] of Object.entries(EXPECTED)) {
  check(`${reason} → ${label}`, pauseLabel(reason) === label, pauseLabel(reason));
}

// 已删除的 Graph 专属原因不能再映射成旧中文：它们按未知原因原样透出。
for (const removed of ["rework_limit", "node_failure", "no_schedulable_node", "integration_failed"]) {
  check(`已删除原因 ${removed} 按原文透出，不再有别名`, pauseLabel(removed) === removed, pauseLabel(removed));
}
check("未知原因原样展示", pauseLabel("some_future_reason") === "some_future_reason");
check("缺省原因保持既有占位文案", pauseLabel(undefined) === "原因未知");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
