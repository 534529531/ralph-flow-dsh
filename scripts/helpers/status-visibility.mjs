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

/** 把 CSS 颜色解析成 `{ r, g, b, a }`；支持 `#rgb/#rgba/#rrggbb/#rrggbbaa` 与 `rgb()/rgba()`。 */
export function parseCssColor(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (text === "") return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) {
    const digits = hex[1];
    const channel = (start) => {
      const part = digits.length <= 4 ? digits[start] + digits[start] : digits.slice(start, start + 2);
      return Number.parseInt(part, 16);
    };
    const alpha = digits.length === 4 ? channel(3) / 255 : digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) / 255 : 1;
    return { r: channel(0), g: channel(1), b: channel(2), a: alpha };
  }
  const functional = /^rgba?\(([^)]+)\)$/.exec(text);
  if (!functional) return null;
  const parts = functional[1].trim().split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const channel = (part) => part.endsWith("%") ? (Number.parseFloat(part) / 100) * 255 : Number.parseFloat(part);
  const values = parts.map(channel);
  if (!values.every((number) => Number.isFinite(number))) return null;
  const alphaPart = parts[3];
  const alpha = alphaPart === undefined ? 1 : alphaPart.endsWith("%") ? Number.parseFloat(alphaPart) / 100 : Number.parseFloat(alphaPart);
  if (!Number.isFinite(alpha)) return null;
  return { r: Math.round(values[0]), g: Math.round(values[1]), b: Math.round(values[2]), a: alpha };
}

/** 两个颜色是否指向同一颜料；alpha 允许浏览器序列化的两位小数误差。 */
export function sameCssColor(one, two, tolerance = 0.02) {
  const left = parseCssColor(one);
  const right = parseCssColor(two);
  if (!left || !right) return false;
  return left.r === right.r && left.g === right.g && left.b === right.b && Math.abs(left.a - right.a) <= tolerance;
}

/** 把逗号分隔的 CSS 列表（如多层 box-shadow）按顶层逗号拆开，不误切 rgba(...) 内部。 */
function splitCssLayers(value) {
  const layers = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character === "(") depth++;
    else if (character === ")") depth = Math.max(0, depth - 1);
    else if (character === "," && depth === 0) { layers.push(value.slice(start, index).trim()); start = index + 1; }
  }
  layers.push(value.slice(start).trim());
  return layers.filter(Boolean);
}

/**
 * 生产 CSS 用 `box-shadow` 的 `0 0 0 .5px` 内描边充当边框（`--dsw-elevation-stroke-color`）。
 * 这里要求该描边真实存在且颜色来自同一 token；换成别的阴影或去掉描边都必须失败。
 */
export function shadowHasTokenStroke(boxShadow, tokenColor) {
  const text = String(boxShadow ?? "").trim();
  if (text === "" || text === "none") return false;
  for (const layer of splitCssLayers(text)) {
    if (/\binset\b/i.test(layer)) continue;
    const pattern = /(-?(?:\d*\.)?\d+)px/g;
    const lengths = [];
    for (let match = pattern.exec(layer); match; match = pattern.exec(layer)) lengths.push(Number(match[1]));
    if (lengths.length < 3) continue;
    const [x, y, blur, spread = 0] = lengths;
    if (Math.abs(x) > 1e-6 || Math.abs(y) > 1e-6 || Math.abs(blur) > 1e-6 || spread < 0.5 - 1e-6) continue;
    const color = layer.replace(pattern, "").replace(/\binset\b/gi, "").trim();
    if (color && sameCssColor(color, tokenColor)) return true;
  }
  return false;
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
 * 返回失败原因数组；空数组表示圆角、边框、阴影、字号与不透明表面全部成立。
 * 「边框」按真实颜料判定：既可以是 `border`，也可以是生产 CSS 用 token 画出的
 * `0 0 0 .5px` 阴影描边；只存在非空 token 而没有任何描边必须失败。
 */
export function themeTokenFailures(paint) {
  const failures = [];
  if (!isOpaqueColor(paint?.backgroundColor)) failures.push(`surface is not opaque: ${paint?.backgroundColor}`);
  if (!(Number.parseFloat(paint?.borderRadius) > 0)) failures.push(`radius token missing: ${paint?.borderRadius}`);
  const borderToken = String(paint?.borderToken ?? "").trim();
  if (!borderToken) failures.push("border token missing (--dsw-elevation-stroke-color)");
  else {
    const borderWidth = Number.parseFloat(paint?.borderWidth);
    const borderStyle = String(paint?.borderStyle ?? "").trim().toLowerCase();
    const realBorder = borderWidth > 0 && borderStyle !== "" && borderStyle !== "none" && borderStyle !== "hidden"
      && sameCssColor(paint?.borderColor, borderToken);
    if (!realBorder && !shadowHasTokenStroke(paint?.boxShadow, borderToken)) {
      failures.push(`border is not painted from --dsw-elevation-stroke-color: border=${paint?.borderWidth} ${paint?.borderStyle} ${paint?.borderColor}; box-shadow=${paint?.boxShadow}; token=${borderToken}`);
    }
  }
  if (!(Number.parseFloat(paint?.fontSize) > 0)) failures.push(`font-size token missing: ${paint?.fontSize}`);
  if (!paint?.fontToken) failures.push("font token missing (--dsh-content-font-size-secondary)");
  if (!paint?.shadowToken) failures.push("shadow token missing (--dsw-elevation-prominent)");
  if (typeof paint?.boxShadow !== "string" || paint.boxShadow.trim() === "" || paint.boxShadow.trim() === "none") failures.push(`box-shadow missing: ${paint?.boxShadow}`);
  return failures;
}
