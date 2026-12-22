# CAPTURE-RECORD：你點款式，外掛記價格（外掛 0.2.6）

分支 `feat/capture-user-record`（基底 handoff 80cd61a，第一個 commit 已把 `extension/` 同步成老闆安裝的 0.2.5）。

## 為什麼
淘寶／天貓把各款價格藏起來，頁面上只看得到「目前選中那一款」的價格。0.2.5 因為登出／驗證風險拿掉了自動點選，所以各款成本全靠手填。
改成：**使用者自己點款式，外掛只讀畫面上的文字**，記下每款價格，按完成一次送進 Nestory。

## 鐵則
- 外掛**不點、不捲、不發請求到淘寶**、不攔截網路、不讀 cookie、不改頁面款式狀態。只讀 DOM，加上自己的面板。
- 不加權限、不加 content_scripts、不改伺服器 `src/`、不加 migration。
- 寧可不記，不可記錯。價格有疑問就留「未記」。

## 流程
1. 按圖示 → 選擇面板。淘寶／天貓、`variants_flat` ≥2 款、且至少一款「需要記價」時，最上面多一顆 `邊點邊記各款價格（N 款沒有價格）`；其餘三顆不變、順序不變。不符合條件就跟現在一樣。
   - 「需要記價」＝`source_stock_status !== "sold_out"` 且（`cny_price == null` 或 `price_source` 開頭是 `dom.`）。
   - 為了算 N，在顯示選擇面板前先 `buildCapturePayload` 一次；這一步丟例外時當作不符合條件，不可擋住原本擷取。
2. 選它 → 用剛剛那份 payload（此時的標題、商品價、圖片）開始記錄，左下角出現記錄面板。content script **立刻回傳** `{ __nestory_recording: "started" }`，背景程式不可等記錄結束（MV3 背景會被 Chrome 關掉）。
3. 使用者逐款點，面板即時更新。
4. 按「完成並送出」→ 合併價格 → `chrome.runtime.sendMessage({ type: "NESTORY_SUBMIT_RECORDED", payload })` → 背景程式走跟現在一樣的 POST 流程，回傳 `{ ok, line }`。
   - 成功：面板關掉，沿用現有 toast。
   - 失敗：面板留著、已記的價格不可遺失，顯示 `送出失敗：<原因>`，按鈕變 `再送一次`。
5. 記錄中再按一次圖示 → 不重開，回傳 `{ __nestory_recording: "active" }`，面板說明列顯示 `正在記錄中`。

## 記價規則（新檔 `extension/lib/recordPrices.js`，純函式＋狀態機，不碰計時器與 chrome API）
`NestoryCap.createPriceRecorder({ doc, host, payload, now })` 回傳 `{ tick(), snapshot(), applyTo(payload) }`。

**目前選中哪一款** `resolveSelectedRow`：用 `adapters.taobaoSkuNodes(doc, host)`（每次重讀，React 會換節點）。
- 任何一個 DOM 規格軸沒有選中值 → `incomplete`。
- 對應順序同舊 `scripts/legacy-extension/interactSku.js` 的 `findOption`：① ICE propPath 的 vid 對 `data-vid`；② 位置（該軸 DOM 沒有任何 vid 且數量相同）；③ 文字。老闆的 Chrome 會把頁面翻成繁體，所以有 vid 時**不可**退回文字比對。
- 一列的所有規格值對應的節點都 `selected` 才算選中；剛好一列 → 該列；零列或多列 → `unmatched`。
- ICE 每次 tick 都解析會很慢：vid 對照表只在建立時算一次。

**讀價** 用 `adapters.taobaoReadPrice(doc, host)`；成本＝`base`（優惠前），`promo` 只當參考。
每次 `tick()`（外面每 200ms 呼叫）：
- 記住上一個 tick 的價格文字。選中的列改變時：`changedAt = now`、`beforeText = 上一個 tick 的文字`、重算穩定時間。
- 讀到的 base／promo／text 任何一個變了 → 重算穩定時間。
- 驗收時修正：以下「文字不同／變了」一律只比 base＋promo＋是否為「起／區間」，不比整段文字（價格旁的倒數計時會一直變，會讓舊價提早被收下）。
- 收下條件：同一列、讀數穩定 ≥600ms，且（文字和 `beforeText` 不同，或選中已 ≥2000ms）。文字含 `起` 或是價格區間 → 不收。base 不是正數：promo 是正數 → `promo_only`，否則 → `no_price`（同樣等穩定後才顯示，避免閃爍）。
- 用「滿 2000ms」收下的，標 `same_as_previous: true`。
- **還停在同一列時持續更新**：之後價格又變且穩定，就換成新的（慢回應晚到時會自己修正）。再次點同一款 → 以最新一次為準；重點後讀不到時保留舊值。
- 沒收下就換到別款 → 前一款維持未記。
- 已有結構化價格（不需要記價）的列與售完的列：不覆寫。

