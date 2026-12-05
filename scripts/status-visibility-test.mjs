#!/usr/bin/env node
/**
 * 真机可见性判定的离线钉子（工单 #11）。
 *
 * 判据：真实浏览器验收所用的「浮层与所有 overflow: hidden/clip 祖先的交集」以及
 * 「可见区域采样 + elementFromPoint 命中」必须先在无浏览器环境里可复核：
 * 1. 任一裁剪祖先把可见面积压到 0 时，判定必须失败（这正是 Playwright visible 漏掉的回归）；
 * 2. 多个裁剪祖先按矩形交集逐层收缩，不会把不可见区域算回可见；
 * 3. 采样点全部落在实际可见矩形内，命中浮层自身或后代才算通过；
 * 4. 浅色/深色主题的表面 token 判定拒绝透明/缺圆角/缺边框/缺阴影/缺字号。
 *
 * 这是纯函数测试：真机脚本与本用例共用 helpers/status-visibility.mjs。
 */
import assert from "node:assert/strict";
import {
  hitBelongsTo,
  intersectRects,
  isClippingOverflow,
  isOpaqueColor,
  samplePoints,
  shadowHasTokenStroke,
  themeTokenFailures,
  visibleRect,
} from "./helpers/status-visibility.mjs";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

const view = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height });

console.log("A 交集面积：裁剪祖先参与、非裁剪祖先忽略");
{
  const popover = view(100, 100, 380, 300);
  check("无裁剪祖先时可见面积等于浮层面积", visibleRect(popover, []).area === 380 * 300);
  const clipped = visibleRect(popover, [
    { rect: view(120, 0, 1080, 900), overflowX: "hidden", overflowY: "hidden" },
    { rect: view(0, 0, 1200, 180), overflowX: "visible", overflowY: "visible" },
  ]);
  check("overflow:hidden 祖先把左侧 20px 裁掉", clipped.width === 360 && clipped.height === 300 && clipped.area === 360 * 300, JSON.stringify(clipped));
  check("overflow:visible 祖先不参与裁剪", visibleRect(popover, [{ rect: view(0, 0, 1, 1), overflowX: "visible", overflowY: "visible" }]).area === 380 * 300);
  check("overflow:clip 单轴也进入裁剪链", isClippingOverflow("clip", "visible") && isClippingOverflow("visible", "hidden"));
  check("auto/scroll 不算裁剪祖先", !isClippingOverflow("auto", "scroll"));
}

console.log("B 祖先把浮层完全裁掉时可见面积必须为 0");
{
  const popover = view(100, 100, 380, 300);
  const invisible = visibleRect(popover, [{ rect: view(0, 0, 1200, 100), overflowX: "hidden", overflowY: "hidden" }]);
  check("零高度裁剪祖先 → 交集面积为 0", invisible.area === 0 && invisible.height === 0, JSON.stringify(invisible));
  check("零面积时不再产出采样点", samplePoints(invisible).length === 0);
  const farAway = visibleRect(popover, [{ rect: view(0, 0, 80, 80), overflowX: "clip", overflowY: "clip" }]);
  check("完全不相交的裁剪祖先 → 面积为 0", farAway.area === 0, JSON.stringify(farAway));
}

console.log("C 多个裁剪祖先逐层收缩");
{
  const popover = view(100, 100, 380, 300);
  const clipped = visibleRect(popover, [
    { rect: view(0, 0, 400, 900), overflowX: "hidden", overflowY: "visible" },
    { rect: view(150, 0, 1200, 250), overflowX: "visible", overflowY: "clip" },
  ]);
  check("右边界由第一个祖先决定", clipped.right === 400, JSON.stringify(clipped));
  check("下边界由第二个祖先决定", clipped.bottom === 250, JSON.stringify(clipped));
  check("交集面积按两个祖先同时收缩", clipped.width === 250 && clipped.height === 150 && clipped.area === 37500, JSON.stringify(clipped));
  check("intersectRects 无交集返回零面积而不是负值", intersectRects(view(0, 0, 10, 10), view(20, 20, 10, 10)).area === 0);
}

console.log("D 可见区域采样与命中");
{
  const visible = view(100, 100, 300, 150);
  const points = samplePoints(visible, 3, 3);
  check("3×3 采样共 9 个点", points.length === 9, String(points.length));
  check("采样点全部严格落在可见矩形内", points.every((point) => point.x > visible.left && point.x < visible.right && point.y > visible.top && point.y < visible.bottom), JSON.stringify(points));
  const popover = { contains: (node) => node === "child" || node === "grandchild" };
  check("命中浮层自身算通过", hitBelongsTo("popover", "popover"));
  check("命中浮层后代算通过", hitBelongsTo("child", popover));
  check("命中页头/审批层算失败", hitBelongsTo("header", popover) === false);
  check("elementFromPoint 返回 null 算失败", hitBelongsTo(null, popover) === false);
  const narrow = view(0, 0, 2, 2);
  check("极窄可见矩形仍落在内部", samplePoints(narrow, 1, 1).every((point) => point.x === 1 && point.y === 1), JSON.stringify(samplePoints(narrow, 1, 1)));
}

