/**
 * VIDEO-SAVE verifier: product videos are saved to the computer when a page is captured.
 * Fake chrome.downloads and fast timers, no external I/O.
 * Run from repo root with: npm run verify:video-save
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

const CDN = "https://video-zb.cloudvideocdn.taobao.com/a/b/";
const clip = (name, sig = "1") => CDN + name + ".mp4?auth_key=" + sig;
const DONE = { state: "complete", mime: "video/mp4", fileSize: 5e6, exists: true };

/** `outcome(n)` gives the final item of the n-th download, or null to stay in progress. */
function harness({ outcome = () => DONE, response = { ok: true, status: "created", filled: {} }, payload } = {}) {
  const state = { store: { apiBaseUrl: "http://localhost:3000", captureToken: "t" },
    items: [], asked: [], removed: [], toasts: [], posts: 0, bodies: [] };
  let clock = 0;
  let onMessage;
  const chrome = {
    runtime: { id: "me", onMessage: { addListener(fn) { onMessage = fn; } }, onInstalled: { addListener() {} } },
    action: { onClicked: { addListener() {} }, async setPopup() {}, async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    storage: { local: {
      get(_keys, cb) { const copy = structuredClone(state.store); if (cb) cb(copy); return Promise.resolve(copy); },
      async set(value) { Object.assign(state.store, structuredClone(value)); }
    } },
    permissions: { async contains() { return true; } },
    tabs: {
      async query() { return [{ id: 7, url: "https://item.taobao.com/item.htm?id=1" }]; },
      async sendMessage(_id, msg) { state.toasts.push(msg.message); }
    },
    scripting: { async executeScript() { return [{ result: payload }]; } },
    downloads: {
      async download(options) {
        state.asked.push(options);
        const id = state.items.length;
        state.items.push({ id, state: "in_progress", polls: 0 });
        return id;
      },
      async search({ id }) {
        const item = state.items[id];
        if (!item) return [];
        if (item.state === "in_progress" && item.polls++ > 0) Object.assign(item, outcome(id) || {});
        return [{ ...item }];
      },
      async removeFile(id) { state.removed.push(id); }
    }
  };
  const ctx = { chrome, URL, structuredClone,
    setTimeout(fn, ms) { clock += ms; return setTimeout(fn, 0); },
    async fetch(_url, init) { state.posts++; state.bodies.push(JSON.parse(init.body)); if (response instanceof Error) throw response; return { status: 200, async json() { return response; } }; } };
  vm.createContext(ctx);
  vm.runInContext(read("extension/lib/saveVideo.js"), ctx);
  vm.runInContext(read("extension/lib/savePhotos.js"), ctx);
  vm.runInContext(read("extension/background.js"), ctx);
  const settle = async () => {
    for (let i = 0; i < 400; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return {
    state, settle, ctx, clock: () => clock,
    save: (video_urls, title = "大耳狗耳機架") => ctx.NestorySaveVideo.saveVideos({ title, video_urls }),
    click: async () => { await vm.runInContext("captureActiveTab()", ctx); await settle(); },
    send: (msg) => new Promise((resolve) => onMessage(msg, { id: "me", tab: { id: 7 } }, resolve))
  };
}

console.log("\n[V] 存影片");

await check("V1 存進潮巢影片資料夾、檔名用商品名＋編號、不跳另存視窗", async () => {
  const h = harness();
  const out = await h.save([clip("x"), clip("y")]);
  assert.deepEqual({ ...out }, { kind: "ok", line: "已存 2 支影片到「下載／潮巢影片」" });
  assert.deepEqual(h.state.asked.map((a) => a.filename),
    ["潮巢影片/大耳狗耳機架_1.mp4", "潮巢影片/大耳狗耳機架_2.mp4"]);
  assert.ok(h.state.asked.every((a) => a.saveAs === false && a.conflictAction === "uniquify"));
  assert.equal(Object.keys(h.state.store.savedVideos).length, 2);
});

await check("V2 只收影片檔；blob、串流、YouTube、其他副檔名都不下載；最多 3 支、去重", async () => {
  const h = harness();
  const list = h.ctx.NestorySaveVideo.listVideos([
    "blob:https://detail.tmall.com/abc", "https://a.com/live.m3u8", "https://www.youtube.com/watch?v=abcdefgh",
    "https://a.com/setup.exe", "file:///c:/x.mp4", null, clip("x", "1"), clip("x", "2"), clip("y"), clip("z"), clip("w")
  ]);
  assert.deepEqual(Array.from(list, (v) => v.key), ["/a/b/x.mp4", "/a/b/y.mp4", "/a/b/z.mp4"]);
  assert.equal(h.ctx.NestorySaveVideo.listVideos(undefined).length, 0);
});

await check("V3 沒影片：不提示、不下載", async () => {
  const h = harness();
  const out = await h.save(undefined);
  assert.equal(out, null);
  assert.equal(h.state.asked.length, 0);
});

await check("V4 同一支影片（網址簽章不同、換機房）不重複存", async () => {
  const h = harness();
  await h.save([clip("x", "1")]);
  const again = await h.save([clip("x", "2").replace("video-zb", "video-sh")]);
  assert.equal(again, null);
  assert.equal(h.state.asked.length, 1);
  h.state.items.length = 0; // 清掉 Chrome 下載紀錄，仍記得存過
  assert.equal(await h.save([clip("x", "3")]), null);
  assert.equal(h.state.asked.length, 1);
});

await check("V5 檔案已不在原位 → 再存一次；上次失敗 → 再試一次", async () => {
  const h = harness();
  await h.save([clip("x")]);
  h.state.items[0].exists = false;
  assert.ok((await h.save([clip("x")])).line.startsWith("已存 1 支"));
  let bad = true;
  const f = harness({ outcome: () => (bad ? { state: "interrupted", error: "SERVER_FORBIDDEN" } : DONE) });
  const first = await f.save([clip("x")]);
  assert.deepEqual({ ...first }, { kind: "warn", line: "1 支影片沒存成功（網站拒絕下載）" });
  assert.deepEqual(f.state.store.savedVideos, {});
  bad = false;
  assert.ok((await f.save([clip("x")])).line.startsWith("已存 1 支"));
});

await check("V6 拿到網頁或太小的檔 → 算失敗並移除假檔", async () => {
  for (const wrong of [{ mime: "text/html" }, { fileSize: 300 }, { fileSize: 0 }]) {
    const h = harness({ outcome: () => ({ ...DONE, ...wrong }) });
    assert.equal((await h.save([clip("x")])).line, "1 支影片沒存成功（拿到的不是影片）");
    assert.deepEqual(h.state.removed, [0]);
    assert.deepEqual(h.state.store.savedVideos, {});
  }
});

await check("V7 有成功有失敗要分開講；太久沒好會停止等待", async () => {
  const mixed = harness({ outcome: (n) => (n ? { state: "interrupted", error: "NETWORK_FAILED" } : DONE) });
  assert.equal((await mixed.save([clip("x"), clip("y")])).line,
    "已存 1 支影片到「下載／潮巢影片」，1 支影片沒存成功（網路中斷）");
  const slow = harness({ outcome: () => null });
  assert.equal((await slow.save([clip("x")])).line, "1 支影片還在下載");
  assert.equal(slow.clock(), 180000);
  assert.equal((await slow.save([clip("x")])).line, "1 支影片還在下載");
  assert.equal(slow.state.asked.length, 1);
});

await check("V8 檔名去掉 Windows 不能用的字、限長、空標題有預設", () => {
  const { safeName } = harness().ctx.NestorySaveVideo;
  assert.equal(safeName('  ../a\\b:c*?"<>|\u202e 米菲\n燈. '), "a b c 米菲 燈");
  assert.equal(Array.from(safeName("😀".repeat(60))).length, 40);
  assert.equal(safeName("..."), "商品");
  assert.equal(safeName(undefined), "商品");
});

console.log("\n[B] 接上擷取流程");

await check("B1 擷取成功：先顯示擷取結果、再顯示影片結果；最近結果附上影片", async () => {
  const h = harness({ payload: { title: "米菲燈", video_urls: [clip("x")] } });
  await h.click();
  assert.equal(h.state.posts, 1);
  const done = h.state.toasts.findIndex((t) => t.includes("✓ 已擷取"));
  const video = h.state.toasts.findIndex((t) => t.includes("✓ 已存 1 支影片到「下載／潮巢影片」：米菲燈"));
  assert.ok(done >= 0 && video > done, h.state.toasts.join(" / "));
  assert.ok(h.state.store.lastResult.line.endsWith("｜已存 1 支影片到「下載／潮巢影片」"));
  assert.equal(h.state.store.lastResult.ok, true);
});

await check("B2 送草稿失敗，影片照存；影片失敗，草稿照樣成功", async () => {
  const down = harness({ response: new Error("offline"), payload: { title: "T", video_urls: [clip("x")] } });
  await down.click();
  assert.equal(down.state.asked.length, 1);
  assert.equal(down.state.store.lastResult.ok, false);
  const blocked = harness({ payload: { title: "T", video_urls: [clip("x")] } });
  blocked.ctx.chrome.downloads.download = async () => { throw new Error("壞了"); };
  await blocked.click();
  assert.equal(blocked.state.store.lastResult.ok, true);
  assert.ok(blocked.state.toasts.at(-1).includes("⚠ 1 支影片沒存成功（壞了）"));
});

await check("B3 邊點邊記價格的送出也會存影片，而且不用等影片下載完才回覆", async () => {
  const h = harness({ outcome: () => null });
  const reply = await h.send({ type: "NESTORY_SUBMIT_RECORDED", payload: { title: "T", video_urls: [clip("x")] } });
  assert.equal(reply.ok, true);
  assert.equal(h.state.items[0].state, "in_progress");
});

await check("B5 沒影片也沒實拍圖：只有擷取結果，不多跳提示、最近結果不加字", async () => {
  for (const review_photos of [undefined, { product_id: "1", urls: [] }]) {
    const h = harness({ payload: { title: "T", review_photos } });
    await h.click();
    assert.equal(h.state.toasts.length, 2, h.state.toasts.join(" / ")); // 擷取中、已擷取
    assert.ok(!h.state.store.lastResult.line.includes("｜"));
  }
});

await check("B6 擷取時實拍圖直接存、跟影片合成一句；清單不送到 Nestory", async () => {
  const photo = "https://gw.alicdn.com/bao/uploaded/i2/O1CN01e_!!4611686018427381407-0-rate.jpg";
  const h = harness({
    outcome: () => ({ ...DONE, mime: "" }),
    payload: { title: "米菲燈", video_urls: [clip("x")], review_photos: { product_id: "12", urls: [photo] } }
  });
  await h.click();
  assert.ok(h.state.asked.some((a) => a.url === photo && a.filename === "實拍圖收集/米菲燈（12）/米菲燈_01.jpg"));
  assert.ok(h.state.toasts.at(-1).includes("✓ 已存 1 支影片到「下載／潮巢影片」；已存 1 張實拍圖到「實拍圖收集」：米菲燈"));
  assert.equal(h.state.bodies.length, 1);
  assert.equal("review_photos" in h.state.bodies[0], false);
});

await check("B4 取消、開始記價、解析失敗：不下載", async () => {
  for (const payload of [{ __nestory_cancelled: "cancel" }, { __nestory_recording: "started" }, { __nestory_error: "x" }]) {
    const h = harness({ payload });
    await h.click();
    assert.equal(h.state.asked.length, 0);
  }
});

console.log("\n[G] 註冊");

await check("G1 只在背景執行、權限只多 downloads、已註冊", () => {
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting", "storage", "downloads"]);
  const bg = read("extension/background.js");
  assert.ok(bg.includes('importScripts("lib/saveVideo.js")'));
  assert.ok(!bg.slice(bg.indexOf("CAPTURE_FILES = ["), bg.indexOf("];")).includes("saveVideo"));
  assert.equal(JSON.parse(read("package.json")).scripts["verify:video-save"], "node scripts/verify-video-save.mjs");
  assert.ok(read("scripts/verify-all.mjs").includes("scripts/verify-video-save.mjs"));
});

console.log(`\nverify-video-save: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
