/**
 * CAP-2: Taobao + Tmall adapter (same file; tmall selectors merge+fallback).
 * CAP-2.6: 原價優先 price_cny、促銷進 meta、款式同價省略、SKU 縮圖 image_url。
 */
(function (root) {
  var NestoryCap = root.NestoryCap || (root.NestoryCap = {});

  function isTmallHost(host) {
    return /\.tmall\./i.test(host || "") || /^detail\.tmall/i.test(host || "");
  }

  function resolveSelectors(host) {
    var base = NestoryCap.SELECTORS.taobao;
    if (isTmallHost(host)) {
      return NestoryCap.mergeSelectors(NestoryCap.SELECTORS.tmall, base);
    }
    return base;
  }

  var ORIGIN_LABEL_RE = /优惠前|優惠前|划线价|劃線價|原价|原價|吊牌价|吊牌價/;
  var PROMO_LABEL_RE = /店铺优惠后|店鋪優惠後|优惠后|優惠後|券后|券後|到手价|到手價|促销价|促銷價|平台加补后|平台加補後/;
  var BASE_PRICE_KEY_RE = /origin|original|list|market|tag|reserve|regular|standard|before/i;
  var PROMO_PRICE_KEY_RE = /promo|promotion|coupon|discount|activity|sale|deal|after/i;

  function pricesClose(a, b) {
    if (a == null || b == null) return false;
    var aa = Number(a);
    var bb = Number(b);
    if (!Number.isFinite(aa) || !Number.isFinite(bb)) return false;
    var tolerance = Math.max(0.5, Math.max(Math.abs(aa), Math.abs(bb)) * 0.015);
    return Math.abs(aa - bb) <= tolerance;
  }

  function priceHintFromUrl(href) {
    try {
      var u = new URL(href);
      var raw = u.searchParams.get("price");
      return raw ? NestoryCap.parsePrice(raw) : null;
    } catch (_e) {
      return null;
    }
  }

  function skuHintFromUrl(href) {
    try {
      var u = new URL(href);
      return u.searchParams.get("skuId") || u.searchParams.get("sku_id") || null;
    } catch (_e) {
      return null;
    }
  }

  function priceTextFromUnknown(value) {
    if (value == null) return null;
    if (typeof value === "number" || typeof value === "string") {
      return NestoryCap.parsePrice(value);
    }
    if (typeof value !== "object") return null;
    var candidates = [
      value.priceText,
      value.text,
      value.value,
      value.price,
      value.amount,
      value.priceValue
    ];
    for (var i = 0; i < candidates.length; i++) {
      var p = NestoryCap.parsePrice(candidates[i]);
      if (p != null) return p;
    }
    return null;
  }

  function labelTextFromUnknown(value) {
    if (!value || typeof value !== "object") return "";
    return [
      value.label,
      value.title,
      value.priceTitle,
      value.name,
      value.desc,
      value.priceDesc,
      value.description,
      value.prefix,
      value.suffix
    ]
      .filter(Boolean)
      .map(String)
      .join(" ");
  }

  /**
   * CAPTURE-TRUTH-A: classify prices already present inside skuCore.sku2info.
   * No fetch/XHR: this only reads the ICE object already parsed from the page.
   * base is the non-discount price used as Nestory cost; promo is evidence only.
   */
  /**
   * CAPTURE-TRUTH-A diagnostic: summarize price-related fields already loaded
   * in the Taobao ICE object. Strict caps keep this cheap and prevent raw page
   * blobs from being persisted. No network / interaction is performed.
   */
  function collectPriceDebug(res) {
    if (!res || typeof res !== "object") return null;

    var skuInfo = (res.skuCore && res.skuCore.sku2info) || {};
    var skuRows = Array.isArray(res.skuBase && res.skuBase.skus)
      ? res.skuBase.skus
      : [];
    var sampleSkuInfo = [];
    for (var si = 0; si < skuRows.length && sampleSkuInfo.length < 20; si++) {
      var skuId = skuRows[si] && skuRows[si].skuId != null ? String(skuRows[si].skuId) : "";
      if (!skuId) continue;
      var info = skuInfo[skuId] || {};
      sampleSkuInfo.push({
        sku: skuId,
        keys: info && typeof info === "object" ? Object.keys(info).slice(0, 30) : []
      });
    }

    var pricePaths = [];
    var nodes = 0;
    var MAX_NODES = 5000;
    var MAX_PATHS = 120;
    var PRICEISH = /price|promo|promotion|coupon|discount|activity|amount|sku.?price/i;

    function walk(node, path, depth) {
      if (
        node == null ||
        depth > 6 ||
        nodes >= MAX_NODES ||
        pricePaths.length >= MAX_PATHS
      ) {
        return;
      }
      nodes += 1;

      if (Array.isArray(node)) {
        for (var ai = 0; ai < node.length && ai < 40; ai++) {
          walk(node[ai], path + "[" + ai + "]", depth + 1);
          if (pricePaths.length >= MAX_PATHS || nodes >= MAX_NODES) break;
        }
        return;
      }

      if (typeof node !== "object") return;

      var keys = Object.keys(node);
      for (var ki = 0; ki < keys.length; ki++) {
        var key = keys[ki];
        var value = node[key];
        var nextPath = path ? path + "." + key : key;

        if (PRICEISH.test(key) || PRICEISH.test(nextPath)) {
          if (
            value == null ||
            typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          ) {
            var shown = value;
            if (typeof shown === "string" && shown.length > 160) {
              shown = shown.slice(0, 160) + "…";
            }
            pricePaths.push({ path: nextPath, value: shown });
            if (pricePaths.length >= MAX_PATHS) break;
          }
        }

        // Keep traversal broad enough to discover alternate Taobao price trees,
        // but bounded so it remains local and fast.
        if (value && typeof value === "object") {
          walk(value, nextPath, depth + 1);
          if (pricePaths.length >= MAX_PATHS || nodes >= MAX_NODES) break;
        }
      }
    }

    walk(res, "res", 0);

    return {
      res_keys: Object.keys(res).slice(0, 60),
      sku_core_keys:
        res.skuCore && typeof res.skuCore === "object"
          ? Object.keys(res.skuCore).slice(0, 60)
          : [],
      sample_sku_info: sampleSkuInfo,
      price_paths: pricePaths,
      scanned_nodes: nodes
    };
  }

  function embeddedPriceKind(path) {
    var p = String(path || "");
    if (ORIGIN_LABEL_RE.test(p) || BASE_PRICE_KEY_RE.test(p)) return "base";
    if (PROMO_LABEL_RE.test(p) || PROMO_PRICE_KEY_RE.test(p)) return "promo";
    return "unknown";
  }

  /**
   * Some Taobao/Tmall pages hide per-SKU values inside already-loaded JSON
   * strings such as cartParam / buyExParams. Parse only local strings/objects;
   * never fetch, click, or execute them.
   */
  function embeddedSkuPriceCandidates(info) {
    var out = [];
    var seen = {};
    var MAX_NODES = 300;
    var nodes = 0;
    var PRICE_KEY_RE = /price|promo|coupon|discount|amount|money|原价|原價|优惠前|優惠前|券后|券後/i;

    function push(path, raw) {
      var value = NestoryCap.parsePrice(raw);
      if (value == null) return;
      var kind = embeddedPriceKind(path);
      if (kind === "unknown") return;
      var sig = path + "\u0001" + value + "\u0001" + kind;
      if (seen[sig]) return;
      seen[sig] = true;
      out.push({
        key: path,
        source: "skuCore.embedded." + path,
        value: value,
        kind: kind
      });
    }

    function parseString(raw, path, depth) {
      var text = String(raw || "").trim();
      if (!text || text.length > 12000 || depth > 4) return;

      if ((text[0] === "{" && text[text.length - 1] === "}") ||
          (text[0] === "[" && text[text.length - 1] === "]")) {
        try {
          walk(JSON.parse(text), path, depth + 1);
          return;
        } catch (_e) {}
      }

      if (text.indexOf("=") >= 0 && text.length <= 4000) {
        try {
          var params = new URLSearchParams(text.replace(/^\?/, ""));
          params.forEach(function (value, key) {
            var next = path + "." + key;
            if (PRICE_KEY_RE.test(key)) push(next, value);
            if (/param|data|ext|json/i.test(key)) parseString(value, next, depth + 1);
          });
        } catch (_e2) {}
      }
    }

    function walk(node, path, depth) {
      if (node == null || depth > 5 || nodes++ >= MAX_NODES || out.length >= 40) return;
      if (typeof node === "string") {
        parseString(node, path, depth);
        return;
      }
      if (typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (var ai = 0; ai < node.length && ai < 30; ai++) {
          walk(node[ai], path + "[" + ai + "]", depth + 1);
        }
        return;
      }
      Object.keys(node).slice(0, 80).forEach(function (key) {
        var value = node[key];
        var next = path ? path + "." + key : key;
        if (PRICE_KEY_RE.test(key) && (typeof value === "string" || typeof value === "number")) {
          push(next, value);
        }
        if (value && typeof value === "object") walk(value, next, depth + 1);
        else if (typeof value === "string" && /param|data|ext|json/i.test(key)) {
          parseString(value, next, depth + 1);
        }
      });
    }

    ["cartParam", "buyExParams", "buyParam", "extraParams", "ext"].forEach(function (key) {
      if (info && info[key] != null) walk(info[key], key, 0);
    });
    return out;
  }

  function structuredSkuPrices(info) {
    if (!info || typeof info !== "object") {
      return {
        base: null,
        promo: null,
        baseSource: null,
        promoSource: null,
        confidence: "unknown",
        candidates: []
      };
    }

    var candidates = [];
    Object.keys(info).forEach(function (key) {
      if (!/price/i.test(key)) return;
      var raw = info[key];
      var value = priceTextFromUnknown(raw);
      if (value == null) return;
      var label = labelTextFromUnknown(raw);
      var combined = key + " " + label;
      var kind = "unknown";
      if (ORIGIN_LABEL_RE.test(combined) || BASE_PRICE_KEY_RE.test(key)) kind = "base";
      if (PROMO_LABEL_RE.test(combined) || PROMO_PRICE_KEY_RE.test(key)) kind = "promo";
      candidates.push({
        key: key,
        source: "skuCore." + key,
        value: value,
        kind: kind
      });
    });
    candidates = candidates.concat(embeddedSkuPriceCandidates(info));

    var primary = priceTextFromUnknown(info.price);
    var secondary = priceTextFromUnknown(info.subPrice);

    var explicitBase = candidates.find(function (c) {
      return c.kind === "base";
    });
    var explicitPromo = candidates.find(function (c) {
      return c.kind === "promo";
    });

    var base = explicitBase ? explicitBase.value : null;
    var promo = explicitPromo ? explicitPromo.value : null;
    var baseSource = explicitBase ? explicitBase.source || "skuCore." + explicitBase.key : null;
    var promoSource = explicitPromo ? explicitPromo.source || "skuCore." + explicitPromo.key : null;
    var confidence = explicitBase ? "high" : "unknown";

    if (base == null && primary != null && secondary != null && !pricesClose(primary, secondary)) {
      base = Math.max(primary, secondary);
      promo = promo != null ? promo : Math.min(primary, secondary);
      baseSource = primary >= secondary ? "skuCore.price" : "skuCore.subPrice";
      promoSource = promoSource || (primary < secondary ? "skuCore.price" : "skuCore.subPrice");
      confidence = "structured_pair";
    } else if (base == null && primary != null) {
      base = primary;
      baseSource = "skuCore.price";
      confidence = "structured_primary";
      if (promo == null && secondary != null && secondary < primary && !pricesClose(primary, secondary)) {
        promo = secondary;
        promoSource = "skuCore.subPrice";
      }
    } else if (base == null && secondary != null) {
      promo = promo != null ? promo : secondary;
      promoSource = promoSource || "skuCore.subPrice";
      confidence = "needs_confirmation";
    }

    return {
      base: base,
      promo: promo,
      baseSource: baseSource,
      promoSource: promoSource,
      confidence: confidence,
      candidates: candidates
    };
  }

  /**
   * Product-level structured prices already loaded in ICE.
   * Priority (the minimum structured SKU price is applied later, after SKU rows exist):
   * 1) skuCore.sku2info["0"] ("起" baseline)
   * 2) componentsVO.priceVO.price / extraPrice. Live 2026-10-11 evidence: with a
   *    URL skuId, priceVO can follow the selected SKU (Hollybox 79.8) while still
   *    labelled "起", so it is only "needs_confirmation" when skuId is present.
   * DOM is handled separately because a URL skuId makes the displayed DOM price
   * selected-SKU evidence, not product-level cost.
   */
  function structuredProductPrices(res, selectedSkuHint) {
    var out = {
      base: null,
      promo: null,
      baseSource: null,
      promoSource: null,
      confidence: "unknown",
      candidates: []
    };
    if (!res || typeof res !== "object") return out;

    var infoMap =
      res.skuCore && res.skuCore.sku2info && typeof res.skuCore.sku2info === "object"
        ? res.skuCore.sku2info
        : {};
    var zeroInfo = infoMap["0"] || infoMap[0] || null;
    if (zeroInfo) {
      var zeroPrices = structuredSkuPrices(zeroInfo);
      if (zeroPrices.base != null) {
        out.base = zeroPrices.base;
        out.baseSource = "ice.skuCore.sku2info.0.price";
        out.confidence =
          zeroPrices.confidence === "unknown" ? "structured_primary" : zeroPrices.confidence;
        out.candidates.push({
          key: "skuCore.sku2info.0.price",
          source: out.baseSource,
          value: zeroPrices.base,
          kind: "base"
        });
      }
      if (zeroPrices.promo != null) {
        out.promo = zeroPrices.promo;
        out.promoSource = "ice.skuCore.sku2info.0.promo";
        out.candidates.push({
          key: "skuCore.sku2info.0.promo",
          source: out.promoSource,
          value: zeroPrices.promo,
          kind: "promo"
        });
      }
    }

    var priceVO =
      res.componentsVO &&
      res.componentsVO.priceVO &&
      typeof res.componentsVO.priceVO === "object"
        ? res.componentsVO.priceVO
        : null;

    if (priceVO) {
      var baseNode = priceVO.price;
      var baseValue = priceTextFromUnknown(baseNode);
      var baseLabel = labelTextFromUnknown(baseNode);
      var voBaseUsable = baseValue != null && !PROMO_LABEL_RE.test(baseLabel);
      if (voBaseUsable) {
        out.candidates.push({
          key: "componentsVO.priceVO.price",
          source: "ice.componentsVO.priceVO.price",
          value: baseValue,
          kind: "base"
        });
        if (out.base == null) {
          out.base = baseValue;
          out.baseSource = "ice.componentsVO.priceVO.price";
          out.confidence = selectedSkuHint ? "needs_confirmation" : "high";
        }
      }

      // extraPrice belongs to the same priceVO state; only trust it as product
      // promo when that priceVO base agrees with the chosen product baseline.
      var promoNode = priceVO.extraPrice;
      var promoValue = priceTextFromUnknown(promoNode);
      var promoLabel = labelTextFromUnknown(promoNode);
      if (promoValue != null && PROMO_LABEL_RE.test(promoLabel)) {
        out.candidates.push({
          key: "componentsVO.priceVO.extraPrice",
          source: "ice.componentsVO.priceVO.extraPrice",
          value: promoValue,
          kind: "promo"
        });
        if (out.promo == null && voBaseUsable && pricesClose(baseValue, out.base)) {
          out.promo = promoValue;
          out.promoSource = "ice.componentsVO.priceVO.extraPrice";
          out.voBase = baseValue;
        }
      }
    }

    return out;
  }

  // Placeholder rows sellers add for postage/deposits/notes ("补差价专拍 ¥1").
  // They must never become the product "起" baseline.
  var NON_SALE_SKU_RE =
    /勿拍|拍下不[发發]|不[发發][货貨]|[补補]差|差[价價]|[邮郵][费費]|[运運][费費]|定金|[订訂]金|[说說]明|[须須]知|[联聯][系繫]客服/;

  function isNonSaleSkuRow(row) {
    var text = [row.option1_value, row.option2_value, row.option3_value]
      .filter(Boolean)
      .join(" ");
    return NON_SALE_SKU_RE.test(text);
  }

  /** Minimum independently captured SKU base price (excludes DOM display-only fills). */
  function minStructuredSkuBase(variants) {
    var values = (variants || [])
      .filter(function (row) {
        return (
          row &&
          row.cny_price != null &&
          row.price_source &&
          row.price_source !== "dom.selected_sku" &&
          !isNonSaleSkuRow(row)
        );
      })
      .map(function (row) {
        return Number(row.cny_price);
      })
      .filter(function (value) {
        return Number.isFinite(value) && value > 0;
      });
    return values.length ? Math.min.apply(Math, values) : null;
  }

  /**
   * Best-effort thumb URL from a SKU value node (img / data-* / background).
   */
  function thumbFromSkuNode(n, baseHref, dom) {
    if (!n) return null;
    if (n.querySelector) {
      var imgs = n.querySelectorAll("img");
      for (var i = 0; i < imgs.length; i++) {
        var u = dom.imgUrlFromEl(imgs[i], baseHref);
        if (u) return u;
      }
    }
    var selfImg = dom.imgUrlFromEl(n, baseHref);
    if (selfImg) return selfImg;
    var dataImg =
      (n.getAttribute &&
        (n.getAttribute("data-img") ||
          n.getAttribute("data-image") ||
          n.getAttribute("data-src") ||
          n.getAttribute("data-lazy-src"))) ||
      null;
    var abs = dom.absUrl(dataImg, baseHref);
    if (abs) return abs;
    var style = (n.getAttribute && n.getAttribute("style")) || "";
    var bg = style.match(/background(?:-image)?\s*:\s*url\(\s*['"]?([^'")\s]+)/i);
    if (bg && bg[1]) {
      var bu = dom.absUrl(bg[1], baseHref);
      if (bu) return bu;
    }
    return null;
  }

  function allMatchesAcrossSelectors(doc, selectors) {
    var out = [];
    var seen = [];
    var list = Array.isArray(selectors) ? selectors : selectors ? [selectors] : [];
    for (var i = 0; i < list.length; i++) {
      var sel = list[i];
      if (!sel) continue;
      try {
        var nodes = doc.querySelectorAll(sel);
        for (var j = 0; nodes && j < nodes.length; j++) {
          if (seen.indexOf(nodes[j]) >= 0) continue;
          seen.push(nodes[j]);
          out.push(nodes[j]);
        }
      } catch (_e) {}
    }
    return out;
  }

  /**
   * Some modern Tmall pages keep rich-description image URLs inside the
   * already-loaded ICE payload while the visual description is lazy-rendered.
   * Read only bounded local data; never fetch the description endpoint here.
   */
  function detailImageUrlsFromIce(res, href, dom) {
    if (!res || typeof res !== "object") return [];
    var out = [];
    var seen = {};
    var nodes = 0;
    var MAX_NODES = 4000;
    var MAX_OUT = 20;
    var DETAIL_PATH_RE = /desc|detail|description|rich.?text|rich.?content/i;
    var IMAGE_URL_RE = /(?:https?:)?\/\/[^"'\\\s<>]+?\.(?:jpe?g|png|webp|gif)(?:\?[^"'\\\s<>]*)?/gi;

    function add(raw) {
      if (!raw || out.length >= MAX_OUT) return;
      var u = dom.absUrl(raw, href);
      if (!u || seen[u]) return;
      if (!/\.(?:jpe?g|png|webp|gif)(?:\?|$)/i.test(u)) return;
      seen[u] = true;
      out.push(u);
    }

    function scanString(raw, path) {
      if (!DETAIL_PATH_RE.test(path || "")) return;
      var str = String(raw || "");
      if (!str || str.length > 250000) return;
      var match;
      IMAGE_URL_RE.lastIndex = 0;
      while ((match = IMAGE_URL_RE.exec(str)) && out.length < MAX_OUT) {
        add(match[0]);
      }
    }

    function walk(node, path, depth) {
      if (node == null || depth > 7 || nodes++ >= MAX_NODES || out.length >= MAX_OUT) return;
      if (typeof node === "string") {
        scanString(node, path);
        return;
      }
      if (typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (var ai = 0; ai < node.length && ai < 60; ai++) {
          walk(node[ai], path + "[" + ai + "]", depth + 1);
          if (nodes >= MAX_NODES || out.length >= MAX_OUT) break;
        }
        return;
      }
      var keys = Object.keys(node);
      for (var ki = 0; ki < keys.length && ki < 120; ki++) {
        var key = keys[ki];
        var next = path ? path + "." + key : key;
        var value = node[key];
        if (typeof value === "string") scanString(value, next);
        else if (value && typeof value === "object") walk(value, next, depth + 1);
        if (nodes >= MAX_NODES || out.length >= MAX_OUT) break;
      }
    }

    walk(res, "res", 0);
    return out;
  }

  function detailImageUrlFromEl(el, href, dom) {
    if (!el) return null;
    var candidates = [
      el.getAttribute && el.getAttribute("data-src"),
      el.getAttribute && el.getAttribute("data-ks-lazyload"),
      el.getAttribute && el.getAttribute("data-original"),
      el.getAttribute && el.getAttribute("data-lazy-src"),
      el.currentSrc || null,
      el.getAttribute && el.getAttribute("src")
    ];
    var srcset =
      (el.getAttribute && (el.getAttribute("data-srcset") || el.getAttribute("srcset"))) ||
      "";
    if (srcset) {
      var parts = String(srcset)
        .split(",")
        .map(function (part) {
          return part.trim().split(/\s+/)[0];
        })
        .filter(Boolean);
      if (parts.length) candidates.unshift(parts[parts.length - 1]);
    }
    for (var i = 0; i < candidates.length; i++) {
      var u = dom.absUrl(candidates[i], href);
      if (u) return u;
    }
    return null;
  }

  function canonicalAlibabaImageKey(raw, href, dom) {
    var u = dom.absUrl(raw, href);
    if (!u) return null;
    try {
      var parsed = new URL(u);
      var path = parsed.pathname;
      path = path
        .replace(/_q\d+(?:\.jpg)?_?\.webp$/i, "")
        .replace(/_\.webp$/i, "")
        .replace(/_\d+x\d+(?:q\d+)?\.jpg$/i, "")
        .replace(/\.jpg_\.webp$/i, ".jpg")
        .replace(/\.png_\.webp$/i, ".png");
      return parsed.hostname.toLowerCase() + path;
    } catch (_e) {
      return String(u).split("?")[0].replace(/_\.webp$/i, "");
    }
  }

  function filterDetailImageUrls(urls, href, dom, mainUrls, variants) {
    var mainKeys = {};
    (mainUrls || []).forEach(function (u) {
      var key = canonicalAlibabaImageKey(u, href, dom);
      if (key) mainKeys[key] = true;
    });
    var variantKeys = {};
    (variants || []).forEach(function (row) {
      var key = canonicalAlibabaImageKey(row && row.image_url, href, dom);
      if (key) variantKeys[key] = true;
    });

    var ownerCounts = {};
    (urls || []).forEach(function (u) {
      var m = String(u || "").match(/!!(\d+)/);
      if (m) ownerCounts[m[1]] = (ownerCounts[m[1]] || 0) + 1;
    });
    var dominantOwner = null;
    Object.keys(ownerCounts)
      .sort(function (a, b) {
        return ownerCounts[b] - ownerCounts[a];
      })
      .some(function (owner) {
        if (ownerCounts[owner] >= 2 && !/^600000000/.test(owner)) {
          dominantOwner = owner;
          return true;
        }
        return false;
      });

    return (urls || []).filter(function (u) {
      if (!u) return false;
      var text = String(u);
      if (/^(?:data|blob):/i.test(text)) return false;
      if (/transparent|blank|loading|placeholder|spacer|1x1|imglazyload|spaceball/i.test(text)) return false;
      // Taobao platform separators/badges, not seller detail art.
      if (/!!600000000\d+-2-tps-/i.test(text)) return false;

      var key = canonicalAlibabaImageKey(u, href, dom);
      if (key && (mainKeys[key] || variantKeys[key])) return false;

      if (dominantOwner) {
        var owner = text.match(/!!(\d+)/);
        if (owner && owner[1] !== dominantOwner && /^600000000/.test(owner[1])) return false;
      }
      return true;
    });
  }

  // host + path only (no query/hash) so diagnostics never persist tokens.
  function hostPathSample(raw, href) {
    if (!raw) return null;
    try {
      var u = new URL(String(raw).trim(), href);
      if (!/^https?:$/i.test(u.protocol)) return null;
      return (u.hostname + u.pathname).slice(0, 160);
    } catch (_e) {
      return null;
    }
  }

  // Bounded scan of loaded ICE data for desc/detail keys that carry a URL.
  function iceDescUrlKeySamples(res, href) {
    var out = [];
    var nodes = 0;
    function walk(node, path, depth) {
      if (!node || typeof node !== "object" || depth > 6 || out.length >= 12 || nodes++ > 600) return;
      var keys = Object.keys(node);
      for (var i = 0; i < keys.length && i < 120 && out.length < 12; i++) {
        var key = keys[i];
        var value = node[key];
        var next = path + "." + key;
        if (typeof value === "string") {
          if (/desc|detail/i.test(key) && /^(?:https?:)?\/\//i.test(value.trim())) {
            var sample = hostPathSample(value, href);
            if (sample) out.push({ path: next.slice(0, 120), url: sample });
          }
        } else if (value && typeof value === "object") {
          walk(value, next, depth + 1);
        }
      }
    }
    walk(res, "res", 0);
    return out;
  }

  // Diagnostic-only: bounded counts and rejection reasons, without changing filtering.
  function collectDetailDebug(doc, href, dom, detailNodes, domCandidates, iceCandidates, mainUrls, variants, iceRes) {
    var LIMIT = 40;
    var all = (domCandidates || []).concat(iceCandidates || []).slice(0, LIMIT);
    var mainKeys = {};
    var variantKeys = {};
    (mainUrls || []).forEach(function (u) {
      var key = canonicalAlibabaImageKey(u, href, dom);
      if (key) mainKeys[key] = true;
    });
    (variants || []).forEach(function (v) {
      var key = canonicalAlibabaImageKey(v && v.image_url, href, dom);
      if (key) variantKeys[key] = true;
    });
    var ownerCounts = {};
    all.forEach(function (u) {
      var m = String(u || "").match(/!!(\d+)/);
      if (m) ownerCounts[m[1]] = (ownerCounts[m[1]] || 0) + 1;
    });
    var dominantOwner = Object.keys(ownerCounts).sort(function (a, b) {
      return ownerCounts[b] - ownerCounts[a];
    }).filter(function (id) { return ownerCounts[id] >= 2 && !/^600000000/.test(id); })[0] || null;
    var rejected = { main_duplicate: 0, variant_duplicate: 0, tps: 0, placeholder: 0, other: 0 };
    var examples = [];
    all.forEach(function (u) {
      var t = String(u || "");
      var key = canonicalAlibabaImageKey(t, href, dom);
      var reason = null;
      if (!t || /^(?:data|blob):/i.test(t)) reason = "other";
      else if (/transparent|blank|loading|placeholder|spacer|1x1/i.test(t)) reason = "placeholder";
      else if (/!!600000000\d+-2-tps-/i.test(t)) reason = "tps";
      else if (key && mainKeys[key]) reason = "main_duplicate";
      else if (key && variantKeys[key]) reason = "variant_duplicate";
      else if (dominantOwner) {
        var owner = t.match(/!!(\d+)/);
        if (owner && owner[1] !== dominantOwner && /^600000000/.test(owner[1])) reason = "tps";
      }
      if (reason) {
        rejected[reason]++;
        if (examples.length < 12) examples.push({ source: "detail_candidate", reason: reason, url: t.slice(0, 180) });
      }
    });
    var iframeCount = 0;
    var bgCount = 0;
    var iframeSamples = [];
    var backgroundSamples = [];
    var iceDescSamples = [];
    try {
      var frames = doc.querySelectorAll("iframe");
      iframeCount = Math.min(frames.length, 200);
      for (var f = 0; f < frames.length && f < 50 && iframeSamples.length < 12; f++) {
        var frameSrc = hostPathSample(frames[f].getAttribute("src") || frames[f].getAttribute("data-src"), href);
        if (frameSrc && iframeSamples.indexOf(frameSrc) === -1) iframeSamples.push(frameSrc);
      }
      var nodes = doc.querySelectorAll("[style*='background']");
      var max = Math.min(nodes.length, 500);
      for (var i = 0; i < max; i++) {
        var style = nodes[i].getAttribute("style") || "";
        var bgMatch = style.match(/background(?:-image)?\s*:[^;]*url\(\s*['"]?([^'")]+)/i);
        if (!bgMatch) continue;
        bgCount++;
        var bgSample = backgroundSamples.length < 12 ? hostPathSample(bgMatch[1], href) : null;
        if (bgSample && backgroundSamples.indexOf(bgSample) === -1) backgroundSamples.push(bgSample);
      }
      iceDescSamples = iceDescUrlKeySamples(iceRes, href);
    } catch (_err) { /* diagnostics must not affect capture */ }
    return {
      dom_img_nodes: Math.min((detailNodes || []).length, 5000),
      before_filter_dom_candidates: (domCandidates || []).length,
      before_filter_ice_candidates: (iceCandidates || []).length,
      sampled_candidates: all.length,
      rejected_by_rule: rejected,
      rejected_examples: examples,
      iframe_nodes: iframeCount,
      inline_background_image_nodes: bgCount,
      iframe_src_samples: iframeSamples,
      background_image_samples: backgroundSamples,
      ice_desc_url_keys: iceDescSamples,
      limits: { candidate_sample: LIMIT, examples: 12, background_nodes_scanned: 500, samples: 12 }
    };
  }

  // Shared, byte-for-byte equivalent value text rule for capture and interaction.
  function skuValueText(n, dom) {
    var textChild =
      n.querySelector && n.querySelector("[class*='valueItemText']");
    var t =
      (n.getAttribute &&
        (n.getAttribute("data-value") || n.getAttribute("title"))) ||
      (textChild &&
        ((textChild.getAttribute && textChild.getAttribute("title")) ||
          dom.textOf(textChild))) ||
      dom.textOf(n);
    t = String(t || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!t || t.length > 160) return "";
    if (/^请选择|請選擇|选择|選擇/i.test(t)) return "";
    if (/^(推荐|推薦|切换大图模式|切換大圖模式)$/i.test(t)) return "";
    return t;
  }

  // Live SKU nodes must be read afresh for each click (React may replace them).
  function taobaoSkuNodes(doc, host) {
    var S = resolveSelectors(host), dom = NestoryCap.domUtil;
    var rootEl = dom.firstMatch(doc, S.skuRoot);
    if (!rootEl) return [];
    var groups = [], sels = S.skuAxis && S.skuAxis.length
      ? S.skuAxis : ["dl.tb-prop", "[class*='skuItem']", "[class*='SkuItem']"];
    for (var ai = 0; ai < sels.length && !groups.length; ai++) {
      try {
        var ns = rootEl.querySelectorAll(sels[ai]);
        for (var i = 0; i < ns.length; i++) groups.push(ns[i]);
      } catch (_err) {}
    }
    if (!groups.length) groups = [rootEl];
    var axes = [];
    groups.forEach(function (g) {
      var label = null;
      if (S.skuAxisLabel) for (var i = 0; i < S.skuAxisLabel.length; i++) {
        try {
          var le = g.querySelector(S.skuAxisLabel[i]);
          if (le) { label = dom.textOf(le); if (label) break; }
        } catch (_e) {}
      }
      if (!label) {
        var dt = g.querySelector && g.querySelector("dt");
        if (dt) label = dom.textOf(dt);
      }
      if (!label) return;
      label = label.replace(/[:：]\s*$/, "").trim();
      if (!label || label.length > 40 || /^(数量|數量|购买数量|購買數量)$/.test(label)) return;
      if (axes.some(function (a) { return a.label !== label && a.label.indexOf(label) >= 0 && a.label.length > label.length; })) return;
      var nodes = [];
      if (S.skuValue) for (var j = 0; j < S.skuValue.length; j++) {
        try {
          var matches = g.querySelectorAll(S.skuValue[j]);
          if (matches && matches.length) {
            for (var k = 0; k < matches.length; k++) nodes.push(matches[k]);
            break;
          }
        } catch (_e2) {}
      }
      if (!nodes.length) try {
        var lis = g.querySelectorAll("li");
        for (var l = 0; l < lis.length; l++) nodes.push(lis[l]);
      } catch (_e3) {}
      var seen = {}, values = [];
      nodes.forEach(function (n) {
        var t = skuValueText(n, dom);
        var vid = (n.getAttribute && n.getAttribute("data-vid")) || null;
        var seenKey = vid ? "vid:" + vid : "text:" + t;
        if (!t || seen[seenKey]) return;
        seen[seenKey] = true;
        var cls = (n.getAttribute && n.getAttribute("class")) || "";
        values.push({
          text: t, node: n, vid: vid,
          selected: /isSelected|selected|active|checked/i.test(cls) ||
            n.getAttribute("aria-checked") === "true" || n.getAttribute("aria-selected") === "true",
          disabled: /isDisabled|disabled|soldOut|sold-out/i.test(cls) ||
            n.getAttribute("aria-disabled") === "true" || n.getAttribute("data-disabled") === "true"
        });
      });
      if (values.length) axes.push({ label: label, values: values });
    });
    return axes;
  }

  /**
   * 沒有折扣的商品只有一個價格，但節點 class 一樣叫 highlightPrice。
   * 價格框裡除了數字沒有任何標籤（券后、平台加补后…）才算原價；有不認得的字就不猜。
   */
  function unlabeledSinglePrice(doc) {
    var box = NestoryCap.domUtil.firstMatch(doc, ["[class*='highlightPrice']"]);
    if (!box) return null;
    var around = String((box.parentElement && box.parentElement.textContent) || "");
    if (ORIGIN_LABEL_RE.test(around) || PROMO_LABEL_RE.test(around)) return null;
    var text = String(box.textContent || "").replace(/[\s,，]/g, "")
      .replace(/[约約≈].*$/, "") // 「约 TWD 638」換算價
      .replace(/^[¥￥]/, "");
    if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
    var value = Number(text);
    return value > 0 ? value : null;
  }

  function taobaoReadPrice(doc, host) {
    var S = resolveSelectors(host), dom = NestoryCap.domUtil;
    var prices = extractPrices(doc, S, dom);
    var p = dom.firstMatch(doc, S.price);
    for (var i = 0; i < 3 && p && p.parentElement; i++) p = p.parentElement;
    var text = String((p && p.textContent) || "").replace(/\s+/g, " ").trim().slice(0, 200);
    var single = prices.onlyPromo ? unlabeledSinglePrice(doc) : null;
    if (single != null) return { base: single, promo: null, text: text };
    return { base: prices.onlyPromo ? null : prices.price_cny,
      promo: prices.promo_price_cny, text: text };
  }

  function extractSkuFromRoot(rootEl, S, dom, baseHref) {
    var axes = [];
    var valuesPerAxis = [];
    var imageByValue = {};
    if (!rootEl) return { axes: axes, valuesPerAxis: valuesPerAxis, imageByValue: imageByValue };

    // CAP-2.7: first matching skuAxis selector wins (ssr2025 skuItem-- before skuItemClipX).
    var groups = [];
    var axisSels =
      S.skuAxis && S.skuAxis.length
        ? S.skuAxis
        : ["dl.tb-prop", "[class*='skuItem']", "[class*='SkuItem']"];
    for (var ai = 0; ai < axisSels.length && !groups.length; ai++) {
      try {
        var dls = rootEl.querySelectorAll(axisSels[ai]);
        if (dls && dls.length) {
          for (var i = 0; i < dls.length; i++) groups.push(dls[i]);
        }
      } catch (_e) {}
    }

    if (!groups.length) {
      groups = [rootEl];
    }

    groups.forEach(function (g) {
      var label = null;
      if (S.skuAxisLabel) {
        for (var i = 0; i < S.skuAxisLabel.length; i++) {
          try {
            var le = g.querySelector(S.skuAxisLabel[i]);
            if (le) {
              label = dom.textOf(le);
              if (label) break;
            }
          } catch (_e2) {}
        }
      }
      if (!label) {
        var dt = g.querySelector && g.querySelector("dt");
        if (dt) label = dom.textOf(dt);
      }
      if (!label) return;

      label = label.replace(/[:：]\s*$/, "").trim();
      if (!label || label.length > 40) return;
      if (/^(数量|數量|购买数量|購買數量)$/.test(label)) return;
      // 「分類」 is a fragment of 「顏色分類」 — not a second empty axis.
      if (
        axes.some(function (a) {
          return a !== label && a.indexOf(label) >= 0 && a.length > label.length;
        })
      ) {
        return;
      }

      var vals = [];
      var valueNodes = [];
      if (S.skuValue) {
        for (var j = 0; j < S.skuValue.length; j++) {
          try {
            var ns = g.querySelectorAll(S.skuValue[j]);
            if (ns && ns.length) {
              for (var k = 0; k < ns.length; k++) valueNodes.push(ns[k]);
              if (valueNodes.length) break;
            }
          } catch (_e3) {}
        }
      }
      if (!valueNodes.length) {
        try {
          var lis = g.querySelectorAll("li");
          for (var x = 0; x < lis.length; x++) valueNodes.push(lis[x]);
        } catch (_e4) {}
      }
      valueNodes.forEach(function (n) {
        var t = skuValueText(n, dom);
        if (!t) return;
        vals.push(t);
        var thumb = thumbFromSkuNode(n, baseHref, dom);
        if (thumb && !imageByValue[t]) {
          imageByValue[t] = thumb;
        }
      });
      var uniq = [];
      var seen = {};
      vals.forEach(function (v) {
        if (!seen[v]) {
          seen[v] = true;
          uniq.push(v);
        }
      });
      if (uniq.length) {
        axes.push(label);
        valuesPerAxis.push(uniq);
      }
    });

    return { axes: axes, valuesPerAxis: valuesPerAxis, imageByValue: imageByValue };
  }

  function extractParams(doc, S, dom) {
    var params = {};
    var rows = dom.allMatch(doc, S.paramsTable);
    rows.forEach(function (row) {
      var tag = row.tagName ? String(row.tagName).toLowerCase() : "";
      if (tag === "li") {
        var t = dom.textOf(row);
        var m = t.match(/^(.{1,30}?)[：:]\s*(.+)$/);
        if (m) {
          params[m[1].trim()] = m[2].trim();
        }
        return;
      }
      var th = row.querySelector && (row.querySelector("th") || row.querySelector("td:first-child"));
      var td =
        row.querySelector &&
        (row.querySelector("td:last-child") || row.querySelectorAll("td")[1]);
      if (th && td && th !== td) {
        var k = dom.textOf(th).replace(/[:：]\s*$/, "");
        var v = dom.textOf(td);
        if (k && v && k !== v) params[k] = v;
        return;
      }
      var children = row.children ? Array.prototype.slice.call(row.children) : [];
      if (children.length >= 2) {
        var k2 = dom.textOf(children[0]).replace(/[:：]\s*$/, "");
        var v2 = dom.textOf(children[1]);
        // ssr2025 emphasis chips: large title is the value, subtitle is the label
        var rowClass = (row.getAttribute && row.getAttribute("class")) || "";
        if (/emphasisParams/i.test(rowClass)) {
          var swapped = k2;
          k2 = v2.replace(/[:：]\s*$/, "");
          v2 = swapped;
        }
        if (k2 && v2) params[k2] = v2;
      }
    });
    return params;
  }

  /**
   * CAP-2.8: Tmall/Taobao SSR embeds full SKU in __ICE_APP_CONTEXT__.
   * Content scripts cannot read the page window (isolated world), so parse the
   * inline script. This is how size/color still exist when the size picker is
   * collapsed or image-only in the DOM.
   */
  function parseJsonObjectAt(text, braceIndex) {
    if (braceIndex < 0 || braceIndex >= text.length || text[braceIndex] !== "{") {
      return null;
    }
    var depth = 0;
    var inStr = false;
    var esc = false;
    var quote = "";
    for (var j = braceIndex; j < text.length; j++) {
      var ch = text[j];
      if (inStr) {
        if (esc) {
          esc = false;
          continue;
        }
        if (ch === "\\") {
          esc = true;
          continue;
        }
        if (ch === quote) inStr = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = true;
        quote = ch;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(braceIndex, j + 1));
          } catch (_e) {
            return null;
          }
        }
      }
    }
    return null;
  }

  function findIceObjectBrace(text, from) {
    var slice = text.slice(from);
    var m = slice.match(/var\s+b\s*=\s*\{/);
    if (m && m.index >= 0) return from + m.index + m[0].length - 1;
    m = slice.match(/__ICE_APP_CONTEXT__\s*=\s*\{/);
    if (m && m.index >= 0) return from + m.index + m[0].length - 1;
    return -1;
  }

  function iceHasSku(parsed) {
    var res = iceResFromContext(parsed);
    return !!(res && res.skuBase && Array.isArray(res.skuBase.props) && res.skuBase.props.length);
  }

  function parseIceAppContext(doc) {
    if (!doc || !doc.querySelectorAll) return null;
    var scripts = doc.querySelectorAll("script");
    var fallback = null;
    for (var i = 0; i < scripts.length; i++) {
      var t = scripts[i].textContent || scripts[i].innerText || "";
      if (!t || t.indexOf("__ICE_APP_CONTEXT__") < 0) continue;
      var searchFrom = 0;
      var guard = 0;
      while (guard++ < 8) {
        var brace = findIceObjectBrace(t, searchFrom);
        if (brace < 0) break;
        var parsed = parseJsonObjectAt(t, brace);
        if (parsed) {
          if (iceHasSku(parsed)) return parsed;
          if (!fallback) fallback = parsed;
        }
        searchFrom = brace + 1;
      }
    }
    return fallback;
  }

  function iceResFromContext(ice) {
    if (!ice || typeof ice !== "object") return null;
    var home = ice.loaderData && ice.loaderData.home;
    var res = home && home.data && home.data.res;
    if (res && typeof res === "object") return res;
    if (ice.res && typeof ice.res === "object") return ice.res;
    return null;
  }

  function iceParamsFromRes(res) {
    var params = {};
    var ind = res && res.plusViewVO && res.plusViewVO.industryParamVO;
    if (!ind) return params;
    function take(list) {
      if (!list || !list.length) return;
      for (var i = 0; i < list.length; i++) {
        var row = list[i] || {};
        var k = String(row.propertyName || "").trim();
        var v = String(row.valueName || "").trim();
        if (k && v) params[k] = v;
      }
    }
    take(ind.enhanceParamList);
    take(ind.basicParamList);
    return params;
  }

  function readSourceQuantity(info) {
    if (!info || typeof info !== "object" || info.quantity == null || info.quantity === "") return null;
    var n = Number(info.quantity);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  }

  function iceSkuFromRes(res) {
    var base = res && res.skuBase;
    if (!base || !Array.isArray(base.props) || !base.props.length) return null;
    var axes = [];
    var valuesPerAxis = [];
    var imageByValue = {};
    var pairToValue = {};
    for (var p = 0; p < base.props.length && axes.length < 3; p++) {
      var prop = base.props[p] || {};
      var axisName = String(prop.name || "").trim();
      if (!axisName) continue;
      var vals = [];
      var list = Array.isArray(prop.values) ? prop.values : [];
      for (var v = 0; v < list.length; v++) {
        var item = list[v] || {};
        var vn = String(item.name || "").trim();
        if (!vn) continue;
        vals.push(vn);
        pairToValue[String(prop.pid) + ":" + String(item.vid)] = {
          axis: axisName,
          name: vn
        };
        if (item.image && !imageByValue[vn]) imageByValue[vn] = String(item.image);
      }
      if (!vals.length) continue;
      if (
        axes.some(function (a) {
          return a !== axisName && a.indexOf(axisName) >= 0 && a.length > axisName.length;
        })
      ) {
        continue;
      }
      axes.push(axisName);
      valuesPerAxis.push(vals);
    }
    if (!axes.length) return null;

    var variants_flat = [];
    var skus = Array.isArray(base.skus) ? base.skus : [];
    var infoMap = (res.skuCore && res.skuCore.sku2info) || {};
    for (var s = 0; s < skus.length && variants_flat.length < 200; s++) {
      var sku = skus[s] || {};
      var parts = String(sku.propPath || "")
        .split(";")
        .map(function (x) {
          return x.trim();
        })
        .filter(Boolean);
      if (!parts.length) continue;
      var flat = {
        option1_name: null,
        option1_value: null,
        option2_name: null,
        option2_value: null,
        option3_name: null,
        option3_value: null,
        cny_price: null,
        promo_price_cny: null,
        price_source: null,
        promo_price_source: null,
        price_confidence: "unknown",
        price_candidates: [],
        sku: sku.skuId ? String(sku.skuId) : null,
        image_url: null,
        source_quantity: null,
        source_stock_status: "unknown"
      };
      var ok = true;
      for (var d = 0; d < Math.min(parts.length, 3); d++) {
        var meta = pairToValue[parts[d]];
        if (!meta) {
          ok = false;
          break;
        }
        flat["option" + (d + 1) + "_name"] = meta.axis;
        flat["option" + (d + 1) + "_value"] = meta.name;
      }
      if (!ok || !flat.option1_value) continue;
      var info = infoMap[sku.skuId] || infoMap[String(sku.skuId)] || {};
      flat.source_quantity = readSourceQuantity(info);
      flat.source_stock_status =
        flat.source_quantity == null ? "unknown" : flat.source_quantity === 0 ? "sold_out" : "in_stock";
      var skuPrices = structuredSkuPrices(info);
      flat.cny_price = skuPrices.base;
      flat.promo_price_cny = skuPrices.promo;
      flat.price_source = skuPrices.baseSource;
      flat.promo_price_source = skuPrices.promoSource;
      flat.price_confidence = skuPrices.confidence;
      flat.price_candidates = skuPrices.candidates;
      variants_flat.push(flat);
    }

    return {
      axes: axes,
      valuesPerAxis: valuesPerAxis,
      imageByValue: imageByValue,
      variants_flat: variants_flat
    };
  }

  /**
   * CAP-2.6 / 86: scan common price nodes for labeled 优惠前 / 券后 text.
   * @returns {{ original: number|null, promo: number|null, onlyPromo: boolean }}
   */
  function extractPrices(doc, S, dom) {
    var original = null;
    var promo = null;
    var saleDisplay = null;

    // Selector-based candidates
    var originalRaw =
      dom.firstText(doc, S.originalPrice) || dom.firstText(doc, S.listPrice);
    original = NestoryCap.parsePrice(originalRaw);

    var promoRaw = dom.firstText(doc, S.promoPrice);
    promo = NestoryCap.parsePrice(promoRaw);

    var saleRaw = dom.firstText(doc, S.price);
    saleDisplay = NestoryCap.parsePrice(saleRaw);

    // Labeled text walk (honest: only when label clearly present)
    try {
      var walk = doc.querySelectorAll
        ? doc.querySelectorAll(
            "[class*='Price'], [class*='price'], .price-box, .tb-detail-hd, del, strong"
          )
        : [];
      for (var i = 0; i < walk.length && i < 80; i++) {
        var el = walk[i];
        var txt = dom.textOf(el);
        if (!txt || txt.length > 80) continue;
        var p = NestoryCap.parsePrice(txt);
        if (p == null) continue;
        if (ORIGIN_LABEL_RE.test(txt) && original == null) {
          original = p;
        }
        if (PROMO_LABEL_RE.test(txt) && promo == null) {
          promo = p;
        }
      }
    } catch (_e) {}

    // del / line-through as original when still empty
    if (original == null) {
      try {
        var dels = doc.querySelectorAll("del, [class*='lineThrough'], .tb-price-original");
        for (var d = 0; d < dels.length; d++) {
          var dp = NestoryCap.parsePrice(dom.textOf(dels[d]));
          if (dp != null) {
            original = dp;
            break;
          }
        }
      } catch (_e2) {}
    }

    /**
     * Decision (A1/B1):
     * - original + promo/sale → price_cny=original, promo_price_cny=promo||sale
     * - only original → price_cny=original
     * - only sale/promo → price_cny=that, onlyPromo warning
     */
    var price_cny = null;
    var promo_price_cny = null;
    var onlyPromo = false;
    var price_source = null;
    var price_confidence = "unknown";
    var price_candidates = [];

    if (original != null) {
      price_candidates.push({ source: "dom.original", kind: "base", value: original });
    }
    if (saleDisplay != null) {
      price_candidates.push({ source: "dom.display", kind: "display", value: saleDisplay });
    }
    if (promo != null) {
      price_candidates.push({ source: "dom.promo", kind: "promo", value: promo });
    }

    if (original != null && (promo != null || saleDisplay != null)) {
      price_cny = original;
      price_source = "dom.original";
      price_confidence = "high";
      if (promo != null && Math.abs(promo - original) >= 0.001) {
        promo_price_cny = promo;
      } else if (saleDisplay != null && Math.abs(saleDisplay - original) >= 0.001) {
        promo_price_cny = saleDisplay;
      } else if (promo != null) {
        promo_price_cny = promo;
      }
    } else if (original != null) {
      price_cny = original;
      price_source = "dom.original";
      price_confidence = "high";
      if (promo != null && Math.abs(promo - original) >= 0.001) {
        promo_price_cny = promo;
      }
    } else if (promo != null) {
      promo_price_cny = promo;
      onlyPromo = true;
      price_confidence = "needs_confirmation";
    } else if (saleDisplay != null) {
      price_cny = saleDisplay;
      price_source = "dom.display";
      price_confidence = "display_only";
    }

    return {
      price_cny: price_cny,
      promo_price_cny: promo_price_cny,
      onlyPromo: onlyPromo,
      price_source: price_source,
      price_confidence: price_confidence,
      price_candidates: price_candidates
    };
  }

  var RECOMMEND_ZONE_RE = /recommend|guessulike|guess-like|guesslike/i;
  function insideRecommendZone(el) {
    for (var n = el && el.parentElement; n; n = n.parentElement) {
      var cls = (n.getAttribute && n.getAttribute("class")) || "";
      if (RECOMMEND_ZONE_RE.test(cls)) return true;
    }
    return false;
  }

  function reviewText(value, max) {
    if (value == null) return "";
    return String(value).replace(/\s+/g, " ").trim().slice(0, max);
  }

  function reviewCount(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    var text = reviewText(value, 40).replace(/,/g, "");
    var match = text.match(/-?\d+(?:\.\d+)?/);
    if (!match) return null;
    var count = Number(match[0]);
    return Number.isFinite(count) ? count : null;
  }

  function taobaoSourceReviews(doc, iceRes) {
    var rate = iceRes && iceRes.rateVO;
    if (rate && typeof rate === "object") {
      var tags = (Array.isArray(rate.keywords) ? rate.keywords : [])
        .map(function (item) {
          if (!item || typeof item !== "object") return null;
          var text = reviewText(item.title, 40);
          if (!text) return null;
          return { text: text, count: reviewCount(item.count) };
        })
        .filter(Boolean)
        .slice(0, 12);

      var groupItems =
        rate.group && Array.isArray(rate.group.items) ? rate.group.items : [];
      var samples = groupItems
        .map(function (item) {
          if (!item || typeof item !== "object") return null;
          var text = reviewText(item.content, 300);
          if (!text) return null;
          var sku = reviewText(item.skuInfo, 100).replace(/^已购\s*/, "");
          sku = reviewText(sku, 80);
          return {
            text: text,
            sku: sku || null,
            date: reviewText(item.dateTime, 20) || null
          };
        })
        .filter(Boolean)
        .slice(0, 5);

      var signals = [];
      var endorse =
        iceRes &&
        iceRes.itemEndorseVO &&
        Array.isArray(iceRes.itemEndorseVO.endorseList)
          ? iceRes.itemEndorseVO.endorseList
          : [];
      endorse.forEach(function (item) {
        var list = item && Array.isArray(item.textList) ? item.textList : [];
        list.forEach(function (value) {
          var text = reviewText(value, 40);
          if (text && signals.length < 6) signals.push(text);
        });
      });

      var out = {
        source: "ice",
        total_text: reviewText(rate.totalCount, 20) || null,
        good_rate_text:
          reviewText(rate.favorableRate && rate.favorableRate.rateText, 40) || null,
        tags: tags,
        samples: samples,
        signals: signals
      };
      if (
        !out.total_text &&
        !out.good_rate_text &&
        !out.tags.length &&
        !out.samples.length &&
        !out.signals.length
      ) {
        return null;
      }
      return out;
    }

    var root =
      doc && doc.querySelector ? doc.querySelector("[class*='Comments--']") : null;
    if (!root) return null;

    var rateEl = root.querySelector("[class*='rateTextTitle--']");
    var domTags = Array.prototype.slice
      .call(root.querySelectorAll("[class*='imprItem--']"))
      .map(function (item) {
        var countEl = item.querySelector("[class*='imprItemCount--']");
        var countText = countEl ? reviewText(countEl.textContent, 40) : "";
        var full = reviewText(item.textContent, 100);
        var text = countText ? reviewText(full.replace(countText, ""), 40) : reviewText(full, 40);
        if (!text) return null;
        return { text: text, count: reviewCount(countText) };
      })
      .filter(Boolean)
      .slice(0, 12);

    var domSamples = Array.prototype.slice
      .call(root.querySelectorAll("[class*='Comment--'] [class*='content--']"))
      .map(function (item) {
        var text = reviewText(item.textContent, 300);
        return text ? { text: text, sku: null, date: null } : null;
      })
      .filter(Boolean)
      .slice(0, 5);

    var domOut = {
      source: "dom",
      total_text: null,
      good_rate_text: rateEl ? reviewText(rateEl.textContent, 40) || null : null,
      tags: domTags,
      samples: domSamples,
      signals: []
    };
    if (!domOut.good_rate_text && !domOut.tags.length && !domOut.samples.length) return null;
    return domOut;
  }

  function captureTaobao(doc, baseHref, host, selectorsOverride) {
    var href = baseHref || "https://item.taobao.com/";
    var h = host || "";
    var S = selectorsOverride || resolveSelectors(h);
    var dom = NestoryCap.domUtil;
    var warnings = [];

    var title =
      dom.firstText(doc, S.title) ||
      (doc.title
        ? String(doc.title)
            .replace(/-淘宝网|-淘寶網|-天猫|-天貓.*$/i, "")
            .trim()
        : null);
    if (!title) warnings.push("title: 未抓到");

    var prices = extractPrices(doc, S, dom);
    var domSelectedPriceCny = prices.price_cny;
    var price_cny = prices.price_cny;
    var promo_price_cny = prices.promo_price_cny;
    var price_source = prices.price_source;
    var price_confidence = prices.price_confidence;
    var price_candidates = prices.price_candidates.slice();
    var price_conflict = null;
    var selectedSkuHint = skuHintFromUrl(href);

    // A1: list_price_cny optional; do not force when price_cny already holds original
    var list_price_cny = null;

    var skuRoot = dom.firstMatch(doc, S.skuRoot);
    var skuParts = extractSkuFromRoot(skuRoot, S, dom, href);
    var ice = parseIceAppContext(doc);
    var iceRes = iceResFromContext(ice);
    var iceSku = iceSkuFromRes(iceRes);
    var iceParams = iceParamsFromRes(iceRes);
    var price_debug = collectPriceDebug(iceRes);
    var productStructuredPrices = structuredProductPrices(iceRes, selectedSkuHint);

    if (productStructuredPrices.base != null) {
      price_cny = productStructuredPrices.base;
      price_source = productStructuredPrices.baseSource;
      price_confidence = productStructuredPrices.confidence;
      promo_price_cny =
        productStructuredPrices.promo != null
          ? productStructuredPrices.promo
          : selectedSkuHint
            ? null
            : prices.promo_price_cny;
      price_candidates = productStructuredPrices.candidates.slice();
      if (!selectedSkuHint) {
        price_candidates = price_candidates.concat(prices.price_candidates);
      }
    } else if (selectedSkuHint) {
      // A URL skuId means the visible DOM price belongs to that selected SKU.
      // Without structured product price evidence, do not promote it to product cost.
      price_cny = null;
      price_source = null;
      price_confidence = "unknown";
      promo_price_cny = productStructuredPrices.promo;
      price_candidates = productStructuredPrices.candidates.slice();
    }

    var sku_table = null;
    var variants_flat = [];
    var sku_dimensions = 0;
    var usedIceSku = false;
    var urlPriceHint = priceHintFromUrl(href);
    var iceHasValues =
      iceSku &&
      iceSku.axes.length &&
      iceSku.valuesPerAxis.some(function (vals) {
        return vals && vals.length;
      });
    if (iceHasValues) {
      usedIceSku = true;
      skuParts = {
        axes: iceSku.axes,
        valuesPerAxis: iceSku.valuesPerAxis,
        imageByValue: iceSku.imageByValue
      };
      sku_dimensions = iceSku.axes.length;
      // Product-level price is NOT an SKU price. Keep synthetic table price empty;
      // independently captured SKU prices live only on variants_flat.
      sku_table = NestoryCap.cartesianSkuTable(
        iceSku.axes,
        iceSku.valuesPerAxis,
        null
      );
      var hasStructuredIceVariantPrices = iceSku.variants_flat.length > 0;
      if (hasStructuredIceVariantPrices) {
        variants_flat = iceSku.variants_flat;
      } else {
        var iceFlat = NestoryCap.flattenSkuTable(sku_table);
        variants_flat = iceFlat.variants_flat;
      }
      if (NestoryCap.attachVariantImages) {
        variants_flat = NestoryCap.attachVariantImages(
          variants_flat,
          iceSku.imageByValue || {}
        );
      }
      // Only synthetic/fallback rows may inherit a fake uniform product cost.
      // Real sku2info evidence stays even when a SKU legitimately equals the
      // product "起" baseline (e.g. six Pokémon SKUs at 18.9).
      if (NestoryCap.omitUniformVariantPrices && !hasStructuredIceVariantPrices) {
        variants_flat = NestoryCap.omitUniformVariantPrices(variants_flat, price_cny);
      }
    } else if (skuParts.axes.length) {
      // DOM axes without an actual per-SKU price table must stay price-unknown.
      sku_table = NestoryCap.cartesianSkuTable(
        skuParts.axes,
        skuParts.valuesPerAxis,
        null
      );
      var flat = NestoryCap.flattenSkuTable(sku_table);
      variants_flat = flat.variants_flat;
      sku_dimensions = flat.sku_dimensions;
      if (NestoryCap.attachVariantImages) {
        variants_flat = NestoryCap.attachVariantImages(
          variants_flat,
          skuParts.imageByValue || {}
        );
      }
      if (NestoryCap.omitUniformVariantPrices) {
        variants_flat = NestoryCap.omitUniformVariantPrices(variants_flat, price_cny);
      }
      if (!sku_table.rows.length) {
        warnings.push("sku: 僅有規格軸無完整價表");
      }
    } else {
      warnings.push("sku: 未抓到");
    }
    if (usedIceSku) {
      warnings.push("sku: 使用頁面資料表（ICE）");
    }
    if (
      variants_flat.length &&
      variants_flat.some(function (row) {
        return row.cny_price == null;
      })
    ) {
      warnings.push("sku: 個別未優惠價未完整取得；未以商品價假裝 SKU 價格");
    }

    var selectedVariant = null;
    if (selectedSkuHint) {
      for (var vi = 0; vi < variants_flat.length; vi++) {
        if (String(variants_flat[vi].sku || "") === String(selectedSkuHint)) {
          selectedVariant = variants_flat[vi];
          break;
        }
      }
    }

    // When skuId is present, the currently visible DOM price is selected-SKU evidence.
    // Never overwrite a structured sku2info price; only fill a SKU whose base price is unknown.
    if (
      selectedVariant &&
      selectedVariant.cny_price == null &&
      domSelectedPriceCny != null &&
      Number.isFinite(Number(domSelectedPriceCny)) &&
      Number(domSelectedPriceCny) > 0
    ) {
      selectedVariant.cny_price = Number(domSelectedPriceCny);
      selectedVariant.price_source = "dom.selected_sku";
      selectedVariant.price_confidence = "display_only";
      selectedVariant.price_candidates = (selectedVariant.price_candidates || []).concat([
        {
          key: "dom.selected_sku",
          source: "dom.selected_sku",
          value: Number(domSelectedPriceCny),
          kind: "display"
        }
      ]);
    }

    // The product "起" baseline is the cheapest independently captured SKU price.
    // This outranks sku2info["0"] / priceVO, which can follow the selected SKU.
    var skuMinBase = minStructuredSkuBase(variants_flat);
    if (skuMinBase != null) {
      if (!pricesClose(price_cny, skuMinBase)) {
        promo_price_cny =
          productStructuredPrices.voBase != null &&
          pricesClose(productStructuredPrices.voBase, skuMinBase)
            ? productStructuredPrices.promo
            : null;
      }
      price_cny = skuMinBase;
      price_source = "ice.skuCore.min_sku_price";
      price_confidence = "structured_min";
      price_candidates = [
        {
          key: "skuCore.min_sku_price",
          source: "ice.skuCore.min_sku_price",
          value: skuMinBase,
          kind: "base"
        }
      ].concat(price_candidates);
    } else if (
      productStructuredPrices.baseSource === "ice.componentsVO.priceVO.price" &&
      selectedSkuHint &&
      price_cny != null
    ) {
      warnings.push("商品基準價取自頁面價格區，可能是目前選中款的價格；請確認最便宜那款的成本");
    }

    if (price_cny == null) {
      warnings.push("price_cny: 未抓到");
    } else if (prices.onlyPromo && !selectedSkuHint && productStructuredPrices.base == null) {
      warnings.push("只看到促銷價，可能低於原價——成本請自行確認");
    }

    // URL price= is Taobao/Tmall list "起" price. It may corroborate the
    // product structured baseline or the minimum SKU base price, but it is
    // never selected-SKU truth and never clears structured price evidence.
    if (urlPriceHint != null) {
      price_candidates.push({ source: "url.price", kind: "hint", value: urlPriceHint });

      var skuBaseValues = variants_flat
        .map(function (row) {
          return row && row.cny_price != null ? Number(row.cny_price) : null;
        })
        .filter(function (value) {
          return value != null && Number.isFinite(value) && value > 0;
        });
      var minSkuBase = skuBaseValues.length ? Math.min.apply(Math, skuBaseValues) : null;

      var explained =
        pricesClose(price_cny, urlPriceHint) || pricesClose(minSkuBase, urlPriceHint);
      var knownValues = [price_cny, minSkuBase].filter(function (value) {
        return value != null && Number.isFinite(Number(value)) && Number(value) > 0;
      });
      var farApart =
        knownValues.length > 0 &&
        knownValues.every(function (value) {
          var high = Math.max(Number(value), urlPriceHint);
          var low = Math.min(Number(value), urlPriceHint);
          return high / low >= 1.5 && high - low >= 10;
        });

      if (!explained && farApart) {
        price_conflict = {
          url_price_cny: urlPriceHint,
          selected_sku: selectedSkuHint,
          message: "網址起價與商品基準／最低 SKU 價不一致（僅警告）"
        };
        warnings.push(
          "價格提示不一致：網址起價 ¥" +
            urlPriceHint +
            " 與商品基準／最低 SKU 價不同；保留結構化價格，請視需要人工確認"
        );
      }
    }

    var main_image_urls = dom.uniqueUrls(
      dom.allMatch(doc, S.mainGallery).map(function (el) {
        return dom.imgUrlFromEl(el, href);
      }),
      12
    );
    if (!main_image_urls.length) warnings.push("main_image_urls: 未抓到");

    var detailNodes = allMatchesAcrossSelectors(doc, S.detailImages).filter(function (el) {
      return !insideRecommendZone(el);
    });
    var detailDomUrls = dom.uniqueUrls(
      detailNodes.map(function (el) {
        return detailImageUrlFromEl(el, href, dom);
      }),
      40
    );
    var detailDomCandidates = detailDomUrls.slice();
    detailDomUrls = filterDetailImageUrls(
      detailDomUrls,
      href,
      dom,
      main_image_urls,
      variants_flat
    );

    // A few false-positive platform/SKU images must not suppress the fallback.
    // Only run the bounded ICE scan when DOM detail evidence is still sparse.
    var detailIceUrls =
      detailDomUrls.length < 5 ? detailImageUrlsFromIce(iceRes, href, dom) : [];
    var detailIceCandidates = detailIceUrls.slice();
    detailIceUrls = filterDetailImageUrls(
      detailIceUrls,
      href,
      dom,
      main_image_urls,
      variants_flat
    );
    var detail_image_urls = dom.uniqueUrls(detailDomUrls.concat(detailIceUrls), 20);
    var detail_debug = collectDetailDebug(doc, href, dom, detailNodes, detailDomCandidates, detailIceCandidates, main_image_urls, variants_flat, iceRes);
    if (!detail_image_urls.length) {
      var detailShell = allMatchesAcrossSelectors(doc, [
        "#description",
        "#J_DivItemDesc",
        "[id*='description']",
        "[id*='desc']",
        "[class*='desc']",
        "[class*='Desc']",
        "[class*='detail']",
        "[class*='Detail']"
      ]);
      warnings.push(
        detailShell.length
          ? "detail_image_urls: 詳情區已出現但未識別到圖片"
          : "detail_image_urls: 詳情區尚未載入或此頁型未提供可讀圖片"
      );
    }

    var video_urls = [];
    dom.allMatch(doc, S.video).forEach(function (el) {
      var src = el.getAttribute && el.getAttribute("src");
      if (!src && el.querySelector) {
        var s = el.querySelector("source[src]");
        if (s) src = s.getAttribute("src");
      }
      var u = dom.absUrl(src, href);
      if (u) video_urls.push(u);
    });
    video_urls = dom.uniqueUrls(video_urls, 3);
    if (!video_urls.length) warnings.push("video_urls: 未抓到");

    var params = extractParams(doc, S, dom);
    var iceParamKeys = Object.keys(iceParams);
    if (iceParamKeys.length) {
      params = params && Object.keys(params).length ? Object.assign({}, iceParams, params) : iceParams;
    }
    if (!params || !Object.keys(params).length) {
      warnings.push("params: 未抓到");
      params = null;
    }

    return {
      title: title,
      price_cny: price_cny,
      list_price_cny: list_price_cny,
      promo_price_cny: promo_price_cny,
      price_source: price_source,
      price_confidence: price_confidence,
      price_candidates: price_candidates,
      price_conflict: price_conflict,
      price_debug: price_debug,
      sku_table: sku_table,
      variants_flat: variants_flat,
      main_image_urls: main_image_urls,
      detail_image_urls: detail_image_urls,
      source_reviews: taobaoSourceReviews(doc, iceRes) || undefined,
      detail_debug: detail_debug,
      video_urls: video_urls,
      params: params,
      warnings: warnings,
      sku_dimensions: sku_dimensions
    };
  }

  NestoryCap.adapters = NestoryCap.adapters || {};
  NestoryCap.adapters.taobao = captureTaobao;
  NestoryCap.adapters.taobaoSkuNodes = taobaoSkuNodes;
  NestoryCap.adapters.taobaoSourceReviews = taobaoSourceReviews;
  NestoryCap.adapters.taobaoReadPrice = taobaoReadPrice;
  NestoryCap.adapters.taobaoIce = { parse: parseIceAppContext, res: iceResFromContext };
  NestoryCap.adapters.pricesClose = pricesClose;
  NestoryCap.adapters.resolveTaobaoSelectors = resolveSelectors;
  NestoryCap.adapters.isTmallHost = isTmallHost;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      captureTaobao: captureTaobao,
      taobaoSkuNodes: taobaoSkuNodes,
      taobaoSourceReviews: taobaoSourceReviews,
      taobaoReadPrice: taobaoReadPrice,
      taobaoIce: { parse: parseIceAppContext, res: iceResFromContext },
      pricesClose: pricesClose,
      resolveSelectors: resolveSelectors,
      isTmallHost: isTmallHost
    };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