console.log("E 不透明表面");
{
  check("实色 rgb 算不透明", isOpaqueColor("rgb(250, 250, 250)"));
  check("带全不透明 alpha 的 rgba 算不透明", isOpaqueColor("rgba(10, 20, 30, 1)"));
  check("半透明 rgba 不算不透明", isOpaqueColor("rgba(10, 20, 30, 0.6)") === false);
  check("transparent 不算不透明", isOpaqueColor("transparent") === false);
  check("空值不算不透明", isOpaqueColor("") === false);
}

console.log("F 主题 token 约束");
{
  const valid = {
    backgroundColor: "rgb(250, 250, 250)", borderRadius: "12px",
    borderWidth: "0px", borderStyle: "none", borderColor: "rgba(0, 0, 0, 0)",
    borderToken: "#0000000a",
    fontSize: "13px", fontToken: "13px", shadowToken: "0 8px 30px rgba(0,0,0,.12)",
    boxShadow: "rgba(0, 0, 0, 0.04) 0px 0px 0px 0.5px, rgba(0, 0, 0, 0.04) 0px 3px 8px 0px",
  };
  check("完整主题 token → 无失败项", themeTokenFailures(valid).length === 0, JSON.stringify(themeTokenFailures(valid)));
  check("透明表面被拒绝", themeTokenFailures({ ...valid, backgroundColor: "rgba(0,0,0,.2)" }).some((why) => why.includes("not opaque")));
  check("零圆角被拒绝", themeTokenFailures({ ...valid, borderRadius: "0px" }).some((why) => why.includes("radius")));
  check("缺边框 token 被拒绝", themeTokenFailures({ ...valid, borderToken: "" }).some((why) => why.includes("border token")));
  check("缺阴影 token 被拒绝", themeTokenFailures({ ...valid, shadowToken: "" }).some((why) => why.includes("shadow token")));
  check("box-shadow 为 none 被拒绝", themeTokenFailures({ ...valid, boxShadow: "none" }).some((why) => why.includes("box-shadow")));
  check("缺字号 token 被拒绝", themeTokenFailures({ ...valid, fontSize: "0px" }).some((why) => why.includes("font-size")));
  check("深色主题同构：实色深表面通过", themeTokenFailures({ ...valid, backgroundColor: "rgb(32, 32, 32)" }).length === 0);
}

console.log("G 边框必须由真实描边证明，而非 token 非空");
{
  const token = "#0000000a";
  const ring = "rgba(0, 0, 0, 0.04) 0px 0px 0px 0.5px, rgba(0, 0, 0, 0.04) 0px 3px 8px 0px";
  const base = {
    backgroundColor: "rgb(250, 250, 250)", borderRadius: "12px",
    borderWidth: "0px", borderStyle: "none", borderColor: "rgba(0, 0, 0, 0)",
    borderToken: token, fontSize: "13px", fontToken: "13px",
    shadowToken: "0 8px 30px rgba(0,0,0,.12)", boxShadow: ring,
  };
  check("0.5px 阴影描边由 token 上色 → 边框成立", themeTokenFailures(base).length === 0, JSON.stringify(themeTokenFailures(base)));
  check("shadowHasTokenStroke 识别 token 描边", shadowHasTokenStroke(ring, token));
  check("只有 token、没有边框也没有描边 → 拒绝", themeTokenFailures({ ...base, boxShadow: "rgba(0, 0, 0, 0.04) 0px 3px 8px 0px" }).some((why) => why.includes("not painted")));
  check("描边颜色不来自 token → 拒绝", themeTokenFailures({ ...base, boxShadow: "rgba(255, 0, 0, 0.04) 0px 0px 0px 0.5px" }).some((why) => why.includes("not painted")));
  check("真实 1px 边框使用 token 颜色 → 边框成立", themeTokenFailures({ ...base, borderWidth: "1px", borderStyle: "solid", borderColor: "rgba(0, 0, 0, 0.04)", boxShadow: "rgba(0, 0, 0, 0.04) 0px 3px 8px 0px" }).length === 0);
  check("真实边框颜色不是 token → 拒绝", themeTokenFailures({ ...base, borderWidth: "1px", borderStyle: "solid", borderColor: "rgb(255, 0, 0)", boxShadow: "rgba(0, 0, 0, 0.04) 0px 3px 8px 0px" }).some((why) => why.includes("not painted")));
  check("盒阴影解析不误切 rgba 内部逗号", shadowHasTokenStroke("rgba(10, 20, 30, 0.5) 0px 0px 0px 0.5px, rgb(1,2,3) 1px 1px 2px 0px", "rgba(10, 20, 30, 0.5)"));
}

console.log(`\n${passed} passed, ${failed} failed`);
assert.equal(failed, 0, "status visibility acceptance contract must stay green");
process.exit(failed === 0 ? 0 : 1);
