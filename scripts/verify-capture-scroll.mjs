/**
 * 0.2.4 REMOVE-SCROLL verifier (replaces the old 4a-2 CAPTURE-SCROLL verifier).
 * 2026-12-11：自動捲動拿掉了，因為可能讓淘寶把帳號標成有問題。
 * 擷取時外掛不再捲動頁面，詳情圖／評價只收頁面上已經載入的部分。
 * 這支驗證：autoScroll 程式不在了、沒有任何地方呼叫捲動、版本是 0.2.4，
 * 而且在天貓頁上真的跑 capture.js 也一次都不捲動。
 * Fake window + linkedom；不連真站、不寫正式資料。
 * Run from repo root with: npm run verify:capture-scroll
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
const require = createRequire(import.meta.url);
const { parseHTML } = require("linkedom");
const LIBS = [
  "extension/lib/selectors.js", "extension/lib/domUtil.js", "extension/lib/parsePrice.js",
  "extension/lib/flattenSku.js", "extension/lib/adapters/generic.js", "extension/lib/adapters/shopee.js",
  "extension/lib/adapters/taobao.js", "extension/lib/interactSku.js",
  "extension/lib/buildPayload.js"
];
globalThis.NestoryCap = {};
for (const name of LIBS) require(path.join(root, name));
const Cap = globalThis.NestoryCap;

let passed = 0;
const failed = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ✓ " + name);
  } catch (err) {
    failed.push({ name, err });
    console.error("  ✗ " + name + ": " + (err.stack || err));
  }
}

console.log("\n[N] 自動捲動已拿掉");

await check("N1 extension/lib/autoScroll.js 不存在，也沒有掛在 NestoryCap 上", () => {
  assert.equal(fs.existsSync(path.join(root, "extension/lib/autoScroll.js")), false);
  assert.equal(typeof Cap.autoScrollForLazyContent, "undefined");
  assert.equal(Cap.AUTO_SCROLL_DEFAULTS, undefined);
});

await check("N2 background.js 載入清單沒有 autoScroll：interactSku → buildPayload", () => {
  const bg = read("extension/background.js");
  assert.equal(bg.includes("autoScroll"), false);
  const a = bg.indexOf('"lib/interactSku.js"');
  const c = bg.indexOf('"lib/buildPayload.js"');
  assert.ok(a > 0 && c > a, "順序不對");
});

await check("N3 capture.js 沒有捲動程式、沒有 auto_scroll 紀錄、警告文字已改", () => {
  const cap = read("extension/content/capture.js");
  assert.equal(cap.includes("autoScrollForLazyContent"), false);
  assert.equal(cap.includes("scrollTo"), false);
  assert.equal(cap.includes("auto_scroll"), false);
  assert.equal(cap.includes("捲動頁面載入詳情圖"), false);
  assert.equal(cap.includes("已自動捲到底"), false);
  assert.ok(cap.includes("請手動捲到底、等圖載入後再抓一次"));
});

await check("N4 版本 0.2.4、CAPTURE_BUILD、權限不變、沒有 content_scripts", () => {
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.equal(manifest.version, "0.2.4");
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting", "storage"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(Cap.CAPTURE_BUILD, "capture-20261211-noscroll");
});

console.log("\n[E] 整段擷取（真的 capture.js，確認一次都不捲動）");

await check("E1 天貓頁：詳情圖要捲到才長出來 → 現在不捲、所以抓不到那 6 張，但標題照抓、也不留 auto_scroll", async () => {
  const { document } = parseHTML(`<html><body><div class="ItemTitle--x"><span class="mainTitle--y">测试商品</span></div>
<div class="description--z"><div class="desc-root"><div class="descV8-container" id="lazy"></div></div></div></body></html>`);
  const calls = [];
  const win = {
    innerHeight: 800,
    scrollY: 0,
    scrollTo(_x, y) {
      calls.push(y);
      win.scrollY = y;
    }
  };
  const ctx = {
    document,
    location: { href: "https://detail.tmall.com/item.htm?id=900000000001", hostname: "detail.tmall.com" },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage(_m, cb) { if (cb) cb(); }, lastError: null } },
    setTimeout, clearTimeout,
    NestoryCap: Cap,
    scrollTo: win.scrollTo,
    get innerHeight() { return win.innerHeight; },
    get scrollY() { return win.scrollY; },
    get pageYOffset() { return win.scrollY; }
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  const payload = await vm.runInNewContext(read("extension/content/capture.js"), ctx);
  assert.ok(!payload.__nestory_error, JSON.stringify(payload));
  assert.equal(calls.length, 0, "擷取過程完全不能捲動頁面");
  assert.equal((payload.detail_image_urls || []).length, 0, "沒捲動就看不到 lazy 詳情圖，這是預期的");
  assert.ok(!payload.capture_meta || payload.capture_meta.auto_scroll === undefined);
  assert.equal(payload.title, "测试商品");
});

await check("E2 不是淘寶／天貓（蝦皮）→ 不捲動", async () => {
  const { document } = parseHTML("<html><body><h1>x</h1></body></html>");
  let scrolled = 0;
  const ctx = {
    document,
    location: { href: "https://shopee.tw/x-i.1.2", hostname: "shopee.tw" },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage(_m, cb) { if (cb) cb(); }, lastError: null } },
    setTimeout, clearTimeout,
    NestoryCap: Cap,
    scrollTo() { scrolled++; },
    innerHeight: 800, scrollY: 0
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  const payload = await vm.runInNewContext(read("extension/content/capture.js"), ctx);
  assert.equal(scrolled, 0);
  assert.ok(!payload.capture_meta || payload.capture_meta.auto_scroll === undefined);
});

await check("G1 已註冊：package.json verify:capture-scroll、verify-all 有跑", () => {
  assert.equal(JSON.parse(read("package.json")).scripts["verify:capture-scroll"], "node scripts/verify-capture-scroll.mjs");
  assert.ok(read("scripts/verify-all.mjs").includes("scripts/verify-capture-scroll.mjs"));
});

console.log(`\nverify-capture-scroll: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
