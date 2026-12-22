/**
 * CAPTURE-RECORD：使用者自己點款式，外掛只讀畫面上的文字、記下各款價格。
 * 純函式＋狀態機：不點、不捲、不發請求、不用計時器、不用 chrome API。
 * 寧可不記，不可記錯。
 */
(function (root) {
  var Cap = root.NestoryCap || (root.NestoryCap = {});

  var SOURCE = "recorder.user_selected";
  var STABLE_MS = 600;
  var SAME_PRICE_WAIT_MS = 2000;
  var MISSING_WARNING = "sku: 個別未優惠價未完整取得";
  var RANGE_RE = /[¥￥]\s*\d+(?:\.\d+)?\s*[-~～–—至]\s*[¥￥]?\s*\d/;

  function positive(value) {
    var n = Number(value);
    return value != null && Number.isFinite(n) && n > 0;
  }
  function isSoldOut(row) {
    return !!row && row.source_stock_status === "sold_out";
  }
  /** 需要記價：非售完，且沒有價格，或只有畫面讀到的未確認價（dom.*）。 */
  function needsPrice(row) {
    return !!row && !isSoldOut(row) &&
      (row.cny_price == null || /^dom\./.test(String(row.price_source || "")));
  }
  function countRowsNeedingPrice(payload) {
    if (!payload ||
        (payload.source_platform !== "taobao" && payload.source_platform !== "tmall") ||
        !Array.isArray(payload.variants_flat) || payload.variants_flat.length < 2) return 0;
    return payload.variants_flat.filter(needsPrice).length;
  }

  function nameKey(v) {
    return String(v || "").replace(/[:：]\s*$/, "").replace(/\s+/g, "");
  }
  function valueKey(v) {
    return String(v || "").replace(/\s+/g, "");
  }
  function hasValue(row, d) {
    var v = row["option" + d + "_value"];
    return v != null && String(v).trim() !== "";
  }
  function labelFor(row) {
    return [1, 2, 3].filter(function (d) { return hasValue(row, d); })
      .map(function (d) { return String(row["option" + d + "_value"]).trim(); })
      .join(" / ");
  }

  /** ICE 只在建立時解析一次：skuId → 各軸 vid。 */
  function readIceMap(doc) {
    var map = { vidsBySku: {}, props: [] };
    try {
      var ice = Cap.adapters && Cap.adapters.taobaoIce;
      var res = ice ? ice.res(ice.parse(doc)) : null;
      var base = res && res.skuBase;
      if (base && Array.isArray(base.props)) map.props = base.props;
      (base && Array.isArray(base.skus) ? base.skus : []).forEach(function (s) {
        if (!s || s.skuId == null) return;
        map.vidsBySku[String(s.skuId)] = String(s.propPath || "").split(";")
          .map(function (part) { return part.trim(); })
          .filter(Boolean)
          .map(function (part) {
            var i = part.indexOf(":");
            return i >= 0 ? part.slice(i + 1).trim() : "";
          });
      });
    } catch (_e) {}
    return map;
  }

  function findOption(axes, row, d, map) {
    var vids = row.sku != null ? map.vidsBySku[String(row.sku)] : null;
    var wantedVid = vids && vids[d - 1] ? vids[d - 1] : null;
    var domAxis = axes[d - 1] || null;
    if (wantedVid) { // 1) vid：先找同一個位置的軸，再找其他軸
      var order = (domAxis ? [domAxis] : []).concat(axes.filter(function (a) { return a !== domAxis; }));
      for (var i = 0; i < order.length; i++) {
        var hit = order[i].values.find(function (v) { return v.vid === wantedVid; });
        if (hit) return hit;
      }
    }
    // 有 vid 可比、頁面這一軸也有 vid 卻對不到：不猜。
    if (wantedVid && (!domAxis || domAxis.values.some(function (v) { return !!v.vid; }))) return null;
    var text = String(row["option" + d + "_value"]).trim();
    var prop = map.props[d - 1]; // 2) 位置
    if (domAxis && prop && Array.isArray(prop.values) && domAxis.values.length === prop.values.length) {
      for (var p = 0; p < prop.values.length; p++) {
        if (valueKey(prop.values[p] && prop.values[p].name) === valueKey(text)) {
          return domAxis.values[p] || null;
        }
      }
    }
    var label = row["option" + d + "_name"]; // 3) 文字
    var axis = label ? axes.find(function (a) { return nameKey(a.label) === nameKey(label); }) : null;
    if (!axis) axis = domAxis;
    if (!axis) return null;
    return axis.values.find(function (v) { return v.text === text; }) ||
      axis.values.find(function (v) { return valueKey(v.text) === valueKey(text); }) || null;
  }

  function resolveSelectedRow(doc, host, rows, map) {
    var axes = Cap.adapters.taobaoSkuNodes(doc, host) || [];
    var chosen = axes.filter(function (a) {
      return a.values.some(function (v) { return v.selected; });
    }).length;
    if (!chosen) return { state: "waiting", index: -1 };
    if (chosen < axes.length) return { state: "incomplete", index: -1 };
    var matches = [];
    rows.forEach(function (row, index) {
      var any = false;
      for (var d = 1; d <= 3; d++) {
        if (!hasValue(row, d)) continue;
        any = true;
        var option = findOption(axes, row, d, map);
        if (!option || !option.selected) return;
      }
      if (any) matches.push(index);
    });
    return matches.length === 1
      ? { state: "row", index: matches[0] }
      : { state: "unmatched", index: -1 };
  }

  function isRange(reading) {
    var text = reading.text || "";
    return /起/.test(text) || RANGE_RE.test(text);
  }
  /** 只比價格：旁邊的倒數計時等文字一直在變，不能當成「價格換了」。 */
  function priceKey(reading) {
    return reading.base + "|" + reading.promo + "|" + isRange(reading);
  }

  function applyRecords(payload, records, issues) {
    var out = JSON.parse(JSON.stringify(payload));
    var rows = Array.isArray(out.variants_flat) ? out.variants_flat : [];
    var reportRows = [];
    var targets = 0, ok = 0, soldOut = 0, recordedMin = null;

    rows.forEach(function (row, index) {
      var record = records[index];
      var sold = isSoldOut(row);
      var needs = needsPrice(row);
      if (!sold && !needs) return;
      targets++;
      var report = {
        sku: row.sku == null ? null : String(row.sku),
        label: labelFor(row).slice(0, 60),
        status: sold ? "sold_out" : "not_run",
        base: null,
        promo: null
      };
      if (sold) {
        soldOut++;
      } else if (record) {
        ok++;
        var promo = positive(record.promo) && record.promo !== record.base ? record.promo : null;
        row.cny_price = record.base;
        row.promo_price_cny = promo;
        row.price_source = SOURCE;
        row.promo_price_source = promo == null ? null : SOURCE + ".promo";
        row.price_confidence = "interact_verified";
        row.price_candidates = (Array.isArray(row.price_candidates) ? row.price_candidates : [])
          .concat([{ source: SOURCE, kind: "base", value: record.base }]);
        report.status = "ok";
        report.base = record.base;
        report.promo = promo;
        if (recordedMin == null || record.base < recordedMin) recordedMin = record.base;
      } else {
        if (issues[index]) report.status = issues[index];
        if (/^dom\./.test(String(row.price_source || ""))) {
          // 沒確認過的畫面價，清掉
          row.cny_price = null;
          row.promo_price_cny = null;
          delete row.price_source;
          delete row.promo_price_source;
          delete row.price_confidence;
        }
      }
      reportRows.push(report);
    });

    var live = rows.filter(function (row) { return !isSoldOut(row); });
    var allPriced = live.every(function (row) { return positive(row.cny_price); });
    var meta = out.capture_meta || (out.capture_meta = {});
    meta.interact = {
      version: 3,
      status: allPriced ? "complete" : "partial",
      targets: targets,
      ok: ok,
      sold_out: soldOut,
      readable: targets - soldOut,
      requires_confirmation: !allPriced,
      reasons: allPriced ? [] : ["incomplete"],
      rows: reportRows.slice(0, 60)
    };

    var prices = live.map(function (row) { return row.cny_price; }).filter(positive).map(Number);
    var cheaper = recordedMin != null && positive(out.price_cny) && recordedMin < Number(out.price_cny);
    if (prices.length && (allPriced || cheaper)) {
      out.price_cny = Math.min.apply(Math, prices);
      meta.price_source = "recorder.min_sku_price";
      if (meta.price_confidence !== "conflict") meta.price_confidence = "structured_min";
      if (meta.promo_price_cny != null && Number(meta.promo_price_cny) >= out.price_cny) {
        delete meta.promo_price_cny;
      }
    }
    if (allPriced && Array.isArray(meta.warnings_from_client)) {
      meta.warnings_from_client = meta.warnings_from_client.filter(function (w) {
        return String(w).indexOf(MISSING_WARNING) !== 0;
      });
    }
    return out;
  }

  function createPriceRecorder(options) {
    var doc = options.doc;
    var host = options.host || "";
    var now = options.now || Date.now;
    var rows = (options.payload && options.payload.variants_flat) || [];
    var map = readIceMap(doc);
    var records = {}; // index → { base, promo, same_as_previous }
    var issues = {};  // index → "promo_only" | "no_price"
    var selection = { state: "waiting", index: -1 };
    var settled = null; // 這次選中後，最後一次收下的結果
    var changedAt = 0, stableSince = 0;
    var beforeKey = null, previousKey = null;

    function tick() {
      var time = now();
      var next = resolveSelectedRow(doc, host, rows, map);
      var reading = Cap.adapters.taobaoReadPrice(doc, host);
      var key = priceKey(reading);
      if (next.index !== selection.index) {
        changedAt = time;
        stableSince = time;
        beforeKey = previousKey;
        settled = null;
      } else if (key !== previousKey) {
        stableSince = time;
      }
      selection = next;
      previousKey = key;

      var index = selection.index;
      if (index < 0 || !needsPrice(rows[index])) return;
      var same = key === beforeKey;
      if (time - stableSince < STABLE_MS) return;
      if (same && time - changedAt < SAME_PRICE_WAIT_MS) return;
      if (isRange(reading)) return;
      if (positive(reading.base)) {
        records[index] = {
          base: Number(reading.base),
          promo: positive(reading.promo) ? Number(reading.promo) : null,
          same_as_previous: same
        };
        delete issues[index];
        settled = "recorded";
      } else if (records[index]) {
        settled = "recorded"; // 重點同一款讀不到時保留舊值
      } else {
        issues[index] = positive(reading.promo) ? "promo_only" : "no_price";
        settled = issues[index];
      }
    }

    function currentState() {
      if (selection.index < 0) return selection.state;
      var row = rows[selection.index];
      if (isSoldOut(row)) return "sold_out";
      if (!needsPrice(row)) return "has_price";
      return settled || "reading";
    }

    function snapshot() {
      var total = 0, recorded = 0, priced = 0;
      var list = rows.map(function (row, index) {
        var status, base = null;
        if (isSoldOut(row)) {
          status = "sold_out";
        } else {
          total++;
          if (!needsPrice(row)) {
            priced++;
            status = "has_price";
            base = Number(row.cny_price);
          } else if (records[index]) {
            recorded++;
            status = "recorded";
            base = records[index].base;
          } else {
            status = "missing";
          }
        }
        return { label: labelFor(row), base: base, status: status };
      });
      var state = currentState();
      var record = state === "recorded" ? records[selection.index] : null;
      return {
        total: total,
        done: recorded + priced,
        recorded: recorded,
        current: {
          state: state,
          rowIndex: selection.index < 0 ? null : selection.index,
          base: record ? record.base : null,
          promo: record ? record.promo : null,
          same_as_previous: record ? record.same_as_previous : false
        },
        rows: list
      };
    }

    return {
      tick: tick,
      snapshot: snapshot,
      applyTo: function (payload) { return applyRecords(payload, records, issues); }
    };
  }

  Cap.createPriceRecorder = createPriceRecorder;
  Cap.countRowsNeedingPrice = countRowsNeedingPrice;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      createPriceRecorder: createPriceRecorder,
      countRowsNeedingPrice: countRowsNeedingPrice
    };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
