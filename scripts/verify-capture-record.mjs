/**
 * CAPTURE-RECORD verifier: the user picks variants, the extension only reads the page.
 * linkedom + fake time, no external I/O.
 * Run from repo root with: npm run verify:capture-record
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { register, createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
const require = createRequire(import.meta.url);
const { parseHTML } = require("linkedom");
globalThis.NestoryCap = {};
for (const name of [
  "extension/lib/selectors.js", "extension/lib/domUtil.js", "extension/lib/parsePrice.js",
  "extension/lib/flattenSku.js", "extension/lib/adapters/taobao.js",
  "extension/lib/recordPrices.js", "extension/lib/buildPayload.js"
]) require(path.join(root, name));
const Cap = globalThis.NestoryCap;
register(pathToFileURL(path.join(root, "scripts/publish-guard-loader.mjs")).href);
const src = (name) => pathToFileURL(path.join(root, name)).href;
const { mapCaptureToDraftFields } = await import(src("src/lib/import/mapCaptureFields.ts"));
const { planCaptureRefresh } = await import(src("src/lib/import/refreshCapture.ts"));

let passed = 0;
const failed = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ✓ " + name);
  } catch (err) {
    failed.push(name);
    console.error("  ✗ " + name + ": " + (err.stack || err));
  }
}

// ───────────────────────── pages ─────────────────────────
const SELECTED = "isSelected--x";
const MISSING = "sku: 個別未優惠價未完整取得；未以商品價假裝 SKU 價格";

/** Synthetic two-axis page. `user` changes classes/text directly, like React would. */
function makePage({ colors = ["黑色", "白色"], sizes = ["S", "M"] } = {}) {
  const pid = ["1", "2"];
  const values = [colors, sizes].map((list, axis) =>
    list.map((name, i) => ({ vid: String((axis + 1) * 100 + i), name })));
  const skus = [], info = {}, variants = [];
  values[0].forEach((color) => values[1].forEach((size) => {
    const sku = "sku-" + color.vid + "-" + size.vid;
    skus.push({ skuId: sku, propPath: pid[0] + ":" + color.vid + ";" + pid[1] + ":" + size.vid });
    info[sku] = { quantity: 5 };
    variants.push({ sku, option1_name: "顏色分類", option1_value: color.name,
      option2_name: "尺寸", option2_value: size.name, cny_price: null, source_stock_status: "in_stock" });
  }));
  const res = { skuBase: { props: [
    { pid: pid[0], name: "顏色分類", values: values[0] },
    { pid: pid[1], name: "尺寸", values: values[1] }
  ], skus }, skuCore: { sku2info: info } };
  const axisHtml = (label, list, axis) => '<div class="skuItem--x"><span class="ItemLabel--x">' + label + "</span>" +
    list.map((v) => '<div class="valueItem--x" data-axis="' + axis + '" data-vid="' + v.vid +
      '" data-value="' + v.name + '">' + v.name + "</div>").join("") + "</div>";
  const { document } = parseHTML('<html><body><div id="SkuPanel_tbpcDetail_ssr2025">' +
    axisHtml("顏色分類", values[0], 0) + axisHtml("尺寸", values[1], 1) + "</div>" +
    '<div class="Price--priceText"></div><div class="subPrice--x">优惠前 ¥99</div>' +
    '<div class="highlightPrice--x"><span class="text--x">券后 ¥88</span></div>' +
    "<script>window.__ICE_APP_CONTEXT__=" + JSON.stringify({ loaderData: { home: { data: { res } } } }) +
    ";</script></body></html>");
  const nodes = Array.from(document.querySelectorAll("[data-vid]"));
  function pick(name) {
    const node = nodes.find((n) => n.getAttribute("data-value") === name);
    assert.ok(node, "no option " + name);
    for (const other of nodes) {
      if (other.getAttribute("data-axis") === node.getAttribute("data-axis")) other.classList.remove(SELECTED);
    }
    node.classList.add(SELECTED);
  }
  function price(base, promo) {
    const sub = document.querySelector(".subPrice--x");
    sub.textContent = base == null ? "" : typeof base === "string" ? base : "优惠前 ¥" + base;
    document.querySelector(".highlightPrice--x span").textContent =
      promo == null ? "" : "券后 ¥" + promo;
  }
  const payload = {
    source_platform: "taobao", source_url: "https://item.taobao.com/item.htm?id=9001",
    title: "測試商品", price_cny: 10, variants_flat: variants,
    capture_meta: { price_confidence: "needs_confirmation", warnings_from_client: [MISSING] }
  };
  return { document, payload, pick, price, host: "item.taobao.com" };
}

function recorderFor(page) {
  let time = 0;
  const recorder = Cap.createPriceRecorder({
    doc: page.document, host: page.host, payload: page.payload, now: () => time
  });
  /** Tick every 200ms, like the content script does. */
  function run(ms) {
    for (let t = 0; t < ms; t += 200) {
      time += 200;
      recorder.tick();
    }
    return recorder.snapshot();
  }
  const out = () => recorder.applyTo(page.payload);
  return { recorder, run, out };
}
/** Select both axes, show a price, wait long enough. */
function take(page, rec, color, size, base, promo = base - 1) {
  page.pick(color); page.pick(size); page.price(base, promo);
  return rec.run(1000);
}
const ALL = [["黑色", "S", 20], ["黑色", "M", 21], ["白色", "S", 30], ["白色", "M", 31]];

