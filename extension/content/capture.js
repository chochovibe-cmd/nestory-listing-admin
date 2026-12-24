/**
 * CAP-2: one-shot content script. Loaded via executeScript after lib/*.
 * Returns CaptureImportBody for the current page.
 */

(function installNestoryCaptureToast() {
  if (globalThis.__nestoryCaptureToastInstalled) return;
  globalThis.__nestoryCaptureToastInstalled = true;

  var toastEl = null;
  var hideTimer = null;

  function ensureToast() {
    if (toastEl && toastEl.isConnected) return toastEl;

    toastEl = document.createElement("div");
    toastEl.id = "__nestory_capture_toast";

    var style = toastEl.style;
    style.position = "fixed";
    style.top = "18px";
    style.right = "18px";
    style.zIndex = "2147483647";
    style.maxWidth = "min(420px, calc(100vw - 36px))";
    style.padding = "10px 14px";
    style.borderRadius = "10px";
    style.background = "rgba(20, 20, 20, 0.94)";
    style.color = "#fff";
    style.font = "600 14px/1.45 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    style.boxShadow = "0 8px 24px rgba(0, 0, 0, 0.24)";
    style.pointerEvents = "none";
    style.opacity = "0";
    style.transform = "translateY(-6px)";
    style.transition = "opacity 120ms ease, transform 120ms ease";
    style.wordBreak = "break-word";

    (document.body || document.documentElement).appendChild(toastEl);
    return toastEl;
  }

  function showToast(message, kind) {
    var el = ensureToast();
    el.textContent = String(message || "");
    el.style.opacity = "1";
    el.style.transform = "translateY(0)";

    if (hideTimer) clearTimeout(hideTimer);
    var delay = kind === "loading" ? 65000 : kind === "err" ? 4500 : 3200;
    hideTimer = setTimeout(function () {
      if (!el || !el.isConnected) return;
      el.style.opacity = "0";
      el.style.transform = "translateY(-6px)";
    }, delay);
  }

  globalThis.__nestoryShowCaptureToast = showToast;

  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || msg.type !== "NESTORY_CAPTURE_TOAST") return;
    showToast(msg.message, msg.kind);
  });
})();

