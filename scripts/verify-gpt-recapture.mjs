/**
 * GPT-RECAPTURE verifier (spec §9): real import / CSV modules against an in-memory database.
 * Image downloads are stubbed; no network, no real database.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
register(pathToFileURL(path.join(root, "scripts/publish-guard-loader.mjs")).href);
// Later hooks run first: swap the remote image downloader for an in-memory one.
const stub = "data:text/javascript,export const fetchServerImage = (url) => globalThis.__fetchImage(url);";
register("data:text/javascript," + encodeURIComponent(
  `export async function resolve(s, c, n) { return s === "@/lib/images/fetchServerImage" ? { url: ${JSON.stringify(stub)}, shortCircuit: true } : n(s, c); }`
));
const fetched = [];
const failing = new Set();
globalThis.__fetchImage = async (url) => {
  fetched.push(url);
  return failing.has(url)
    ? { ok: false, message: "fixture failure" }
    : { ok: true, bytes: Buffer.from(url), contentType: "image/jpeg" };
};

const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const { createCaptureDraft, completeCaptureDraftImages } = await load("src/lib/import/createCaptureDraft.ts");
const { completeGptRecaptureImages } = await load("src/lib/import/gptRecapture.ts");
const { buildGptRawCsv, GPT_RAW_HEADERS } = await load("src/lib/csv/gptRawExport.ts");

// ───────────── fake database ─────────────
function makeDb() {
  const tables = { product_drafts: [], product_variants: [], product_images: [] };
  const writes = [];
  const fail = new Set();
  let seq = 0;
  let clock = 0;
  const nextId = (table) => table === "product_drafts"
    ? `abc${String(++seq).padStart(3, "0")}00-0000-4000-8000-000000000000`
    : `${table}-${++seq}`;
  const clone = (v) => structuredClone(v);
  function builder(table) {
    const state = { op: "select", payload: null, filters: [] };
    const match = (row) => state.filters.every((f) => f(row));
    const run = () => {
      if (fail.has(`${table}.${state.op}`)) return { data: null, error: { message: "fixture " + state.op + " failure" } };
      if (state.op === "insert") {
        const rows = (Array.isArray(state.payload) ? state.payload : [state.payload]).map((row) => ({
          id: nextId(table),
          ...(table === "product_drafts"
            ? { created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString(), shopify_product_id: null, gpt_handoff_at: null, gpt_exported_at: null }
            : {}),
          ...clone(row)
        }));
        tables[table].push(...rows);
        writes.push({ table, op: "insert", count: rows.length });
        return { data: clone(rows), error: null };
      }
      const hits = tables[table].filter(match);
      if (state.op === "update") {
        hits.forEach((row) => Object.assign(row, clone(state.payload)));
        writes.push({ table, op: "update", patch: clone(state.payload) });
        return { data: clone(hits), error: null };
      }
      if (state.op === "delete") {
        tables[table] = tables[table].filter((row) => !match(row));
        writes.push({ table, op: "delete", count: hits.length });
        return { data: null, error: null };
      }
      return {
        data: clone(hits.map((row) => ({ ...row, detail_image_urls: row.raw_capture?.payload?.detail_image_urls }))),
        error: null,
        count: hits.length
      };
    };
    const q = {
      select() { return q; },
      insert(payload) { state.op = "insert"; state.payload = payload; return q; },
      update(payload) { state.op = "update"; state.payload = payload; return q; },
      delete() { state.op = "delete"; return q; },
      eq(column, value) { state.filters.push((r) => r[column] === value); return q; },
      is(column, value) { state.filters.push((r) => (r[column] ?? null) === value); return q; },
      in(column, values) { state.filters.push((r) => values.includes(r[column])); return q; },
      or() { return q; }, neq() { return q; }, not() { return q; }, order() { return q; }, limit() { return q; },
      async maybeSingle() { const r = run(); return { ...r, data: r.data?.[0] ?? null }; },
      async single() { const r = run(); return { ...r, data: r.data?.[0] ?? null }; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); }
    };
    return q;
  }
  const db = {
    from: builder,
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: (p) => ({ data: { publicUrl: "https://store.test/" + p } }) }) }
  };
  return { db, tables, writes, fail };
}

// ───────────── fixtures ─────────────
const URL_ = "https://item.taobao.com/item.htm?id=900000000001";
const img = (name) => `https://img.alicdn.com/imgextra/O1CN01${name}_!!1.jpg`;
const flat = (sku, value, stock = "in_stock", over = {}) => ({
  sku, option1_name: "颜色分类", option1_value: value, cny_price: 39, price_source: "ice.sku2info",
  source_stock_status: stock, source_quantity: stock === "sold_out" ? 0 : 10, ...over
});
const body = (flats, over = {}) => ({
  source_url: URL_, source_platform: "淘寶", title: "玉见光变 水笔", price_cny: 39, variants_flat: flats,
  main_image_urls: [img("main1"), img("main2")], detail_image_urls: [img("det1")], ...over
});
const BASE = [
  flat("1000001", "白玉"), flat("1000002", "月白"), flat("1000003", "青瓷"), flat("1000004", "碧海"),
  flat("1000005", "松烟", "sold_out"), flat("1000006", "桃霏", "sold_out")
];
const withStock = (flats, stock) => flats.map((f) => stock[f.sku] ? flat(f.sku, f.option1_value, stock[f.sku]) : f);
const RESTOCKED = withStock(BASE, { "1000005": "in_stock", "1000006": "in_stock", "1000004": "sold_out" });

async function setup(first = body(BASE), { handoff = true, exported = true, published = false, images = false } = {}) {
  const fake = makeDb();
  const capture = (b) => createCaptureDraft({ serviceSupabase: fake.db, userId: "u1", body: b, deferImages: true });
  const created = await capture(first);
  assert.equal(created.status, "created");
  if (images) await completeCaptureDraftImages({ serviceSupabase: fake.db, userId: "u1", draftId: created.draft_id, body: first });
  const draft = fake.tables.product_drafts[0];
  if (handoff) draft.gpt_handoff_at = "2026-12-01T00:00:00.000Z";
  if (exported) draft.gpt_exported_at = "2026-12-02T00:00:00.000Z";
  if (published) draft.shopify_product_id = "gid://shopify/Product/1";
  fake.writes.length = 0;
  fetched.length = 0;
  return { ...fake, capture, draft: () => fake.tables.product_drafts[0], variants: () => fake.tables.product_variants };
}
const record = (s) => s.draft().raw_capture.server.gpt_recapture;
const excludedNames = (s) => s.draft().raw_capture.server.excluded_variants.map((e) => e.label);
const named = (s, value) => s.variants().find((v) => v.option1_value === value);
const identity = (rows) => rows.map((v) => [v.id, v.sku, v.option1_value]);

let passed = 0;
async function check(name, fn) {
  failing.clear();
  await fn();
  passed++;
  console.log("  ✓ " + name);
}

await check("1 玉見光變：加回 2 款補貨、舊 4 款 id/SKU 不變、碧海售完、回待匯出、排除清空", async () => {
  const s = await setup();
  const before = identity(s.variants());
  assert.equal(before.length, 4);
  const result = await s.capture(body(RESTOCKED));
  assert.equal(result.status, "refreshed");
  assert.match(result.message, /^已放回「待匯出」：補貨 2 款（松煙、桃霏）、1 款售完（碧海）$/);
  assert.deepEqual(identity(s.variants()).slice(0, 4), before);
  assert.equal(s.variants().length, 6);
  assert.deepEqual(record(s).added.map((a) => [a.label, a.kind]), [["松煙", "restock"], ["桃霏", "restock"]]);
  assert.deepEqual(record(s).sold_out, ["碧海"]);
  assert.equal(record(s).previous_exported_at, "2026-12-02T00:00:00.000Z");
  assert.equal(s.draft().gpt_exported_at, null);
  assert.notEqual(s.draft().gpt_handoff_at, "2026-12-01T00:00:00.000Z");
  assert.deepEqual(excludedNames(s), []);
  assert.equal(new Set(s.variants().map((v) => v.sku)).size, 6);
  assert.ok(s.variants().every((v) => !("image_url" in v) && v.option1_name === "款式"));
  assert.deepEqual(named(s, "松煙").source_options.values[0], "松烟");
  assert.equal(named(s, "碧海").source_options.stock.status, "sold_out");
  assert.deepEqual(s.draft().variant_dimensions[0].values, ["白玉", "月白", "青瓷", "碧海", "松煙", "桃霏"]);
});

await check("2 閃耀鎏金：補品牌規格與庫存變化兩者都寫入（GPT 與一般草稿）", async () => {
  const second = body(withStock(BASE, { "1000001": "sold_out" }), { params: { 品牌: "Swirlz", 材質: "樹脂" } });
  const gpt = await setup();
  const result = await gpt.capture(second);
  assert.equal(result.status, "refreshed");
  assert.match(gpt.draft().spec_text, /材質/);
  assert.ok(gpt.draft().product_brand);
  assert.equal(named(gpt, "白玉").source_options.stock.status, "sold_out");
  assert.ok(record(gpt).fields_filled.includes("品牌") && record(gpt).fields_filled.includes("規格"));
  assert.match(result.message, /已補.*品牌/);

  const plain = await setup(body(BASE), { handoff: false, exported: false });
  const updated = await plain.capture(second);
  assert.equal(updated.status, "updated");
  assert.match(updated.message, /^已補上空白欄位：.*；已更新 1 款庫存狀態$/);
  assert.equal(named(plain, "白玉").source_options.stock.status, "sold_out");
});

await check("3 刪掉的款式不回來（含售完再補貨）、非商品選項不回來、全新 sku 標 new", async () => {
  const s = await setup();
  s.tables.product_variants = s.variants().filter((v) => v.option1_value !== "月白");
  const extra = [...BASE, flat("1000007", "紫藤"), flat("1000008", "补差价专拍")];
  const result = await s.capture(body(extra));
  assert.equal(result.status, "refreshed");
  assert.equal(named(s, "月白"), undefined);
  assert.equal(s.variants().length, 4);
  assert.deepEqual(record(s).added.map((a) => [a.label, a.kind]), [["紫藤", "new"]]);
  assert.match(named(s, "紫藤").sku, /^NS-ABC001-/);
  assert.equal(new Set(s.variants().map((v) => v.sku)).size, 4);
  // deleted 款式 goes sold out, then comes back
  await s.capture(body(withStock(extra, { "1000002": "sold_out", "1000001": "sold_out" })));
  assert.ok(!excludedNames(s).some((label) => label.includes("月")));
  await s.capture(body(extra));
  assert.equal(named(s, "月白"), undefined);
});

await check("4 沒有變動：0 次寫入、exists", async () => {
  const s = await setup();
  const result = await s.capture(body(BASE));
  assert.equal(result.status, "exists");
  assert.equal(result.message, "之前已抓過，這次沒有變動");
  assert.equal(s.writes.length, 0);
  assert.equal(result.recaptureImages, undefined);
  await s.capture(body(RESTOCKED));
  s.writes.length = 0;
  assert.equal((await s.capture(body(RESTOCKED))).status, "exists");
  assert.equal(s.writes.length, 0);
});

await check("5 只有新圖：回待匯出、舊圖與刪過的圖不重抓、失敗不進 payload、排序接續、款式圖有綁", async () => {
  const s = await setup(body(BASE), { images: true });
  assert.equal(s.tables.product_images.length, 3);
  s.tables.product_images = s.tables.product_images.filter((i) => !(i.image_type === "main" && i.sort_order === 0));
  failing.add(img("det9"));
  const second = body([...BASE, flat("1000007", "紫藤", "in_stock", { image_url: img("sku7") })], {
    main_image_urls: [img("main1"), img("main2"), img("main3")],
    detail_image_urls: [img("det1"), img("det2"), img("det9")]
  });
  const result = await s.capture(second);
  assert.deepEqual(result.recaptureImages.main, [img("main3")]);
  assert.deepEqual(result.recaptureImages.detail, [img("det2"), img("det9")]);
  assert.match(result.message, /新增 1 款（紫藤）、新圖 3 張/);
  await completeGptRecaptureImages({ serviceSupabase: s.db, userId: "u1", draftId: s.draft().id, job: result.recaptureImages });
  assert.deepEqual([...fetched].sort(), [img("det2"), img("det9"), img("main3"), img("sku7")].sort());
  const of = (type) => s.tables.product_images.filter((i) => i.image_type === type);
  assert.deepEqual(of("main").map((i) => i.sort_order), [1, 2]);
  assert.deepEqual(of("detail").map((i) => i.sort_order), [0, 1]);
  assert.equal(named(s, "紫藤").image_id, of("variant")[0].id);
  const payload = s.draft().raw_capture.payload;
  assert.ok(payload.detail_image_urls.includes(img("det2")) && !payload.detail_image_urls.includes(img("det9")));
  assert.deepEqual(record(s).new_main_image_ids, [of("main")[1].id]);
  assert.deepEqual(record(s).new_detail_image_ids, [of("detail")[1].id]);
  assert.match(s.draft().warnings.join(""), /圖片代抓失敗/);
  // images only, and the failed URL is retried
  failing.clear();
  const retry = await s.capture(second);
  assert.equal(retry.status, "refreshed");
  assert.deepEqual([retry.recaptureImages.main, retry.recaptureImages.detail], [[], [img("det9")]]);

  const blank = await setup(body(BASE, { main_image_urls: [], detail_image_urls: [] }));
  assert.equal((await blank.capture(body(BASE))).status, "exists");
});

await check("6 還沒匯出又重抓會合併；從沒匯出過不寫 gpt_recapture", async () => {
  const s = await setup();
  await s.capture(body(RESTOCKED));
  const dearer = withStock(BASE, { "1000005": "sold_out", "1000006": "in_stock" })
    .map((f) => f.sku === "1000001" ? { ...f, cny_price: 45 } : f);
  await s.capture(body(dearer));
  assert.deepEqual(record(s).added.map((a) => a.label), ["松煙", "桃霏"]);
  assert.deepEqual(record(s).sold_out, ["松煙"]);
  assert.deepEqual(record(s).back_in_stock, ["碧海"]);
  assert.deepEqual(record(s).price_changes, [{ label: "白玉", from: 39, to: 45 }]);
  assert.equal(record(s).previous_exported_at, "2026-12-02T00:00:00.000Z");
  await s.capture(body(dearer.map((f) => f.sku === "1000001" ? { ...f, cny_price: 39 } : f)));
  assert.deepEqual(record(s).price_changes, []);

  const never = await setup(body(BASE), { exported: false });
  assert.equal((await never.capture(body(RESTOCKED))).status, "refreshed");
  assert.equal(record(never), undefined);
  assert.equal(never.variants().length, 6);
  assert.notEqual(never.draft().gpt_handoff_at, "2026-12-01T00:00:00.000Z");
});

await check("7 軸數改變：不加款式、有提示、同樣版型不重複提示", async () => {
  const s = await setup();
  const two = BASE.map((f, i) => ({ ...f, option2_name: "尺寸", option2_value: i % 2 ? "大" : "小", sku: "2" + f.sku }));
  const result = await s.capture(body(two));
  assert.match(result.message, /規格分類改了，請看來源頁/);
  assert.equal(record(s).axis_changed, true);
  assert.equal(s.variants().length, 4);
  assert.deepEqual(record(s).removed, []);
  s.writes.length = 0;
  assert.equal((await s.capture(body(two))).status, "exists");
  assert.equal(s.writes.length, 0);
});

await check("8 價格變動只回報；加入沒成本的款式需確認", async () => {
  const s = await setup();
  s.variants().forEach((v) => { v.cny_price = 39; v.cost_is_inherited = false; });
  Object.assign(s.draft().raw_capture.server, { variant_price_confirmed_at: "2026-12-02", price_confidence: "high" });
  const result = await s.capture(body(BASE.map((f) => f.sku === "1000001" ? { ...f, cny_price: 45 } : f)));
  assert.match(result.message, /1 款來源價格變動/);
  assert.equal(named(s, "白玉").cny_price, 39);
  assert.equal(s.draft().raw_capture.server.variant_price_confirmed_at, "2026-12-02");

  const noCost = flat("1000007", "紫藤", "in_stock", { cny_price: null, price_source: null });
  const unread = BASE.map((f) => f.sku === "1000001" ? { ...f, cny_price: null, price_source: null } : f);
  await s.capture(body([...unread, noCost]));
  const server = s.draft().raw_capture.server;
  assert.equal(server.variant_price_confirmed_at, undefined);
  assert.equal(server.price_requires_confirmation, true);
  assert.equal(server.price_confidence, "needs_confirmation");
  // the earlier source price survives a capture that could not read it
  assert.equal(s.draft().raw_capture.payload.variants_flat.find((f) => f.sku === "1000001").cny_price, 45);
});

await check("9 草稿寫入失敗：插入的款式刪掉、舊款式不動、recapture_failed", async () => {
  const s = await setup();
  const before = structuredClone(s.variants());
  s.fail.add("product_drafts.update");
  const result = await s.capture(body(RESTOCKED));
  assert.deepEqual([result.ok, result.error, result.status, result.message], [false, "recapture_failed", 500, "更新舊資料失敗，請再抓一次"]);
  assert.deepEqual(s.variants(), before);
  s.fail.clear();
  assert.equal((await s.capture(body(RESTOCKED))).status, "refreshed");
  assert.equal(s.variants().length, 6);
});

await check("10 CSV 三欄；沒更新的商品前 25 欄逐字不變、新三欄空白", async () => {
  const plain = {
    id: "plain1234567890", source_platform: "淘寶", source_url: "https://example.test/i", original_title: "原始標題",
    cny_price: 12, sku: "base-sku", product_images: [], product_variants: []
  };
  // Literal output of the exporter before this change.
  const BEFORE = '"plain123","淘寶","https://example.test/i","原始標題","","","","","","","","","","","","","","","","base-sku","12","","","不明",""';
  const lines = buildGptRawCsv([plain]).split("\r\n");
  assert.equal(lines[1], BEFORE + ',"","",""');
  assert.deepEqual(GPT_RAW_HEADERS.slice(25), ["更新狀態", "本次更新內容", "款式更新"]);

  const s = await setup(body(BASE), { images: true });
  const result = await s.capture(body(
    RESTOCKED.map((f) => f.sku === "1000001" ? { ...f, cny_price: 45 } : f),
    { main_image_urls: [img("main1"), img("main2"), img("main3")], detail_image_urls: [img("det1"), img("det2")] }
  ));
  await completeGptRecaptureImages({ serviceSupabase: s.db, userId: "u1", draftId: s.draft().id, job: result.recaptureImages });
  const product = { ...s.draft(), product_images: s.tables.product_images, product_variants: s.variants() };
  const csv = buildGptRawCsv([product]);
  const rows = csv.slice(1).trim().split("\r\n").map((line) => line.slice(1, -1).split('","'));
  assert.ok(rows.slice(1).every((row) => row[25] === "更新既有商品，不要新建"));
  for (const line of ["補貨 2 款（松煙、桃霏）", "新主圖：主圖3", "新詳情圖：詳情圖2", "1 款售完（碧海）", "來源價格變動：白玉 39→45"]) {
    assert.ok(rows[1][26].split("\n").includes(line), line + " missing in " + rows[1][26]);
  }
  assert.ok(rows.slice(2).every((row) => row[26] === ""));
  assert.deepEqual(rows.slice(1).map((row) => row[27]), ["", "", "", "售完", "補貨", "補貨"]);
});

await check("11 已上架、未送 GPT 的草稿不走新流程", async () => {
  for (const options of [{ published: true }, { handoff: false, exported: false }]) {
    const s = await setup(body(BASE), options);
    const { gpt_handoff_at, gpt_exported_at } = s.draft();
    await s.capture(body(RESTOCKED, { title: "新標題", main_image_urls: [img("main9")] }));
    assert.equal(s.variants().length, 4);
    assert.equal(record(s), undefined);
    assert.deepEqual([s.draft().gpt_handoff_at, s.draft().gpt_exported_at], [gpt_handoff_at, gpt_exported_at]);
    assert.equal(s.draft().taobao_title, "玉见光变 水笔");
  }
});

await check("12 新的售完列進排除清單（不重排匯出），下次有貨標 restock", async () => {
  const s = await setup();
  const result = await s.capture(body([...BASE, flat("1000007", "紫藤", "sold_out")]));
  assert.equal(result.status, "exists");
  assert.equal(s.draft().gpt_exported_at, "2026-12-02T00:00:00.000Z");
  assert.ok(excludedNames(s).some((label) => label.includes("紫藤")));
  assert.equal(s.variants().length, 4);
  await s.capture(body([...BASE, flat("1000007", "紫藤")]));
  assert.deepEqual(record(s).added.map((a) => [a.label, a.kind]), [["紫藤", "restock"]]);
  assert.ok(!excludedNames(s).some((label) => label.includes("紫藤")));
});

await check("標題更新、清單畫面與 route 接線", async () => {
  const s = await setup();
  const result = await s.capture(body(BASE, { title: "玉见光变 水笔 新色" }));
  assert.match(result.message, /標題更新/);
  assert.equal(s.draft().taobao_title, "玉见光变 水笔 新色");
  assert.equal(s.draft().original_title, "玉见光变 水笔 新色");
  const list = fs.readFileSync("src/components/listing/GptRawList.tsx", "utf8");
  assert.ok(list.includes('data-testid="gpt-recapture-chip"') && list.includes('data-testid="gpt-recapture-summary"'));
  const route = fs.readFileSync("src/app/api/import/product-page/route.ts", "utf8");
  assert.match(route, /delete payload\.recaptureImages/);
  assert.match(route, /completeGptRecaptureImages/);
});

console.log(`PASS: ${passed} GPT-RECAPTURE checks`);
