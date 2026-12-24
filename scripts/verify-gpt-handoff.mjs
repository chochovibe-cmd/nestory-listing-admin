import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
register(pathToFileURL(path.join(root, "scripts/publish-guard-loader.mjs")).href);
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
const mod = await import(pathToFileURL(path.join(root, "src/lib/csv/gptRawExport.ts")).href);
const { buildGptRawCsv, gptPriceWarnings, gptPriceWarningsFromCosts } = mod;
const EXPECTED_HEADERS = ["商品編號", "來源平台", "來源連結", "原始標題", "品牌", "IP", "角色", "規格參數", "備註", "影片連結", "主圖", "詳情圖", "價格提醒", "選項1名稱", "選項1", "選項2名稱", "選項2", "選項3名稱", "選項3", "SKU", "成本（人民幣）", "促銷價（人民幣）", "來源庫存", "來源狀態", "款式圖", "更新狀態", "本次更新內容", "款式更新"];
const base = (id, extra = {}) => ({
  id: `${id}1234567890`, source_url: "https://example.test/item", source_platform: "淘寶", title_zh: "生成後標題",
  taobao_title: "較舊標題", original_title: "原始\"標題\r\n第二行", product_brand: "品牌", ip_name: "IP", character_name: "角色",
  spec_text: "規格", note: "備註", video_urls: ["v1", "v2"], cny_price: 12, compare_at_price: 19,
  sku: "base-sku",
  product_images: [], product_variants: [], ...extra
});
function parse(csv) {
  const rows = []; let row = [], value = "", quoted = false;
  const source = csv.slice(1);
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted && c === '"' && source[i + 1] === '"') { value += '"'; i++; }
    else if (c === '"') quoted = !quoted;
    else if (c === "," && !quoted) { row.push(value); value = ""; }
    else if (c === "\r" && source[i + 1] === "\n" && !quoted) { row.push(value); rows.push(row); row = []; value = ""; i++; }
    else value += c;
  }
  return rows;
}
let passed = 0;
const pendingChecks = [];
const check = (name, fn) => {
  const result = fn();
  if (result && typeof result.then === "function") {
    pendingChecks.push(result.then(() => { passed++; console.log(`  ✓ ${name}`); }));
  } else { passed++; console.log(`  ✓ ${name}`); }
};

check("BOM、CRLF、固定表頭、全欄雙引號、引號跳脫與格內換行", () => {
  const csv = buildGptRawCsv([base("abcdefgh")]);
  assert.ok(csv.startsWith("\uFEFF\"商品編號\""));
  assert.ok(csv.includes("\r\n"));
  assert.ok(csv.includes('原始""標題\r\n第二行'));
  assert.deepEqual(parse(csv)[0], EXPECTED_HEADERS);
  assert.equal((parse(csv)[1]).length, EXPECTED_HEADERS.length);
});

check("三款各一列，編號標題重複，平台至提醒僅首列填寫", () => {
  const variants = [1, 2, 3].map((n) => ({ id: `v${n}`, sort_order: n, option1_name: "款式", option1_value: `${n}`, option2_name: null, option2_value: null, option3_name: null, option3_value: null, sku: n === 2 ? null : `sku${n}`, source_sku_id: `sku-${n}`, cny_price: n, compare_at_price: 0, image_id: null, source_options: { names: ["款式"], values: [`${n}`] } }));
  const variants_flat = variants.map((variant, index) => ({ source_sku_id: variant.source_sku_id, sku: variant.sku, option1_value: variant.option1_value, promo_price_cny: [2.5, 3.5, 4.5][index], source_quantity: index === 1 ? null : index + 1, source_stock_status: index === 0 ? "in_stock" : "sold_out" }));
  const rows = parse(buildGptRawCsv([base("abcdefgh", { product_variants: variants, raw_capture: { payload: { variants_flat } } })]));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.slice(1).map((row) => row[0]), ["abcdefgh", "abcdefgh", "abcdefgh"]);
  assert.deepEqual(rows.slice(1).map((row) => row[3]), ["原始\"標題\r\n第二行", "原始\"標題\r\n第二行", "原始\"標題\r\n第二行"]);
  assert.ok([...rows[2].slice(1, 3), ...rows[2].slice(4, 13)].every((value) => !value));
  assert.deepEqual(rows.slice(1).map((row) => row[21]), ["2.5", "3.5", "4.5"]);
  assert.equal(rows[2][19], "");
  assert.equal(rows[2][22], "");
  assert.equal(rows[2].length, 28);
});

