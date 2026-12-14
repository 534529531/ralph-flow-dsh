#!/usr/bin/env node
/**
 * 连接状态的唯一判据与文案（工单 #55，User Story 22）。
 *
 * 判据：
 * 1. 实时连接没有横幅、没有「同步中/已离线」后缀；
 * 2. 可重连断连明确说「正在重新同步」，并标记为可恢复；
 * 3. 宿主正常关闭状态流（终结 EOF）说「已结束，不自动重同步」，绝不误报重同步；
 * 4. 查看器横幅与状态详情横幅引用同一份判据，不各自硬编码文案。
 *
 * 接缝：`src/client/connection.ts` 是两处横幅共用的公开纯函数；源码扫描只证明
 * 两个展示面没有绕开它另写一套连接文案。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectionNotice } from "../lib/client/connection.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}\n      ${error.message}`); }
};

console.log("A 实时连接不显示连接噪音");
check("live：没有后缀、没有横幅、不是重连也不是终结", () => {
  const notice = connectionNotice("live");
  assert.equal(notice.label, "");
  assert.equal(notice.message, null);
  assert.equal(notice.reconnecting, false);
  assert.equal(notice.terminal, false);
});

console.log("B 可重连断连继续提示重同步");
check("offline：明确「正在重新同步」并标记可恢复", () => {
  const notice = connectionNotice("offline");
  assert.equal(notice.label, "同步中");
  assert.match(notice.message, /正在重新同步/);
  assert.equal(notice.reconnecting, true);
  assert.equal(notice.terminal, false);
});

console.log("C 终结 EOF 显示终结离线，不再说重同步");
check("ended：明确流已结束、不会自动重同步", () => {
  const notice = connectionNotice("ended");
  assert.equal(notice.label, "已离线");
  assert.match(notice.message, /状态流已结束/);
  assert.match(notice.message, /不会自动重同步/);
  assert.equal(notice.terminal, true);
  assert.equal(notice.reconnecting, false);
});
check("ended 文案不含「重新同步」，与 offline 不矛盾", () => {
  assert.doesNotMatch(connectionNotice("ended").message, /重新同步/);
  assert.notEqual(connectionNotice("ended").message, connectionNotice("offline").message);
});

console.log("D 连接中与断连都还没恢复实时，但不宣称终结");
check("connecting：保留同步后缀与连接中文案", () => {
  const notice = connectionNotice("connecting");
  assert.equal(notice.label, "同步中");
  assert.match(notice.message, /正在连接/);
  assert.equal(notice.terminal, false);
});

console.log("E 查看器与状态详情共用同一判据");
check("查看器从 connection 模块取文案", () => {
  const source = fs.readFileSync(path.join(repo, "src/client/viewer.tsx"), "utf8");
  assert.match(source, /from "\.\/connection\.js"/);
  assert.doesNotMatch(source, /正在重新同步/);
});
check("工作流活动详情从 connection 模块取文案", () => {
  const source = fs.readFileSync(path.join(repo, "src/client/activity.ts"), "utf8");
  assert.match(source, /from "\.\/connection\.js"/);
  assert.match(source, /connectionNotice/);
  assert.doesNotMatch(source, /正在重新同步/);
});
check("状态流把连接状态建模为同一份 ConnectionState", () => {
  const source = fs.readFileSync(path.join(repo, "src/client/status-source.ts"), "utf8");
  assert.match(source, /from "\.\/connection\.js"/);
  assert.match(source, /ConnectionState/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