const FIX = "scripts/fixtures/capture-fix/";
function realPage(tag, href, host) {
  const ice = JSON.parse(read(FIX + tag + "-ice-subset.json"));
  const body = { appData: null, loaderData: { home: { data: { res: ice } } } };
  const { document } = parseHTML("<!doctype html><html><body>" + read(FIX + tag + "-sku-panel.html") +
    "<script>!(function () {var a = window.__ICE_APP_CONTEXT__ || {};var b = " + JSON.stringify(body) +
    ";})();</script></body></html>");
  const payload = Cap.buildCapturePayload(document, { href, host });
  const nodes = Array.from(document.querySelectorAll("[class*='valueItem--']"));
  const vidOf = new Map(ice.skuBase.skus.map((s) => [s.skuId, s.propPath.split(":")[1]]));
  function pickSku(sku) {
    for (const n of nodes) n.classList.remove("isSelected--_a9zOp7C");
    const node = nodes.find((n) => n.getAttribute("data-vid") === vidOf.get(sku));
    assert.ok(node, "no DOM node for " + sku);
    node.classList.add("isSelected--_a9zOp7C");
  }
  function price(value) {
    const set = (selector, v) => {
      for (const el of document.querySelectorAll(selector)) {
        const spans = el.querySelectorAll("[class*='text--']");
        if (spans.length) spans[spans.length - 1].textContent = String(v);
      }
    };
    set(".subPrice--KfQ0yn4v", value);
    set(".highlightPrice--LlVWiXXs", Number((value - 1).toFixed(2)));
  }
  return { document, payload, host, pickSku, price };
}

const OWNER = { userId: "u1", receivedAt: "2026-12-22T00:00:00Z" };

console.log("verify-capture-record");
console.log("\n[R] lib/recordPrices.js");

await check("R01 需要記價的判斷：非淘寶、全部已有價、售完都不算；單款只有整件沒價格才算", () => {
  const { payload } = makePage();
  assert.equal(Cap.countRowsNeedingPrice(payload), 4);
  payload.variants_flat[0].source_stock_status = "sold_out";
  payload.variants_flat[1].cny_price = 5;
  payload.variants_flat[2].cny_price = 6;
  payload.variants_flat[2].price_source = "dom.selected_sku";
  assert.equal(Cap.countRowsNeedingPrice(payload), 2);
  assert.equal(Cap.countRowsNeedingPrice({ ...payload, source_platform: "shopee" }), 0);
  assert.equal(Cap.countRowsNeedingPrice({ ...payload, variants_flat: payload.variants_flat.slice(3) }), 0);
  for (const variants_flat of [undefined, [], payload.variants_flat.slice(3)]) {
    assert.equal(Cap.countRowsNeedingPrice({ ...payload, price_cny: undefined, variants_flat }), 1);
  }
});

await check("R02 兩軸逐款記到正確價格", () => {
  const page = makePage();
  const rec = recorderFor(page);
  assert.equal(rec.run(400).current.state, "waiting");
  for (const [color, size, base] of ALL) {
    const snap = take(page, rec, color, size, base);
    assert.equal(snap.current.state, "recorded");
    assert.equal(snap.current.base, base);
    assert.equal(snap.current.promo, base - 1);
    assert.equal(snap.current.same_as_previous, false);
  }
  const snap = rec.recorder.snapshot();
  assert.deepEqual([snap.total, snap.done, snap.recorded], [4, 4, 4]);
  assert.equal(snap.rows[1].label, "黑色 / M");
  assert.deepEqual(rec.out().variants_flat.map((v) => v.cny_price), [20, 21, 30, 31]);
});

await check("R03 只選一軸＝incomplete，不記", () => {
  const page = makePage();
  const rec = recorderFor(page);
  page.pick("黑色"); page.price(20, 19);
  const snap = rec.run(3000);
  assert.equal(snap.current.state, "incomplete");
  assert.equal(snap.recorded, 0);
});

await check("R04 價格慢 900ms 才換：記到的是新價", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  page.pick("M");
  assert.equal(rec.run(800).current.state, "reading");
  assert.equal(rec.recorder.snapshot().recorded, 1);
  page.price(21, 20);
  assert.equal(rec.run(1000).current.base, 21);
});

await check("R05 同價款滿 1 秒才收，並標記跟上一款同價", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  page.pick("M");
  assert.equal(rec.run(1000).current.state, "reading"); // 選中後才開始算
  const snap = rec.run(200);
  assert.equal(snap.current.state, "recorded");
  assert.equal(snap.current.base, 20);
  assert.equal(snap.current.same_as_previous, true);
});

await check("R06 太快換款：前一款維持未記", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  page.pick("M"); rec.run(400);
  page.pick("白色"); page.price(31, 30);
  const snap = rec.run(1000);
  assert.equal(snap.rows[1].status, "missing");
  assert.equal(snap.rows[3].base, 31);
});

await check("R07 A 的回應晚到 B 身上，B 的真價隨後到 → B 最後正確", () => {
  const page = makePage();
  const rec = recorderFor(page);
  page.pick("黑色"); page.pick("S"); page.price(5, 4); rec.run(200);
  page.pick("M");            // B 選中，畫面還是舊的
  rec.run(200);
  page.price(20, 19);        // A 的晚回應
  assert.equal(rec.run(1000).current.base, 20);
  page.price(21, 20);        // B 的真價
  const snap = rec.run(1000);
  assert.equal(snap.current.base, 21);
  assert.equal(snap.rows[0].status, "missing");
  assert.equal(rec.out().variants_flat[1].cny_price, 21);
});