check("無款式一列且取商品成本；佔位成本空白並提示未抓到", () => {
  const rows = parse(buildGptRawCsv([base("abcdefgh", { cny_price: 12 }), base("ijklmnop", { cny_price: 0.01 })]));
  assert.equal(rows.length, 3); assert.equal(rows[1][20], "12"); assert.equal(rows[2][20], "");
  assert.ok(rows[2][12].includes("沒抓到成本"));
});

check("促銷價使用 raw_capture 人民幣欄位，不把 compare_at_price 台幣值當促銷價；標題不取生成標題", () => {
  const product = base("abcdefgh", { raw_capture: { client_meta: { promo_price_cny: 6.8 }, payload: {} } });
  const row = parse(buildGptRawCsv([product]))[1];
  assert.equal(row[3], "原始\"標題\r\n第二行");
  assert.equal(row[21], "6.8");
  assert.notEqual(row[21], String(product.compare_at_price));
  assert.equal(gptPriceWarnings(base("no-confidence")), "");
});

check("原始標題優先 original_title，空值時退回 taobao_title", () => {
  const preferred = parse(buildGptRawCsv([base("preferred")]))[1];
  const fallback = parse(buildGptRawCsv([base("fallback", { original_title: null })]))[1];
  assert.equal(preferred[3], "原始\"標題\r\n第二行");
  assert.equal(fallback[3], "較舊標題");
});

check("圖片依 sort_order、main/detail 分開，忽略其他類型與空網址", () => {
  const imgs = [
    { id: "d2", image_type: "detail", sort_order: 2, original_file_url: "d2", processed_file_url: null },
    { id: "m1", image_type: "main", sort_order: 1, original_file_url: "m1", processed_file_url: null },
    { id: "skip", image_type: "variant", sort_order: 0, original_file_url: "bad", processed_file_url: null },
    { id: "empty", image_type: "main", sort_order: 2, original_file_url: " ", processed_file_url: null },
    { id: "d1", image_type: "detail", sort_order: 1, original_file_url: "d1", processed_file_url: null }
  ];
  const row = parse(buildGptRawCsv([base("abcdefgh", { product_images: imgs })]))[1];
  assert.equal(row[10], "主圖1 m1"); assert.equal(row[11], "詳情圖1 d1\n詳情圖2 d2");
});

check("價格提醒含部分缺成本與可信度提醒", () => {
  const capture = (confidence) => ({ version: 1, client_meta: { price_confidence: confidence }, server: { price_confidence: confidence } });
  const warnings = gptPriceWarningsFromCosts("needs_confirmation", 12, [2, null]);
  assert.equal(warnings, "來源價格需確認；部分款式沒抓到成本");
  assert.equal(gptPriceWarnings(base("a", { raw_capture: capture("needs_confirmation"), product_variants: [{ cny_price: 2 }, { cny_price: null }] })), warnings);
  assert.ok(gptPriceWarnings(base("b", { raw_capture: capture("needs_confirmation") })).includes("來源價格需確認"));
  for (const confidence of ["needs_confirmation", "conflict", "display_only", "unknown"]) {
    assert.ok(gptPriceWarnings(base("confidence", { raw_capture: capture(confidence) })).includes("來源價格需確認"));
  }
  assert.equal(gptPriceWarnings(base("absent")), "");
  assert.equal(gptPriceWarningsFromCosts(null, 12, []), "");
  assert.equal(gptPriceWarningsFromCosts("unknown", 12, []), "來源價格需確認");
  assert.equal(gptPriceWarningsFromCosts("high", 0.01, []), "沒抓到成本");
  assert.equal(gptPriceWarningsFromCosts("high", null, [null, 0.01]), "沒抓到成本");
});

check("來源狀態三種對照", () => {
  const withStock = (id, status) => base(id, { product_variants: [{ id, sort_order: 0, option1_name: null, option1_value: null, option2_name: null, option2_value: null, option3_name: null, option3_value: null, sku: "sku", cny_price: 2, compare_at_price: null, image_id: null, source_options: { names: [], values: [], stock: { status, quantity: 8, checked_at: "now" } } }] });
  const rows = parse(buildGptRawCsv([withStock("a", "in_stock"), withStock("b", "sold_out"), withStock("c", "unknown")]));
  assert.deepEqual(rows.slice(1).map((row) => row[23]), ["有貨", "售完", "不明"]);
});

