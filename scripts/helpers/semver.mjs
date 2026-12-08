/**
 * 发布验收用的 semver 格式校验。
 *
 * 只回答「是不是一个非空、形如 major.minor.patch 的合法 semver」，不比较版本优先级；
 * 支持 prerelease / build 后缀，供发布套件从根 `package.json` 动态取版本后先自证格式。
 */
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isSemver(value) {
  return typeof value === "string" && SEMVER_RE.test(value);
}