await check("R07b 價格旁有倒數計時：舊價不會提早被收，真價照樣記到", () => {
  const page = makePage();
  const clock = page.document.createElement("i");
  page.document.querySelector(".subPrice--x").after(clock);
  let time = 0, sec = 0;
  const recorder = Cap.createPriceRecorder({
    doc: page.document, host: page.host, payload: page.payload, now: () => time
  });
  const run = (ms) => {
    for (let t = 0; t < ms; t += 200) {
      time += 200; clock.textContent = "距結束 " + ++sec + " 秒"; recorder.tick();
    }
    return recorder.snapshot();
  };
  page.pick("黑色"); page.pick("S"); page.price(20, 19);
  assert.equal(run(2400).current.base, 20);
  page.pick("M");
  assert.equal(run(1000).current.state, "reading"); // 畫面還是舊價 20
  page.price(21, 20);
  assert.equal(run(1000).current.base, 21);
  assert.equal(recorder.snapshot().rows[0].base, 20);
});

await check("R07c 這一頁換價很快（量到 3 次）：同價款 0.6 秒就收", () => {
  const page = makePage();
  const rec = recorderFor(page);
  for (const [color, size, base] of ALL) take(page, rec, color, size, base);
  page.pick("S"); // 白 S，跟上一款（白 M）同價 31
  assert.equal(rec.run(600).current.state, "reading");
  assert.equal(rec.run(200).current.state, "recorded");
});

await check("R07d 發現這一頁換價比等待時間還慢：之前等不夠久的「同價」收回，等夠久的留著", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  page.pick("M"); assert.equal(rec.run(1200).rows[1].base, 20);      // 只等 1 秒就收
  page.pick("白色"); assert.equal(rec.run(3000).rows[3].base, 20);   // 等了 3 秒
  page.pick("S"); rec.run(1400); page.price(30, 29);                 // 白 S 過 1.4 秒才換價
  const snap = rec.run(1000);
  assert.deepEqual(snap.rows.map((r) => r.base), [20, null, 30, 20]);
  page.pick("黑色"); page.pick("M");
  assert.equal(rec.run(1800).current.state, "reading");              // 之後改等久一點
});

await check("R07e 上一款還沒讀完就換款：這一款用較久的等待", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  page.pick("M"); rec.run(400);
  page.pick("白色"); page.price(21, 20);  // 可能是黑 M 晚到的價格
  assert.equal(rec.run(600).current.state, "reading");
  page.price(31, 30);
  assert.equal(rec.run(1000).current.base, 31);
});

await check("M1 手填：看得懂的寫法都收、看不懂的不收、清空＝取消；優先於讀到的價格", () => {
  const page = makePage();
  const { recorder, run, out } = recorderFor(page);
  for (const [text, base] of [["12.5", 12.5], ["¥12", 12], ["１２．５０", 12.5], [" 1,299 ", 1299]]) {
    assert.equal(recorder.setTyped(1, text), true, text);
    assert.equal(recorder.snapshot().rows[1].base, base);
  }
  for (const text of ["abc", "0", "-5", "12-15", "1,2", "12.345", "1.2.3"]) {
    assert.equal(recorder.setTyped(1, text), false, text);
    assert.equal(recorder.snapshot().rows[1].status, "missing");
  }
  recorder.setTyped(1, "50");
  assert.equal(recorder.setTyped(1, ""), true);
  assert.equal(recorder.snapshot().recorded, 0);
  recorder.setTyped(1, "50");
  page.pick("黑色"); page.pick("M"); page.price(21, 20); run(1000);
  assert.equal(recorder.snapshot().current.state, "typed");
  const row = out().variants_flat[1];
  assert.deepEqual([row.cny_price, row.price_source, row.promo_price_cny], [50, "recorder.user_typed", null]);
});

await check("M2 有的讀、有的填 → 全部有價就不要求確認，網站照手填的當各款成本", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  ["21", "30", "31"].forEach((text, i) => rec.recorder.setTyped(i + 1, text));
  const out = rec.out();
  assert.equal(out.capture_meta.interact.requires_confirmation, false);
  assert.equal(out.price_cny, 20);
  const mapped = mapCaptureToDraftFields(out, OWNER);
  assert.deepEqual(mapped.variantRows.map((row) => row.cny_price), [20, 21, 30, 31]);
  assert.equal(mapped.rawCapture.server.price_requires_confirmation, false);
});

await check("M3 單款商品：沒有款式或只有一款，手填的就是商品價格；不從畫面記", () => {
  for (const count of [0, 1]) {
    const page = makePage();
    page.payload.variants_flat = page.payload.variants_flat.slice(0, count);
    delete page.payload.price_cny;
    const { recorder, run, out } = recorderFor(page);
    page.pick("黑色"); page.pick("S"); page.price(20, 19);
    const before = run(1000);
    assert.deepEqual([before.total, before.recorded, before.current.state], [1, 0, "single"]);
    recorder.setTyped(0, "18.8");
    assert.equal(recorder.snapshot().current.state, "typed");
    const mapped = mapCaptureToDraftFields(out(), OWNER);
    assert.equal(mapped.usedPricePlaceholder, false);
    assert.equal(mapped.draftRow.cny_price, 18.8);
    assert.equal(mapped.rawCapture.server.price_requires_confirmation, false);
  }
});

await check("R08 「起」、價格區間、只有優惠價、讀不到：都不收", () => {
  const page = makePage();
  const rec = recorderFor(page);
  page.pick("黑色"); page.pick("S");
  page.price("优惠前 ¥20起", 19);
  assert.equal(rec.run(3000).current.state, "reading");
  page.price("优惠前 ¥10-30", 9);
  assert.equal(rec.run(3000).current.state, "reading");
  assert.equal(rec.recorder.snapshot().recorded, 0);
  page.price(null, 19);
  assert.equal(rec.run(3000).current.state, "promo_only");
  page.pick("M"); page.price(null, null);
  assert.equal(rec.run(3000).current.state, "no_price");
  assert.equal(rec.recorder.snapshot().recorded, 0);
  const statuses = rec.out().capture_meta.interact.rows.map((r) => r.status);
  assert.deepEqual(statuses, ["promo_only", "no_price", "not_run", "not_run"]);
});

