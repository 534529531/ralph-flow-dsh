/** dsh spawn returns the final assistant message as content blocks. */
export function verifierResult(passed, reason) {
  return {
    stopReason: "completed",
    output: [{ type: "text", text: `${reason}\n<promise-check>${passed}</promise-check>` }],
  };
}
