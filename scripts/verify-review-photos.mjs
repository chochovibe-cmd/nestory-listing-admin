/**
 * REVIEW-PHOTOS verifier: which images count as buyer photos, and how they are saved.
 * Fake chrome APIs and fast timers, no external I/O.
 * Run from repo root with: npm run verify:review-photos
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");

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

const PAGE = "https://detail.tmall.com/item.htm?id=1048595732857";
const CDN = "https://gw.alicdn.com/bao/uploaded/i2/";
const A = "O1CN01eCl7ZBybINI68gFc_!!4611686018427381407-0-rate.jpg";
const DONE = { state: "complete", mime: "image/jpeg", fileSize: 1.8e6 };

function collector(href = PAGE) {
  const ctx = { URL, location: new URL(href) };
  vm.createContext(ctx);
  vm.runInContext(read("extension/lib/collectPhotos.js"), ctx);
  return ctx.NestoryCap;
}

function worker(outcome = () => DONE) {
  const state = { store: {}, asked: [], items: [], removed: [], cancelled: [] };
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(state.store); },
      async set(value) { Object.assign(state.store, structuredClone(value)); }
    } },
    downloads: {
      async download(options) { state.asked.push(options); return state.items.push(outcome(state.asked.length - 1)) - 1; },
      async search({ id }) { return state.items[id] ? [state.items[id]] : []; },
      async removeFile(id) { state.removed.push(id); },
      async cancel(id) { state.cancelled.push(id); }
    }
  };
  const ctx = { chrome, URL, setTimeout: (fn) => setTimeout(fn, 0) };
  vm.createContext(ctx);
  vm.runInContext(read("extension/lib/saveVideo.js"), ctx);
  vm.runInContext(read("extension/lib/savePhotos.js"), ctx);
  const save = async (url, name = "米菲拍拍燈", product_id = "1048595732857") =>
    ({ ...(await ctx.NestorySavePhotos.savePhoto({ url, name, product_id })) });
  return { state, save };
}

console.log("\n[C] 認出評論圖");

await check("C1 各種尺寸尾巴都換回原圖，同一張圖同一個 key", () => {
  const { reviewPhotoFrom } = collector();
  for (const tail of ["", "_960x960.jpg_.webp", "_400x400.jpg", "_q50.jpg_.webp", "_.webp"]) {
    assert.deepEqual({ ...reviewPhotoFrom("//gw.alicdn.com/bao/uploaded/i2/" + A + tail, PAGE) }, { key: A, url: CDN + A });
  }
});

await check("C2 實況照片、HDR、舊格式、PNG 都認得", () => {
  const { reviewPhotoFrom } = collector();
  for (const name of [
    "O1CN01h16NKDhLGIJBb3AC~livephoto~_!!2519162670-0-rate_livephoto.jpg",
    "O1CN01P9TZuw1hiwz7dvoYF~hdr~_!!4611686018427384024-0-rate.jpg",
    "TB2abcXYZ_!!0-rate.jpg", "O1CN01x_!!123-2-rate.png"
  ]) assert.equal(reviewPhotoFrom(CDN + name + "_960x960.jpg_.webp", PAGE).key, name);
});

await check("C3 主圖、頭像、圖示、別的網站、空值都不收", () => {
  const { reviewPhotoFrom } = collector();
  for (const src of [
    CDN + "O1CN012sVfRC1wUUhL4eiTq_!!4611686018427386055-0-item_pic.jpg_460x460q90.jpg_.webp",
    CDN + "O1CN01gA54Py1tD8Xs6hUNs_!!6000000005867-0-userheaderimgshow.jpg_.webp",
    CDN + "O1CN012pqGiT1gp4XhKkkRs_!!6000000004190-2-tps-96-96.png",
    "https://evil.com/" + A, "https://alicdn.com.evil.com/" + A, "data:image/png;base64,AAAA", "", null
  ]) assert.equal(reviewPhotoFrom(src, PAGE), null, String(src));
});

await check("C4 只在有商品編號的淘寶／天貓頁提供", () => {
  assert.equal(collector().canCollectPhotos(), true);
  assert.equal(collector("https://item.taobao.com/item.htm?id=1").canCollectPhotos(), true);
  assert.equal(collector("https://detail.tmall.com/item.htm").canCollectPhotos(), false);
  assert.equal(collector("https://shopee.tw/x?id=1").canCollectPhotos(), false);
  assert.equal(collector("https://nottaobao.com/?id=1").canCollectPhotos(), false);
});

console.log("\n[S] 存檔");

await check("S1 存進「名稱（商品編號）」、連號、不跳另存視窗、記住存過的圖和名稱", async () => {
  const h = worker();
  const B = A.replace("eCl7", "zzzz");
  assert.deepEqual(await Promise.all([h.save(CDN + A), h.save(CDN + B)]), [{ ok: true }, { ok: true }]);
  assert.deepEqual(h.state.asked.map((a) => a.filename).sort(), [
    "實拍圖收集/米菲拍拍燈（1048595732857）/米菲拍拍燈_01.jpg",
    "實拍圖收集/米菲拍拍燈（1048595732857）/米菲拍拍燈_02.jpg"
  ]);
  assert.ok(h.state.asked.every((a) => a.saveAs === false && a.conflictAction === "uniquify"));
  const record = h.state.store.savedReviewPhotos["1048595732857"];
  assert.equal(record.name, "米菲拍拍燈");
  assert.deepEqual(record.keys.toSorted(), [A, B].toSorted());
});

await check("S2 名稱去掉不能用的字、不能跳出資料夾；空名稱有預設", async () => {
  const h = worker();
  await h.save(CDN + A, "../..\\a:b?");
  await h.save(CDN + A, "  ");
  assert.equal(h.state.asked[0].filename, "實拍圖收集/a b（1048595732857）/a b_01.jpg");
  assert.equal(h.state.asked[1].filename, "實拍圖收集/商品（1048595732857）/商品_02.jpg");
});

await check("S3 不是評論圖、不是 https、商品編號不對：不下載", async () => {
  const h = worker();
  for (const args of [["https://evil.com/" + A], [CDN + "setup.exe"], [CDN.replace("https", "http") + A],
    [CDN + A, "x", "../1"], [CDN + A, "x", ""]]) {
    assert.deepEqual(await h.save(...args), { ok: false, reason: "不是評論圖片" });
  }
  assert.equal(h.state.asked.length, 0);
});

await check("S4 失敗不記成存過；拿到網頁或太小的檔會移除", async () => {
  const refused = worker(() => ({ state: "interrupted", error: "SERVER_FORBIDDEN" }));
  assert.deepEqual(await refused.save(CDN + A), { ok: false, reason: "網站拒絕下載" });
  assert.deepEqual(refused.state.store.savedReviewPhotos["1048595732857"].keys, []);
  for (const wrong of [{ mime: "text/html" }, { fileSize: 300 }]) {
    const h = worker(() => ({ ...DONE, ...wrong }));
    assert.deepEqual(await h.save(CDN + A), { ok: false, reason: "拿到的不是圖片" });
    assert.deepEqual(h.state.removed, [0]);
  }
});

await check("S5 太久沒好：取消，不留在背景重複存", async () => {
  const h = worker(() => ({ state: "in_progress" }));
  assert.deepEqual(await h.save(CDN + A), { ok: false, reason: "下載太久" });
  assert.deepEqual(h.state.cancelled, [0]);
});

console.log("\n[G] 註冊與界線");

await check("G1 不點、不捲、不向商店發請求；沒有新權限；已註冊", () => {
  const panel = read("extension/lib/collectPhotos.js");
  assert.ok(!/\.click\(|scrollTo|scrollBy|scrollIntoView|scrollTop|fetch\(|XMLHttpRequest|userName|avatar--/.test(panel));
  assert.deepEqual(JSON.parse(read("extension/manifest.json")).permissions, ["activeTab", "scripting", "storage", "downloads"]);
  const bg = read("extension/background.js");
  const files = bg.slice(bg.indexOf("CAPTURE_FILES = ["), bg.indexOf("];"));
  assert.ok(files.includes("lib/collectPhotos.js") && !files.includes("savePhotos"));
  assert.ok(bg.indexOf('importScripts("lib/saveVideo.js")') < bg.indexOf('importScripts("lib/savePhotos.js")'));
  assert.ok(read("extension/content/capture.js").includes('["photos", "收集評論實拍圖"]'));
  assert.ok(read("scripts/verify-all.mjs").includes("scripts/verify-review-photos.mjs"));
});

console.log(`\nverify-review-photos: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