await check("R08b 沒有原價的商品：只有一個沒標籤的價格 → 當原價記；有優惠標籤仍不收", () => {
  const page = makePage();
  const rec = recorderFor(page);
  const box = page.document.querySelector(".highlightPrice--x");
  const show = (html, sub = "") => {
    page.document.querySelector(".subPrice--x").textContent = sub;
    box.innerHTML = html;
  };
  const num = (n) => '<span class="symbol--x">￥</span><span class="text--x">' + n + "</span>";
  page.pick("黑色"); page.pick("S"); show(num(128));
  let now = rec.run(1000).current;
  assert.deepEqual([now.state, now.base, now.promo], ["recorded", 128, null]);
  page.pick("M"); show(num("99.5") + "<span>约 TWD 638</span>");
  now = rec.run(1000).current;
  assert.deepEqual([now.state, now.base, now.promo], ["recorded", 99.5, null]);
  // 同價的下一款：等滿 2 秒才收
  page.pick("白色");
  assert.equal(rec.run(1000).current.state, "reading");
  now = rec.run(1400).current;
  assert.deepEqual([now.state, now.base, now.same_as_previous], ["recorded", 99.5, true]);
  // 認得與不認得的標籤、「起」、區間都不當原價
  page.pick("S");
  for (const html of ['<span class="title--x">平台加补后</span>' + num(50),
    '<span class="title--x">神秘价</span>' + num(50), num("50起"), num("50-60")]) {
    show(html);
    assert.notEqual(rec.run(3000).current.state, "recorded", html);
  }
  // 優惠前比較晚才出現：改記優惠前
  show(num(60)); rec.run(1000);
  show('<span class="title--x">券后</span>' + num(60), "优惠前 ¥70");
  now = rec.run(1000).current;
  assert.deepEqual([now.state, now.base, now.promo], ["recorded", 70, 60]);
  const out = rec.out();
  assert.deepEqual(out.variants_flat.map((v) => v.cny_price), [128, 99.5, 70, 99.5]);
  assert.equal(out.price_cny, 70);
  assert.equal(out.capture_meta.interact.status, "complete");
});

await check("R09 重點同款以最新為準；重點後讀不到保留舊值", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  take(page, rec, "黑色", "M", 21);
  assert.equal(take(page, rec, "黑色", "S", 25).current.base, 25);
  take(page, rec, "黑色", "M", 21);
  page.pick("S"); page.price(null, null);
  const snap = rec.run(3000);
  assert.equal(snap.rows[0].base, 25);
  assert.equal(snap.current.state, "recorded");
});

await check("R10 對不到款式（vid 不符時不退回文字）", () => {
  const page = makePage();
  for (const node of page.document.querySelectorAll("[data-vid]")) {
    node.setAttribute("data-vid", "x" + node.getAttribute("data-vid"));
  }
  const rec = recorderFor(page);
  const snap = take(page, rec, "黑色", "S", 20);
  assert.equal(snap.current.state, "unmatched");
  assert.equal(snap.recorded, 0);
});

await check("R11 售完與已有結構化價格的款式不覆寫", () => {
  const page = makePage();
  page.payload.variants_flat[0].source_stock_status = "sold_out";
  Object.assign(page.payload.variants_flat[1], { cny_price: 7, price_source: "ice.skuCore.sku2info" });
  const rec = recorderFor(page);
  assert.equal(take(page, rec, "黑色", "S", 20).current.state, "sold_out");
  assert.equal(take(page, rec, "黑色", "M", 21).current.state, "has_price");
  const snap = rec.recorder.snapshot();
  assert.deepEqual([snap.total, snap.done, snap.recorded], [3, 1, 0]);
  const out = rec.out();
  assert.equal(out.variants_flat[0].cny_price, null);
  assert.equal(out.variants_flat[1].cny_price, 7);
  assert.equal(out.variants_flat[1].price_source, "ice.skuCore.sku2info");
});

await check("R12 applyTo 全部記到：欄位、interact、商品最低價、警告移除、原物件不變", () => {
  const page = makePage();
  page.payload.capture_meta.promo_price_cny = 25;
  const before = JSON.stringify(page.payload);
  const rec = recorderFor(page);
  for (const [color, size, base] of ALL) take(page, rec, color, size, base + 0, color === "黑色" ? base - 1 : base);
  const out = rec.out();
  assert.equal(JSON.stringify(page.payload), before);
  const row = out.variants_flat[0];
  assert.deepEqual(
    [row.price_source, row.promo_price_source, row.price_confidence, row.promo_price_cny],
    ["recorder.user_selected", "recorder.user_selected.promo", "interact_verified", 19]);
  assert.deepEqual(row.price_candidates.at(-1), { source: "recorder.user_selected", kind: "base", value: 20 });
  assert.equal(out.variants_flat[2].promo_price_cny, null);
  assert.equal(out.variants_flat[2].promo_price_source, null);
  const it = out.capture_meta.interact;
  assert.deepEqual([it.version, it.status, it.targets, it.ok, it.sold_out, it.readable, it.requires_confirmation],
    [3, "complete", 4, 4, 0, 4, false]);
  assert.deepEqual(it.reasons, []);
  assert.equal(out.price_cny, 20);
  assert.equal(out.capture_meta.price_source, "recorder.min_sku_price");
  assert.equal(out.capture_meta.price_confidence, "structured_min");
  assert.equal(out.capture_meta.promo_price_cny, undefined);
  assert.deepEqual(out.capture_meta.warnings_from_client, []);
});

