/** Real dsh web acceptance for the refined status UI: one persistent location, conditional input prompt.
 * Run after build: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/ui-status-web.mjs
 * All host data and workspaces are isolated. No remote model requests are made.
 */
import fs from "node:fs";
import yaml from "js-yaml";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createZstdDecompress } from "node:zlib";
import assert from "node:assert/strict";
import { Session, SESSION_FORMAT_VERSION } from "@deepseek-ai/dsh-session";
import { fileURLToPath, pathToFileURL } from "node:url";
import { visibleRect, samplePoints, themeTokenFailures } from "./helpers/status-visibility.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const VOTE_COUNT = yaml.load(fs.readFileSync(new URL("../workflows/loop/workflow.yaml", import.meta.url), "utf8")).steps[0].check_voting.length;
const voterNotice = new RegExp(`验证者 \\d+/${VOTE_COUNT}`);
const source = ["status.tsx", "status-surface.tsx"]
  .map((name) => fs.readFileSync(path.join(repo, "src/client", name), "utf8")).join("\n");
assert.doesNotMatch(source, /rgba?\(|#[0-9a-f]{3,8}\b|fontSize\s*:\s*\d|font-size\s*:\s*\d|borderRadius\s*:\s*\d|border-radius\s*:\s*\d|boxShadow\s*:\s*["']|box-shadow\s*:\s*(?!var\()[\d]/i,
  "colors, fonts, radii and shadows must come from native dsh tokens");

/** First existing file from a list (playwright/chromium live outside this repo in CI). */
const firstExisting = (candidates) => candidates.find((candidate) => {
  try { return fs.statSync(candidate).isFile(); } catch { return false; }
});
function findChromium() {
  const roots = ["/opt/playwright-browsers", path.join(os.homedir(), ".cache/ms-playwright"), "/home/yj/.cache/ms-playwright"];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root).filter((name) => name.startsWith("chromium-")).sort().reverse(); } catch { continue; }
    for (const entry of entries) {
      for (const relative of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-headless-shell-linux64/chrome-headless-shell"]) {
        const candidate = path.join(root, entry, relative);
        if (firstExisting([candidate])) return candidate;
      }
    }
  }
  return undefined;
}
const playwrightModule = process.env.PLAYWRIGHT_MODULE ?? firstExisting([
  "/home/yj/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs",
  "/opt/playwright/node_modules/playwright/index.mjs",
  path.join(repo, "node_modules/playwright/index.mjs"),
]);
assert(playwrightModule, "Playwright: set PLAYWRIGHT_MODULE to a playwright/index.mjs");
const chromiumPath = process.env.CHROMIUM_PATH ?? findChromium();
assert(chromiumPath, "Chromium: set CHROMIUM_PATH to a chrome executable");
const { chromium } = await import(pathToFileURL(playwrightModule).href);
const out = process.env.RALPHFLOW_UI_EVIDENCE_DIR ?? path.join(repo, "docs/v2/evidence/ui-status-refine");
fs.mkdirSync(out, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), "rf-status-web-"));
const profile = path.join(root, "profiles/web"), workspace = path.join(root, "workspace");
fs.mkdirSync(path.join(profile, "node_modules"), { recursive: true });
fs.symlinkSync(process.env.RALPHFLOW_UI_PLUGIN_DIR ?? repo, path.join(profile, "node_modules/ralphflow-dsh"));
fs.writeFileSync(path.join(profile, "package.json"), JSON.stringify({ name: "notice-acceptance", private: true,
  dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "ralphflow-dsh"] } } }));
fs.writeFileSync(path.join(profile, "cordis.yml"), "[]\n");
fs.writeFileSync(path.join(profile, "cordis.patch.yml"), `- id: agent-default-model
  config:
    provider: notice-fixture
    model: notice
- id: session-title-llm
  disabled: true
- insert:
    - id: notice-web-fixture
      name: ${path.join(repo, "scripts/helpers/notice-web-fixture.mjs")}
    - id: status-portal-fixture
      name: ${path.join(repo, "scripts/helpers/status-portal-fixture/index.mjs")}
`);
const workflows = path.join(workspace, ".dsh/ralph-flow/workflows");
fs.mkdirSync(workflows, { recursive: true });
for (const mode of ["pause", "gate"]) fs.writeFileSync(path.join(workflows, `ui-${mode}.yaml`),
  `description: 真机播报验收\n${mode === "gate" ? "manual_step: [only]\n" : ""}steps:\n  - id: only\n    desc: 真机步骤\n    do: 执行任务\n    input: 用户任务\n    output: 验收产物\n    check: 核对任务\n    on_pass: done\n    on_fail: only\n    max_fail_count: 1\n`);
const localDsh = path.join(repo, "node_modules/.bin/dsh");
const dshBin = process.env.RALPHFLOW_UI_DSH ?? (firstExisting([localDsh]) ? localDsh : "dsh");
/** Isolated host env: external AFK state must not make the dsh web host resolve workspace flows as headless. */
const hostEnv = () => {
  const env = { ...process.env, DSH_HOME: root, RALPHFLOW_STATUS_LONG_CHAT: "1" };
  for (const key of ["RALPH_FLOW_HEADLESS", "RALPH_FLOW_STATE_DIR"]) delete env[key];
  return env;
};
let host = spawn(dshBin, ["web", "--no-open", "--port", "0"], {
  cwd: workspace, env: hostEnv(), stdio: ["ignore", "pipe", "pipe"],
});
let log = "", browser, page, consoleErrors = [];
host.stdout.on("data", (b) => { log += b; }); host.stderr.on("data", (b) => { log += b; });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** dsh >= 0.2.1-rc.2 layers a preview-version notice and an account onboarding dialog after the welcome notice, and moved "设置" into the account menu; dismiss those and wait for the sidebar itself. */
async function waitForApp() {
  for (let i = 0; i < 5; i++) {
    const cont = page.getByRole("button", { name: "继续", exact: true }).first();
    if (await cont.isVisible().catch(() => false)) {
      // A just-clicked notice can linger as a disabled button while it fades out; do not block on it.
      try { await cont.click({ timeout: 1500 }); await pause(300); continue; } catch {}
    }
    const start = page.getByText("开始使用", { exact: true });
    if (await start.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape");
      await start.waitFor({ state: "hidden" });
      continue;
    }
    break;
  }
  await page.locator("button").filter({ hasText: "新会话" }).waitFor();
}
async function until(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await pause(80); }
  throw new Error(`timeout: ${label}`);
}
const sessionIds = {};
const versionCheck = spawnSync(dshBin, ["--version"], { encoding: "utf8" });
assert.equal(versionCheck.status, 0, "acceptance must launch the selected dsh CLI");
const runtimeVersion = versionCheck.stdout.trim();
assert.equal(runtimeVersion, JSON.parse(fs.readFileSync(path.join(repo, "node_modules/@deepseek-ai/dsh/package.json"))).version,
  "CLI and test imports must come from the same dsh release");
