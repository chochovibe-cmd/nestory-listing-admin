/**
 * REVIEW-PHOTOS panel: while the owner scrolls the reviews, list the buyer photos the page has
 * already shown and save the chosen ones. It never clicks, scrolls, or requests anything on the
 * shop page, and never reads buyer names or avatars.
 */
(function (root) {
  var NestoryCap = root.NestoryCap || (root.NestoryCap = {});
  var STORE_KEY = "savedReviewPhotos";
  var SCAN_MS = 600;
  var PARALLEL = 3;
  var RELOAD_MESSAGE = "外掛剛更新過，請重新整理頁面再收集一次";

  /** Review photos carry "-0-rate" (older ones "!!0-rate") in the file name; drop the size suffix. */
  NestoryCap.reviewPhotoFrom = function (src, base) {
    try {
      var url = new URL(String(src || ""), base);
      if (!/\.(alicdn|taobaocdn|tbcdn)\.(com|cn)$/.test(url.hostname)) return null;
      var match = /^(.*\/)([^/]+?[!-]\d-rate(?:_[a-z]+)?\.(?:jpe?g|png|webp|gif))(?:_[^/]*)?$/i.exec(url.pathname);
      return match ? { key: match[2], url: "https://" + url.host + match[1] + match[2] } : null;
    } catch (_e) {
      return null;
    }
  };

  function productId() {
    try {
      return (/^\d+$/.exec(new URL(location.href).searchParams.get("id") || "") || [null])[0];
    } catch (_e) {
      return null;
    }
  }

  NestoryCap.canCollectPhotos = function () {
    return /(^|\.)(taobao\.com|tmall\.com|tmall\.hk)$/.test(location.hostname) && !!productId();
  };

  NestoryCap.startPhotoCollector = async function (title) {
    var id = productId();
    var photos = [];
    var byKey = Object.create(null);
    var savedBefore = Object.create(null);
    var savedName = "";
    var moved = false;
    var saving = null;
    var message = "";
    var failure = "";
    var timer = null;

    try {
      var data = await chrome.storage.local.get([STORE_KEY]);
      var record = data && data[STORE_KEY] && data[STORE_KEY][id];
      if (record) {
        savedName = record.name || "";
        (record.keys || []).forEach(function (key) { savedBefore[key] = true; });
      }
    } catch (_e) {}

    function make(tag, className, text, parent) {
      var el = document.createElement(tag);
      if (className) el.className = className;
      if (text) el.textContent = text;
      if (parent) parent.appendChild(el);
      return el;
    }

    var host = document.createElement("div");
    host.id = "__nestory_photo_collector";
    host.style.cssText =
      "all:initial;position:fixed;bottom:18px;left:18px;z-index:2147483647;" +
      "width:min(340px, calc(100vw - 36px));";
    var shadow = host.attachShadow({ mode: "open" });
    make("style", "", [
      "*{box-sizing:border-box;}",
      "[hidden]{display:none !important;}",
      ".panel{display:flex;flex-direction:column;gap:8px;max-height:min(520px,70vh);padding:10px 14px;",
      "border-radius:10px;background:rgba(20,20,20,0.94);color:#fff;",
      "font:600 14px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;",
      "box-shadow:0 8px 24px rgba(0,0,0,0.24);}",
      ".head,.name{display:flex;justify-content:space-between;align-items:center;gap:8px;}",
      ".head,.status,.name,.error,.actions{flex:none;}",
      ".count{flex:none;}",
      ".status,.error{word-break:break-word;}",
      ".name span{flex:none;}",
      ".name input{flex:1;min-width:0;min-height:36px;padding:4px 8px;font:inherit;border-radius:6px;",
      "background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.35);}",
      ".grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;padding:2px;",
      "color-scheme:dark;flex:0 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;}",
      ".photo{position:relative;aspect-ratio:1;padding:0;overflow:hidden;cursor:pointer;",
      "background:rgba(255,255,255,0.12);border:2px solid transparent;border-radius:6px;color:#fff;font:inherit;}",
      ".photo img{display:block;width:100%;height:100%;object-fit:cover;opacity:0.35;}",
      ".photo[aria-pressed=true]{border-color:#fff;}",
      ".photo[aria-pressed=true] img{opacity:1;}",
      ".tag{position:absolute;left:0;right:0;bottom:0;background:rgba(20,20,20,0.94);font-size:12px;text-align:center;}",
      ".actions{display:flex;gap:8px;}",
      ".actions button{min-height:44px;flex:1;font:inherit;cursor:pointer;border-radius:6px;}",
      "button:focus-visible,input:focus-visible{outline:2px solid #fff;outline-offset:2px;}",
      "button:disabled{opacity:0.5;cursor:default;}",
      ".primary{background:#fff;color:#141414;border:1px solid #fff;}",
      ".secondary{background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.35);}"
    ].join(""), shadow);

    var panel = make("div", "panel", "", shadow);
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", "收集評論實拍圖");
    var head = make("div", "head", "", panel);
    make("span", "", "收集評論實拍圖", head);
    var count = make("span", "count", "", head);
    var status = make("div", "status", "", panel);
    status.setAttribute("role", "status");
    var nameRow = make("label", "name", "", panel);
    make("span", "", "資料夾", nameRow);
    var nameInput = make("input", "", "", nameRow);
    nameInput.type = "text";
    nameInput.maxLength = 40;
    nameInput.value = savedName || Array.from(String(title || "").trim()).slice(0, 20).join("");
    var grid = make("div", "grid", "", panel);
    var errorLine = make("div", "error", "", panel);
    errorLine.setAttribute("role", "alert");
    var actions = make("div", "actions", "", panel);
    var save = make("button", "primary", "", actions);
    var close = make("button", "secondary", "關閉", actions);
    save.type = close.type = "button";
    // Typing a folder name must not trigger the shop page's keyboard shortcuts.
    ["keydown", "keypress", "keyup"].forEach(function (type) {
      host.addEventListener(type, function (event) { event.stopPropagation(); });
    });

    function setText(el, text) {
      if (el.textContent !== text) el.textContent = text;
    }

    function chosen() {
      return photos.filter(function (photo) { return photo.selected; });
    }

    function render() {
      var picked = chosen().length;
      setText(count, "已選 " + picked + "／" + photos.length + " 張");
      setText(status, saving ? "儲存中 " + saving.done + "／" + saving.total
        : message ? message
        : moved ? "已換到別的商品，不再收新圖；已收的還能存"
        : photos.length ? "繼續往下滑會自動加入，點圖可以取消"
        : "往下滑評論，買家的圖會自動出現在這裡");
      photos.forEach(function (photo, index) {
        photo.button.setAttribute("aria-pressed", String(photo.selected));
        photo.button.setAttribute("aria-label", "第 " + (index + 1) + " 張" + (photo.saved ? "，已存過" : ""));
        photo.button.disabled = !!saving;
        photo.tag.hidden = !photo.saved;
      });
      grid.hidden = !photos.length;
      setText(errorLine, failure);
      errorLine.hidden = !failure;
      setText(save, saving ? "儲存中…" : picked ? "儲存 " + picked + " 張" : "儲存");
      save.disabled = !!saving || !picked;
      close.disabled = nameInput.disabled = !!saving;
    }

    function add(found, thumbSrc) {
      var photo = { key: found.key, url: found.url, saved: !!savedBefore[found.key] };
      photo.selected = !photo.saved;
      photo.button = make("button", "photo", "", grid);
      photo.button.type = "button";
      var img = make("img", "", "", photo.button);
      img.alt = "";
      img.decoding = "async";
      img.src = thumbSrc; // The size the page already loaded, so normally no new download.
      photo.tag = make("span", "tag", "已存", photo.button);
      photo.button.addEventListener("click", function () {
        photo.selected = !photo.selected;
        message = "";
        render();
      });
      photos.push(photo);
      byKey[photo.key] = photo;
    }

    function scan() {
      if (!host.isConnected) return stop();
      if (document.hidden || moved) return;
      if (productId() !== id) {
        moved = true;
        return render();
      }
      var before = photos.length;
      Array.prototype.forEach.call(document.images, function (img) {
        if (!img.naturalWidth) return; // Not loaded (yet), or broken.
        var src = img.currentSrc || img.src;
        var found = NestoryCap.reviewPhotoFrom(src, location.href);
        if (found && !byKey[found.key]) add(found, src);
      });
      if (photos.length !== before) {
        message = "";
        render();
      }
    }

    function stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      root.__nestoryPhotoCollector = null;
    }

    function saveOne(photo, name) {
      return new Promise(function (resolve) {
        try {
          chrome.runtime.sendMessage(
            { type: "NESTORY_SAVE_PHOTO", url: photo.url, name: name, product_id: id },
            function (response) {
              if (chrome.runtime.lastError) return resolve({ ok: false, reason: RELOAD_MESSAGE });
              resolve(response || { ok: false, reason: "沒有收到回覆" });
            }
          );
        } catch (_e) {
          resolve({ ok: false, reason: RELOAD_MESSAGE });
        }
      });
    }

    async function saveChosen() {
      var list = chosen();
      if (saving || !list.length) return;
      var name = nameInput.value.trim() || "商品";
      var waiting = list.slice();
      var failed = [];
      saving = { done: 0, total: list.length };
      message = failure = "";
      render();
      async function worker() {
        while (waiting.length) {
          var photo = waiting.shift();
          var result = await saveOne(photo, name);
          if (result.ok) {
            photo.saved = true;
            photo.selected = false;
          } else {
            failed.push(result.reason);
          }
          saving.done++;
          render();
        }
      }
      var workers = [];
      for (var i = 0; i < PARALLEL; i++) workers.push(worker());
      await Promise.all(workers);
      saving = null;
      var ok = list.length - failed.length;
      message = ok ? "已存 " + ok + " 張到「實拍圖收集」" : "";
      failure = failed.length ? failed.length + " 張沒存成功（" + failed[0] + "），可以再按一次儲存" : "";
      render();
    }

    save.addEventListener("click", function (event) {
      if (event.isTrusted) saveChosen();
    });
    close.addEventListener("click", function (event) {
      if (!event.isTrusted || saving) return;
      stop();
      host.remove();
    });

    var old = document.getElementById(host.id);
    if (old) old.remove();
    (document.body || document.documentElement).appendChild(host);
    root.__nestoryPhotoCollector = {
      notifyActive: function () {
        if (saving) return;
        message = "正在收集實拍圖，要擷取商品請先按「關閉」";
        render();
      }
    };
    timer = setInterval(scan, SCAN_MS);
    render();
    scan();
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