await check("R13 applyTo 部分：未確認的 dom 價清掉、最低價規則、衝突信心保留", () => {
  const page = makePage();
  Object.assign(page.payload.variants_flat[2],
    { cny_price: 3, price_source: "dom.selected_sku", price_confidence: "display_only" });
  page.payload.capture_meta.price_confidence = "conflict";
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  let out = rec.out();
  assert.equal(out.variants_flat[2].cny_price, null);
  assert.ok(!("price_source" in out.variants_flat[2]));
  assert.ok(!("price_confidence" in out.variants_flat[2]));
  assert.equal(out.price_cny, 10, "記到的比商品價貴 → 商品價不動");
  assert.equal(out.capture_meta.interact.status, "partial");
  assert.deepEqual(out.capture_meta.interact.reasons, ["incomplete"]);
  assert.equal(out.capture_meta.interact.requires_confirmation, true);
  assert.deepEqual(out.capture_meta.warnings_from_client, [MISSING]);
  take(page, rec, "黑色", "M", 8);
  out = rec.out();
  assert.equal(out.price_cny, 8);
  assert.equal(out.capture_meta.price_confidence, "conflict");
});

await check("R14 真實淘寶樣本（翻成繁體）仍靠 vid 對到", () => {
  const page = realPage("taobao1", "https://item.taobao.com/item.htm?id=1076251328835", "item.taobao.com");
  const rec = recorderFor(page);
  const targets = page.payload.variants_flat.filter((v) => v.source_stock_status !== "sold_out");
  assert.ok(targets.length >= 2);
  targets.forEach((v, i) => {
    page.pickSku(v.sku); page.price(50 + i);
    const snap = rec.run(1000);
    assert.equal(snap.current.state, "recorded", v.option1_value + " " + JSON.stringify(snap.current));
    assert.equal(snap.current.base, 50 + i);
    assert.equal(page.payload.variants_flat[snap.current.rowIndex].sku, v.sku);
  });
  const out = rec.out();
  assert.equal(out.capture_meta.interact.status, "complete");
  assert.equal(out.price_cny, 50);
});

await check("R15 真實天貓樣本：12 款可記、3 款售完", () => {
  const page = realPage("tmall1", "https://detail.tmall.com/item.htm?id=915722142018", "detail.tmall.com");
  const rec = recorderFor(page);
  let price = 10;
  for (const v of page.payload.variants_flat) {
    if (v.source_stock_status === "sold_out") continue;
    page.pickSku(v.sku); page.price(price++);
    assert.equal(rec.run(1000).current.state, "recorded", v.option1_value);
  }
  const it = rec.out().capture_meta.interact;
  assert.deepEqual([it.status, it.ok, it.sold_out, it.targets], ["complete", 12, 3, 15]);
});

console.log("\n[S] 伺服器契約（唯讀）");

await check("S1 全部記到 → 不要求確認、各款成本正確", () => {
  const page = makePage();
  page.payload.capture_meta.price_debug = { price_paths: [
    { path: "res.skuCore.skuItem.hideOtherPrice", value: true }] };
  const rec = recorderFor(page);
  for (const [color, size, base] of ALL) take(page, rec, color, size, base);
  const mapped = mapCaptureToDraftFields(rec.out(), OWNER);
  assert.equal(mapped.rawCapture.server.price_requires_confirmation, false,
    JSON.stringify(mapped.rawCapture.server.warnings));
  assert.deepEqual(mapped.variantRows.map((r) => r.cny_price), [20, 21, 30, 31]);
});

await check("S2 部分記到 → 要求確認", () => {
  const page = makePage();
  const rec = recorderFor(page);
  take(page, rec, "黑色", "S", 20);
  const mapped = mapCaptureToDraftFields(rec.out(), OWNER);
  assert.equal(mapped.rawCapture.server.price_requires_confirmation, true);
  assert.equal(mapped.variantRows[0].cny_price, 20);
});

await check("S3 planCaptureRefresh：空白成本補上、已手填的不動", () => {
  const page = makePage();
  const rec = recorderFor(page);
  for (const [color, size, base] of ALL) take(page, rec, color, size, base);
  const variants = page.payload.variants_flat.map((v, i) => ({
    id: "v" + i, source_sku_id: v.sku, option1_name: v.option1_name, option1_value: v.option1_value,
    option2_name: v.option2_name, option2_value: v.option2_value, option3_name: null, option3_value: null,
    cny_price: i === 0 ? 99 : null, twd_price: null, compare_at_price: null,
    cost_is_inherited: i === 0 ? false : true, sell_price_locked: false, compare_at_locked: false,
    price_locked: false, source_options: null
  }));
  const plan = planCaptureRefresh({
    draft: { id: "d", shopify_product_id: null, cny_price: 10, warnings: [], raw_capture: { server: {} } },
    variants, flats: rec.out().variants_flat, now: OWNER.receivedAt
  });
  assert.equal(plan.prices, 3);
  assert.ok(!plan.variantUpdates.some((u) => u.id === "v0" && "cny_price" in u.patch));
  assert.equal(plan.variantUpdates.find((u) => u.id === "v3").patch.cny_price, 31);
});

// ───────────────────────── content script ─────────────────────────
console.log("\n[C] content/capture.js");

