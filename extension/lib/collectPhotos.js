/**
 * REVIEW-PHOTOS: list the buyer photos already on the product page at capture time.
 * Read-only: it never clicks, scrolls, or requests anything on the shop page, and never reads
 * buyer names or avatars. The service worker saves the files (lib/savePhotos.js).
 */
(function (root) {
  var NestoryCap = root.NestoryCap || (root.NestoryCap = {});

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

  /**
   * null = not a Taobao/Tmall product page. `earlier` is a previous result for the same page:
   * its photos stay in the list even if the page has removed them since.
   */
  NestoryCap.collectReviewPhotos = function (doc, href, earlier) {
    try {
      var page = new URL(href);
      var id = page.searchParams.get("id") || "";
      if (!/(^|\.)(taobao\.com|tmall\.com|tmall\.hk)$/.test(page.hostname) || !/^\d+$/.test(id)) return null;
      var seen = Object.create(null);
      var urls = [];
      function add(src) {
        var found = src ? NestoryCap.reviewPhotoFrom(src, href) : null;
        if (!found || seen[found.key]) return;
        seen[found.key] = true;
        urls.push(found.url);
      }
      if (earlier && earlier.product_id === id) earlier.urls.forEach(add);
      Array.prototype.forEach.call(doc.images, function (img) {
        // data-src: the photo is on the page but has not been scrolled into view yet.
        [img.currentSrc, img.src, img.getAttribute("data-src")].forEach(add);
      });
      return { product_id: id, urls: urls };
    } catch (_e) {
      return null;
    }
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
