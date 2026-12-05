/**
 * 状态胶囊浮层的真机可见性判定（工单 #11 的验收底座）。
 *
 * Playwright 的 `visible` 只说明元素在 DOM 里、没有 `display:none` 之类；它看不出
 * 浮层被祖先 `overflow: hidden/clip` 裁掉。这里把「矩形交集 + 命中采样」做成可离线
 * 复核的纯函数：真机脚本只负责从浏览器取矩形与主题样式，判定本身由本模块完成，
 * 因此裁剪回归可以在无浏览器的用例里先钉死，再由同一个函数在真机验收里执行。
 *
 * 矩形一律使用视口坐标（与 `getBoundingClientRect` 同形）：
 * `{ left, right, top, bottom, width, height }`。
 */

const finite = (value) => typeof value === "number" && Number.isFinite(value);

/** 把任意矩形对象规范成只含数值的视口矩形；缺失/非数值按 0 处理。 */
export function normalizeRect(rect) {
  const left = finite(rect?.left) ? rect.left : 0;
  const top = finite(rect?.top) ? rect.top : 0;
  const right = finite(rect?.right) ? rect.right : left + (finite(rect?.width) ? rect.width : 0);
  const bottom = finite(rect?.bottom) ? rect.bottom : top + (finite(rect?.height) ? rect.height : 0);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { left, top, right, bottom, width, height, area: width * height };
}

/** 两个视口矩形的交集；无交集时面积与宽高均为 0（不是负数）。 */
export function intersectRects(a, b) {
  const one = normalizeRect(a);
  const two = normalizeRect(b);
  const left = Math.max(one.left, two.left);
  const top = Math.max(one.top, two.top);
  const right = Math.min(one.right, two.right);
  const bottom = Math.min(one.bottom, two.bottom);
  if (right <= left || bottom <= top) return { left, top, right: left, bottom: top, width: 0, height: 0, area: 0 };
  return { left, top, right, bottom, width: right - left, height: bottom - top, area: (right - left) * (bottom - top) };
}

/**
 * 浮层被所有裁剪祖先裁剪后的实际可见矩形。
 * `clips` 的每一项可以是矩形，也可以是 `{ rect, overflowX, overflowY }`；
 * 只有 `overflow` 为 `hidden`/`clip` 的祖先才会进入可见面积计算。
 */
export function visibleRect(popoverRect, clips = []) {
  let visible = normalizeRect(popoverRect);
  for (const entry of clips) {
    const rect = entry?.rect ?? entry;
    if (entry?.rect !== undefined && !isClippingOverflow(entry.overflowX, entry.overflowY)) continue;
    visible = intersectRects(visible, rect);
    if (visible.area === 0) break;
  }
  return visible;
}

/** 单轴或双轴为 hidden/clip 都算会进入裁剪链的祖先。 */
export function isClippingOverflow(overflowX, overflowY) {
  const clipping = (value) => value === "hidden" || value === "clip";
  return clipping(overflowX) || clipping(overflowY);
}

/**
 * 在可见矩形内均匀取采样点（默认 3×3），用于 `elementFromPoint` 命中测试。
 * 点取每个格子的中心，避开边界值，因此一半像素的取整误差不会把点落到框外。
 */
export function samplePoints(rect, columns = 3, rows = 3) {
  const area = normalizeRect(rect);
  if (area.width <= 0 || area.height <= 0 || columns < 1 || rows < 1) return [];
  const points = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      points.push({
        x: area.left + area.width * ((column + 0.5) / columns),
        y: area.top + area.height * ((row + 0.5) / rows),
      });
    }
  }
  return points;
}

/** `elementFromPoint` 的命中必须是浮层自身或其后代，而不是页头/审批层。 */
export function hitBelongsTo(hit, popover) {
  if (hit === null || hit === undefined || popover === null || popover === undefined) return false;
  return hit === popover || popover.contains?.(hit) === true;
}

/** 计算样式里的不透明色：Chrome 的实色返回 `rgb(r g b)`；rgba 透明/半透明不算不透明。 */
export function isOpaqueColor(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "" || text === "transparent") return false;
  const rgb = /^rgb\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)$/.exec(text);
  if (rgb) return rgb.slice(1).every((channel) => Number(channel) >= 0 && Number(channel) <= 255);
  const rgba = /^rgba\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})[\s,/]+([\d.]+)\s*\)$/.exec(text);
  if (rgba) {
    const alpha = Number(rgba[4]);
    return alpha >= 1 && rgba.slice(1, 4).every((channel) => Number(channel) >= 0 && Number(channel) <= 255);
  }
  const hex = /^#([0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) return hex[1].length === 6 || hex[1].slice(6) === "ff";
  return false;
}

/**
 * 浅色/深色主题都必须满足的表面 token 约束。
 * 返回失败原因数组；空数组表示圆角、边框 token、阴影、字号与不透明表面全部成立。
 */
export function themeTokenFailures(paint) {
  const failures = [];
  if (!isOpaqueColor(paint?.backgroundColor)) failures.push(`surface is not opaque: ${paint?.backgroundColor}`);
  if (!(Number.parseFloat(paint?.borderRadius) > 0)) failures.push(`radius token missing: ${paint?.borderRadius}`);
  if (!paint?.borderToken) failures.push("border token missing (--dsw-elevation-stroke-color)");
  if (!(Number.parseFloat(paint?.fontSize) > 0)) failures.push(`font-size token missing: ${paint?.fontSize}`);
  if (!paint?.fontToken) failures.push("font token missing (--dsh-content-font-size-secondary)");
  if (!paint?.shadowToken) failures.push("shadow token missing (--dsw-elevation-prominent)");
  if (typeof paint?.boxShadow !== "string" || paint.boxShadow.trim() === "" || paint.boxShadow.trim() === "none") failures.push(`box-shadow missing: ${paint?.boxShadow}`);
  return failures;
}