`snapshot()` 回傳面板要的資料：`{ total, done, recorded, current: { state, rowIndex, base, promo, same_as_previous }, rows: [{ label, base, status }] }`；state：`waiting | incomplete | reading | recorded | promo_only | no_price | unmatched | sold_out | has_price`；row status：`recorded | has_price | missing | sold_out`。total＝非售完款數；done＝recorded＋has_price。label＝option1–3 值用「 / 」接。

`applyTo(payload)`（回傳新物件，不改原本）：
- 記到的列：`cny_price = base`；`promo_price_cny` ＝ promo（正數且≠base，否則 null）；`price_source: "recorder.user_selected"`；`promo_price_source` 對應 `"recorder.user_selected.promo"` 或 null；`price_confidence: "interact_verified"`；`price_candidates` 追加 `{ source: "recorder.user_selected", kind: "base", value }`。
- 沒記到、但原本是 `dom.*` 價格的列：清成沒有價格（`cny_price: null`、來源／信心欄位移除），因為那是未確認讀數。
- `capture_meta.interact = { version: 3, status: 全部非售完都有價 ? "complete" : "partial", targets, ok, sold_out, readable, requires_confirmation, reasons, rows }`，欄位意義照 `src/lib/import/captureTypes.ts`；targets／rows 只含需要記價的列＋售完列（rows 最多 60）；有缺才放 `reasons: ["incomplete"]`、`requires_confirmation: true`。
- 商品價：全部非售完款都有價，或記到的最低價 < 現有 `price_cny` → `price_cny = 各款最低價`、`capture_meta.price_source = "recorder.min_sku_price"`；`price_confidence` 不是 `conflict` 時設 `"structured_min"`。此時若原 promo 已不小於新 price_cny，移除 `capture_meta.promo_price_cny`。
- 全部非售完款都有價 → 移除開頭是 `sku: 個別未優惠價未完整取得` 的 client warning。

## 送出前補資料（`content/capture.js`）
完成時再 `buildCapturePayload` 一次，**只**拿兩樣：`detail_image_urls`（比原本多才換）、`source_reviews`（原本沒有才補），因為使用者記錄時可能自己往下捲。其他（標題、主圖、商品價、source_url）一律用開始時那份。第二次解析丟例外就略過。詳情圖 <5 的既有提醒在補完後才判斷。

記錄期間網址的商品 `id` 參數變了 → 停止記錄、面板顯示 `已換到別的商品，這次記錄停止`，只剩 `關閉` 鈕。只有 skuId 變是正常的。

## 面板
位置：**左下角** 18px（右邊是淘寶的款式區，不可擋到）。寬 `min(340px, calc(100vw - 36px))`，最高 `min(440px, 60vh)`。host id `__nestory_price_recorder`，shadow DOM。底色、字型、圓角、陰影跟現有選擇面板同一組值；z-index 相同。無動畫、無 emoji、無圖示。
由上到下：
1. 標題列：左 `記錄各款價格`，右 `5／12 款`。
2. 說明列（`role="status"`、`aria-live="polite"`，固定兩行高度不跳動）：
   - waiting `請點款式，看到「已記」再點下一款`
   - incomplete `還要再選其他規格`
   - reading `讀取中：黑色 / M`
   - recorded `已記：黑色 / M ¥49.9`；有 promo 時接 `（優惠後 ¥25，不當成本）`；same_as_previous 再接 `，跟上一款同價`
   - promo_only `這款只看到優惠價，沒有記`；no_price `這款讀不到價格，沒有記`；unmatched `對不到這個款式，沒有記`；sold_out `這款來源售完，不用記`；has_price `這款已有價格，不用記`
