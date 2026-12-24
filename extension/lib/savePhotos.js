/**
 * REVIEW-PHOTOS: save the buyer photos of a captured page to Downloads/實拍圖收集/<name>（<product id>）.
 * Runs in the service worker only. On the owner's computer that folder is a junction to
 * Pictures\實拍圖收集. Loaded after saveVideo.js, whose helpers it reuses.
 */
(function (root) {
  var FOLDER = "實拍圖收集";
  var STORE_KEY = "savedReviewPhotos";
  var POLL_MS = 500;
  var MAX_WAIT_MS = 120000;
  var MIN_BYTES = 2048;
  var PARALLEL = 3;
  var shared = root.NestorySaveVideo;

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /** Only full-size review photos on Alibaba's image hosts, whatever the page asked for. */
  function checkedPhoto(raw) {
    try {
      var url = new URL(String(raw || ""));
      var match = /\/([^/]+[!-]\d-rate(?:_[a-z]+)?\.(jpe?g|png|webp|gif))$/i.exec(url.pathname);
      if (url.protocol !== "https:" || !/\.(alicdn|taobaocdn|tbcdn)\.(com|cn)$/.test(url.hostname) || !match) {
        return null;
      }
      return { url: url.origin + url.pathname, key: match[1], ext: match[2].toLowerCase() };
    } catch (_e) {
      return null;
    }
  }

  // Photos are saved three at a time; change the shared record one step after another.
  var queue = Promise.resolve();
  function updateRecord(productId, change) {
    var step = queue.then(async function () {
      var data = await chrome.storage.local.get([STORE_KEY]);
      var all = (data && data[STORE_KEY]) || {};
      var record = all[productId] || { name: "", next: 1, keys: [] };
      var result = change(record);
      all[productId] = record;
      var value = {};
      value[STORE_KEY] = all;
      await chrome.storage.local.set(value);
      return result;
    });
    queue = step.catch(function () {});
    return step;
  }

  async function download(photo, filename) {
    var id = await chrome.downloads.download({
      url: photo.url,
      filename: filename,
      conflictAction: "uniquify",
      saveAs: false
    });
    for (var waited = 0; waited < MAX_WAIT_MS; waited += POLL_MS) {
      var item = await shared.findDownload(id);
      if (!item || item.state === "interrupted") {
        return { ok: false, reason: shared.failureReason(item && item.error) };
      }
      if (item.state === "complete") {
        if (/^(text\/|application\/)/i.test(item.mime || "") || (item.fileSize >= 0 && item.fileSize < MIN_BYTES)) {
          try { await chrome.downloads.removeFile(id); } catch (_e) {}
          return { ok: false, reason: "拿到的不是圖片" };
        }
        return { ok: true };
      }
      await wait(POLL_MS);
    }
    // Do not leave it running: a retry would then save the same photo twice.
    try { await chrome.downloads.cancel(id); } catch (_e2) {}
    return { ok: false, reason: "下載太久" };
  }

  async function saveOne(photo, name, productId) {
    try {
      var number = await updateRecord(productId, function (record) {
        record.name = name;
        return record.next++;
      });
      var result = await download(
        photo,
        FOLDER + "/" + name + "（" + productId + "）/" + name + "_" +
          String(number).padStart(2, "0") + "." + photo.ext
      );
      if (result.ok) {
        await updateRecord(productId, function (record) {
          if (record.keys.indexOf(photo.key) === -1) record.keys.push(photo.key);
        });
      }
      return result;
    } catch (err) {
      return { ok: false, reason: (err && err.message) || String(err) };
    }
  }

  // Photos being saved right now: a second capture of the same page must not save them twice.
  var inFlight = Object.create(null);

  /**
   * `found` comes from NestoryCap.collectReviewPhotos. Returns { kind, line }, or null when
   * there is nothing new to save. Photos saved before are skipped even if the file was deleted
   * since: the owner deletes the ones they do not want.
   * Never throws: a photo problem must not affect the product capture.
   */
  async function savePhotos(found, title) {
    try {
      var productId = String((found && found.product_id) || "");
      if (!/^\d{1,20}$/.test(productId) || !Array.isArray(found.urls)) return null;
      var photos = found.urls.map(checkedPhoto).filter(Boolean);
      if (!photos.length) return null;
      var data = await chrome.storage.local.get([STORE_KEY]);
      var record = (data && data[STORE_KEY] && data[STORE_KEY][productId]) || {};
      var savedBefore = record.keys || [];
      var waiting = photos.filter(function (photo) {
        if (savedBefore.indexOf(photo.key) !== -1 || inFlight[photo.key]) return false;
        return (inFlight[photo.key] = true);
      });
      if (!waiting.length) return null;

      // Keep using the folder this product already has, even if the shop changed the title.
      var name = record.name || shared.safeName(Array.from(String(title || "").trim()).slice(0, 20).join(""));
      var total = waiting.length;
      var failed = [];
      async function worker() {
        while (waiting.length) {
          var photo = waiting.shift();
          var result = await saveOne(photo, name, productId);
          delete inFlight[photo.key];
          if (!result.ok) failed.push(result.reason);
        }
      }
      var workers = [];
      for (var i = 0; i < PARALLEL; i++) workers.push(worker());
      await Promise.all(workers);

      var parts = [];
      if (total > failed.length) parts.push("已存 " + (total - failed.length) + " 張實拍圖到「" + FOLDER + "」");
      if (failed.length) {
        parts.push(failed.length + " 張實拍圖沒存成功（" + failed[0] + "），再擷取一次會補存");
      }
      return { kind: failed.length ? "warn" : "ok", line: parts.join("，") };
    } catch (err) {
      return { kind: "warn", line: "實拍圖沒存成功（" + ((err && err.message) || String(err)) + "）" };
    }
  }

  root.NestorySavePhotos = { savePhotos: savePhotos };
})(typeof self !== "undefined" ? self : globalThis);