function contentHarness(page) {
  const clock = { t: 0 };
  const sent = [], toasts = [], intervals = new Map(), buttons = [];
  const document = page.document;
  const create = document.createElement.bind(document);
  document.createElement = (tag) => {
    const el = create(tag);
    el.attachShadow = () => { const box = create("div"); el.appendChild(box); return box; };
    if (tag === "button") {
      el.addEventListener = (_type, handler) => { buttons.push({ el, handler }); };
    }
    return el;
  };
  let nextId = 0, reply = null, pageCalls = 0;
  const runtime = {
    lastError: null,
    onMessage: { addListener() {} },
    sendMessage(msg, cb) {
      if (msg.type === "NESTORY_SUBMIT_RECORDED") {
        sent.push(msg.payload);
        reply = cb;
      } else if (cb) cb();
    }
  };
  const location = { href: page.payload.source_url, hostname: page.host };
  const ctx = {
    document, location, chrome: { runtime }, URL,
    Date: { now: () => clock.t },
    setTimeout() { return 1; }, clearTimeout() {},
    setInterval(fn) { intervals.set(++nextId, fn); return nextId; },
    clearInterval(id) { intervals.delete(id); },
    scrollTo() { pageCalls++; },
    __nestoryCaptureToastInstalled: true,
    __nestoryShowCaptureToast: (m) => toasts.push(m),
    NestoryCap: Object.assign({}, Cap, { buildCapturePayload: () => page.later || page.payload })
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  const inject = () => vm.runInContext(read("extension/content/capture.js"), ctx);
  const button = (text) => buttons.filter((b) => b.el.textContent === text).at(-1);
  const click = (text) => { const b = button(text); assert.ok(b, "no button " + text); b.handler({ isTrusted: true }); };
  const run = (ms) => {
    for (let t = 0; t < ms; t += 200) {
      clock.t += 200;
      for (const fn of Array.from(intervals.values())) fn();
    }
  };
  const panel = () => document.getElementById("__nestory_price_recorder");
  const text = (cls) => panel().querySelector("." + cls).textContent;
  async function start() {
    const result = inject();
    await Promise.resolve();
    click("邊點邊記各款價格（4 款沒有價格）");
    return result;
  }
  return { ctx, inject, start, click, button, run, panel, text, sent, toasts, intervals, location,
    runtime, respond: (r) => reply(r), pageCalls: () => pageCalls };
}

await check("C1 選擇面板多一顆、立即回 started、再按圖示回 active、不重開", async () => {
  const page = makePage();
  const h = contentHarness(page);
  assert.deepEqual({ ...(await h.start()) }, { __nestory_recording: "started" });
  assert.ok(h.panel());
  assert.equal(h.intervals.size, 1);
  assert.equal(h.text("status"), "請點款式，看到「已記」再點下一款；也可以直接填");
  assert.equal(h.button("完成並送出").el.disabled, true);
  assert.deepEqual({ ...(await h.inject()) }, { __nestory_recording: "active" });
  assert.equal(h.text("status"), "正在記錄中");
  assert.equal(h.intervals.size, 1);
});

await check("C2 記價→送出失敗保留價格→再送一次成功；詳情圖只換較多的；過程不點不捲", async () => {
  const page = makePage();
  const h = contentHarness(page);
  let touched = 0;
  const proto = Object.getPrototypeOf(page.document.querySelector("[data-vid]"));
  const names = ["click", "dispatchEvent", "scrollTo", "scrollIntoView", "focus"];
  const originals = names.map((n) => [n, Object.getOwnPropertyDescriptor(proto, n)]);
  for (const n of names) Object.defineProperty(proto, n, { value() { touched++; }, configurable: true, writable: true });
  try {
    await h.start();
    page.pick("黑色"); page.pick("S"); page.price(20, 15); h.run(1000);
    assert.equal(h.text("status"), "已記：黑色 / S ¥20（優惠後 ¥15，不當成本）");
    assert.equal(h.text("count"), "1／4 款");
    assert.equal(h.text("remaining"), "還有 3 款未記，送出後會留空");
    page.later = { ...page.payload, title: "不該用", detail_image_urls: ["a", "b"], source_reviews: { tags: ["好"] } };
    h.click("完成並送出");
    assert.equal(h.button("送出中…").el.disabled, true);
    assert.equal(h.button("取消").el.disabled, true);
    h.respond({ ok: false, line: "失敗：連不上 API" });
    assert.equal(h.text("error"), "送出失敗：連不上 API");
    h.run(400);
    assert.equal(h.text("count"), "1／4 款");
    h.click("再送一次");
    const payload = h.sent[1];
    assert.equal(payload.title, "測試商品");
    assert.deepEqual(Array.from(payload.detail_image_urls), ["a", "b"]);
    assert.equal(payload.source_reviews.tags[0], "好");
    assert.equal(payload.variants_flat[0].cny_price, 20);
    assert.ok(payload.capture_meta.warnings_from_client.some((w) => w.startsWith("detail_image_urls: 詳情圖偏少")));
    h.respond({ ok: true, line: "已建草稿" });
    assert.equal(h.panel(), null);
    assert.equal(h.intervals.size, 0);
  } finally {
    for (const [n, d] of originals) {
      if (d) Object.defineProperty(proto, n, d);
      else delete proto[n];
    }
  }
  assert.equal(touched, 0);
  assert.equal(h.pageCalls(), 0);
});

await check("C3 外掛更新過（lastError／丟例外）→ 提示重新整理；取消清掉計時器", async () => {
  const page = makePage();
  const h = contentHarness(page);
  await h.start();
  page.pick("黑色"); page.pick("S"); page.price(20, 19); h.run(1000);
  h.click("完成並送出");
  h.runtime.lastError = { message: "Extension context invalidated." };
  h.respond(undefined);
  assert.equal(h.text("error"), "送出失敗：外掛剛更新過，請重新整理頁面再記一次");
  h.runtime.lastError = null;
  h.runtime.sendMessage = () => { throw new Error("Extension context invalidated."); };
  h.click("再送一次");
  assert.equal(h.text("error"), "送出失敗：外掛剛更新過，請重新整理頁面再記一次");
  h.click("取消");
  assert.equal(h.panel(), null);
  assert.equal(h.intervals.size, 0);
  assert.ok(h.toasts.includes("已取消記錄"));
});

await check("C5 每個未記的款式有欄位：填了就算、填錯擋下、記到的變文字、送出帶手填價", async () => {
  const page = makePage();
  const h = contentHarness(page);
  await h.start();
  const inputs = Array.from(h.panel().querySelectorAll("input"));
  const type = (i, value) => {
    inputs[i].value = value;
    inputs[i].dispatchEvent(new (page.document.defaultView.Event)("input"));
  };
  assert.deepEqual(inputs.map((el) => el.getAttribute("aria-label"))[1], "黑色 / M 的人民幣價格");
  type(1, "abc");
  assert.equal(inputs[1].getAttribute("aria-invalid"), "true");
  assert.equal(h.text("count"), "0／4 款");
  type(2, "30.5");
  assert.equal(h.text("count"), "1／4 款");
  let focused = 0;
  inputs[1].focus = () => { focused++; };
  h.click("完成並送出");
  assert.equal(h.sent.length, 0);
  assert.equal(focused, 1);
  assert.equal(h.text("error"), "「黑色 / M」填的價格看不懂，請只填數字");
  type(1, "21");
  page.pick("黑色"); page.pick("S"); page.price(20, 19); h.run(1000);
  const row = inputs[0].closest(".row");
  assert.equal(row.querySelector(".fill").hidden, true);
  assert.equal(row.querySelector(".price").textContent, "¥20");
  h.click("完成並送出");
  assert.deepEqual(Array.from(h.sent[0].variants_flat, (v) => v.cny_price), [20, 21, 30.5, null]);
  assert.ok(inputs.every((el) => el.disabled));
});

await check("C7 勾「先捲動」再記價：先捲、回頂端、才開面板；送出帶捲動後的詳情圖和實拍圖", async () => {
  const page = makePage();
  const h = contentHarness(page);
  const calls = [];
  Object.assign(h.ctx, { innerHeight: 800, scrollY: 0, scrollTo(arg) {
    calls.push(arg.top);
    h.ctx.scrollY = arg.top;
    if (arg.top) page.later = { ...page.payload, detail_image_urls: ["a", "b", "c"], review_photos: { product_id: "9001", urls: ["p"] } };
  } });
  Object.defineProperty(page.document, "scrollingElement", { value: { scrollHeight: 2400 }, configurable: true });
  h.ctx.setTimeout = (fn, ms) => (ms === 25000 ? 0 : setTimeout(fn, 0));
  const result = h.inject();
  await Promise.resolve();
  page.document.getElementById("__nestory_capture_choice").querySelector("input").checked = true;
  h.click("邊點邊記各款價格（4 款沒有價格）");
  assert.equal(h.panel(), null);
  assert.deepEqual({ ...(await result) }, { __nestory_recording: "started" });
  assert.deepEqual(calls, [800, 1600, 0]);
  assert.equal(h.sent.length, 0);
  page.pick("黑色"); page.pick("S"); page.price(20, 19); h.run(1000);
  h.click("完成並送出");
  assert.deepEqual(Array.from(h.sent[0].detail_image_urls), ["a", "b", "c"]);
  assert.deepEqual(Array.from(h.sent[0].review_photos.urls), ["p"]);
  assert.equal(h.sent[0].variants_flat[0].cny_price, 20);
});

await check("C6 單款沒價格：選單是「填價格」，面板一列「整件商品」", async () => {
  const page = makePage();
  page.payload.variants_flat = [];
  delete page.payload.price_cny;
  const h = contentHarness(page);
  h.inject();
  await Promise.resolve();
  h.click("填價格（這件沒有價格）");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.text("label"), "整件商品");
  assert.equal(h.text("status"), "這件讀不到價格，請直接填");
  h.run(400);
  const input = h.panel().querySelector("input");
  input.value = "18";
  input.dispatchEvent(new (page.document.defaultView.Event)("input"));
  h.click("完成並送出");
  assert.equal(h.sent[0].price_cny, 18);
});

