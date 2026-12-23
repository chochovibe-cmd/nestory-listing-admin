/**
 * REVIEW-PHOTOS: save one buyer photo to Downloads/實拍圖收集/<name>（<product id>）.
 * Runs in the service worker only, one message per photo. On the owner's computer that folder
 * is a junction to Pictures\實拍圖收集. Loaded after saveVideo.js, whose helpers it reuses.
 */
(function (root) {
  var FOLDER = "實拍圖收集";
  var STORE_KEY = "savedReviewPhotos";
  var POLL_MS = 500;
  var MAX_WAIT_MS = 120000;
  var MIN_BYTES = 2048;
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

  /** Never throws: the panel must always get an answer. */
  async function savePhoto(msg) {
    try {
      var photo = checkedPhoto(msg && msg.url);
      var productId = String((msg && msg.product_id) || "");
      if (!photo || !/^\d{1,20}$/.test(productId)) return { ok: false, reason: "不是評論圖片" };
      var name = shared.safeName(msg.name);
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

  root.NestorySavePhotos = { savePhoto: savePhoto };
})(typeof self !== "undefined" ? self : globalThis);
