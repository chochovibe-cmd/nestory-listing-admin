/**
 * CAP-2 verify: extension DOM parse (linkedom) + contract shape vs captureTypes.
 * Run: node scripts/verify-cap2.mjs  |  pnpm run verify:cap2
 * No network. Does not load Next src/ at runtime (static string checks only).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const require = createRequire(import.meta.url);
// CJS require avoids broken dual-package nested deps under raw npm extract
const { parseHTML } = require("linkedom");
const failures = [];

function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  ✗ ${name}: ${err.message}`);
  }
}

const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Load extension libs into globalThis.NestoryCap (same order as background inject)
globalThis.NestoryCap = globalThis.NestoryCap || {};
const libFiles = [
  "extension/lib/selectors.js",
  "extension/lib/domUtil.js",
  "extension/lib/parsePrice.js",
  "extension/lib/flattenSku.js",
  "extension/lib/adapters/generic.js",
  "extension/lib/adapters/shopee.js",
  "extension/lib/adapters/taobao.js",
  "extension/lib/buildPayload.js"
];
for (const rel of libFiles) {
  require(path.join(root, rel));
}

const Cap = globalThis.NestoryCap;

function loadDoc(relHtml, href) {
  const html = read(relHtml);
  const { document } = parseHTML(html);
  // linkedom document has no default URL; we pass href into buildCapturePayload
  return { document, href };
}

const livePriceDebugFixture = JSON.parse(
  read("scripts/fixtures/capture-price-debug-20261011.json")
);

function captureFromLivePriceFixture(testCase) {
  const originalDom =
    testCase.dom_original_cny != null
      ? `<div class="originPrice--fixture">优惠前 ¥${testCase.dom_original_cny}</div>`
      : "";
  const ice = {
    loaderData: {
      home: {
        data: {
          res: testCase.ice_res
        }
      }
    }
  };
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--fixture">' +
    testCase.name +
    "</h1>" +
    originalDom +
    "<script>window.__ICE_APP_CONTEXT__=" +
    JSON.stringify(ice) +
    ";</script></body></html>";
  const { document } = parseHTML(html);
  return Cap.buildCapturePayload(document, {
    href: testCase.source_url,
    host: testCase.host
  });
}

console.log("verify-cap2:");

check("files: extension scaffold present", () => {
  const need = [
    "extension/manifest.json",
    "extension/background.js",
    "extension/README.md",
    "extension/lib/selectors.js",
    "extension/lib/domUtil.js",
    "extension/lib/parsePrice.js",
    "extension/lib/flattenSku.js",
    "extension/lib/buildPayload.js",
    "extension/lib/adapters/taobao.js",
    "extension/lib/adapters/shopee.js",
    "extension/lib/adapters/generic.js",
    "extension/content/capture.js",
    "extension/popup/popup.html",
    "extension/popup/popup.js",
    "extension/popup/popup.css",
    "extension/icons/icon16.png",
    "extension/icons/icon32.png",
    "extension/icons/icon48.png",
    "extension/icons/icon128.png",
    "scripts/fixtures/taobao-item-sample.html",
    "scripts/fixtures/taobao-item-missing-price.html",
    "scripts/fixtures/taobao-item-promo.html",
    "scripts/fixtures/taobao-item-promo-only.html",
    "scripts/fixtures/tmall-ssr2025-sku.html",
    "scripts/fixtures/tmall-ssr2025-ice-sku.html",
    "scripts/fixtures/capture-price-debug-20261011.json"
  ];
  for (const f of need) assert.ok(exists(f), `missing ${f}`);
});

check("manifest: MV3 + min permissions + optional hosts", () => {
  const m = JSON.parse(read("extension/manifest.json"));
  assert.equal(m.manifest_version, 3);
  assert.ok(m.permissions.includes("activeTab"));
  assert.ok(m.permissions.includes("scripting"));
  assert.ok(m.permissions.includes("storage"));
  assert.ok(Array.isArray(m.host_permissions) && m.host_permissions.length > 0);
  assert.ok(
    m.host_permissions.some((p) => /taobao/i.test(p)),
    "taobao host_permissions"
  );
  assert.ok(
    m.host_permissions.some((p) => /shopee/i.test(p)),
    "shopee host_permissions"
  );
  assert.ok(
    m.host_permissions.some((p) => /localhost/i.test(p)),
    "localhost host_permissions"
  );
  assert.ok(
    Array.isArray(m.optional_host_permissions) &&
      m.optional_host_permissions.some((p) => p.includes("https://")),
    "optional_host_permissions for generic sites / API"
  );
  assert.ok(m.background?.service_worker === "background.js");
  assert.ok(m.options_ui?.page);
});

check("background: Bearer + contains only; no permissions.request", () => {
  const bg = read("extension/background.js");
  assert.match(bg, /permissions\.contains/);
  assert.doesNotMatch(
    bg,
    /permissions\.request\s*\(/,
    "background must not call permissions.request (user-gesture rule)"
  );
  assert.match(bg, /Authorization.*Bearer|Bearer.*captureToken/);
  assert.match(bg, /\/api\/import\/product-page/);
  assert.match(bg, /x-vercel-protection-bypass/);
  assert.match(bg, /action\.onClicked/);
  const man = read("extension/manifest.json");
  assert.ok(!/"content_scripts"\s*:/.test(man), "must not register permanent content_scripts");
});

check("popup: permissions.request in save click path (user gesture)", () => {
  const popup = read("extension/popup/popup.js");
  assert.match(popup, /permissions\.request/);
  assert.match(popup, /permissions\.contains/);
  assert.match(popup, /storage\.local\.set/);
  assert.match(popup, /saveBtn|儲存/);
  assert.match(popup, /vercelProtectionBypass/);
  assert.match(read("extension/popup/popup.html"), /Vercel Preview Bypass/);
  assert.doesNotMatch(
    popup,
    /SAVE_SETTINGS/,
    "save must not delegate permission request via SAVE_SETTINGS message"
  );
});

check("selectors: single catalog has taobao/tmall/shopee/generic", () => {
  assert.ok(Cap.SELECTORS.taobao?.title);
  assert.ok(Cap.SELECTORS.tmall);
  assert.ok(Cap.SELECTORS.shopee);
  assert.ok(Cap.SELECTORS.generic?.ogTitle);
  const merged = Cap.mergeSelectors(Cap.SELECTORS.tmall, Cap.SELECTORS.taobao);
  assert.ok(merged.price);
  assert.ok(merged.skuRoot);
  assert.ok(
    Cap.SELECTORS.taobao.skuRoot.includes("#SkuPanel_tbpcDetail_ssr2025"),
    "taobao skuRoot must include ssr2025 SkuPanel"
  );
  assert.ok(
    Cap.SELECTORS.tmall.skuRoot.includes("#SkuPanel_tbpcDetail_ssr2025"),
    "tmall skuRoot override must include ssr2025 SkuPanel (diff replaces taobao)"
  );
  assert.equal(merged.skuRoot[0], "#SkuPanel_tbpcDetail_ssr2025");
  assert.ok(Cap.SELECTORS.taobao.skuAxis.includes("[class*='skuItem--']"));
  assert.ok(Cap.SELECTORS.taobao.skuValue.includes("[class*='valueItem--']"));
  assert.ok(Cap.SELECTORS.taobao.paramsTable.includes("[class*='ParamsInfoItem--']"));
  assert.ok(
    Cap.SELECTORS.tmall.detailImages.includes("[class*='content--'] img"),
    "tmall detail image rules must include modern content container"
  );
  assert.ok(
    Cap.SELECTORS.taobao.detailImages.includes("#imageTextInfo-content img"),
    "taobao detail rules must include modern imageTextInfo container"
  );
  assert.ok(
    Cap.SELECTORS.tmall.detailImages.includes(".desc-root img"),
    "tmall detail rules must include desc-root"
  );
  assert.equal(Cap.CAPTURE_BUILD, "capture-20261223-review-photos");
});

check("parsePrice: honest nulls", () => {
  assert.equal(Cap.parsePrice("¥29.90"), 29.9);
  assert.equal(Cap.parsePrice("29.9-39.9"), 29.9);
  assert.equal(Cap.parsePrice(""), null);
  assert.equal(Cap.parsePrice("abc"), null);
  assert.equal(Cap.parsePrice(0), null);
});

check("flattenSku: 2-dim → variants_flat + sku_dimensions", () => {
  const table = {
    axes: ["顏色", "尺寸"],
    rows: [
      { 顏色: "粉", 尺寸: "S", price: 29.9 },
      { 顏色: "粉", 尺寸: "M", price: 32.9 },
      { 顏色: "藍", 尺寸: "S", price: 29.9 }
    ]
  };
  const { variants_flat, sku_dimensions } = Cap.flattenSkuTable(table);
  assert.equal(sku_dimensions, 2);
  assert.equal(variants_flat.length, 3);
  assert.equal(variants_flat[0].option1_name, "顏色");
  assert.equal(variants_flat[0].option1_value, "粉");
  assert.equal(variants_flat[0].option2_name, "尺寸");
  assert.equal(variants_flat[0].option2_value, "S");
  assert.equal(variants_flat[0].cny_price, 29.9);
});

check("cartesianSkuTable: drop empty axis instead of wiping all rows", () => {
  const table = Cap.cartesianSkuTable(["顏色分類", "分類"], [["粉", "藍"], []], 10);
  assert.deepEqual(table.axes, ["顏色分類"]);
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0]["顏色分類"], "粉");
});

check("ICE: empty second prop does not wipe color SKUs", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">kitty towel</h1>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1627207","name":"颜色分类","values":[' +
    '{"vid":"p","name":"粉色Hello Kitty禮盒浴巾毛巾乾髮帽三件套超長名稱仍然要抓到"},' +
    '{"vid":"w","name":"白色"}]},' +
    '{"pid":"empty","name":"分类","values":[]}],' +
    '"skus":[{"propPath":"1627207:p","skuId":"s1"},{"propPath":"1627207:w","skuId":"s2"}]}}}}}};</script></body></html>';
  const { document } = parseHTML(html);
  const href = "https://detail.tmall.com/item.htm?id=empty-axis";
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  assert.ok(body.sku_table.axes.includes("颜色分类"));
  assert.ok(!body.sku_table.axes.includes("分类"));
  assert.ok(body.variants_flat.length >= 2);
  assert.ok(body.variants_flat.some((v) => /粉色Hello Kitty/.test(String(v.option1_value || ""))));
});

check("CAP-2.6/87: omitUniformVariantPrices clears equal product price", () => {
  const rows = [
    { option1_value: "粉", cny_price: 59.9 },
    { option1_value: "藍", cny_price: 59.9 },
    { option1_value: "綠", cny_price: 72 }
  ];
  const out = Cap.omitUniformVariantPrices(rows, 59.9);
  assert.equal(out[0].cny_price, undefined);
  assert.equal(out[1].cny_price, undefined);
  assert.equal(out[2].cny_price, 72);
  assert.equal(out[0].option1_value, "粉");
});

check("CAP-2.6/88: attachVariantImages by option value", () => {
  const rows = [
    { option1_value: "粉", option2_value: "S" },
    { option1_value: "藍", option2_value: "M" }
  ];
  const out = Cap.attachVariantImages(rows, {
    粉: "https://img.alicdn.com/imgextra/i1/example/sku-pink.jpg",
    藍: "https://img.alicdn.com/imgextra/i1/example/sku-blue.jpg"
  });
  assert.equal(out[0].image_url, "https://img.alicdn.com/imgextra/i1/example/sku-pink.jpg");
  assert.equal(out[1].image_url, "https://img.alicdn.com/imgextra/i1/example/sku-blue.jpg");
});

check("detectAdapter: taobao / tmall / shopee / generic", () => {
  assert.deepEqual(Cap.detectAdapter("item.taobao.com", "https://item.taobao.com/item.htm?id=1"), {
    adapter: "taobao",
    source_platform: "taobao"
  });
  assert.equal(
    Cap.detectAdapter("detail.tmall.com", "https://detail.tmall.com/item.htm?id=1").source_platform,
    "tmall"
  );
  assert.equal(
    Cap.detectAdapter("shopee.tw", "https://shopee.tw/product-i.1.2").adapter,
    "shopee"
  );
  assert.deepEqual(Cap.detectAdapter("www.example.com", "https://www.example.com/p/1"), {
    adapter: "generic",
    source_platform: null
  });
});

check("DOM: taobao fixture → CAP-1-shaped payload (CAP-2.6 原價/促銷/款式圖)", () => {
  const href = "https://item.taobao.com/item.htm?id=123456789012";
  const { document } = loadDoc("scripts/fixtures/taobao-item-sample.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "item.taobao.com" });

  assert.equal(body.source_url, href);
  assert.equal(body.source_platform, "taobao");
  assert.ok(body.title && body.title.includes("三麗鷗"));
  // 86: 劃線原價 → price_cny；現售促銷 → promo_price_cny
  assert.equal(body.price_cny, 59.9);
  assert.equal(body.capture_meta.promo_price_cny, 29.9);
  assert.ok(body.sku_table);
  assert.ok(Array.isArray(body.sku_table.axes));
  assert.ok(body.sku_table.axes.length >= 2);
  assert.ok(Array.isArray(body.variants_flat) && body.variants_flat.length >= 2);
  // 87: cartesian 同價 → 列 cny_price 省略
  assert.ok(
    body.variants_flat.every((v) => v.cny_price == null || v.cny_price === undefined),
    "equal product price must omit variant cny_price"
  );
  // 88: 顏色縮圖 → image_url
  const pink = body.variants_flat.find((v) => v.option1_value === "粉");
  assert.ok(pink, "expect 粉 variants");
  assert.match(String(pink.image_url || ""), /sku-pink\.jpg/);
  const blue = body.variants_flat.find((v) => v.option1_value === "蓝" || v.option1_value === "藍");
  assert.ok(blue, "expect 蓝 variants");
  assert.match(String(blue.image_url || ""), /sku-blue\.jpg/);
  assert.equal(body.capture_meta.adapter, "taobao");
  assert.equal(body.capture_meta.page_host, "item.taobao.com");
  assert.ok(body.capture_meta.sku_dimensions >= 2);
  assert.ok(Array.isArray(body.main_image_urls) && body.main_image_urls.length >= 1);
  assert.ok(body.main_image_urls[0].startsWith("https://"));
  assert.ok(Array.isArray(body.detail_image_urls) && body.detail_image_urls.length >= 1);
  // protocol-relative upgraded
  assert.ok(body.detail_image_urls.some((u) => u.startsWith("https://")));
  assert.ok(Array.isArray(body.video_urls) && body.video_urls.length >= 1);
  assert.ok(body.params && body.params["品牌"]);
  assert.ok(Array.isArray(body.capture_meta.warnings_from_client));
  assert.ok(body.captured_at);
});

check("DOM: promo fixture → 原價 price_cny + promo meta", () => {
  const href = "https://item.taobao.com/item.htm?id=888777666555";
  const { document } = loadDoc("scripts/fixtures/taobao-item-promo.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "item.taobao.com" });
  assert.equal(body.price_cny, 88);
  assert.ok(
    body.capture_meta.promo_price_cny === 66 || body.capture_meta.promo_price_cny === 59.9,
    `promo_price_cny expected 66 or 59.9, got ${body.capture_meta.promo_price_cny}`
  );
  assert.ok(Array.isArray(body.variants_flat) && body.variants_flat.length >= 1);
  const red = body.variants_flat.find((v) => v.option1_value === "红" || v.option1_value === "紅");
  assert.ok(red && /sku-red\.jpg/.test(String(red.image_url || "")), "red SKU thumb");
  const green = body.variants_flat.find((v) => v.option1_value === "绿" || v.option1_value === "綠");
  assert.ok(green, "green variant");
  assert.ok(!green.image_url, "no thumb → no image_url guess");
});

check("DOM: unlabeled single display price stays usable but lower confidence", () => {
  const href = "https://item.taobao.com/item.htm?id=111";
  const { document } = loadDoc("scripts/fixtures/taobao-item-promo-only.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "item.taobao.com" });
  // With no explicit promo/original label, the page does not provide enough
  // evidence to call 19.9 a coupon price. Keep it as a display-only base candidate.
  assert.equal(body.price_cny, 19.9);
  assert.equal(body.capture_meta.price_confidence, "display_only");
});

check("DOM: missing price → omit price_cny + client warning", () => {
  const href = "https://item.taobao.com/item.htm?id=999";
  const { document } = loadDoc("scripts/fixtures/taobao-item-missing-price.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "item.taobao.com" });
  assert.equal(body.price_cny, undefined);
  assert.ok(
    body.capture_meta.warnings_from_client.some((w) => /price_cny/.test(w)),
    "expected price_cny warning"
  );
  assert.ok(body.title);
});

check("CAPTURE-IMAGE: Tmall detail selectors are unioned across containers", () => {
  const html =
    '<!doctype html><html><body><h1>detail union</h1>' +
    '<div id="description"><img data-src="//img.alicdn.com/imgextra/i1/shop/detail-a.jpg"></div>' +
    '<div class="content--new"><img data-lazy-src="//img.alicdn.com/imgextra/i2/shop/detail-b.png"></div>' +
    '</body></html>';
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://detail.tmall.com/item.htm?id=detail-union",
    host: "detail.tmall.com"
  });
  assert.ok(Array.isArray(body.detail_image_urls));
  assert.equal(body.detail_image_urls.length, 2);
  assert.ok(body.detail_image_urls.some((u) => /detail-a\.jpg/.test(u)));
  assert.ok(body.detail_image_urls.some((u) => /detail-b\.png/.test(u)));
});

check("CAPTURE-IMAGE: platform + SKU thumbs do not fake detail success", () => {
  const skuImg = "https://gw.alicdn.com/bao/uploaded/i2/2211641406361/O1CN01sku.png";
  const html =
    '<!doctype html><html><body><h1>false detail</h1>' +
    '<div class="content--noise">' +
    '<img src="https://img.alicdn.com/imgextra/i3/O1CN01platform!!6000000000136-2-tps-732-2.png">' +
    '<img src="' + skuImg + '_.webp">' +
    "</div>" +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{' +
    '"skuBase":{"props":[{"pid":"1","name":"款式","values":[{"vid":"a","name":"A","image":"' +
    skuImg +
    '"}]}],"skus":[{"propPath":"1:a","skuId":"s1"}]},' +
    '"skuCore":{"sku2info":{"s1":{"quantity":1}}},' +
    '"richDetail":{"description":"<img src=\\\"https://img.alicdn.com/imgextra/i1/2211641406361/O1CN01real-detail.jpg\\\">"}' +
    '}}}}};</script></body></html>';
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://item.taobao.com/item.htm?id=false-detail",
    host: "item.taobao.com"
  });
  assert.ok(body.detail_image_urls.some((u) => /real-detail\.jpg/.test(u)));
  assert.ok(
    !body.detail_image_urls.some((u) => /6000000000136-2-tps/.test(u)),
    "platform detail asset must be filtered"
  );
  assert.ok(
    !body.detail_image_urls.some((u) => /O1CN01sku\.png/.test(u)),
    "variant thumb must not count as detail"
  );
});

check("CAPTURE-IMAGE: loaded ICE rich-detail images are a local fallback", () => {
  const html =
    '<!doctype html><html><body><h1>ice detail</h1>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{' +
    '"skuBase":{"props":[{"pid":"1","name":"款式","values":[{"vid":"a","name":"A"}]}],"skus":[{"propPath":"1:a","skuId":"s1"}]},' +
    '"richDetail":{"content":"<p><img src=\\\"https://img.alicdn.com/imgextra/i3/shop/rich-detail.webp\\\"></p>"}' +
    '}}}}};</script></body></html>';
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://detail.tmall.com/item.htm?id=ice-detail",
    host: "detail.tmall.com"
  });
  assert.ok(body.detail_image_urls.some((u) => /rich-detail\.webp/.test(u)));
});

check("DOM: tmall ssr2025 fixture → 1 SKU axis, multiple values, params", () => {
  const href = "https://detail.tmall.com/item.htm?id=ssr2025";
  const { document } = loadDoc("scripts/fixtures/tmall-ssr2025-sku.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });

  assert.equal(body.source_platform, "tmall");
  assert.ok(body.title && /玉桂狗/.test(body.title), "ssr2025 title");
  assert.ok(body.sku_table && Array.isArray(body.sku_table.axes));
  assert.ok(body.sku_table.axes.length >= 1, "need at least 1 SKU axis");
  assert.equal(
    new Set(body.sku_table.axes).size,
    body.sku_table.axes.length,
    "skuItemClipX must not duplicate the axis"
  );
  assert.ok(!body.sku_table.axes.includes("數量"), "quantity picker is not an SKU axis");
  const values = new Set();
  for (const row of body.sku_table.rows || []) {
    for (const axis of body.sku_table.axes) {
      if (row[axis]) values.add(row[axis]);
    }
  }
  assert.ok(values.size >= 2, `need multiple SKU values, got ${values.size}`);
  assert.ok(
    Array.isArray(body.variants_flat) && body.variants_flat.length >= 2,
    "need multiple flattened variants"
  );
  assert.ok(
    body.variants_flat.every((v) => v.option2_name !== "顏色分類"),
    "duplicate 顏色分類 cartesian must not appear"
  );
  assert.ok(
    ![...values].some((v) => /推薦$/.test(v)),
    "valueItemText should drop 推薦 badge"
  );
  assert.ok(body.params && typeof body.params === "object");
  const paramKeys = Object.keys(body.params);
  assert.ok(paramKeys.length >= 1, "need at least 1 params row");
  assert.equal(body.params["品牌"], "家泰吉");
  assert.equal(body.params["產地"], "中國大陸");
  assert.equal(body.params["材質"], "珊瑚絨");
  assert.ok(body.params["貨號"]);
  assert.ok(!body.params["家泰吉"], "emphasis title/value must not stay swapped");
});

check("ICE: 2-axis shoe SKU without DOM valueItem still flattens", () => {
  const href = "https://detail.tmall.com/item.htm?id=ice-shoe";
  const { document } = loadDoc("scripts/fixtures/tmall-ssr2025-ice-sku.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  assert.equal(body.source_platform, "tmall");
  assert.ok(body.sku_table && body.sku_table.axes.includes("颜色分类"));
  assert.ok(body.sku_table.axes.includes("鞋码"));
  assert.equal(body.variants_flat.length, 4);
  const sizeValues = new Set(body.variants_flat.map((v) => v.option2_value));
  assert.ok(sizeValues.has("35") && sizeValues.has("36") && sizeValues.has("37"));
  assert.ok(
    body.capture_meta.warnings_from_client.some((w) => /ICE/.test(w)),
    "should record ICE sku source"
  );
  assert.equal(body.params["品牌"], "测试牌");
  assert.equal(body.params["产地"], "中国大陆");
  assert.equal(body.params["货号"], "SHOE-001");
});

check("CAPTURE-TRUTH-A: product price never becomes a fake SKU price", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">unknown sku prices</h1>' +
    '<div class="originPrice--x">优惠前 ¥39.9</div>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1","name":"款式","values":[{"vid":"a","name":"A"},{"vid":"b","name":"B"}]}],' +
    '"skus":[{"propPath":"1:a","skuId":"s1"},{"propPath":"1:b","skuId":"s2"}]},' +
    '"skuCore":{"sku2info":{"s1":{"quantity":9},"s2":{"quantity":8}}}}}}}}};' +
    "</script></body></html>";
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://detail.tmall.com/item.htm?id=unknown-sku",
    host: "detail.tmall.com"
  });
  assert.equal(body.price_cny, 39.9);
  assert.equal(body.variants_flat.length, 2);
  assert.ok(body.variants_flat.every((v) => v.cny_price == null));
  assert.ok(
    body.sku_table.rows.every((row) => row.price == null),
    "synthetic sku_table must not copy product price into every row"
  );
  assert.ok(
    body.capture_meta.warnings_from_client.some((w) => /個別未優惠價未完整取得/.test(w)),
    "must explain that per-SKU prices are incomplete"
  );
});

check("CAPTURE-TRUTH-A: embedded cartParam JSON can supply per-SKU base and promo", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">embedded sku prices</h1>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1","name":"款式","values":[{"vid":"a","name":"A"},{"vid":"b","name":"B"}]}],' +
    '"skus":[{"propPath":"1:a","skuId":"s1"},{"propPath":"1:b","skuId":"s2"}]},' +
    '"skuCore":{"sku2info":{' +
    '"s1":{"cartParam":"{\\\"originalPrice\\\":\\\"158\\\",\\\"couponPrice\\\":\\\"143.26\\\"}"},' +
    '"s2":{"buyExParams":"{\\\"listPrice\\\":\\\"198\\\",\\\"promoPrice\\\":\\\"169\\\"}"}' +
    '}}}}}}};</script></body></html>';
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://detail.tmall.com/item.htm?id=embedded",
    host: "detail.tmall.com"
  });
  const a = body.variants_flat.find((v) => v.sku === "s1");
  const b = body.variants_flat.find((v) => v.sku === "s2");
  assert.equal(a.cny_price, 158);
  assert.equal(a.promo_price_cny, 143.26);
  assert.match(String(a.price_source), /embedded/);
  assert.equal(b.cny_price, 198);
  assert.equal(b.promo_price_cny, 169);
});

check("CAPTURE-TRUTH-A: ICE per-SKU base + promo prices stay separate", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">dual price item</h1>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1","name":"款式","values":[{"vid":"a","name":"A"},{"vid":"b","name":"B"}]}],' +
    '"skus":[{"propPath":"1:a","skuId":"s1"},{"propPath":"1:b","skuId":"s2"}]},' +
    '"skuCore":{"sku2info":{' +
    '"s1":{"price":{"priceText":"289.00"},"subPrice":{"priceText":"259.00"}},' +
    '"s2":{"price":{"priceText":"319.00"},"subPrice":{"priceText":"279.00"}}' +
    '}}}}}}};</script></body></html>';
  const { document } = parseHTML(html);
  const href = "https://detail.tmall.com/item.htm?id=dual-price";
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  assert.equal(body.variants_flat.length, 2);
  const a = body.variants_flat.find((v) => v.sku === "s1");
  const b = body.variants_flat.find((v) => v.sku === "s2");
  assert.equal(a.cny_price, 289);
  assert.equal(a.promo_price_cny, 259);
  assert.equal(b.cny_price, 319);
  assert.equal(b.promo_price_cny, 279);
  assert.ok(a.price_source);
  assert.ok(a.price_confidence);
});

check("CAPTURE-TRUTH-A: URL list-price mismatch warns but never clears structured cost", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">conflict item</h1>' +
    '<div class="originPrice--x">优惠前 ¥10.00</div>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1","name":"款式","values":[{"vid":"a","name":"A"}]}],' +
    '"skus":[{"propPath":"1:a","skuId":"s1"}]},' +
    '"skuCore":{"sku2info":{"0":{"price":{"priceTitle":"优惠前","priceText":"10.00","priceDesc":"起"}},"s1":{"price":{"priceTitle":"优惠前","priceText":"10.00"}}}},' +
    '"componentsVO":{"priceVO":{"price":{"priceTitle":"优惠前","priceText":"10.00","priceDesc":"起"}}}' +
    '}}}}};' +
    "</script></body></html>";
  const { document } = parseHTML(html);
  const href = "https://detail.tmall.com/item.htm?id=conflict&skuId=s1&price=289";
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  assert.equal(body.price_cny, 10);
  assert.notEqual(body.capture_meta.price_confidence, "conflict");
  assert.ok(body.capture_meta.price_conflict);
  const row = body.variants_flat.find((v) => v.sku === "s1");
  assert.equal(row.cny_price, 10);
  assert.notEqual(row.price_confidence, "conflict");
  assert.ok(
    body.capture_meta.warnings_from_client.some((w) => /價格提示不一致/.test(w)),
    "URL mismatch warning must be visible without deleting structured prices"
  );
});

check("2026-10-11 live price_debug fixture: Pokémon + Hollybox exact regression", () => {
  assert.equal(livePriceDebugFixture.extension_build, "capture-20261011-r5");
  assert.equal(livePriceDebugFixture.cases.length, 2);

  const pokemonCase = livePriceDebugFixture.cases.find((x) => x.draft_prefix === "dd6950a3");
  const hollyCase = livePriceDebugFixture.cases.find((x) => x.draft_prefix === "ff813a4a");
  assert.ok(pokemonCase && hollyCase);

  const pokemon = captureFromLivePriceFixture(pokemonCase);
  assert.equal(pokemon.price_cny, 18.9);
  assert.equal(pokemon.capture_meta.promo_price_cny, undefined);
  assert.equal(pokemon.variants_flat.length, 7);
  const pokemonBundle = pokemon.variants_flat.find(
    (row) => row.sku === pokemonCase.expected.selected_sku
  );
  assert.equal(pokemonBundle.cny_price, 113.9);
  const pokemonRegular = pokemon.variants_flat.filter(
    (row) => row.sku !== pokemonCase.expected.selected_sku
  );
  assert.equal(pokemonRegular.length, 6);
  assert.ok(pokemonRegular.every((row) => row.cny_price === 18.9));
  assert.notEqual(pokemon.price_cny, 0.01);
  assert.ok(pokemon.variants_flat.every((row) => row.cny_price !== 0.01));

  const holly = captureFromLivePriceFixture(hollyCase);
  assert.equal(holly.price_cny, 39.9);
  assert.equal(holly.capture_meta.promo_price_cny, 35.1);
  assert.equal(holly.variants_flat.length, 13);
  const hollySelected = holly.variants_flat.find(
    (row) => row.sku === hollyCase.expected.selected_sku
  );
  assert.equal(hollySelected.cny_price, 79.8);
  assert.equal(hollySelected.price_source, "dom.selected_sku");
  const hollyOthers = holly.variants_flat.filter(
    (row) => row.sku !== hollyCase.expected.selected_sku
  );
  assert.equal(hollyOthers.length, 12);
  assert.ok(hollyOthers.every((row) => row.cny_price == null));
  assert.notEqual(holly.price_cny, 0.01);
  assert.ok(holly.variants_flat.every((row) => row.cny_price !== 0.01));

  assert.ok(
    pokemonCase.observed_price_debug.some(
      (row) => /5907167683446/.test(row.path) && String(row.value) === "113.9"
    )
  );
  assert.ok(
    hollyCase.observed_price_debug.some(
      (row) => /extraPrice/.test(row.path) && String(row.value) === "35.1"
    )
  );
});

check("CAPTURE-TRUTH-A: price parsing adds no network request", () => {
  const adapter = read("extension/lib/adapters/taobao.js");
  assert.doesNotMatch(adapter, /\bfetch\s*\(|XMLHttpRequest|sendBeacon/);
});

check("CAPTURE-IMAGE: sparse details warn once without polling, build-stamped", () => {
  const content = read("extension/content/capture.js");
  const payload = read("extension/lib/buildPayload.js");
  assert.match(content, /\(payload\.detail_image_urls \|\| \[\]\)\.length < 5/);
  assert.doesNotMatch(content, /started \+ 2400|detail_wait_ms/);
  assert.match(payload, /extension_build/);
});

check("CAPTURE-IMAGE: detail_debug retained as bounded capture_meta evidence", () => {
  const href = "https://detail.tmall.com/item.htm?id=debug-test";
  const { document } = loadDoc("scripts/fixtures/taobao-item-sample.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  const debug = body.capture_meta.detail_debug;
  assert.ok(debug, "detail_debug must travel into capture_meta");
  assert.ok(Number.isInteger(debug.dom_img_nodes));
  assert.ok(Number.isInteger(debug.before_filter_dom_candidates));
  assert.ok(Number.isInteger(debug.before_filter_ice_candidates));
  assert.ok(Number.isInteger(debug.iframe_nodes));
  assert.ok(Number.isInteger(debug.inline_background_image_nodes));
  assert.ok(debug.sampled_candidates <= 40);
  assert.ok(debug.rejected_examples.length <= 12);
  for (const reason of ["main_duplicate", "variant_duplicate", "tps", "placeholder"]) {
    assert.ok(Number.isInteger(debug.rejected_by_rule[reason]));
  }
});

check("CAPTURE-TRUTH-A: price diagnostics are bounded and local", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">debug item</h1>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{' +
    '"skuBase":{"props":[{"pid":"1","name":"款式","values":[{"vid":"a","name":"A"}]}],"skus":[{"propPath":"1:a","skuId":"s1"}]},' +
    '"skuCore":{"sku2info":{"s1":{"foo":"bar","deep":{"originPrice":"158","promoPrice":"143.26"}}}},' +
    '"priceModule":{"selectedSku":{"skuId":"s1","originalPrice":"158","couponPrice":"143.26"}}' +
    '}}}}};</script></body></html>';
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://item.taobao.com/item.htm?id=debug",
    host: "item.taobao.com"
  });
  const debug = body.capture_meta.price_debug;
  assert.ok(debug);
  assert.ok(Array.isArray(debug.price_paths));
  assert.ok(debug.price_paths.length <= 120);
  assert.ok(debug.scanned_nodes <= 5000);
  assert.ok(
    debug.price_paths.some((row) => /originalPrice/.test(row.path) && String(row.value) === "158"),
    "expected originalPrice path in bounded diagnostics"
  );
});

check("ICE: minified var b={ still parses", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">min shoe</h1>' +
    "<script>!(function(){var a=window.__ICE_APP_CONTEXT__||{};var b=" +
    '{"appData":null,"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1","name":"颜色分类","values":[{"vid":"r","name":"红"}]},' +
    '{"pid":"2","name":"鞋码","values":[{"vid":"40","name":"40"}]}],' +
    '"skus":[{"propPath":"1:r;2:40","skuId":"x1"}]},' +
    '"skuCore":{"sku2info":{"x1":{"price":{"priceText":"88.00"}}}}}}}}};' +
    "window.__ICE_APP_CONTEXT__=Object.assign(a,b);})();</script></body></html>";
  const { document } = parseHTML(html);
  const href = "https://detail.tmall.com/item.htm?id=min-ice";
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  assert.ok(body.sku_table && body.sku_table.axes.includes("鞋码"));
  assert.equal(body.variants_flat.length, 1);
  assert.equal(body.variants_flat[0].option2_value, "40");
});

check("ICE: props without skus[] still cartesian-flatten", () => {
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">no sku rows</h1>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    '{"loaderData":{"home":{"data":{"res":{"skuBase":{"props":[' +
    '{"pid":"1","name":"颜色分类","values":[{"vid":"a","name":"黑"},{"vid":"b","name":"白"}]},' +
    '{"pid":"2","name":"鞋码","values":[{"vid":"40","name":"40"},{"vid":"41","name":"41"}]}]' +
    "}}}}}};</script></body></html>";
  const { document } = parseHTML(html);
  const href = "https://detail.tmall.com/item.htm?id=no-skus";
  const body = Cap.buildCapturePayload(document, { href, host: "detail.tmall.com" });
  assert.ok(body.sku_table.axes.includes("鞋码"));
  assert.equal(body.variants_flat.length, 4);
});

check("contract: static assert vs captureTypes.ts field names", () => {
  const types = read("src/lib/import/captureTypes.ts");
  const requiredMentions = [
    "source_url",
    "source_platform",
    "title",
    "price_cny",
    "list_price_cny",
    "sku_table",
    "variants_flat",
    "main_image_urls",
    "detail_image_urls",
    "video_urls",
    "params",
    "spec_text",
    "captured_at",
    "capture_meta",
    "sku_dimensions",
    "warnings_from_client",
    "option1_name",
    "cny_price",
    "image_url",
    "promo_price_cny",
    "price_source",
    "price_confidence",
    "price_candidates",
    "price_conflict",
    "MAX_VARIANT_IMAGES"
  ];
  for (const key of requiredMentions) {
    assert.ok(types.includes(key), `captureTypes missing ${key}`);
  }

  const href = "https://item.taobao.com/item.htm?id=123456789012";
  const { document } = loadDoc("scripts/fixtures/taobao-item-sample.html", href);
  const body = Cap.buildCapturePayload(document, { href, host: "item.taobao.com" });

  const allowedTop = new Set([
    "source_url",
    "source_platform",
    "title",
    "price_cny",
    "list_price_cny",
    "sku_table",
    "variants_flat",
    "main_image_urls",
    "detail_image_urls",
    "video_urls",
    "params",
    "spec_text",
    "captured_at",
    "capture_meta",
    "raw"
  ]);
  for (const k of Object.keys(body)) {
    assert.ok(allowedTop.has(k), `unexpected top-level key: ${k}`);
  }
  assert.ok(body.capture_meta.adapter);
  assert.ok("warnings_from_client" in body.capture_meta);
  if (body.variants_flat?.length) {
    const v = body.variants_flat[0];
    for (const k of Object.keys(v)) {
      assert.ok(
        /^(option[123]_(name|value)|cny_price|promo_price_cny|price_source|promo_price_source|price_confidence|price_candidates|sku|image_url)$/.test(k),
        `unexpected variant key ${k}`
      );
    }
  }
});

check("placeholder cost: UI + generation + publish gates are wired", () => {
  const types = read("src/lib/import/captureTypes.ts");
  assert.match(types, /PRICE_PLACEHOLDER_CNY = 0\.01/);
  assert.match(types, /hasUnconfirmedPlaceholderCny/);
  assert.match(read("src/app/api/generate/route.ts"), /hasUnconfirmedPlaceholderCny/);
  const queue = read("src/app/api/generation-queue/route.ts");
  assert.ok((queue.match(/hasUnconfirmedPlaceholderCny/g) || []).length >= 3);
  assert.match(read("src/lib/shopify/publishDraftSafe.ts"), /hasUnconfirmedPlaceholderCny/);
  assert.match(
    read("src/components/listing/result-card/ResultCardSpecsPanel.tsx"),
    /成本未取得/
  );

  const proposal = "docs/migration-proposals/20261011-product-drafts-cny-price-nullable.sql";
  assert.ok(exists(proposal));
  const sql = read(proposal);
  assert.match(sql, /alter column cny_price drop not null/i);
  assert.doesNotMatch(sql, /update\s+public\.product_drafts/i);
  assert.ok(!proposal.startsWith("supabase/migrations/"));
});

check("README: numbered install steps + permission allow", () => {
  const md = read("extension/README.md");
  assert.match(md, /chrome:\/\/extensions/);
  assert.match(md, /載入未封裝|开发人员|開發人員/);
  assert.match(md, /允許/);
  assert.match(md, /ncap_/);
  assert.match(md, /API 網址/);
});

check("no third-party script injection in extension", () => {
  const bg = read("extension/background.js");
  const cap = read("extension/content/capture.js");
  assert.ok(!/cdn\.|googleapis|script\.src\s*=/.test(bg + cap));
});

// 2026-10-11 15:00 live Hollybox (ec18dfd8): sku2info now carries per-SKU prices,
// while priceVO.price followed the URL-selected combo SKU (79.8, still labelled 起).
function hollyboxSelectedSkuLiveCase() {
  const base = livePriceDebugFixture.cases.find((x) => x.draft_prefix === "ff813a4a");
  const testCase = JSON.parse(JSON.stringify(base));
  const info = testCase.ice_res.skuCore.sku2info;
  const price = (text, desc) => ({
    price: Object.assign({ priceTitle: "优惠前", priceText: text }, desc ? { priceDesc: desc } : {})
  });
  for (const id of Object.keys(info)) {
    const n = Number(id);
    const text = n === 6141485911090 ? "239" : n >= 6146720591295 ? "79.8" : "39.9";
    info[id] = Object.assign({}, info[id], price(text));
  }
  info["0"] = price("39.9", "起");
  testCase.ice_res.componentsVO.priceVO.price.priceText = "79.8";
  testCase.ice_res.componentsVO.priceVO.price.priceMoney = "7980";
  return testCase;
}

check("r6 baseline: live Hollybox selected combo → product baseline is cheapest SKU 39.9", () => {
  const testCase = hollyboxSelectedSkuLiveCase();
  const body = captureFromLivePriceFixture(testCase);
  assert.equal(body.price_cny, 39.9);
  assert.equal(body.capture_meta.price_source, "ice.skuCore.min_sku_price");
  // extraPrice belongs to the 79.8 priceVO state, so it must not become product promo.
  assert.equal(body.capture_meta.promo_price_cny ?? null, null);
  const byPrice = (p) => body.variants_flat.filter((row) => row.cny_price === p).length;
  assert.equal(body.variants_flat.length, 13);
  assert.equal(byPrice(39.9), 6);
  assert.equal(byPrice(79.8), 6);
  assert.equal(byPrice(239), 1);
  assert.ok(body.variants_flat.every((row) => row.price_source === "skuCore.price"));
});

check("r6 baseline: non-sale placeholder SKU (补差价 ¥1) never becomes the product baseline", () => {
  const base = livePriceDebugFixture.cases.find((x) => x.draft_prefix === "dd6950a3");
  const testCase = JSON.parse(JSON.stringify(base));
  const res = testCase.ice_res;
  const firstProp = res.skuBase.props[0];
  firstProp.values.push({ vid: "vfee", name: "补差价专拍（勿拍）" });
  const template = res.skuBase.skus[0];
  const pathParts = String(template.propPath).split(";");
  pathParts[0] = `${firstProp.pid}:vfee`;
  res.skuBase.skus.push({ propPath: pathParts.join(";"), skuId: "9999999999999" });
  res.skuCore.sku2info["9999999999999"] = { price: { priceTitle: "优惠前", priceText: "1" } };
  const body = captureFromLivePriceFixture(testCase);
  assert.equal(body.price_cny, 18.9);
  const fee = body.variants_flat.find((row) => row.sku === "9999999999999");
  assert.ok(fee, "placeholder row is still captured for the operator to see");
  assert.equal(fee.cny_price, 1);
});

check("r6 baseline: priceVO with URL skuId and no SKU prices is flagged for confirmation", () => {
  const testCase = livePriceDebugFixture.cases.find((x) => x.draft_prefix === "ff813a4a");
  const body = captureFromLivePriceFixture(testCase);
  assert.equal(body.price_cny, 39.9);
  assert.equal(body.capture_meta.price_confidence, "needs_confirmation");
  assert.ok(
    (body.capture_meta.warnings_from_client || []).some((w) => /可能是目前選中款的價格/.test(w)),
    "selected-SKU baseline risk must be surfaced"
  );
});

check("r6 detail_debug: iframe / background-image / ICE desc samples are host+path only", () => {
  const ice = {
    loaderData: {
      home: {
        data: {
          res: {
            item: { descUrl: "//market.m.taobao.com/app/detail-desc/index.html?id=1&secret=s" }
          }
        }
      }
    }
  };
  const html =
    '<!doctype html><html><body><h1 class="MainTitle--x">detail debug</h1>' +
    '<iframe src="https://desc.alicdn.com/i7/123/desc.htm?token=abc"></iframe>' +
    '<div style="background-image:url(\'https://img.alicdn.com/imgextra/i1/123/O1CN01detail.jpg?x=1\')"></div>' +
    "<script>window.__ICE_APP_CONTEXT__=" +
    JSON.stringify(ice) +
    ";</script></body></html>";
  const { document } = parseHTML(html);
  const body = Cap.buildCapturePayload(document, {
    href: "https://item.taobao.com/item.htm?id=1",
    host: "item.taobao.com"
  });
  const debug = body.capture_meta.detail_debug;
  assert.deepEqual(debug.iframe_src_samples, ["desc.alicdn.com/i7/123/desc.htm"]);
  assert.deepEqual(debug.background_image_samples, ["img.alicdn.com/imgextra/i1/123/O1CN01detail.jpg"]);
  assert.equal(debug.ice_desc_url_keys.length, 1);
  assert.equal(debug.ice_desc_url_keys[0].url, "market.m.taobao.com/app/detail-desc/index.html");
  assert.ok(!JSON.stringify(debug).includes("token=abc"));
  assert.ok(!JSON.stringify(debug).includes("secret=s"));
  assert.equal(debug.limits.samples, 12);
});

check("r6 extension UI: API target 正式站／預覽 + host shown in settings, result and toast", () => {
  const bg = read("extension/background.js");
  const popupJs = read("extension/popup/popup.js");
  const popupHtml = read("extension/popup/popup.html");
  for (const src of [bg, popupJs]) {
    assert.match(src, /function apiTargetInfo\(apiBaseUrl\)/);
    assert.match(src, /"nestory-listing-admin\.vercel\.app"/);
    assert.match(src, /"正式站"/);
    assert.match(src, /"預覽"/);
  }
  assert.match(bg, /api_target: target\.label/);
  assert.match(bg, /"［" \+ target\.label \+ "］" \+ message/);
  assert.match(popupHtml, /id="apiTarget"/);
  assert.match(popupHtml, /id="lastTarget"/);
  assert.match(popupJs, /"送到：" \+ last\.api_target/);
});

if (failures.length) {
  console.error(`\nverify-cap2: ${failures.length} failed`);
  process.exit(1);
}
console.log("\nverify-cap2: ALL passed");