await check("C4 換到別的商品 → 停止、只剩關閉；只有 skuId 變不停", async () => {
  const page = makePage();
  const h = contentHarness(page);
  await h.start();
  h.location.href += "&skuId=123";
  h.run(400);
  assert.equal(h.intervals.size, 1);
  h.location.href = "https://item.taobao.com/item.htm?id=1234";
  h.run(400);
  assert.equal(h.intervals.size, 0);
  assert.equal(h.text("status"), "已換到別的商品，這次記錄停止");
  assert.equal(h.button("關閉").el.hidden, false);
  assert.equal(h.button("完成並送出").el.hidden, true);
  assert.equal(h.button("取消").el.hidden, true);
  h.click("關閉");
  assert.equal(h.panel(), null);
});

// ───────────────────────── background ─────────────────────────
console.log("\n[B] background.js");

function backgroundHarness({ response, injected } = {}) {
  const state = { last: [], posts: [], injections: 0, toasts: [] };
  let onMessage, onClicked;
  const chrome = {
    runtime: { id: "me", onMessage: { addListener(fn) { onMessage = fn; } }, onInstalled: { addListener() {} } },
    action: {
      onClicked: { addListener(fn) { onClicked = fn; } },
      async setPopup() {}, async setBadgeText() {}, async setBadgeBackgroundColor() {}
    },
    storage: { local: {
      get(_keys, cb) {
        const data = { apiBaseUrl: "http://localhost:3000", captureToken: "test-token" };
        if (cb) cb(data);
        return Promise.resolve(data);
      },
      async set(value) { state.last.push(value.lastResult); }
    } },
    permissions: { async contains() { return true; } },
    tabs: {
      async query() { return [{ id: 7, url: "https://item.taobao.com/item.htm?id=1" }]; },
      async sendMessage(_id, msg) { state.toasts.push(msg.message); }
    },
    scripting: { async executeScript(arg) {
      state.injections++;
      state.files = arg.files;
      return [{ result: injected }];
    } }
  };
  const ctx = {
    chrome, URL, setTimeout,
    async fetch(url, init) {
      state.posts.push({ url, body: JSON.parse(init.body) });
      if (response instanceof Error) throw response;
      return { status: 200, async json() { return response; } };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(read("extension/background.js"), ctx);
  const send = (msg, sender = { id: "me", tab: { id: 7 } }) => new Promise((resolve) => {
    onMessage(msg, sender, resolve);
  });
  return { state, send, click: () => vm.runInContext("captureActiveTab()", ctx), hasClick: () => !!onClicked };
}
const SUBMIT = { type: "NESTORY_SUBMIT_RECORDED", payload: { title: "T", variants_flat: [{ cny_price: 1 }] } };
const NOTE = "（這次記的價格沒有寫入：這件的成本已填過、已確認，或已上架）";

await check("B1 started／active 不是錯誤、不寫 lastResult、可再擷取", async () => {
  const h = backgroundHarness({ injected: { __nestory_recording: "started" } });
  await h.click();
  await h.click();
  assert.equal(h.state.injections, 2);
  assert.equal(h.state.last.length, 0);
  assert.equal(h.state.posts.length, 0);
  const files = Array.from(h.state.files);
  assert.ok(files.indexOf("lib/recordPrices.js") > files.indexOf("lib/adapters/taobao.js"));
  assert.ok(files.indexOf("lib/recordPrices.js") < files.indexOf("lib/buildPayload.js"));
});

await check("B2 送出成功／失敗／連不上都有回覆", async () => {
  const ok = backgroundHarness({ response: { ok: true, status: "created", filled: {} } });
  const a = await ok.send(SUBMIT);
  assert.equal(a.ok, true);
  assert.ok(a.line.startsWith("已建草稿：T"));
  assert.equal(ok.state.posts[0].url, "http://localhost:3000/api/import/product-page");
  const bad = backgroundHarness({ response: { ok: false, message: "token 錯誤" } });
  assert.deepEqual({ ...(await bad.send(SUBMIT)) }, { ok: false, line: "失敗：token 錯誤" });
  const down = backgroundHarness({ response: new Error("offline") });
  const c = await down.send(SUBMIT);
  assert.equal(c.ok, false);
  assert.ok(c.line.includes("連不上 API"));
});

await check("B3 外來 sender 拒絕、不送出", async () => {
  const h = backgroundHarness({ response: { ok: true, status: "created" } });
  assert.equal((await h.send(SUBMIT, { id: "other", tab: { id: 7 } })).ok, false);
  assert.equal((await h.send(SUBMIT, { id: "me" })).ok, false);
  assert.equal(h.state.posts.length, 0);
});

await check("B4 沒寫入時加附註；有寫入或一般擷取不加", async () => {
  for (const response of [
    { ok: true, status: "exists" },
    { ok: true, status: "refreshed", message: "已更新", refreshed: { prices: 0, stock: 2 } }
  ]) {
    const h = backgroundHarness({ response });
    const reply = await h.send(SUBMIT);
    assert.ok(reply.line.endsWith(NOTE), reply.line);
    assert.ok(h.state.toasts.at(-1).endsWith(NOTE));
  }
  const wrote = backgroundHarness({ response: { ok: true, status: "refreshed", refreshed: { prices: 3 } } });
  assert.ok(!(await wrote.send(SUBMIT)).line.includes("沒有寫入"));
  const normal = backgroundHarness({ response: { ok: true, status: "exists" }, injected: { title: "T" } });
  await normal.click();
  assert.ok(!normal.state.last.at(-1).line.includes("沒有寫入"));
});

console.log("\n[G] 版本與註冊");

await check("G1 版本 0.2.10、CAPTURE_BUILD、權限只多下載、記價程式不點不捲不發請求", () => {
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.equal(manifest.version, "0.2.10");
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting", "storage", "downloads"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(Cap.CAPTURE_BUILD, "capture-20261224-scroll-addon");
  assert.doesNotMatch(read("extension/lib/recordPrices.js"),
    /\.click\(|dispatchEvent|scrollTo|scrollIntoView|\bfetch\s*\(|XMLHttpRequest|sendBeacon|document\.cookie|setTimeout|setInterval|chrome\./);
});

await check("G2 已註冊：package.json verify:capture-record、verify-all 有跑", () => {
  assert.equal(JSON.parse(read("package.json")).scripts["verify:capture-record"],
    "node scripts/verify-capture-record.mjs");
  assert.ok(read("scripts/verify-all.mjs").includes("scripts/verify-capture-record.mjs"));
});

console.log(`\nverify-capture-record: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