3. 清單（可捲動，**只有清單捲**）：每列左款式名（可換行）、右 `¥49.9`／`未記`／`售完`。目前選中列底色 `rgba(255,255,255,0.12)`，換到新列時讓它在清單內可見（只改清單的 scrollTop，不可用 `scrollIntoView`，會捲動整頁）。未記用 `rgba(255,255,255,0.62)`。
4. 底列：`完成並送出`（主要）與 `取消`。recorded 為 0 時主要鈕 disabled。還有未記時，按鈕上方一行 `還有 3 款未記，送出後會留空`。送出中兩顆都 disabled、主要鈕文字 `送出中…`。
按鈕 `min-height:44px`，主要鈕白底深字，次要鈕透明底白字加 1px `rgba(255,255,255,0.35)` 邊框；要有 `:focus-visible` 外框、disabled 透明度 0.5。只收 `event.isTrusted` 的點擊。清單更新時不可每 200ms 重建 DOM，只在資料有變時改有變的地方（否則捲動和報讀會壞）。
`取消` → 停止、移除面板、toast `已取消記錄`。背景分頁（`document.hidden`）時跳過 tick。結束時一定要清掉計時器。

## 背景程式（`background.js`）
- `CAPTURE_FILES` 加 `lib/recordPrices.js`（在 taobao.js 後、buildPayload.js 前）。
- 把「拿到 payload 之後」的 POST 與結果處理抽成 `submitPayload(tabId, payload, settings)`，回傳 `{ ok, line }`；原擷取流程行為與文字完全不變。
- 收到 `__nestory_recording`：不是錯誤，直接結束並釋放該分頁的進行中標記，不寫 lastResult。
- `NESTORY_SUBMIT_RECORDED`：只接受 `sender.id === chrome.runtime.id` 且有 `sender.tab`；檢查設定、權限、該分頁是否已在送出；`return true` 非同步回覆；任何錯誤都要回覆 `{ ok: false, line }`，不可讓面板卡在送出中。
- 記價送出、但伺服器回 `exists`，或 `refreshed.prices` 為 0：成功訊息後接 `（這次記的價格沒有寫入：這件的成本已填過、已確認，或已上架）`。
- content 端 `chrome.runtime.lastError` 或 `sendMessage` 丟例外 → `送出失敗：外掛剛更新過，請重新整理頁面再記一次`。

## 版本與文件
manifest `0.2.6`、`CAPTURE_BUILD = "capture-20261222-user-record"`、`extension/README.md` 加用法與 0.2.6 更新紀錄（白話繁中）；`docs/施工清單.md` 加一節。

## 測試
- 舊的自動點選／自動捲動程式已移到 `scripts/legacy-extension/`（只給既有伺服器端測試用，不隨外掛出貨）。`verify-capture-interact`、`verify-capture-scroll`、`verify-capture-fix`、`verify-capture-4a`、`verify-cap2` 裡檢查「外掛有掛上自動點選／自動捲動」或舊版本號的斷言改成現況，其餘保留。
- 新增 `scripts/verify-capture-record.mjs`（linkedom、假時鐘；註冊 `verify:capture-record` 與 verify-all）。真實頁樣本用 `scripts/fixtures/capture-fix/*`。至少涵蓋：
  兩軸逐款記到正確價格；翻譯成繁體的真實樣本仍靠 vid 對到；只選一軸＝incomplete；價格慢 900ms；同價款滿 2 秒才收並標記；太快換款＝未記；A 的回應晚到 B 身上、B 的真價隨後到 → B 最後正確；「起」與只有優惠價不收；重點同款以最新為準；售完與已有結構化價格不覆寫；applyTo 全部／部分、商品最低價、未確認的 dom 價清掉、原物件不變；經 `mapCaptureToDraftFields`：全部記到 → 不要求確認、各款成本正確，部分 → 要求確認；經 `planCaptureRefresh`：空白成本補上、已手填的不動；整個記錄過程沒有呼叫任何節點的 click／dispatchEvent／scrollTo；背景程式（vm＋假 chrome）：started 不報錯且可再擷取、送出成功／失敗都有回覆、外來 sender 拒絕、沒寫入時的附註。
- 全部要過：`verify:capture-record`、上述既有外掛測試、`verify:cap1`、`verify:cap25`、`verify:price-guard`、`npm run typecheck`。

## 不准做
不准自己加功能、按鈕、顏色、動畫、設定；不准改 `src/`；不准動 `Documents/Nestory外掛-0.2.0`；不准開淘寶；不准 commit、push。有更好的想法寫在回報裡。
