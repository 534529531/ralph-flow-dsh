/**
 * 归一化 `npm pack --json` / `npm pack --dry-run --json` 的 stdout。
 *
 * npm 10 顶层是数组（`[{ filename, files, ... }]`），npm 12 顶层是以包名为键的对象
 * （`{ "<package name>": { filename, files, ... } }`）。两种形状都只暴露一个包信息，
 * 这里按同一条规则归一化，调用方拿到的始终是保留 `filename` / `files[].path` 等原字段的对象。
 *
 * fail-closed：输出不可识别（非法 JSON、空数组、空对象、缺少 filename 或 files）时返回
 * `undefined`，由调用方以明确的失败检查和非零退出码收尾，绝不把空清单当成通过。
 *
 * @param {string} stdout `npm pack --json` 的 stdout（不混入 stderr）
 * @returns {{ filename: string, files: { path: string }[] } | undefined}
 */
export function readPackedPackageInfo(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const info = Array.isArray(parsed) ? parsed[0] : parsed && typeof parsed === "object" ? Object.values(parsed)[0] : undefined;
  if (!info || typeof info !== "object") return undefined;
  if (typeof info.filename !== "string" || info.filename.trim().length === 0) return undefined;
  if (!Array.isArray(info.files)) return undefined;
  return info;
}
