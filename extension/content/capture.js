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

  function chooseCaptureMode() {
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
        resolve(mode);
      }

      [
        ["direct", "直接擷取（不捲動）"],
        ["scroll", "捲動載入詳情圖後擷取"],
        ["cancel", "取消"]
      ].forEach(function (option) {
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
    var mode = await chooseCaptureMode();
    if (mode === "cancel" || mode === "expired") return { __nestory_cancelled: mode };

    // A user can choose near the end of the panel's wait. Refresh the worker's
    // idle timer before the optional scroll and subsequent import.
    try {
      chrome.runtime.sendMessage({ type: "NESTORY_CAPTURE_STARTED" }, function () {
        void chrome.runtime.lastError;
      });
    } catch (_e) {}

    globalThis.__nestoryShowCaptureToast(
      mode === "scroll" ? "⏳ 捲動載入詳情圖…" : "⏳ 擷取中…", "loading"
    );
    var payload;
    try {
      if (mode === "scroll") await loadDetailImages();
      payload = NestoryCap.buildCapturePayload(document, {
        href: location.href,
        host: location.hostname
      });
    } finally {
      // Read before returning to the top, in case the page virtualizes images.
      if (mode === "scroll") window.scrollTo({ top: 0, behavior: "instant" });
    }

    if (payload.capture_meta &&
        (payload.source_platform === "taobao" || payload.source_platform === "tmall") &&
        (payload.detail_image_urls || []).length < 5) {
      payload.capture_meta.warnings_from_client.push(
        "detail_image_urls: 詳情圖偏少，可選「捲動載入詳情圖後擷取」，或先手動捲到商品詳情再擷取"
      );
    }

    return payload;
  } catch (err) {
    return {
      __nestory_error: "capture_threw",
      message: (err && err.message) || String(err)
    };
  }
})();