const evidence = { runtime: `dsh ${runtimeVersion}`, controlled: "local model outputs; real AgentLoop, ToolRuntime, spawn, persistence, Chat DOM", runs: {} };
try {
  const authUrl = await until(() => log.match(/dsh web: (http:\/\/[^\s]+)/)?.[1], "web startup", 30000);
  const base = new URL(authUrl).origin;
  async function api(route) {
    const r = await fetch(`${base}/__notice/${route}`); const value = await r.json();
    assert.equal(r.status, 200, JSON.stringify(value));
    if (route.startsWith("start?")) sessionIds[new URLSearchParams(route.split("?")[1]).get("mode")] = value.sessionId;
    return value;
  }
  browser = await chromium.launch({ executablePath: chromiumPath });
  page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1100 } });
  let blockSockets = false;
  const sockets = new Set();
  await page.routeWebSocket(/\/api\/remote\.mux/, (socket) => {
    if (blockSockets) { void socket.close({ code: 1013, reason: "controlled offline" }); return; }
    const server = socket.connectToServer(); sockets.add({ socket, server });
  });
  const errors = []; page.on("pageerror", (e) => errors.push(String(e)));
  consoleErrors = []; page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await page.goto(authUrl);
  const welcome = page.getByRole("button", { name: "继续", exact: true });
  await welcome.waitFor(); await welcome.click();
  await waitForApp();
  async function select(mode) {
    const group = page.getByRole("treeitem", { name: /^未分组/ });
    if (await group.getAttribute("aria-expanded") === "false") await group.click();
    const more = page.getByText(/^展开其余 \d+ 个会话$/);
    if (await more.isVisible()) await more.click();
    await page.locator(`[data-row-key="session:${sessionIds[mode]}"]`).click();
    await page.getByRole("tab", { name: "对话", exact: true }).click();
  }
  /** Select an already-known Session id (used where no mode key exists, e.g. after a cold restart). */
  async function selectSession(sessionId) {
    const group = page.getByRole("treeitem", { name: /^未分组/ });
    await group.waitFor();
    if (await group.getAttribute("aria-expanded") === "false") await group.click();
    const more = page.getByText(/^展开其余 \d+ 个会话$/);
    if (await more.isVisible()) await more.click();
    await page.locator(`[data-row-key="session:${sessionId}"]`).click();
    await page.getByRole("tab", { name: "对话", exact: true }).click();
  }
  const notices = (state) => state.events.filter((e) => e.type === "user/message" && e.surfaceOp === "append"
    && e.data.source.kind === "ralphflow" && e.data.source.form === "notice");
  async function assertChatNotices(_state, timeout = 5000, sessionId = sid) {
    assert.equal(await page.getByRole("tab", { name: "对话", exact: true }).getAttribute("aria-selected"), "true");
    // The status stream can publish the next notice between a state snapshot and the DOM read;
    // settle on the latest state so the assertion checks content, not a racing count.
    // Cold loads also page conversation history: scroll the Chat to the top to prepend older pages
    // until the DOM covers every notice in the Session log.
    const deadline = Date.now() + Math.max(timeout, 10000);
    let stalls = 0;
    for (;;) {
      const state = await stateOf(sessionId);
      const expected = notices(state);
      let count = await page.locator("[data-ralphflow-notice]").count();
      if (count === expected.length) {
        for (const event of expected) {
          const row = page.locator(`[data-ralphflow-notice="${event.seq}"] > summary`);
          await row.waitFor({ state: "visible", timeout });
          assert.equal(await row.innerText(), event.data.source.summary);
        }
        assert.equal(await page.locator("[data-ralphflow-notice]").count(), expected.length);
        return;
      }
      if (count < expected.length && Date.now() < deadline) {
        // 0.2.1-rc.2 pages cold history: click the native "load earlier" control until the window
        // covers every notice. Fall back to scrolling if the control is not exposed.
        const earlier = page.getByRole("button", { name: "加载更早", exact: true });
        if (await earlier.count() > 0 && await earlier.first().isVisible() && await earlier.first().isEnabled()) {
          await earlier.first().click();
          await pause(250);
          stalls = 0;
          continue;
        }
        await page.evaluate(() => {
          const anchor = document.querySelector("[data-ralphflow-notice]");
          let el = anchor instanceof HTMLElement ? anchor.parentElement : null;
          while (el && el.scrollHeight <= el.clientHeight + 4) el = el.parentElement;
          if (!el) el = [...document.querySelectorAll("div")].find((node) => node.scrollHeight > node.clientHeight + 40 && getComputedStyle(node).overflowY !== "visible") ?? null;
          el?.scrollTo({ top: 0 });
        });
        await pause(150);
        const next = await page.locator("[data-ralphflow-notice]").count();
        stalls = next > count ? 0 : stalls + 1;
        if (stalls < 4) continue;
      }
      if (Date.now() >= deadline) {
        const loaded = await page.locator("[data-ralphflow-notice]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-ralphflow-notice")));
        const earlier = page.getByRole("button", { name: "加载更早", exact: true });
        const earlierState = `${await earlier.count()}/${await earlier.first().isVisible().catch(() => false)}/${await earlier.first().isEnabled().catch(() => false)}`;
        throw new Error(`Timeout: chat notices did not settle: dom=${count} state=${expected.length} loaded=${JSON.stringify(loaded)} expected=${JSON.stringify(expected.map((e) => e.seq))} earlier=${earlierState}`);
      }
      await pause(80);
    }
  }
  // The single persistent location: the header control carrying where / running-or-waiting.
  async function assertStatus(stage, timeout = 5000) {
    const control = page.locator(`[data-ralphflow-status][data-stage="${stage}"][data-connection="live"]`).first();
    await control.waitFor({ state: "visible", timeout });
    await assertExactlyOnePersistent();
    return control;
  }
  async function assertExactlyOnePersistent() {
    assert.equal(await page.locator("[data-ralphflow-status]").count(), 1, "exactly one persistent status location");
  }
  async function assertNoInputPlaceholder() {
    assert.equal(await page.locator("[data-ralphflow-status-action]").count(), 0, "input area must have no persistent placeholder");
  }
  async function assertFocusReturned(message = "Escape must return focus to the status capsule") {
    const focused = await page.evaluate(() => document.activeElement?.matches?.("[data-ralphflow-status]") === true);
    assert.equal(focused, true, message);
    return focused;
  }
  /**
   * Move focus into the open popover before Escape. Clicking the trigger leaves focus on the
   * trigger, which makes "Escape returns focus to the trigger" tautological; a real focus move
   * makes the assertion fail if production stops calling `triggerRef.current.focus()`.
   */
  async function focusInsidePopover(label = "popover") {
    const state = await page.evaluate(() => {
      const popover = document.querySelector("[data-ralphflow-status-popover]");
      if (!(popover instanceof HTMLElement)) throw new Error("status popover is not in the DOM");
      const focusable = popover.querySelector('button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])');
      const target = focusable instanceof HTMLElement ? focusable : popover;
      if (target === popover && !popover.hasAttribute("tabindex")) popover.setAttribute("tabindex", "-1");
      target.focus();
      const active = document.activeElement;
      return {
        activeTag: active?.tagName ?? null,
        activeClass: active instanceof HTMLElement && typeof active.className === "string" ? active.className : "",
        insidePopover: active instanceof Node && popover.contains(active),
        onTrigger: active?.matches?.("[data-ralphflow-status]") === true,
      };
    });
    assert.equal(state.insidePopover, true, `${label}: focus must move inside the popover before Escape: ${JSON.stringify(state)}`);
    assert.equal(state.onTrigger, false, `${label}: focus must leave the status trigger before Escape`);
    return state;
  }
  /** Read the live surface rectangle and every overflow:hidden/clip ancestor rectangle. */
  async function readPopoverGeometry() {
    return page.evaluate(() => {
      const popover = document.querySelector("[data-ralphflow-status-popover]");
      if (!(popover instanceof HTMLElement)) throw new Error("status popover is not in the DOM");
      const rect = (box) => ({ left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height });
      const clips = [];
      for (let node = popover.parentElement; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (!["hidden", "clip"].includes(style.overflowX) && !["hidden", "clip"].includes(style.overflowY)) continue;
        clips.push({
          rect: rect(node.getBoundingClientRect()),
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          tag: node.tagName,
          className: typeof node.className === "string" ? node.className : "",
        });
      }
      const trigger = document.querySelector("[data-ralphflow-status]");
      return {
        popover: rect(popover.getBoundingClientRect()),
        clips,
        portal: popover.hasAttribute("data-ralphflow-status-portal"),
        insideHeader: trigger instanceof HTMLElement && trigger.closest("[class*=titleCluster]")?.contains(popover) === true,
        fixture: window.__statusPortalFixture ?? null,
      };
    });
  }
  /**
   * The regression Playwright's `visible` misses: intersect the surface with every
   * overflow:hidden/clip ancestor, then hit-test sample points inside what is actually visible.
   * Returns evidence for the report and throws when the surface is clipped or occluded.
   */
  async function assertPopoverVisible(label = "popover") {
    const geometry = await readPopoverGeometry();
    const visible = visibleRect(geometry.popover, geometry.clips);
    assert(visible.width > 0 && visible.height > 0 && visible.area > 0,
      `${label}: clipped out of view by ${JSON.stringify(geometry.clips)} (popover=${JSON.stringify(geometry.popover)})`);
    assert(visible.area >= Math.min(geometry.popover.width * geometry.popover.height, 64),
      `${label}: only ${visible.area}px² of the popover remains visible`);
    const points = samplePoints(visible, 3, 3);
    assert(points.length > 0, `${label}: no visible sample point`);
    const hits = await page.evaluate((samples) => samples.map(({ x, y }) => {
      const popover = document.querySelector("[data-ralphflow-status-popover]");
      const hit = document.elementFromPoint(x, y);
      return {
        x, y,
        hit: hit?.tagName ?? null,
        className: hit instanceof HTMLElement && typeof hit.className === "string" ? hit.className : "",
        inside: popover instanceof HTMLElement && (hit === popover || popover.contains(hit)),
      };
    }), points);
    const misses = hits.filter((hit) => !hit.inside);
    assert.equal(misses.length, 0, `${label}: elementFromPoint hit page chrome instead of the popover: ${JSON.stringify(misses)}`);
    return { visible, clips: geometry.clips, portal: geometry.portal, insideHeader: geometry.insideHeader, samples: hits };
  }
  /** Light and dark surfaces must be opaque and carry native radius/border/shadow/font tokens. */
  async function assertPopoverSurfaceTokens(label = "popover") {
    const paint = await page.locator("[data-ralphflow-status-popover]").evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        backgroundColor: style.backgroundColor,
        borderRadius: style.borderRadius,
        borderWidth: style.borderTopWidth,
        borderStyle: style.borderTopStyle,
        borderColor: style.borderTopColor,
        boxShadow: style.boxShadow,
        fontSize: style.fontSize,
        borderToken: style.getPropertyValue("--dsw-elevation-stroke-color").trim(),
        fontToken: style.getPropertyValue("--dsh-content-font-size-secondary").trim(),
        shadowToken: style.getPropertyValue("--dsw-elevation-prominent").trim(),
        surfaceToken: style.getPropertyValue("--dsw-alias-bg-layer-2").trim(),
      };
    });
    const failures = themeTokenFailures(paint);
    assert.deepEqual(failures, [], `${label}: ${failures.join("; ")}`);
    assert(paint.surfaceToken, `${label}: native surface token (--dsw-alias-bg-layer-2) is empty`);
    return paint;
  }
  /** Controlled host fixture: the real header title cluster clips children; a Portal must escape it. */
  async function clipHeaderTitleCluster() {
    const clipped = await page.evaluate(() => window.__statusPortalFixture?.clipHeaderTitleCluster?.() ?? []);
    assert(clipped.length > 0, "header title cluster must be present and clipped by the host fixture");
    return clipped;
  }
  async function unclipHeaderTitleCluster() {
    return page.evaluate(() => window.__statusPortalFixture?.unclipHeader?.() ?? 0);
  }
  /** Assert the surface is rendered through a document-level Portal, outside the clipped header. */
  async function assertPortalPath(label = "portal") {
    const geometry = await readPopoverGeometry();
    assert(geometry.portal, `${label}: expected [data-ralphflow-status-portal]; the surface stayed inline in the clipped header`);
    assert.equal(geometry.insideHeader, false, `${label}: portaled surface must not remain inside the header title cluster`);
    const fixture = geometry.fixture;
    assert(fixture, `${label}: controlled host fixture is not mounted`);
    const hostProvided = /duplicate|already/i.test(fixture.error ?? "");
    assert(hostProvided || fixture.injected, `${label}: fixture did not inject the document Portal standard property: ${fixture.error}`);
    if (fixture.injected) assert(fixture.mounts > 0, `${label}: fixture Portal hook was injected but never mounted`);
    return { portal: geometry.portal, insideHeader: geometry.insideHeader, fixture: { injected: fixture.injected, hostProvided, mounts: fixture.mounts, error: fixture.error } };
  }
  async function openPopover(timeout = 5000) {
    const popover = page.locator("[data-ralphflow-status-popover]");
    if (await popover.isVisible()) return popover;
    await page.locator("[data-ralphflow-status]").first().click();
    await popover.waitFor({ state: "visible", timeout });
    return popover;
  }
  async function assertPopoverText(text, timeout = 5000) {
    const popover = page.locator("[data-ralphflow-status-popover]");
    if (await popover.isVisible()) {
      await focusInsidePopover("popover-text-close");
      await page.keyboard.press("Escape");
      await popover.waitFor({ state: "hidden" });
      await assertFocusReturned();
    }
    await page.locator("[data-ralphflow-status]").first().click();
    await popover.waitFor({ state: "visible", timeout });
    const needle = new RegExp(text);
    const deadline = Date.now() + timeout;
    let last = "";
    for (;;) {
      last = await popover.innerText();
      if (needle.test(last)) break;
      if (Date.now() >= deadline) {
        await page.keyboard.press("Escape").catch(() => {});
        throw new Error(`timeout: popover text ${text} (last: ${last.slice(0, 160)})`);
      }
      await pause(100);
    }
    await focusInsidePopover("popover-text-close");
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "hidden" });
    await assertFocusReturned();
  }
  async function stateOf(sid) { return api(`status?sid=${sid}`); }
  function record(state) {
    return { status: state.status, inboxPending: state.inboxPending,
      events: state.events.filter((e) => ["turn/start", "turn/end"].includes(e.type)
        || (e.type === "user/message" && ["user", "ralphflow"].includes(e.data.source.kind))),
      summaries: notices(state).map((e) => ({ seq: e.seq, summary: e.data.source.summary })) };
  }
  const { sessionId: sid } = await api("start?mode=loop");
  await until(async () => { const s = await stateOf(sid); return s.pending.length === VOTE_COUNT && s.status === "idle" && s; }, "native voters, parent idle");
  console.log("web ready; native loop voters; parent idle");
  await select("loop");
  let state = await stateOf(sid); await assertChatNotices(state);
  // Criterion 1: exactly one persistent location, visible while the chat scrolls.
  await assertStatus("verifying");
  await assertExactlyOnePersistent();
  // Criterion 2: input area has zero persistent placeholder during verifying.
  await assertNoInputPlaceholder();
  await page.screenshot({ path: path.join(out, "input-empty-verifying.png") });
  // Criterion 6: the default display carries no internal budget (no 0/100).
  assert.doesNotMatch(await page.locator("[data-ralphflow-status]").first().innerText(), /0\s*\/\s*100/, "no internal n/m in the persistent display");
  // Both light and dark themes must paint opaque surfaces using actual native tokens.
  async function assertOpaque(selector) {
    const paint = await page.locator(selector).evaluate((el) => {
      const style = getComputedStyle(el);
      return { background: style.backgroundColor, radius: style.borderRadius, shadow: style.boxShadow, fontSize: style.fontSize,
        token: style.getPropertyValue("--dsw-alias-bg-layer-2").trim() };
    });
    assert.match(paint.background, /^rgb\(/, "surface must be opaque, not rgba or transparent");
    assert(paint.token, "native opaque surface token exists");
    return paint;
  }
  // Criterion 5: the persistent control is bare text + dot, no container (jobs-trigger style).
  const controlBox = await page.locator("[data-ralphflow-status]").first().boundingBox();
  assert(controlBox && controlBox.height <= 40, "persistent control is a compact single line");
  // Details live in the on-demand popover, not a second persistent place.
  await assertPopoverText(new RegExp(`本轮验证 · 0/${VOTE_COUNT} 已返回`));
  await openPopover();
  await page.getByRole("list", { name: `本轮验证 · 0/${VOTE_COUNT} 已返回` }).waitFor();
  // Criterion 1+2+6: the host title cluster really clips, the Portal escapes it, and the
  // independently computed visible area has elementFromPoint hits belonging to the surface.
  const headerClip = await clipHeaderTitleCluster();
  const lightPortal = await assertPortalPath("light");
  const lightVisibility = await assertPopoverVisible("light");
  // Deliberately-clipped child run: the same real host and the same assertion, but the surface is
  // wrapped in a zero-height clipping ancestor. The throw is intentionally not caught so this
  // process exits nonzero and the parent can record an independent failure.
  if (process.env.RALPHFLOW_UI_FORCE_CLIP === "1") {
    const forced = await page.evaluate(() => window.__statusPortalFixture?.forceClipPopover?.() ?? false);
    assert(forced, "forced-clip run must wrap the popover in a clipping ancestor");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await assertPopoverVisible("forced-clip");
    throw new Error("forced-clip run must fail the visible-area assertion");
  }
  assert.equal(lightVisibility.clips.length, 0, `light: a Portal surface must not inherit header clipping: ${JSON.stringify(lightVisibility.clips)}`);
  const lightPaint = await assertPopoverSurfaceTokens("light");
  evidence.theme = { light: { popover: lightPaint, visible: lightVisibility.visible, clips: lightVisibility.clips, samples: lightVisibility.samples, headerClip, portal: lightPortal } };
  await page.screenshot({ path: path.join(out, "popover-votes.png") });
  assert.equal(await page.getByRole("list", { name: `本轮验证 · 0/${VOTE_COUNT} 已返回` }).locator("li").count(), VOTE_COUNT);
  // Criterion 4: a pointer outside the surface closes it without a keyboard.
  await page.mouse.click(4, 4);
  await page.locator("[data-ralphflow-status-popover]").waitFor({ state: "hidden" });
  assert.equal(await page.locator("[data-ralphflow-status]").first().getAttribute("aria-expanded"), "false", "outside pointer must collapse the surface");
  // Criterion 4: Escape closes and returns focus to the status capsule after focus was inside the popover.
  await openPopover();
  const lightFocus = await focusInsidePopover("escape-light");
  await page.keyboard.press("Escape");
  await page.locator("[data-ralphflow-status-popover]").waitFor({ state: "hidden" });
  const lightEscapeFocus = await assertFocusReturned();
  evidence.theme.light.focusInside = lightFocus;
  evidence.theme.light.escapeReturnedFocus = lightEscapeFocus;
  // Criterion 3: the same opaque surface + native tokens hold in dark theme.
  await page.evaluate(() => document.body.setAttribute("data-ds-dark-theme", ""));
  await pause(200);
  await openPopover();
  const darkPortal = await assertPortalPath("dark");
  const darkVisibility = await assertPopoverVisible("dark");
  const darkPaint = await assertPopoverSurfaceTokens("dark");
  assert.notEqual(darkPaint.backgroundColor, lightPaint.backgroundColor, "native dark theme must change the popover surface paint");
  evidence.theme.dark = { popover: darkPaint, visible: darkVisibility.visible, clips: darkVisibility.clips, samples: darkVisibility.samples, portal: darkPortal };
  await page.screenshot({ path: path.join(out, "popover-votes-dark.png") });
  const darkFocus = await focusInsidePopover("escape-dark");
  await page.keyboard.press("Escape");
  await page.locator("[data-ralphflow-status-popover]").waitFor({ state: "hidden" });
  const darkEscapeFocus = await assertFocusReturned();
  evidence.theme.dark.focusInside = darkFocus;
  evidence.theme.dark.escapeReturnedFocus = darkEscapeFocus;
  await page.evaluate(() => document.body.removeAttribute("data-ds-dark-theme"));
  await unclipHeaderTitleCluster();
  const initialEvents = (await stateOf(sid)).events;
  assert.deepEqual(initialEvents, state.events, "viewing and expanding status must not append any Session event");
  assert.equal(initialEvents.filter((e) => e.type === "turn/start").length, 1);
  // Criterion 1 (scroll): the persistent location stays in the viewport while the chat scrolls.
  const scrolled = await page.locator("[data-ralphflow-notice]").first().evaluate((el) => {
    while (el && el.scrollHeight <= el.clientHeight + 50) el = el.parentElement;
    if (!el) return false;
    el.scrollTop = 0;
    return true;
  });
  assert(scrolled, "long Chat must have a scrollable region");
  const rect = await page.locator("[data-ralphflow-status]").first().boundingBox();
  assert(rect && rect.y >= 0 && rect.y + rect.height <= 1100, "persistent status stays in viewport while chat scrolls");
  await page.screenshot({ path: path.join(out, "persistent-header.png") });
  // Test-only interception of the real service's change notifications; opening snapshot remains intact.
  await api("status-stream?blocked=true");
  await page.reload(); await assertStatus("verifying");
  assert.equal((await api("status-stream?blocked=true")).subscriptions, 1, "header and dock share one stream");
  await api("release?pass=false");
  await until(async () => notices(await stateOf(sid)).some((e) => voterNotice.test(e.data.source.summary)), "negative vote committed");
  await assert.rejects(() => assertPopoverText(new RegExp(`1/${VOTE_COUNT} 已返回`), 1200), /timeout: popover text/);
  await assertPopoverText(new RegExp(`0/${VOTE_COUNT} 已返回`));
  await page.screenshot({ path: path.join(out, "negative-without-push.png") });
  evidence.pushNegative = { openingSnapshotPresent: true, actualVoteCommitted: true, sameLiveAssertionRejected: true };
  await api("status-stream?blocked=false");
  await assertPopoverText(new RegExp(`1/${VOTE_COUNT} 已返回`));
  console.log("real status control visible");
  const summary = page.locator("[data-ralphflow-notice] > summary").first();
  await summary.focus(); await page.keyboard.press("Enter");
  assert.equal(await summary.locator("..").getAttribute("open"), "");
  await page.keyboard.press("Enter");
  assert.equal(state.events.filter((e) => e.type === "turn/start").length, 1);
  assert.equal(state.inboxPending, false);
  await page.screenshot({ path: path.join(out, "loop-start.png") });
  const rounds = [];
  for (let i = 1; i <= VOTE_COUNT; i++) {
    if (i === 2) {
      blockSockets = true;
      for (const { socket, server } of sockets) { await socket.close({ code: 1001 }); await server.close({ code: 1001 }); }
      await page.locator('[data-ralphflow-status][data-connection="offline"]').waitFor();
    }
    if (i > 1) await api("release?pass=false");
    state = await until(async () => { const s = await stateOf(sid); return notices(s).filter((e) => voterNotice.test(e.data.source.summary)).length >= i && s; }, `failed vote ${i}`);
    if (i === 2) {
      assert.equal(await page.locator('[data-ralphflow-status][data-connection="offline"]').count(), 1, "offline marker");
      assert.match(await page.locator("[data-ralphflow-status]").first().innerText(), /同步中/);
      // The last confirmed value is retained and marked stale while the socket is down.
      await assertPopoverText(new RegExp(`1/${VOTE_COUNT} 已返回`));
      await page.screenshot({ path: path.join(out, "disconnected-stale.png") });
      blockSockets = false;
      await assertPopoverText(new RegExp(`2/${VOTE_COUNT} 已返回`), 15000);
      evidence.reconnect = { actualVoteChangedWhileDisconnected: true, staleMarked: true, fullSnapshotRestored: true };
    }
    await assertChatNotices(state);
    if (i < VOTE_COUNT) await assertStatus("verifying");
    if (i < VOTE_COUNT) await assertPopoverText(new RegExp(`${i}/${VOTE_COUNT} 已返回`));
    if (i < VOTE_COUNT) { assert.equal(state.status, "idle"); assert.equal(state.events.filter((e) => e.type === "turn/start").length, 1); }
    rounds.push(record(state));
    console.log(`visible vote ${i}`);
  }
  state = await until(async () => { const s = await stateOf(sid); return s.holds === 1 && s; }, "reset and rework DO");
  await assertChatNotices(state); await assertStatus("executing");
  await assertNoInputPlaceholder();
  await page.screenshot({ path: path.join(out, "input-empty-executing.png") });
  assert.match(await page.locator("[data-ralphflow-status]").first().innerText(), /待交卷/);
  // The failure budget is an engine fact; the UI only surfaces n/m near the limit (criterion 6).
  const uiAfterReset = await api(`ui?sid=${sid}`);
  assert.equal(uiAfterReset.status.failures, 1);
  assert.equal(uiAfterReset.status.maxFailures, 100);
  assert.doesNotMatch(await page.locator("[data-ralphflow-status]").first().innerText(), /100/, "internal budget not in the default display");
  const rep = state.events.find((e) => typeof e.surfaceOp === "object" && e.surfaceOp.op === "replace");
  assert(rep);
  // Audit the exact DO-entry boundary using the real Session fold. The next pre-step can
  // add host runtime-context / skill-catalog snapshots; these are not part of the reset.
  const doEvent = state.events.find((e) => e.seq > rep.seq && e.type === "user/message" && JSON.stringify(e.data.content).includes("本步要做什么"));
  const prefix = state.events.filter((e) => e.seq <= doEvent.seq);
  const boundary = Session.create(sid, prefix, { version: SESSION_FORMAT_VERSION, id: sid, createdAt: 0, cwd: workspace, isSeeded: false }, 0);
  const boundaryMessages = boundary.deriveMessages();
  assert.equal(boundaryMessages.length, 3);
  const msgText = (m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.match(msgText(boundaryMessages[0]), /DeepSeek Harness/);
  assert.match(msgText(boundaryMessages[1]), /ralphflow 交接稿/);
  assert.match(msgText(boundaryMessages[2]), /本步要做什么/);
  assert(notices(state).some((e) => e.seq < rep.seq));
  await page.reload(); await assertChatNotices(state); await assertStatus("executing");
  await assertNoInputPlaceholder();
  await page.screenshot({ path: path.join(out, "input-empty-executing.png") });
  console.log("reset model exact 3; historical notices visible after refresh");
  await page.screenshot({ path: path.join(out, "loop-reset-refreshed.png") });
  evidence.modelAfterReset = { count: 3, roles: boundaryMessages.map((m) => m.role), replaceSeq: rep.seq, doSeq: doEvent.seq,
    nextPreStepSources: state.messages.slice(3).map((m) => m.source.kind),
    beforeResetNotices: notices(state).filter((e) => e.seq < rep.seq).map((e) => e.seq) };
  await api("rework");
  await until(async () => { const s = await stateOf(sid); return s.pending.length === VOTE_COUNT && s.status === "idle"; }, "rework voters");
  for (let i = 1; i <= VOTE_COUNT; i++) {
    await api("release?pass=true");
    state = await until(async () => { const s = await stateOf(sid); return notices(s).filter((e) => voterNotice.test(e.data.source.summary)).length >= VOTE_COUNT + i && s; }, `pass vote ${i}`);
    await assertChatNotices(state);
    if (i < VOTE_COUNT) await assertStatus("verifying");
    if (i < VOTE_COUNT) await assertPopoverText(new RegExp(`${i}/${VOTE_COUNT} 已返回`));
    rounds.push(record(state));
    console.log(`visible vote ${i}`);
  }
  state = await until(async () => { const s = await stateOf(sid); return notices(s).some((e) => /工作流.*完成/.test(e.data.source.summary)) && s; }, "loop completion");
  await assertChatNotices(state); await page.reload(); await assertChatNotices(state);
  // Criterion 4: terminal collapses to a minimal result marker; input area empty; report accessible.
  await assertStatus("done");
  assert.match(await page.locator("[data-ralphflow-status]").first().innerText(), /已完成/);
  await assertNoInputPlaceholder();
  const terminalRef = notices(state).at(-1).data.source.uiRef;
  assert.equal(terminalRef.ended, "done");
  // Criterion 4 + 6: the collapsed form keeps the exact archived report path, and no internal budget.
  await assertPopoverText(new RegExp(`报告：.*${terminalRef.reportRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.doesNotMatch(await page.locator("[data-ralphflow-status]").first().innerText(), /100/, "internal budget not in the terminal display");
  await page.screenshot({ path: path.join(out, "terminal-done.png") });
  evidence.terminal = terminalRef;
  assert.equal(state.status, "idle"); assert.equal(state.inboxPending, false);
  assert.equal(state.events.filter((e) => e.type === "turn/start").length, 2);
  await page.screenshot({ path: path.join(out, "loop-complete-refreshed.png") });
  evidence.runs.loop = { sessionId: sid, rounds, final: record(state) };
  const providers = await api(`inspect?sid=${sid}`);
  const slotsProvider = providers.providers.find((p) => p.platform === "client" && p.id === "Slots");
  assert(slotsProvider.methods.some((m) => m.name === "listSubTree"));
  evidence.slots = await api(`inspect?sid=${sid}&query=${encodeURIComponent(JSON.stringify({ root: "conversation.chat.node" }))}`);
  assert.equal(evidence.slots.selected.occupants.filter((o) => o.key === "ralphflow-notice" && o.active).length, 1);
  // Browser negative control 1: suppress only our factory in the served combo, keep Session and host untouched.
  const storageState = await page.context().storageState();
  const bundle = fs.readFileSync(path.join(repo, "lib/client.js"), "utf8").trim();
  let stripped = 0;
  await page.route(/\/plugins\/.*\.js/, async (route) => {
    const response = await route.fetch(); let body = await response.text();
    if (body.includes(bundle)) {
      stripped++; body = body.replace(bundle, 'window.__ModuleLoader__.load({id:"ralphflow-dsh",factory:()=>({inject:[],apply(){}})});');
    }
    await route.fulfill({ response, body });
  });
  await page.reload();
  await page.getByRole("tab", { name: "对话", exact: true }).waitFor();
  assert(stripped > 0, "negative control must actually remove the published client factory");
  await assert.rejects(() => assertStatus("done", 1200), /Timeout/);
  assert.equal(await page.locator("[data-ralphflow-notice]").count(), 0);
  await page.screenshot({ path: path.join(out, "negative-without-client.png") });
  evidence.negative = { sameSessionId: sid, sameStatusAssertionRejected: true, clientFactoriesRemoved: stripped, visibleStatusControls: await page.locator("[data-ralphflow-status]").count() };
  await page.unrouteAll({ behavior: "wait" }); await page.close();
  // The intercepted immutable bundle can be cached. A fresh context restores the real bundle
  // while retaining authentication and the exact selected Session from before the control.
  page = await browser.newPage({ storageState, locale: "zh-CN", viewport: { width: 1440, height: 1100 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(base); await assertChatNotices(state); await assertStatus("done");
  for (const mode of ["pause", "gate"]) {
    const { sessionId } = await api(`start?mode=${mode}`);
    await until(async () => (await stateOf(sessionId)).pending.length === 1, `${mode} voter`, 60000);
    await select(mode); await api(`release?pass=${mode === "gate"}`);
    const result = await until(async () => { const s = await stateOf(sessionId); return notices(s).some((e) => mode === "pause" ? /暂停/.test(e.data.source.summary) : /审查门/.test(e.data.source.summary)) && s; }, `${mode} notice`);
    await assertChatNotices(result, 5000, sessionId); await page.reload(); await assertChatNotices(result, 5000, sessionId);
    await assertStatus(mode === "pause" ? "paused" : "gate");
    // Criterion 3: exactly one one-action prompt appears near the focus while the user must act.
    assert.equal(await page.locator("[data-ralphflow-status-action]").count(), 1, `${mode} shows exactly one action prompt`);
    assert.match(await page.locator("[data-ralphflow-status-action]").innerText(), mode === "pause" ? /返工已到上限/ : /等待你放行/);
    // Criterion 3: a single action, not a manual — one line, no command essay.
    const actionBox = await page.locator("[data-ralphflow-status-action]").boundingBox();
    assert(actionBox && actionBox.height <= 44, "action prompt is a single compact line");
    assert.equal(await page.locator("[data-ralphflow-status-action] code").count(), 1, "one obvious command");
    assert.match(await page.locator("[data-ralphflow-status-action]").innerText(), /输入 \/ralphflow-continue 继续/);
    await assertOpaque("[data-ralphflow-status-action]");
    await page.screenshot({ path: path.join(out, `${mode}-action.png`) });
    if (mode === "pause") {
      await api(`native-goal?sid=${sessionId}`);
      await page.locator("[data-goal-bar]").waitFor();
      await openPopover();
      const pauseLightPortal = await assertPortalPath("pause-light");
      const pauseLightVisible = await assertPopoverVisible("pause-light");
      const pauseLightPaint = await assertPopoverSurfaceTokens("pause-light");
      // The real native job-list, goal strip, and our UI share this same Chat frame.
      await page.getByRole("button", { name: /后台任务/ }).waitFor();
      await page.screenshot({ path: path.join(out, "native-comparison-light.png") });
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /后台任务/ }).click();
      await page.getByRole("list", { name: "后台任务", exact: true }).waitFor();
      await page.screenshot({ path: path.join(out, "native-jobs-light.png") });
      await page.keyboard.press("Escape");
      await page.evaluate(() => document.body.setAttribute("data-ds-dark-theme", ""));
      await pause(200);
      await openPopover();
      const pauseDarkPortal = await assertPortalPath("pause-dark");
      const pauseDarkVisible = await assertPopoverVisible("pause-dark");
      const pauseDarkPaint = await assertPopoverSurfaceTokens("pause-dark");
      evidence.theme.pause = {
        light: { popover: pauseLightPaint, visible: pauseLightVisible.visible, portal: pauseLightPortal },
        dark: { popover: pauseDarkPaint, visible: pauseDarkVisible.visible, portal: pauseDarkPortal, action: await assertOpaque("[data-ralphflow-status-action]") },
      };
      assert.notEqual(pauseDarkPaint.backgroundColor, pauseLightPaint.backgroundColor, "native dark theme actually changes surface paint");
      await page.screenshot({ path: path.join(out, "native-comparison-dark.png") });
      await page.keyboard.press("Escape");
      await page.evaluate(() => document.body.removeAttribute("data-ds-dark-theme"));
      await api(`native-goal-clear?sid=${sessionId}`);
      await page.locator("[data-goal-bar]").waitFor({ state: "hidden" });
    }
    assert.equal(result.status, "idle"); assert.equal(result.inboxPending, false);
    evidence.runs[mode] = { sessionId, ...record(result) };
  }
  // Native approval takes over the input area; the persistent header must still open details,
  // and the surface must be hit-testable above both the header and the approval takeover.
  await api(`approval?sid=${evidence.runs.gate.sessionId}`);
  const approvalCopy = page.getByText("UI_STATUS_APPROVAL：验证审批接管时页头工作流状态入口", { exact: false }).first();
  await approvalCopy.waitFor();
  const approvalHeaderClip = await clipHeaderTitleCluster();
  await openPopover();
  const approvalPortal = await assertPortalPath("approval");
  const approvalVisibility = await assertPopoverVisible("approval");
  const approvalPaint = await assertPopoverSurfaceTokens("approval");
  assert.equal(approvalVisibility.clips.length, 0, "approval: the portaled surface must not inherit header clipping");
  await page.screenshot({ path: path.join(out, "approval-header.png") });
  const approvalFocus = await focusInsidePopover("approval-escape");
  await page.keyboard.press("Escape");
  await page.locator("[data-ralphflow-status-popover]").waitFor({ state: "hidden" });
  const approvalEscapeFocus = await assertFocusReturned("approval: Escape must return focus to the status capsule");
  await unclipHeaderTitleCluster();
  await api("approval-cancel");
  await until(async () => (await stateOf(evidence.runs.gate.sessionId)).status === "idle", "approval withdrawn");
  evidence.approval = {
    nativeApprovalRequest: true,
    headerOpensStatusDuringTakeover: true,
    headerClip: approvalHeaderClip,
    popoverSurface: approvalPaint,
    visible: approvalVisibility.visible,
    samples: approvalVisibility.samples,
    portal: approvalPortal,
    focusInside: approvalFocus,
    escapeReturnedFocus: approvalEscapeFocus,
  };
  // Terminal fork inherits the log, but must not inherit a workflow/report card.
  const fork = await api(`fork?sid=${sid}`);
  await page.getByRole("treeitem").filter({ hasText: "UI_STATUS_FORK" }).click();
  await page.getByRole("tab", { name: "对话", exact: true }).click();
  await until(async () => (await api(`ui?sid=${fork.sessionId}`)).status === null, "fork has no status");
  await pause(300); assert.equal(await page.locator("[data-ralphflow-status]").count(), 0);
  assert.equal((await api("status-stream?blocked=false")).subscriptions, 1);
  // Criterion 7: a session with no workflow shows no empty shell.
  const empty = await api("empty");
  await page.getByRole("treeitem").filter({ hasText: "UI_STATUS_EMPTY" }).click();
  await pause(300); assert.equal(await page.locator("[data-ralphflow-status]").count(), 0);
  await assertNoInputPlaceholder();
  assert.equal((await api(`ui?sid=${empty.sessionId}`)).status, null);
  const gateSid = evidence.runs.gate.sessionId;
  const gateId = (await api(`ui?sid=${gateSid}`)).status.id;
  await api(`action?sid=${empty.sessionId}&name=ralphflow_continue&instance=${gateId}`);
  await until(async () => (await api(`ui?sid=${empty.sessionId}`)).status?.stage === "done", "new owner adopted and gate released");
  await assertStatus("done");
  // Criterion 3 (removal): the action prompt withdraws once the gate is handled.
  assert.equal(await page.locator("[data-ralphflow-status-action]").count(), 0, "action prompt withdraws after handling");
  await select("gate"); await pause(300);
  assert.equal(await page.locator("[data-ralphflow-status]").count(), 0, "old owner clears its card");
  await page.getByRole("treeitem").filter({ hasText: "UI_STATUS_EMPTY" }).click();
  await assertStatus("done"); await page.reload(); await assertStatus("done");
  // Criterion 4 (refresh): the terminal result and its exact report path stay retrievable.
  // The new owner adopted the gate run, so its own archived report is the one it must show.
  const adopted = await api(`ui?sid=${empty.sessionId}`);
  assert(adopted.status.report, "new owner keeps an exact report path after refresh");
  await assertPopoverText(new RegExp(`报告：.*${adopted.status.report.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  await select("pause");
  await assertStatus("paused");
  await api(`action?sid=${evidence.runs.pause.sessionId}&name=ralphflow_cancel`);
  // Criterion 4: cancelled also collapses to a minimal marker.
  await assertStatus("cancelled");
  assert.match(await page.locator("[data-ralphflow-status]").first().innerText(), /已取消/);
  await assertNoInputPlaceholder();
  await page.reload(); await assertStatus("cancelled");
  evidence.isolation = { empty: empty.sessionId, fork: fork.sessionId, inheritedTerminalHidden: true,
    ownerTransferClearedOldCard: true, gateReleased: true, cancellationSurvivesRefresh: true };
  evidence.diskLogs = {};
  for (const [mode, run] of Object.entries(evidence.runs).filter(([mode]) => mode === "loop")) {
    const relative = fs.readdirSync(path.join(root, "sessions"), { recursive: true })
      .find((name) => name.endsWith(`${run.sessionId}/session.v4.jsonl.zstd`));
    assert(relative, "real Session persistence file must exist");
    const file = path.join(root, "sessions", relative);
    const expected = mode === "loop" ? run.final.summaries : run.summaries;
    // dsh appends one zstd frame per commit; Node decodes one frame per stream, so walk the
    // frames until the CLI's equivalent `zstd -dc` output is reconstructed.
    const decompressFrames = async (file) => {
      const data = fs.readFileSync(file);
      const texts = [];
      let offset = 0;
      for (let guard = 0; offset < data.length && guard < 10000; guard++) {
        const frame = await new Promise((resolve, reject) => {
          const stream = createZstdDecompress();
          const chunks = [];
          stream.on("data", (chunk) => chunks.push(chunk));
          stream.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), consumed: stream.bytesWritten }));
          stream.on("error", reject);
          stream.end(data.subarray(offset));
        });
        if (!frame.text) break;
        texts.push(frame.text);
        if (!(frame.consumed > 0)) break;
        offset += frame.consumed;
      }
      return texts.join("");
    };
    const readLog = async () => {
      const r = spawnSync("zstd", ["-dc", file], { encoding: "utf8" });
      if (r.status === 0) return r.stdout;
      // Pre-release hosts are not guaranteed to ship the zstd CLI; Node 22.15+ has the codec built in.
      return decompressFrames(file);
    };
    const persisted = await until(async () => {
      let stdout;
      try { stdout = await readLog(); } catch { return false; }
      try {
        const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
        const found = notices({ events });
        return found.length === expected.length && found;
      } catch { return false; }
    }, `${mode} append notices persisted`);
    assert.deepEqual(persisted.map((e) => ({ seq: e.seq, summary: e.data.source.summary })), expected);
    evidence.diskLogs[mode] = { path: file, sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
      appendNotices: persisted.map((e) => ({ seq: e.seq, summary: e.data.source.summary })) };
  }
  const cancelledSid = evidence.runs.pause.sessionId;
  const pausedRestart = await api("start?mode=pause");
  await until(async () => (await stateOf(pausedRestart.sessionId)).pending.length === 1, "paused restart voter");
  await api("release?pass=false"); await select("pause"); await assertStatus("paused");
  // Close the page: shared UI source releases its sole server listener.
  await page.close();
  await until(async () => (await api("status-stream?blocked=false")).subscriptions === 0, "last unsubscribe releases host stream");
  host.kill("SIGTERM");
  await new Promise((resolve) => host.once("exit", resolve));
  log = "";
  host = spawn(dshBin, ["web", "--no-open", "--port", "0"], { cwd: workspace,
    env: hostEnv(), stdio: ["ignore", "pipe", "pipe"] });
  host.stdout.on("data", (b) => { log += b; }); host.stderr.on("data", (b) => { log += b; });
  const restartedUrl = await until(() => log.match(/dsh web: (http:\/\/[^\s]+)/)?.[1], "cold host restart", 30000);
  page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1100 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(restartedUrl);
  await waitForApp();
  await select("loop"); await assertStatus("done");
  await select("pause"); await assertStatus("paused");
  await page.screenshot({ path: path.join(out, "paused-cold-restart.png") });
  await page.locator(`[data-row-key="session:${cancelledSid}"]`).click();
  await page.getByRole("tab", { name: "对话", exact: true }).click();
  await assertStatus("cancelled");
  await page.screenshot({ path: path.join(out, "cancelled-cold-restart.png") });
  evidence.coldRestart = { completionRestored: true, cancellationRestored: true, activePauseRestored: true, releaseOnLastUnsubscribe: true };  // Browser negative control 3: remove only the persistent location; the "exactly one" assertion must fail.
  const storageState2 = await page.context().storageState();
  let removedPersistent = 0, neutralized = 0;
  await page.route(/\/plugins\/.*\.js/, async (route) => {
    const response = await route.fetch(); let body = await response.text();
    if (body.includes(bundle)) {
      removedPersistent++;
      const patched = body.replace("}, WorkflowStatusControl));", "}, () => null));");
      if (patched !== body) neutralized++;
      body = patched;
    }
    await route.fulfill({ response, body });
  });
  await page.reload();
  await page.getByRole("tab", { name: "对话", exact: true }).waitFor();
  assert(removedPersistent > 0 && neutralized > 0, "negative control must actually neutralize the persistent location renderer");
  await assert.rejects(() => assertExactlyOnePersistent(), /exactly one persistent status location/);
  // The conditional prompt is a separate component, so it must also vanish with the persistent one for this terminal session.
  assert.equal(await page.locator("[data-ralphflow-status-action]").count(), 0);
  await page.screenshot({ path: path.join(out, "negative-without-persistent.png") });
  evidence.negativePersistent = { sameSessionId: cancelledSid, exactlyOneRejected: true, persistentRenderersNeutralized: neutralized };
  await page.unrouteAll({ behavior: "wait" }); await page.close();
  page = await browser.newPage({ storageState: storageState2, locale: "zh-CN", viewport: { width: 1440, height: 1100 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  // The cold restart spawned a new port; restore the real bundle on that exact host.
  await page.goto(restartedUrl);
  await waitForApp();
  await selectSession(cancelledSid);
  await assertStatus("cancelled");
  // Criterion 4: after the persistent location is restored, the terminal form comes back intact.
  assert.match(await page.locator("[data-ralphflow-status]").first().innerText(), /已取消/);
  await assertNoInputPlaceholder();
  await assertExactlyOnePersistent();
  // Browser negative control 4: deliberately clip the open surface with a zero-height overflow
  // ancestor. The live geometry must vanish, and a child run of this same acceptance with
  // RALPHFLOW_UI_FORCE_CLIP=1 must exit nonzero on the same visibility assertion.
  await openPopover();
  const beforeClip = await assertPopoverVisible("clip-control-before");
  const forced = await page.evaluate(() => window.__statusPortalFixture?.forceClipPopover?.() ?? false);
  assert(forced, "negative control must actually wrap the popover in a clipping ancestor");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const forcedGeometry = await readPopoverGeometry();
  const forcedVisible = visibleRect(forcedGeometry.popover, forcedGeometry.clips);
  assert.equal(forcedVisible.area, 0, `forced clip must reduce the visible area to zero: ${JSON.stringify(forcedVisible)}`);
  await page.screenshot({ path: path.join(out, "negative-clipped-popover.png") });
  const clipEvidenceDir = path.join(out, "clip-control");
  const clipRun = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: repo,
    env: { ...process.env, RALPHFLOW_UI_FORCE_CLIP: "1", RALPHFLOW_UI_EVIDENCE_DIR: clipEvidenceDir },
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 10 * 1024 * 1024,
  });
  assert.equal(clipRun.error, undefined, `forced-clip acceptance could not run: ${clipRun.error}`);
  assert.notEqual(clipRun.status, 0, "a deliberately clipped popover must make the acceptance exit nonzero");
  const clipFailureText = `${clipRun.stdout}\n${clipRun.stderr}`;
  const sameAssertionRejected = /clipped out of view|only \d+px² of the popover remains visible/.test(clipFailureText);
  assert.equal(sameAssertionRejected, true, `forced-clip acceptance must fail on the visibility assertion:\n${clipFailureText.slice(-2000)}`);
  fs.writeFileSync(path.join(out, "clip-control-output.txt"), clipFailureText.slice(-12000));
  fs.rmSync(path.join(clipEvidenceDir, "input-empty-verifying.png"), { force: true });
  fs.rmSync(path.join(clipEvidenceDir, "isolated-home.txt"), { force: true });
  assert(await page.evaluate(() => window.__statusPortalFixture?.releaseForcedClip?.() ?? false), "negative control must restore the real surface");
  await assertPopoverVisible("clip-control-after");
  const clipFocus = await focusInsidePopover("clip-control-escape");
  await page.keyboard.press("Escape");
  await page.locator("[data-ralphflow-status-popover]").waitFor({ state: "hidden" });
  const clipEscapeFocus = await assertFocusReturned("clip control: Escape must return focus");
  evidence.negativeClipping = {
    sameAssertionRejected,
    beforeArea: beforeClip.visible.area,
    forcedArea: forcedVisible.area,
    independentRun: {
      exitCode: clipRun.status, signal: clipRun.signal, timedOut: clipRun.error !== undefined,
      failureScreenshot: "clip-control/failure.png", failureOutput: "clip-control-output.txt",
    },
    focusInside: clipFocus,
    escapeReturnedFocus: clipEscapeFocus,
  };
  assert.deepEqual(errors, []);
  fs.rmSync(path.join(out, "failure.png"), { force: true });
  evidence.result = "PASS: real Chat status, one persistent header location, conditional input prompt, native votes, one failure per round, reset, refresh, pause/gate, completion/cancel, empty/fork/owner isolation, disconnect/reconnect, native approval, cold host restart, one shared stream, no wake, four negative controls (client, push, persistent location, clipped popover with independent nonzero run)";
  fs.writeFileSync(path.join(out, "result.json"), JSON.stringify(evidence, null, 2));
  console.log(evidence.result);
  console.log(`Evidence: ${out}`);
} catch (error) {
  await page?.screenshot({ path: path.join(out, "failure.png") }).catch(() => {});
  console.error("PAGE ERRORS:", JSON.stringify(consoleErrors.slice(0, 20), null, 2));
  console.error(log.slice(-7000).replace(/token=[^\s&]+/g, "token=REDACTED"));
  console.error((await page?.locator("body").innerText().catch(() => ""))?.slice(0, 1200));
  throw error;
} finally {
  await browser?.close(); host?.kill("SIGTERM");
  // Preserve the isolated disk log for forensic replay; it never touches the user's ~/.dsh.
  fs.writeFileSync(path.join(out, "isolated-home.txt"), root + "\n");
}
