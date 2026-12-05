/**
 * 受控宿主夹具的服务端半边（无行为）。
 *
 * 真机验收把它作为 Loader 行插入 dsh 宿主；client-modules 会沿这个入口找到本包的
 * package.json，从而加载同一包的 `./client` 半边。服务端不需要任何能力。
 */
export const name = "status-portal-fixture";

export function apply() {}
