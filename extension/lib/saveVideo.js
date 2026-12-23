/**
 * VIDEO-SAVE: keep the product videos of a captured page as files on the owner's computer.
 * Runs in the service worker only. Shop video links are signed and stop working within a day,
 * so the file is downloaded at capture time through chrome.downloads (Downloads/潮巢影片).
 * It never touches the shop page: no click, no play, no scroll.
 */
(function (root) {
  var FOLDER = "潮巢影片";
  var STORE_KEY = "savedVideos";
  var MAX_VIDEOS = 3;
  var POLL_MS = 1000;
  var MAX_WAIT_MS = 180000;
  // Smaller than any real clip: an error page saved under a video name.
  var MIN_BYTES = 10240;

  /** http(s) links to a plain video file; blob:, streams and embeds cannot be saved. */
  function parseVideoUrl(raw) {
    try {
      var url = new URL(String(raw || ""));
      if (url.protocol !== "https:" && url.protocol !== "http:") return null;
      var ext = /\.(mp4|webm|mov|m4v)$/i.exec(url.pathname);
      if (!ext) return null;
      // Signature and CDN host change on every visit; the path names the video.
      return { url: url.href, key: url.pathname, ext: ext[1].toLowerCase() };
    } catch (_e) {
      return null;
    }
  }

  function listVideos(urls) {
    var seen = Object.create(null);
    var out = [];
    (Array.isArray(urls) ? urls : []).forEach(function (raw) {
      var video = parseVideoUrl(raw);
      if (!video || seen[video.key] || out.length >= MAX_VIDEOS) return;
      seen[video.key] = true;
      out.push(video);
    });
    return out;
  }

  function safeName(title) {
    var name = String(title || "")
      .replace(/[\\/:*?"<>|~%\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
      .replace(/\s+/g, " ");
    name = Array.from(name.trim()).slice(0, 40).join("");
    return name.replace(/^[.\s]+|[.\s]+$/g, "") || "商品";
  }

  function failureReason(code) {
    code = String(code || "");
    if (/^SERVER_(FORBIDDEN|UNAUTHORIZED)$/.test(code)) return "網站拒絕下載";
    if (/^NETWORK_/.test(code)) return "網路中斷";
    if (code === "FILE_NO_SPACE") return "電腦空間不足";
    if (code === "USER_CANCELED") return "下載被取消";
    if (code === "NOT_VIDEO") return "拿到的不是影片";
    return code || "原因不明";
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function findDownload(id) {
    if (typeof id !== "number") return null;
    var items = await chrome.downloads.search({ id: id });
    return (items && items[0]) || null;
  }

  async function readRecords() {
    var data = await chrome.storage.local.get([STORE_KEY]);
    return (data && data[STORE_KEY]) || {};
  }

  // Videos finish at different times; run read-change-write one after another.
  var writeQueue = Promise.resolve();
  function writeRecord(key, record) {
    writeQueue = writeQueue.then(async function () {
      var records = await readRecords();
      if (record) records[key] = record;
      else delete records[key];
      var value = {};
      value[STORE_KEY] = records;
      await chrome.storage.local.set(value);
    }).catch(function () {});
    return writeQueue;
  }

  /** "have" = saved before, "pending" = still downloading, "" = download it (again). */
  async function earlierState(record) {
    if (!record) return "";
    var item = await findDownload(record.id);
    if (!item) return record.done ? "have" : "";
    if (item.state === "in_progress") return "pending";
    if (item.state !== "complete") return "";
    if (looksWrong(item)) return "";
    return item.exists === false ? "" : "have";
  }

  function looksWrong(item) {
    if (/^(text\/|application\/(json|xml|xhtml))/i.test(item.mime || "")) return true;
    return item.fileSize >= 0 && item.fileSize < MIN_BYTES;
  }

  async function saveOne(video, filename, record) {
    try {
      var earlier = await earlierState(record);
      if (earlier) return { state: earlier };

      var id = await chrome.downloads.download({
        url: video.url,
        filename: filename,
        conflictAction: "uniquify",
        saveAs: false
      });
      await writeRecord(video.key, { id: id, done: false });

      // Polling (not onChanged) also keeps the MV3 worker alive during a long download.
      for (var waited = 0; waited < MAX_WAIT_MS; waited += POLL_MS) {
        var item = await findDownload(id);
        if (item && item.state === "complete") {
          if (looksWrong(item)) {
            await writeRecord(video.key, null);
            try { await chrome.downloads.removeFile(id); } catch (_e) {}
            return { state: "failed", reason: failureReason("NOT_VIDEO") };
          }
          await writeRecord(video.key, { id: id, done: true });
          return { state: "saved" };
        }
        if (!item || item.state === "interrupted") {
          await writeRecord(video.key, null);
          return { state: "failed", reason: failureReason(item && item.error) };
        }
        await wait(POLL_MS);
      }
      return { state: "pending" };
    } catch (err) {
      return { state: "failed", reason: (err && err.message) || String(err) };
    }
  }

  function summarize(results) {
    if (!results.length) {
      return { kind: "warn", line: "這件沒看到影片（有影片的話，先按播放再擷取）" };
    }
    function count(state) {
      return results.filter(function (r) { return r.state === state; }).length;
    }
    var parts = [];
    if (count("saved")) parts.push("已存 " + count("saved") + " 支影片到「下載／" + FOLDER + "」");
    if (count("have")) parts.push(count("have") + " 支影片之前存過");
    if (count("pending")) parts.push(count("pending") + " 支影片還在下載");
    var failed = results.filter(function (r) { return r.state === "failed"; });
    if (failed.length) {
      parts.push(failed.length + " 支影片沒存成功（" + failed[0].reason + "）");
    }
    return { kind: failed.length ? "warn" : "ok", line: parts.join("，") };
  }

  /** Never throws: a video problem must not affect the product capture. */
  async function saveVideos(payload) {
    try {
      var videos = listVideos(payload && payload.video_urls);
      var records = videos.length ? await readRecords() : {};
      var name = safeName(payload && payload.title);
      var results = await Promise.all(videos.map(function (video, index) {
        return saveOne(
          video,
          FOLDER + "/" + name + "_" + (index + 1) + "." + video.ext,
          records[video.key]
        );
      }));
      return summarize(results);
    } catch (err) {
      return { kind: "warn", line: "影片沒存成功（" + ((err && err.message) || String(err)) + "）" };
    }
  }

  root.NestorySaveVideo = {
    saveVideos: saveVideos,
    listVideos: listVideos,
    safeName: safeName,
    failureReason: failureReason,
    findDownload: findDownload
  };
})(typeof self !== "undefined" ? self : globalThis);