check("靜態 migration、API 更新、UI 路由接線、CSS !important 基線", () => {
  const migration = read("supabase/migrations/20261102100000_gpt_handoff.sql");
  assert.match(migration, /add column if not exists gpt_handoff_at timestamptz/);
  assert.match(migration, /add column if not exists gpt_exported_at timestamptz/);
  const route = read("src/app/api/exports/gpt-raw/route.ts");
  assert.match(route, /gpt_exported_at/);
  assert.match(route, /buildGptRawCsv/);
  const stages = read("src/components/drafts/StageFilterPills.tsx");
  assert.match(stages, /交給 GPT/);
  const input = read("src/components/listing/WorkspaceInputPanel.tsx");
  assert.match(input, /送出給 GPT/);
  const handoffStart = input.indexOf('if (handoffMode === "gpt") {', input.indexOf("async function submit"));
  const handoffEnd = input.indexOf("const expectedImageCount", handoffStart);
  assert.ok(handoffStart > 0 && handoffEnd > handoffStart, "GPT branch must exit before the AI queue flow");
  const handoffBranch = input.slice(handoffStart, handoffEnd);
  assert.ok(!handoffBranch.includes("generation-queue") && !handoffBranch.includes("GENERATION_QUEUE_KICK_EVENT"));
  assert.ok(input.includes('fetch("/api/generation-queue"'), "AI queue path remains present after GPT branch");
  assert.match(input, /showToast\(mode === "gpt" \? `送出失敗：\$\{error\.message\}`/);
  assert.match(input, /showToast\(mode === "gpt" \? `送出失敗：\$\{reason\}`/);
  assert.match(input, /showToast\(mode === "gpt" \? `送出失敗：\$\{persistResult\.error\}`/);
  const css = read("src/app/globals.css");
  assert.equal((css.match(/!important/g) ?? []).length, 12);
});

check("GPT 清單查詢投影欄位精簡、confidence aliases 明確、健康提醒欄位完整", () => {
  const page = read("src/app/drafts/new/page.tsx");
  const start = page.indexOf("// GPT handoffs");
  const end = page.indexOf("// B12 D7-A", start);
  assert.ok(start >= 0 && end > start, "GPT-only query section markers must exist");
  const gptPage = page.slice(start, end);
  assert.doesNotMatch(gptPage, /\.select\("\*"\)/, "GPT query must not fetch every column");
  assert.match(gptPage, /server_price_confidence:raw_capture->server->>price_confidence/);
  assert.match(gptPage, /client_price_confidence:raw_capture->client_meta->>price_confidence/);
  assert.match(gptPage, /\.in\("image_type",\s*\["main",\s*"detail"\]\)/, "健康提醒必須實際載入詳情圖，避免每筆都誤報 0 張");
  assert.match(gptPage, /capture_client_meta:raw_capture->client_meta/);
  assert.match(gptPage, /capture_server:raw_capture->server/);
  assert.match(gptPage, /\.select\("id, draft_id, image_type, sort_order, processed_file_url, original_file_url"\)/);
  assert.match(gptPage, /\.select\("id, draft_id, sort_order, cny_price, cost_is_inherited, option1_value, option2_value, option3_value"\)/);
  const csv = read("src/lib/csv/gptRawExport.ts");
  assert.match(csv, /export type GptRawListItem/);
  assert.match(csv, /export function gptPriceWarningsFromCosts\(/);
  assert.match(csv, /return gptPriceWarningsFromCosts\(/);
  const list = read("src/components/listing/GptRawList.tsx");
  assert.match(list, /gptPriceWarningsFromCosts\(/);
});

check("擷取草稿批次送出：查詢範圍、原子更新、上限與錯誤", () => {
  const page = read("src/app/drafts/new/page.tsx");
  const start = page.indexOf("const { data: captureUnsentRows }");
  const end = page.indexOf("const captureUnsentIds", start);
  assert.ok(start >= 0 && end > start);
  const query = page.slice(start, end);
  assert.match(query, /\.select\("id"\)/);
  assert.match(query, /\.eq\("source_type",\s*"capture"\)/);
  assert.match(query, /\.eq\("status",\s*"pending_input"\)/);
  assert.match(query, /\.is\("gpt_handoff_at",\s*null\)/);
  assert.match(query, /\.eq\("created_by",\s*user\.id\)/);
  assert.match(query, /\.order\("created_at",\s*\{\s*ascending:\s*false\s*\}\)/);
  assert.match(query, /\.limit\(100\)/);
  const route = read("src/app/api/drafts/gpt-handoff/batch/route.ts");
  const updates = [...route.matchAll(/\.update\(\{([^}]+)\}\)/g)];
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0][1].split(",").map((part) => part.split(":")[0].trim()).sort(), ["gpt_exported_at", "gpt_handoff_at"]);
  const update = route.slice(updates[0].index, route.indexOf('.select("id")', updates[0].index));
  assert.match(update, /\.in\("id",\s*ids\)/);
  assert.match(update, /\.eq\("created_by",\s*user\.id\)/);
  assert.match(update, /\.eq\("source_type",\s*"capture"\)/);
  assert.match(update, /\.eq\("status",\s*"pending_input"\)/);
  assert.match(update, /\.is\("gpt_handoff_at",\s*null\)/);
  assert.match(route, /ids\.length\s*>\s*100/);
  assert.match(route, /一次最多送出 100 件/);
  assert.match(route, /這些擷取草稿已經送過或有變動，請重新整理/);
  assert.match(route, /status:\s*409/);
});

check("擷取草稿批次送出：UI、單件網址清理、CSS 基線", () => {
  const list = read("src/components/listing/GptRawList.tsx");
  assert.match(list, /gpt-capture-bar/);
  assert.match(list, /全部送給 GPT（/);
  assert.match(list, /還有 \{N\} 件擷取草稿還沒送/);
  assert.match(list, /送出中…/);
  const input = read("src/components/listing/WorkspaceInputPanel.tsx");
  assert.match(input, /params\.delete\("draft"\)/);
  assert.match(input, /router\.replace\(/);
  assert.doesNotMatch(input, /router\.push\(/);
  const css = read("src/app/globals.css");
  assert.match(css, /\.gpt-capture-bar\s*\{/);
  assert.equal((css.match(/!important/g) ?? []).length, 12);
});


const cdn = await import(pathToFileURL(path.join(root, "src/lib/csv/gptExportCdn.ts")).href);
const srcUrl = "https://example.test/raw.jpg";
const rawImage = (id, image_type, source = srcUrl, processed = null) => ({
  id, image_type, sort_order: 0, original_file_url: source, processed_file_url: processed
});
const rawProduct = base("cdn", {
  product_images: [
    rawImage("main", "main"), rawImage("detail", "detail"), rawImage("variant", "variant"),
    rawImage("unused", "variant"), rawImage("spec", "spec"), rawImage("empty", "main", "")
  ],
  product_variants: [{ id: "v", sort_order: 0, sku: "v-sku", image_id: "variant", cny_price: 3 }]
});
const filename = cdn.gptCdnFilename(Buffer.from("fixture image bytes"), "image/jpeg");
const readyUrl = "https://cdn.shopify.com/s/files/1/1234/files/" + filename + "?v=123";
check("GPT CDN：只處理原 CSV 主圖、詳情圖與實際被款式引用的圖片；不改原資料", () => {
  const candidates = cdn.gptCdnCandidates([rawProduct]);
  assert.deepEqual(candidates.map((item) => item.imageId), ["main", "detail", "variant"]);
  const oldRow = parse(buildGptRawCsv([rawProduct]))[1];
  const mapped = cdn.withGptCdnUrls([rawProduct], new Map(candidates.map((item) => [item.imageId, readyUrl])));
  const newRow = parse(buildGptRawCsv(mapped))[1];
  assert.equal(newRow[10], "主圖1 " + readyUrl);
  assert.equal(newRow[11], "詳情圖1 " + readyUrl);
  assert.equal(newRow[24], readyUrl);
  assert.deepEqual(newRow.filter((_, i) => ![10, 11, 24].includes(i)), oldRow.filter((_, i) => ![10, 11, 24].includes(i)));
  assert.equal(rawProduct.product_images[0].processed_file_url, null);
  assert.equal(mapped[0].product_images[3].processed_file_url, null);
  assert.equal(cdn.gptCdnCandidates([base("prefer", { product_images: [rawImage("x", "main", srcUrl, readyUrl)] })])[0].sourceUrl, readyUrl);
});
check("GPT CDN：簽章綁定使用者、圖片、草稿、來源及到期時間，不接受偽造網址", () => {
  const item = cdn.gptCdnCandidates([rawProduct])[0];
  const secret = "fixture-only-key", now = 1000;
  const proof = cdn.createGptCdnProof(item, "owner", readyUrl, secret, now);
  assert.equal(cdn.verifyGptCdnProof(item, "owner", proof, secret, now), readyUrl);
  assert.equal(cdn.verifyGptCdnProof(item, "other", proof, secret, now), null);
  assert.equal(cdn.verifyGptCdnProof({ ...item, sourceUrl: "https://example.test/changed.jpg" }, "owner", proof, secret, now), null);
  assert.equal(cdn.verifyGptCdnProof({ ...item, imageId: "other" }, "owner", proof, secret, now), null);
  assert.equal(cdn.verifyGptCdnProof(item, "owner", { ...proof, url: readyUrl + "changed" }, secret, now), null);
  assert.equal(cdn.verifyGptCdnProof(item, "owner", proof, secret, proof.expiresAt), null);
  assert.equal(cdn.isGptCdnUrl("https://cdn.shopify.com.evil.example/a.jpg"), false);
  assert.equal(cdn.isGptCdnUrl("http://cdn.shopify.com/a.jpg"), false);
});
check("GPT CDN：檔名依內容而非原網址；僅 READY 且檔名正確才可匯出", () => {
  assert.equal(cdn.gptCdnFilename(Buffer.from("fixture image bytes"), "image/jpeg"), filename);
  assert.notEqual(cdn.gptCdnFilename(Buffer.from("new image bytes"), "image/jpeg"), filename);
  assert.equal(cdn.readyGptCdnUrl({ id: "f", fileStatus: "READY", image: { url: readyUrl } }, filename), readyUrl);
  assert.equal(cdn.readyGptCdnUrl({ id: "f", fileStatus: "PROCESSING", image: { url: readyUrl } }, filename), null);
  assert.equal(cdn.readyGptCdnUrl({ id: "f", fileStatus: "READY", image: { url: "https://cdn.shopify.com/wrong.jpg" } }, filename), null);
});
{
  // Inject every network dependency. A repeat uses the same Files asset; no real writes.
  let downloads = 0, uploads = 0, lookups = 0, polls = 0;
  let existing = null;
  const deps = {
    wait: async () => {},
    download: async () => { downloads++; return { ok: true, bytes: Buffer.from("fixture image bytes"), contentType: "image/jpeg", finalUrl: srcUrl }; },
    lookup: async (name) => { lookups++; assert.equal(name, filename); return existing; },
    upload: async (input) => {
      uploads++; assert.equal(input.duplicateResolutionMode, "RAISE_ERROR"); assert.equal(input.filename, filename);
      existing = { id: "gid://shopify/MediaImage/1", fileStatus: "READY", image: { url: readyUrl } };
      return { ok: true, storage: "shopify_cdn", fileGid: existing.id, cdnUrl: readyUrl };
    },
    ready: async (id, name) => { polls++; assert.equal(name, filename); assert.equal(id, existing.id); return readyUrl; }
  };
  assert.equal(await cdn.resolveGptCdnImage(readyUrl, deps), readyUrl);
  assert.equal(downloads, 0);
  assert.equal(await cdn.resolveGptCdnImage(srcUrl, deps), readyUrl);
  assert.equal(await cdn.resolveGptCdnImage(srcUrl, deps), readyUrl);
  assert.deepEqual([downloads, uploads, lookups, polls], [2, 1, 2, 1]);
  await assert.rejects(cdn.resolveGptCdnImage(srcUrl, { ...deps, download: async () => ({ ok: false, code: "http_status", message: "fixture failure" }) }), /來源圖片讀取失敗/);
  // fileCreate may have succeeded despite an ambiguous network failure; lookup recovers it.
  existing = null;
  assert.equal(await cdn.resolveGptCdnImage(srcUrl, { ...deps, upload: async () => {
    existing = { id: "gid://shopify/MediaImage/2", fileStatus: "READY", image: { url: readyUrl } };
    return { ok: false, code: "SHOPIFY_ERROR", error: "fixture ambiguous failure" };
  }}), readyUrl);
  existing = null;
  await assert.rejects(cdn.resolveGptCdnImage(srcUrl, { ...deps, upload: async () => ({ ok: false, code: "SHOPIFY_ERROR", error: "fixture failure" }) }), /上傳失敗/);
  passed++;
  console.log("  ✓ GPT CDN：既有 CDN 跳過、內容去重、模擬成功／失敗／不明結果復原");
}
const fixtureDownload = async () => ({ ok: true, bytes: Buffer.from("fixture image bytes"), contentType: "image/jpeg", finalUrl: srcUrl });
const readyNode = { id: "fixture", fileStatus: "READY", image: { url: readyUrl } };
const duplicateFailure = { ok: false, code: "SHOPIFY_ERROR", error: "duplicate filename" };

check("GPT CDN：同名拒絕後輪詢索引，僅上傳一次", async () => {
  let lookups = 0, uploads = 0;
  const waits = [];
  assert.equal(await cdn.resolveGptCdnImage(srcUrl, {
    download: fixtureDownload,
    lookup: async () => ++lookups === 4 ? readyNode : null,
    upload: async () => { uploads++; return duplicateFailure; },
    wait: async (ms) => { waits.push(ms); }
  }), readyUrl);
  assert.deepEqual([lookups, uploads, waits], [4, 1, [1500, 1500]]);
});

check("GPT CDN：不同網址同內容的並行與後續批次共用快取", async () => {
  let uploads = 0, lookups = 0;
  const deps = {
    cache: cdn.createGptCdnUrlCache(), download: fixtureDownload,
    lookup: async () => { lookups++; return null; },
    upload: async () => { uploads++; return { ok: true, fileGid: readyNode.id }; },
    ready: async () => readyUrl, wait: async () => {}
  };
  assert.deepEqual(await Promise.all([
    cdn.resolveGptCdnImage(srcUrl, deps), cdn.resolveGptCdnImage(srcUrl + "?other", deps)
  ]), [readyUrl, readyUrl]);
  assert.equal(uploads, 1);
  assert.equal(await cdn.resolveGptCdnImage(srcUrl + "?later", deps), readyUrl);
  assert.deepEqual([uploads, lookups], [1, 1]);
});

check("GPT CDN：失敗快取清除、CONFIG 不輪詢", async () => {
  let uploads = 0, lookups = 0, waits = 0;
  const deps = {
    cache: cdn.createGptCdnUrlCache(), download: fixtureDownload,
    lookup: async () => { lookups++; return null; },
    upload: async () => ++uploads === 1 ? { ok: false, code: "CONFIG", error: "fixture config" } : { ok: true, fileGid: readyNode.id },
    ready: async () => readyUrl, wait: async () => { waits++; }
  };
  await assert.rejects(cdn.resolveGptCdnImage(srcUrl, deps), /上傳失敗.*fixture config/);
  assert.deepEqual([uploads, lookups, waits], [1, 1, 0]);
  assert.equal(await cdn.resolveGptCdnImage(srcUrl, deps), readyUrl);
  assert.deepEqual([uploads, lookups], [2, 2]);
});

check("GPT CDN：單次查詢例外繼續，多筆同名立即停止，輪詢上限", async () => {
  let lookups = 0, waits = 0;
  const deps = {
    download: fixtureDownload, upload: async () => duplicateFailure,
    wait: async (ms) => { assert.equal(ms, 1500); waits++; }
  };
  assert.equal(await cdn.resolveGptCdnImage(srcUrl, { ...deps, lookup: async () => {
    if (++lookups === 2) throw new Error("temporary lookup failure");
    return lookups === 3 ? readyNode : null;
  } }), readyUrl);
  assert.deepEqual([lookups, waits], [3, 1]);
  lookups = waits = 0;
  await assert.rejects(cdn.resolveGptCdnImage(srcUrl, { ...deps, lookup: async () => {
    if (++lookups === 2) throw new Error("Shopify 有多筆同名檔案，請人工確認");
    return null;
  } }), /多筆同名/);
  assert.deepEqual([lookups, waits], [2, 0]);
  lookups = waits = 0;
  await assert.rejects(cdn.resolveGptCdnImage(srcUrl, { ...deps, lookup: async () => { lookups++; return null; } }), /上傳失敗.*duplicate filename/);
  assert.deepEqual([lookups, waits], [11, 9]);
});

check("GPT CDN：快取過期與 500 筆上限", async () => {
  const expired = cdn.createGptCdnUrlCache(0);
  await expired.getOrCreate("key", async () => "first");
  assert.equal(await expired.getOrCreate("key", async () => "second"), "second");
  const cache = cdn.createGptCdnUrlCache();
  for (let i = 0; i < 501; i++) await cache.getOrCreate(String(i), async () => String(i));
  assert.equal(await cache.getOrCreate("500", async () => "miss"), "500");
  assert.equal(await cache.getOrCreate("0", async () => "evicted"), "evicted");
});

const { gptPrepareRetryDelay } = await import(pathToFileURL(path.join(root, "src/lib/csv/gptExportRetry.ts")).href);
check("GPT CDN：prepare 連線失敗與 5xx 重試，4xx、503 與上限停止", () => {
  for (const failure of [new TypeError("network"), 500, 502, 504, 599]) {
    assert.equal(gptPrepareRetryDelay(failure, 0), 4000);
    assert.equal(gptPrepareRetryDelay(failure, 1), 8000);
    assert.equal(gptPrepareRetryDelay(failure, 2), null);
  }
  for (const failure of [400, 401, 409, 429, 499, 503, new Error("other")]) {
    assert.equal(gptPrepareRetryDelay(failure, 0), null);
  }
});
check("GPT CDN：批次準備與最終 CSV 分離，無圖片 DB 寫入或刪除", () => {
  const route = read("src/app/api/exports/gpt-raw/route.ts");
  const list = read("src/components/listing/GptRawList.tsx");
  const helper = read("src/lib/csv/gptExportCdn.ts");
  assert.equal(cdn.GPT_CDN_BATCH_SIZE, 4);
  assert.match(route, /action === "plan"/);
  assert.match(route, /action === "prepare"/);
  assert.match(route, /verifyGptCdnProof/);
  assert.match(route, /buildGptRawCsv\(withGptCdnUrls\(products, urls\)\)/);
  assert.ok(route.indexOf("if (!url) return") < route.indexOf(".update({ gpt_exported_at:"));
  assert.doesNotMatch(route, /\.from\("product_images"\)\.update/);
  assert.doesNotMatch(helper, /\.remove\(|fileDelete|productCreate/);
  assert.match(helper, /SHOPIFY_PUBLISH_MOCK !== "false"/);
  assert.match(helper, /assertShopifyEnvironment\(\)/);
  assert.match(list, /action: "plan"/);
  assert.match(list, /action: "prepare"/);
  assert.match(list, /action: "export"/);
  assert.match(list, /start \+= plan.batchSize/);
});

const costFill = await import(pathToFileURL(path.join(root, "src/lib/csv/gptCostFill.ts")).href);
check("手填成本：全形／貨幣符號正規化與邊界驗證", () => {
  assert.equal(costFill.normalizeCny("  ￥１２３．４０  "), "123.40");
  assert.equal(costFill.normalizeCny("¥１２。５"), "12.5");
  assert.equal(costFill.parseCny("￥１２３．４０"), 123.4);
  for (const value of ["", "   ", "0.01", "-2", "1.001", "1000000", "abc"]) {
    assert.equal(costFill.parseCny(value), null, `invalid CNY: ${value}`);
  }
  assert.equal(costFill.parseCny("0.02"), 0.02);
  assert.equal(costFill.parseCny("999999"), 999999);
});
check("手填成本：空白與相同值不送，只送有效的實際變更", () => {
  assert.deepEqual(costFill.getCostChanges([
    { id: "a", cny_price: null }, { id: "b", cny_price: 12 }, { id: "c", cny_price: 5 }
  ], { a: "", b: "12.00", c: "6" }), {
    changes: [{ variantId: "c", cny: 6 }], invalid: false
  });
  assert.deepEqual(costFill.getCostChanges([{ id: "x", cny_price: null }], { x: "bad" }), {
    changes: [], invalid: true
  });
});
check("手填成本：確認旗標消除來源提醒、空成本提醒仍顯示，CSV 欄位取得款式成本", () => {
  assert.equal(gptPriceWarningsFromCosts("needs_confirmation", 12, [2, 3], true), "");
  assert.equal(gptPriceWarningsFromCosts("needs_confirmation", 12, [2, null], true), "部分款式沒抓到成本");
  const rows = parse(buildGptRawCsv([base("filled", { product_variants: [
    { id: "v1", sort_order: 0, option1_name: "顏色", option1_value: "藍", option2_value: null, option3_value: null, cny_price: 23.5 }
  ] })]));
  assert.equal(rows[1][20], "23.5");
  assert.equal(rows[1][14], "藍");
});

const costSave = await import(pathToFileURL(path.join(root, "src/lib/csv/gptCostSave.ts")).href);
check("手填成本 API 流程：外商品款式、封存與已上架整批拒絕且零寫入", async () => {
  async function run(draft, variants) {
    const writes = [];
    const repo = {
      getDraft: async () => ({ data: draft }),
      getVariants: async (_id, ids) => ({ data: ids ? variants.filter((v) => ids.includes(v.id)) : variants }),
      updateCost: async (...args) => { writes.push(args); return { data: [{ id: args[0] }], error: null }; },
      updateRawCapture: async () => { writes.push(["raw"]); return { error: null }; }
    };
    return { result: await costSave.saveGptCostsWorkflow(repo, { draftId: "d1", costs: [{ variantId: "v1", cny: 8 }], userId: "owner", canReview: false }), writes };
  }
  const own = { id: "d1", created_by: "owner", status: "pending_input", gpt_handoff_at: "now", shopify_product_id: null, raw_capture: {} };
  const foreign = await run(own, [{ id: "v2", draft_id: "d1", cny_price: null }]);
  assert.equal(foreign.result.ok, false); assert.equal(foreign.writes.length, 0);
  for (const draft of [{ ...own, status: "archived" }, { ...own, shopify_product_id: "shopify" }]) {
    const rejected = await run(draft, [{ id: "v1", draft_id: "d1", cny_price: null }]);
    assert.equal(rejected.result.ok, false); assert.equal(rejected.writes.length, 0);
  }
});
check("手填成本 API 流程：全填才確認並保留 raw_capture，部分填不確認", async () => {
  async function run(variants, raw_capture) {
    const writes = [], draft = { id: "d1", created_by: "owner", status: "pending_input", gpt_handoff_at: "now", shopify_product_id: null, raw_capture };
    const repo = {
      getDraft: async () => ({ data: draft }),
      getVariants: async (_id, ids) => ({ data: ids ? variants.filter((v) => ids.includes(v.id)) : variants }),
      updateCost: async (id, draftId, cny) => {
        writes.push({ id, draftId, cny });
        variants.find((variant) => variant.id === id && variant.draft_id === draftId).cny_price = cny;
        return { data: [{ id }], error: null };
      },
      updateRawCapture: async (_id, value) => { writes.push({ rawCapture: value }); return { error: null }; }
    };
    const result = await costSave.saveGptCostsWorkflow(repo, { draftId: "d1", costs: [{ variantId: "v1", cny: 8 }], userId: "owner", canReview: false });
    return { result, writes };
  }
  const raw = { client_meta: { keep: true }, server: { keep: "also" } };
  const complete = await run([{ id: "v1", draft_id: "d1", cny_price: null }, { id: "v2", draft_id: "d1", cny_price: 9 }], raw);
  assert.deepEqual(complete.result, { ok: true, saved: 1, confirmed: true });
  assert.deepEqual(complete.writes[1].rawCapture, { ...raw, server: { ...raw.server, variant_price_confirmed_at: complete.writes[1].rawCapture.server.variant_price_confirmed_at, variant_price_confirmed_by: "owner" } });
  const partial = await run([{ id: "v1", draft_id: "d1", cny_price: null }, { id: "v2", draft_id: "d1", cny_price: null }], raw);
  assert.deepEqual(partial.result, { ok: true, saved: 1, confirmed: false });
  assert.equal(partial.writes.length, 1);
});

await Promise.all(pendingChecks);
console.log(`PASS: ${passed} GPT-HANDOFF checks`);
