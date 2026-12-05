#!/usr/bin/env node
/**
 * 状态胶囊浮层的几何监听生命周期（工单 #9）。
 *
 * 判据：展开期间同时监听捕获阶段的滚动、窗口尺寸变化与浮层自身尺寸变化；
 * 关闭或实例状态消失后，这三类监听全部移除，不残留后台开销。
 * 通过公开的 watchStatusGeometry 接缝注入受控 window / ResizeObserver fake，
 * 不依赖浏览器布局，也不耦合组件内部状态名。
 */
import { watchStatusGeometry } from "../lib/client/status-surface.js";

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

/** Minimal EventTarget stand-in: records listeners with their capture flag. */
function fakeWindow() {
  const listeners = new Map();
  const listOf = (type) => listeners.get(type) ?? [];
  return {
    addEventListener(type, listener, options) {
      listeners.set(type, [...listOf(type), { listener, capture: options === true }]);
    },
    removeEventListener(type, listener, options) {
      const capture = options === true;
      listeners.set(type, listOf(type).filter((entry) => entry.listener !== listener || entry.capture !== capture));
    },
    emit(type) { for (const entry of [...listOf(type)]) entry.listener(); },
    count(type) { return listOf(type).length; },
    allCapture(type) { return listOf(type).every((entry) => entry.capture); },
  };
}

const observers = [];
class FakeObserver {
  constructor(callback) { this.callback = callback; this.targets = []; this.disconnects = 0; observers.push(this); }
  observe(target) { this.targets.push(target); }
  disconnect() { this.disconnects++; }
}

console.log("A 展开期间的几何监听");
let measured = 0;
const win = fakeWindow();
const surface = { node: "status-popover" };
const stop = watchStatusGeometry(win, surface, () => measured++, FakeObserver);
check("在捕获阶段监听页面滚动", win.count("scroll") === 1 && win.allCapture("scroll"), JSON.stringify({ count: win.count("scroll") }));
check("监听窗口尺寸变化", win.count("resize") === 1 && !win.allCapture("resize"), JSON.stringify({ count: win.count("resize") }));
check("用 ResizeObserver 观察浮层自身尺寸", observers.length === 1 && observers[0].targets.length === 1 && observers[0].targets[0] === surface, JSON.stringify(observers[0]?.targets));
win.emit("scroll");
win.emit("resize");
observers[0].callback();
check("滚动、窗口尺寸与浮层尺寸变化都触发重算", measured === 3, String(measured));

console.log("B 关闭后移除全部监听");
stop();
check("移除滚动监听", win.count("scroll") === 0, String(win.count("scroll")));
check("移除窗口尺寸监听", win.count("resize") === 0, String(win.count("resize")));
check("断开浮层尺寸观察", observers[0].disconnects === 1, String(observers[0].disconnects));
win.emit("scroll");
win.emit("resize");
check("关闭后不再触发重算", measured === 3, String(measured));

console.log("C 宿主没有 ResizeObserver 时安全降级");
const winWithout = fakeWindow();
let fallback = 0;
const stopWithout = watchStatusGeometry(winWithout, {}, () => fallback++, undefined);
winWithout.emit("resize");
check("仍监听滚动与窗口尺寸", winWithout.count("scroll") === 1 && winWithout.count("resize") === 1);
check("缺少 ResizeObserver 不抛错且滚动/窗口变化仍重算", fallback === 1, String(fallback));
stopWithout();
check("降级路径同样移除监听", winWithout.count("scroll") === 0 && winWithout.count("resize") === 0);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
