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

function collector() {
  const ctx = { URL };
  vm.createContext(ctx);
  vm.runInContext(read("extension/lib/collectPhotos.js"), ctx);
  return ctx.NestoryCap;
}
const image = (src, dataSrc = null, currentSrc = "") =>
  ({ src, currentSrc, getAttribute: (name) => (name === "data-src" ? dataSrc : null) });
function collect(images, href = PAGE, earlier) {
  const found = collector().collectReviewPhotos({ images }, href, earlier);
  return found && { product_id: found.product_id, urls: Array.from(found.urls) };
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
  const save = async (urls, title = "米菲拍拍燈", product_id = "1048595732857") => {
    const out = await ctx.NestorySavePhotos.savePhotos({ product_id, urls: [].concat(urls) }, title);
    return out && { ...out };
  };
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

await check("C4 收頁面上所有評論圖：去重、還沒捲到的（data-src）也收、先前看過的保留", () => {
  const B = A.replace("eCl7", "bbbb"), C = A.replace("eCl7", "cccc");
  const images = [
    image(CDN + A + "_960x960.jpg_.webp"), image(CDN + A + "_400x400.jpg"),
    image("data:image/gif;base64,AA", "//gw.alicdn.com/bao/uploaded/i2/" + B + "_400x400.jpg"),
    image(CDN + "main-0-item_pic.jpg")
  ];
  assert.deepEqual(collect(images), { product_id: "1048595732857", urls: [CDN + A, CDN + B] });
  const earlier = { product_id: "1048595732857", urls: [CDN + C, CDN + A] };
  assert.deepEqual(collect(images, PAGE, earlier).urls, [CDN + C, CDN + A, CDN + B]);
  assert.deepEqual(collect(images, PAGE.replace("1048", "9"), earlier).urls, [CDN + A, CDN + B]); // 別的商品
});

await check("C5 只在有商品編號的淘寶／天貓頁收", () => {
  const images = [image(CDN + A)];
  assert.equal(collect(images, "https://item.taobao.com/item.htm?id=1").urls.length, 1);
  assert.deepEqual(collect([]).urls, []);
  for (const href of ["https://detail.tmall.com/item.htm", "https://shopee.tw/x?id=1", "https://nottaobao.com/?id=1", "x"]) {
    assert.equal(collect(images, href), null, href);
  }
});

console.log("\n[S] 存檔");
const B = A.replace("eCl7", "zzzz");
const saved = (n) => ({ kind: "ok", line: "已存 " + n + " 張實拍圖到「實拍圖收集」" });

await check("S1 存進「名稱（商品編號）」、連號、不跳另存視窗", async () => {
  const h = worker();
  assert.deepEqual(await h.save([CDN + A, CDN + B]), saved(2));
  assert.deepEqual(h.state.asked.map((a) => a.filename).sort(), [
    "實拍圖收集/米菲拍拍燈（1048595732857）/米菲拍拍燈_01.jpg",
    "實拍圖收集/米菲拍拍燈（1048595732857）/米菲拍拍燈_02.jpg"
  ]);
  assert.ok(h.state.asked.every((a) => a.saveAs === false && a.conflictAction === "uniquify"));
  assert.deepEqual(h.state.store.savedReviewPhotos["1048595732857"].keys.toSorted(), [A, B].toSorted());
});

await check("S2 再擷取：存過的跳過、只存新的、沿用同一個資料夾；都存過或沒有圖就不出聲", async () => {
  const h = worker();
  await h.save(CDN + A);
  assert.equal(await h.save(CDN + A), null);
  assert.equal(await h.save([]), null);
  assert.deepEqual(await h.save([CDN + A, CDN + B], "淘寶改了標題"), saved(1));
  assert.equal(h.state.asked.length, 2);
  assert.equal(h.state.asked[1].filename, "實拍圖收集/米菲拍拍燈（1048595732857）/米菲拍拍燈_02.jpg");
});

await check("S3 還在存的時候又擷取一次：同一張不會存兩份", async () => {
  const h = worker();
  const [first, second] = await Promise.all([h.save([CDN + A, CDN + B]), h.save([CDN + A, CDN + B])]);
  assert.deepEqual([first, second].filter(Boolean), [saved(2)]);
  assert.equal(h.state.asked.length, 2);
});

await check("S4 名稱去掉不能用的字、不能跳出資料夾、取標題前 20 字；空標題有預設", async () => {
  const names = [];
  for (const title of ["../..\\a:b?", "  ", "一二三四五六七八九十".repeat(3)]) {
    const h = worker();
    await h.save(CDN + A, title);
    names.push(h.state.asked[0].filename.split("/")[1]);
  }
  assert.deepEqual(names, ["a b（1048595732857）", "商品（1048595732857）", "一二三四五六七八九十".repeat(2) + "（1048595732857）"]);
});

await check("S5 不是評論圖、不是 https、商品編號不對：不下載", async () => {
  const h = worker();
  for (const args of [["https://evil.com/" + A], [CDN + "setup.exe"], [CDN.replace("https", "http") + A],
    [CDN + A, "x", "../1"], [CDN + A, "x", ""]]) assert.equal(await h.save(...args), null);
  assert.equal(h.state.asked.length, 0);
});

await check("S6 失敗不記成存過，再擷取會補存；拿到網頁或太小的檔會移除", async () => {
  let bad = true;
  const h = worker(() => (bad ? { state: "interrupted", error: "SERVER_FORBIDDEN" } : DONE));
  assert.deepEqual(await h.save(CDN + A),
    { kind: "warn", line: "1 張實拍圖沒存成功（網站拒絕下載），再擷取一次會補存" });
  bad = false;
  assert.deepEqual(await h.save(CDN + A), saved(1));
  for (const wrong of [{ mime: "text/html" }, { fileSize: 300 }]) {
    const w = worker(() => ({ ...DONE, ...wrong }));
    assert.ok((await w.save(CDN + A)).line.includes("拿到的不是圖片"));
    assert.deepEqual(w.state.removed, [0]);
  }
});

await check("S7 太久沒好：取消，不留在背景重複存", async () => {
  const h = worker(() => ({ state: "in_progress" }));
  assert.ok((await h.save(CDN + A)).line.includes("下載太久"));
  assert.deepEqual(h.state.cancelled, [0]);
});

console.log("\n[G] 註冊與界線");

await check("G1 不點、不捲、不向商店發請求；沒有新權限；沒有另外的選項", () => {
  const page = read("extension/lib/collectPhotos.js");
  assert.ok(!/\.click\(|scrollTo|scrollBy|scrollIntoView|scrollTop|fetch\(|XMLHttpRequest|userName|avatar--|createElement/.test(page));
  assert.deepEqual(JSON.parse(read("extension/manifest.json")).permissions, ["activeTab", "scripting", "storage", "downloads"]);
  const bg = read("extension/background.js");
  const files = bg.slice(bg.indexOf("CAPTURE_FILES = ["), bg.indexOf("];"));
  assert.ok(files.includes("lib/collectPhotos.js") && !files.includes("savePhotos"));
  assert.ok(bg.indexOf('importScripts("lib/saveVideo.js")') < bg.indexOf('importScripts("lib/savePhotos.js")'));
  assert.ok(!read("extension/content/capture.js").includes("收集評論實拍圖"));
  assert.ok(read("scripts/verify-all.mjs").includes("scripts/verify-review-photos.mjs"));
});

console.log(`\nverify-review-photos: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