(async function () {
  var NestoryCap = globalThis.NestoryCap;
  if (!NestoryCap || typeof NestoryCap.buildCapturePayload !== "function") {
    return {
      __nestory_error: "capture_libs_missing",
      message: "擷取程式未正確載入，請重新載入擴充後再試"
    };
  }

  // CAPTURE-RECORD: a recording is already running in this page; do not open another one.
  if (globalThis.__nestoryRecording) {
    globalThis.__nestoryRecording.notifyActive();
    return { __nestory_recording: "active" };
  }

  var RELOAD_MESSAGE = "外掛剛更新過，請重新整理頁面再記一次";

  /** REVIEW-PHOTOS: the worker saves these files and removes the list before sending to Nestory. */
  function addPhotos(payload, earlier) {
    if (typeof NestoryCap.collectReviewPhotos !== "function") return;
    var photos = NestoryCap.collectReviewPhotos(document, location.href, earlier);
    if (photos) payload.review_photos = photos;
  }

  function buildNow() {
    var payload = NestoryCap.buildCapturePayload(document, {
      href: location.href,
      host: location.hostname
    });
    addPhotos(payload);
    return payload;
  }

  function warnSparseDetails(payload) {
    if (payload.capture_meta &&
        (payload.source_platform === "taobao" || payload.source_platform === "tmall") &&
        (payload.detail_image_urls || []).length < 5) {
      (payload.capture_meta.warnings_from_client ||
        (payload.capture_meta.warnings_from_client = [])).push(
        "detail_image_urls: 詳情圖偏少，可勾選「先捲動載入詳情圖」，或先手動捲到商品詳情再擷取"
      );
    }
  }

  function productId(url) {
    try {
      return new URL(url).searchParams.get("id");
    } catch (_e) {
      return null;
    }
  }

  /**
   * CAPTURE-RECORD panel: the user clicks the variants; this only reads the page text.
   * It never clicks, scrolls, or requests anything on the shop page.
   */
  function startRecording(payload) {
    var recorder = NestoryCap.createPriceRecorder({
      doc: document,
      host: location.hostname,
      payload: payload,
      now: Date.now
    });
    var startId = productId(payload.source_url || location.href);
    var sending = false;
    var stopped = false;
    var failure = "";
    var activeNoteKey = null;
    var shownRow = null;
    var lastKey = "";
    var timer = null;

    var old = document.getElementById("__nestory_price_recorder");
    if (old) old.remove();

    function make(tag, className, text, parent) {
      var el = document.createElement(tag);
      if (className) el.className = className;
      if (text) el.textContent = text;
      if (parent) parent.appendChild(el);
      return el;
    }

    var host = document.createElement("div");
    host.id = "__nestory_price_recorder";
    host.style.cssText =
      "all:initial;position:fixed;bottom:18px;left:18px;z-index:2147483647;" +
      "width:min(340px, calc(100vw - 36px));";
    var shadow = host.attachShadow({ mode: "open" });
    make("style", "", [
      "*{box-sizing:border-box;}",
      ".panel{display:flex;flex-direction:column;gap:8px;max-height:min(520px,70vh);padding:10px 14px;",
      "border-radius:10px;background:rgba(20,20,20,0.94);color:#fff;",
      "font:600 14px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;",
      "box-shadow:0 8px 24px rgba(0,0,0,0.24);}",
      ".head{display:flex;justify-content:space-between;gap:8px;}",
      ".head,.status,.remaining,.error,.actions{flex:none;}",
      ".status{height:2.9em;overflow:hidden;word-break:break-word;}",
      ".list{position:relative;color-scheme:dark;flex:1 1 auto;min-height:0;overflow-y:auto;}",
      ".row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 6px;border-radius:4px;}",
      ".fill{flex:none;display:flex;align-items:center;gap:4px;}",
      ".fill[hidden],.price[hidden]{display:none;}",
      ".fill input{box-sizing:border-box;width:84px;min-height:36px;padding:4px 8px;font:inherit;text-align:right;",
      "border-radius:6px;background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.35);}",
      ".fill input::placeholder{color:rgba(255,255,255,0.62);}",
      ".fill input[aria-invalid=true]{border-color:#ff8a80;}",
      ".fill input:disabled{opacity:0.5;}",
      ".label{min-width:0;word-break:break-word;}",
      ".price{flex:none;}",
      ".actions{display:flex;gap:8px;}",
      "button{min-height:44px;flex:1;font:inherit;cursor:pointer;border-radius:6px;}",
      "button:focus-visible{outline:2px solid #fff;outline-offset:2px;}",
      "input:focus-visible{outline:2px solid #fff;outline-offset:-2px;}",
      "button:disabled{opacity:0.5;cursor:default;}",
      ".primary{background:#fff;color:#141414;border:1px solid #fff;}",
      ".secondary{background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.35);}"
    ].join(""), shadow);
    // Typing a price must not trigger the shop page's keyboard shortcuts.
    ["keydown", "keypress", "keyup"].forEach(function (type) {
      host.addEventListener(type, function (event) { event.stopPropagation(); });
    });

    var panel = make("div", "panel", "", shadow);
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", "記錄各款價格");
    var head = make("div", "head", "", panel);
    make("span", "", "記錄各款價格", head);
    var count = make("span", "count", "", head);
    var status = make("div", "status", "", panel);
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    var list = make("div", "list", "", panel);
    var remaining = make("div", "remaining", "", panel);
    var errorLine = make("div", "error", "", panel);
    errorLine.setAttribute("role", "alert");
    var actions = make("div", "actions", "", panel);
    var submit = make("button", "primary", "完成並送出", actions);
    var cancel = make("button", "secondary", "取消", actions);
    var close = make("button", "secondary", "關閉", actions);
    submit.type = cancel.type = close.type = "button";
    close.hidden = true;
    errorLine.hidden = true;

    var rowEls = recorder.snapshot().rows.map(function (row, index) {
      var el = make("div", "row", "", list);
      make("span", "label", row.label, el);
      var item = { el: el, label: row.label, price: make("span", "price", "", el) };
      item.fill = make("label", "fill", "", el);
      make("span", "", "¥", item.fill);
      item.input = make("input", "", "", item.fill);
      item.input.type = "text";
      item.input.inputMode = "decimal";
      item.input.maxLength = 12;
      item.input.placeholder = "未記";
      item.input.setAttribute("aria-label", row.label + " 的人民幣價格");
      item.input.addEventListener("input", function () {
        item.wrong = !recorder.setTyped(index, item.input.value);
        item.input.setAttribute("aria-invalid", String(item.wrong));
        failure = "";
        render();
      });
      return item;
    });

    function setText(el, text) {
      if (el.textContent !== text) el.textContent = text;
    }
    function setHidden(el, hidden) {
      if (el.hidden !== hidden) el.hidden = hidden;
    }

    function statusText(snap) {
      var current = snap.current;
      var row = current.rowIndex == null ? null : snap.rows[current.rowIndex];
      var label = row ? row.label : "";
      // Keep the price visible inside the two-line box even for very long names.
      if (label.length > 24) label = label.slice(0, 23) + "…";
      if (current.state === "incomplete") return "還要再選其他規格";
      if (current.state === "reading") return "讀取中：" + label;
      if (current.state === "recorded") {
        var text = "已記：" + label + " ¥" + current.base;
        if (current.promo != null && current.promo !== current.base) {
          text += "（優惠後 ¥" + current.promo + "，不當成本）";
        }
        if (current.same_as_previous) text += "，跟上一款同價";
        return text;
      }
      if (current.state === "typed") return "已填：" + label + " ¥" + current.base;
      if (current.state === "single") return "這件讀不到價格，請直接填";
      if (current.state === "promo_only") return "這款只看到優惠價，原價請直接填";
      if (current.state === "no_price") return "這款讀不到價格，請直接填";
      if (current.state === "unmatched") return "對不到這個款式，請直接填";
      if (current.state === "sold_out") return "這款來源售完，不用記";
      if (current.state === "has_price") return "這款已有價格，不用記";
      return "請點款式，看到「已記」再點下一款；也可以直接填";
    }

    function render() {
      var snap = recorder.snapshot();
      var key = snap.current.state + ":" + snap.current.rowIndex;
      lastKey = key;
      setText(count, snap.done + "／" + snap.total + " 款");
      if (activeNoteKey !== null && activeNoteKey !== key) activeNoteKey = null;
      setText(status, stopped
        ? "已換到別的商品，這次記錄停止"
        : activeNoteKey !== null ? "正在記錄中" : statusText(snap));

      var missing = 0;
      snap.rows.forEach(function (row, index) {
        var item = rowEls[index];
        if (row.status === "missing") missing++;
        // The price was read while something unreadable was typed: the read price is used.
        var fillable = row.status === "missing" || row.status === "typed";
        if (!fillable) item.wrong = false;
        setHidden(item.fill, !fillable);
        setHidden(item.price, fillable);
        if (item.input.disabled !== (sending || stopped)) item.input.disabled = sending || stopped;
        setText(item.price, row.status === "sold_out" ? "售完" : fillable ? "" : "¥" + row.base);
        var css =
          (index === snap.current.rowIndex ? "background:rgba(255,255,255,0.12);" : "") +
          (row.status === "missing" ? "color:rgba(255,255,255,0.62);" : "");
        if (item.css !== css) {
          item.css = css;
          item.el.style.cssText = css;
        }
      });

      // Only the list scrolls: scrollIntoView would move the whole shop page.
      if (snap.current.rowIndex !== shownRow) {
        shownRow = snap.current.rowIndex;
        if (shownRow != null) {
          var el = rowEls[shownRow].el;
          if (el.offsetTop < list.scrollTop) {
            list.scrollTop = el.offsetTop;
          } else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight) {
            list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight;
          }
        }
      }

      setText(remaining, "還有 " + missing + " 款未記，送出後會留空");
      setHidden(remaining, stopped || missing === 0);
      setText(errorLine, failure);
      setHidden(errorLine, stopped || !failure);
      setText(submit, sending ? "送出中…" : failure ? "再送一次" : "完成並送出");
      var submitDisabled = sending || snap.recorded === 0;
      if (submit.disabled !== submitDisabled) submit.disabled = submitDisabled;
      if (cancel.disabled !== sending) cancel.disabled = sending;
      setHidden(submit, stopped);
      setHidden(cancel, stopped);
      setHidden(close, !stopped);
    }

    function endSession() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      globalThis.__nestoryRecording = null;
    }

    function stopIfProductChanged() {
      if (productId(location.href) === startId) return false;
      stopped = true;
      endSession();
      render();
      return true;
    }

    function step() {
      // Orphaned panel (removed by a newer recording): stop quietly.
      if (host.isConnected === false) return endSession();
      if (sending || document.hidden) return;
      if (stopIfProductChanged()) return;
      try {
        recorder.tick();
      } catch (_e) {
        return; // The page was mid-render; try again on the next tick.
      }
      render();
    }

    function fail(reason) {
      sending = false;
      failure = "送出失敗：" + reason;
      render();
    }

    function send() {
      if (sending || stopped || stopIfProductChanged()) return;
      var wrong = rowEls.find(function (item) { return item.wrong; });
      if (wrong) {
        failure = "「" + wrong.label + "」填的價格看不懂，請只填數字";
        render();
        wrong.input.focus();
        return;
      }
      var out = recorder.applyTo(payload);
      addPhotos(out, payload.review_photos);
      // The user may have scrolled while recording: take only new details and reviews.
      try {
        var later = buildNow();
        if ((later.detail_image_urls || []).length > (out.detail_image_urls || []).length) {
          out.detail_image_urls = later.detail_image_urls;
        }
        if (!out.source_reviews && later.source_reviews) out.source_reviews = later.source_reviews;
        if (!(out.video_urls || []).length && later.video_urls) out.video_urls = later.video_urls;
      } catch (_e) {}
      warnSparseDetails(out);
      sending = true;
      failure = "";
      render();
      try {
        chrome.runtime.sendMessage(
          { type: "NESTORY_SUBMIT_RECORDED", payload: out },
          function (response) {
            if (chrome.runtime.lastError) return fail(RELOAD_MESSAGE);
            if (!response || !response.ok) {
              return fail(String((response && response.line) || "沒有收到回覆").replace(/^失敗：/, ""));
            }
            endSession();
            host.remove();
          }
        );
      } catch (_e2) {
        fail(RELOAD_MESSAGE);
      }
    }

    submit.addEventListener("click", function (event) {
      if (event.isTrusted) send();
    });
    cancel.addEventListener("click", function (event) {
      if (!event.isTrusted || sending) return;
      endSession();
      host.remove();
      globalThis.__nestoryShowCaptureToast("已取消記錄", "warn");
    });
    close.addEventListener("click", function (event) {
      if (event.isTrusted) host.remove();
    });

    (document.body || document.documentElement).appendChild(host);
    globalThis.__nestoryRecording = {
      notifyActive: function () {
        activeNoteKey = lastKey;
        render();
      }
    };
    timer = setInterval(step, 100);
    render();
    step();
  }

  /** Resolves { mode, scroll }. Scrolling is an add-on: it runs first, then the chosen mode as usual. */
  function chooseCaptureMode(recordCount, single) {
    return new Promise(function (resolve) {
      var host = document.createElement("div");
      host.id = "__nestory_capture_choice";
      host.style.cssText =
        "all:initial;position:fixed;bottom:18px;right:18px;z-index:2147483647;" +
        "width:min(420px, calc(100vw - 36px));";
      var panel = document.createElement("div");
      panel.style.cssText =
        "display:grid;gap:8px;padding:10px 14px;border-radius:10px;" +
        "background:rgba(20,20,20,0.94);color:#fff;" +
        "font:600 14px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;" +
        "box-shadow:0 8px 24px rgba(0,0,0,0.24);";
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", "Nestory 擷取方式");
      host.attachShadow({ mode: "open" }).appendChild(panel);
      // Bound the wait so an abandoned panel does not outlive the MV3 worker.
      var timer = setTimeout(function () { finish("expired"); }, 25000);

      function finish(mode) {
        clearTimeout(timer);
        host.remove();
        resolve({ mode: mode, scroll: scrollBox.checked });
      }

      var scrollRow = document.createElement("label");
      scrollRow.style.cssText = "display:flex;align-items:center;gap:8px;min-height:44px;cursor:pointer;";
      var scrollBox = document.createElement("input");
      scrollBox.type = "checkbox";
      scrollBox.checked = false;
      scrollBox.style.cssText = "width:20px;height:20px;margin:0;flex:none;cursor:pointer;accent-color:#fff;";
      var scrollText = document.createElement("span");
      scrollText.textContent = "先捲動載入詳情圖";
      scrollRow.appendChild(scrollBox);
      scrollRow.appendChild(scrollText);
      panel.appendChild(scrollRow);

      var options = [
        ["direct", "直接擷取"],
        ["cancel", "取消"]
      ];
      if (recordCount > 0) {
        options.unshift(["record", single
          ? "填價格（這件沒有價格）"
          : "邊點邊記各款價格（" + recordCount + " 款沒有價格）"]);
      }
      options.forEach(function (option) {
        var button = document.createElement("button");
        button.type = "button";
        button.textContent = option[1];
        button.style.cssText = "min-height:44px;font:inherit;cursor:pointer;";
        button.addEventListener("click", function (event) {
          if (event.isTrusted) finish(option[0]);
        });
        panel.appendChild(button);
      });
      (document.body || document.documentElement).appendChild(host);
    });
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function loadDetailImages() {
    var root = document.scrollingElement || document.documentElement;
    for (var step = 0; step < 20; step++) {
      var top = window.scrollY;
      if (top + window.innerHeight >= root.scrollHeight - 1) break;
      window.scrollTo({ top: top + window.innerHeight, behavior: "smooth" });
      await wait(600);
      if (window.scrollY <= top) break;
    }
    await wait(800);
  }

  try {
    // Parse once before the panel so it can offer price recording. A failure here
    // only hides that option; the normal capture paths parse again as before.
    var recordPayload = null;
    var recordCount = 0;
    try {
      if (typeof NestoryCap.createPriceRecorder === "function" &&
          /(taobao\.com|tmall\.com|tmall\.hk)$/.test(location.hostname)) {
        var first = buildNow();
        recordCount = NestoryCap.countRowsNeedingPrice(first);
        if (recordCount > 0) recordPayload = first;
      }
    } catch (_e0) {
      recordCount = 0;
    }

    var choice = await chooseCaptureMode(
      recordCount, !!recordPayload && (recordPayload.variants_flat || []).length < 2
    );
    var mode = choice.mode;
    if (mode === "cancel" || mode === "expired") return { __nestory_cancelled: mode };
    if (mode === "record" && !choice.scroll) {
      // Return right away: the MV3 worker must not wait for the user to finish.
      startRecording(recordPayload);
      return { __nestory_recording: "started" };
    }

    // A user can choose near the end of the panel's wait. Refresh the worker's
    // idle timer before the optional scroll and subsequent import.
    try {
      chrome.runtime.sendMessage({ type: "NESTORY_CAPTURE_STARTED" }, function () {
        void chrome.runtime.lastError;
      });
    } catch (_e) {}

    globalThis.__nestoryShowCaptureToast(
      choice.scroll ? "⏳ 捲動載入詳情圖…" : "⏳ 擷取中…", "loading"
    );
    var payload;
    try {
      if (choice.scroll) await loadDetailImages();
      payload = buildNow();
    } finally {
      // Read before returning to the top, in case the page virtualizes images.
      if (choice.scroll) window.scrollTo({ top: 0, behavior: "instant" });
    }

    // Scrolled first, now record: the page is back at the top with details and photos already read.
    if (mode === "record" && NestoryCap.countRowsNeedingPrice(payload) > 0) {
      globalThis.__nestoryShowCaptureToast("詳情圖載入好了，可以開始記價格", "ok");
      startRecording(payload);
      return { __nestory_recording: "started" };
    }

    warnSparseDetails(payload);

    return payload;
  } catch (err) {
    return {
      __nestory_error: "capture_threw",
      message: (err && err.message) || String(err)
    };
  }
})();
