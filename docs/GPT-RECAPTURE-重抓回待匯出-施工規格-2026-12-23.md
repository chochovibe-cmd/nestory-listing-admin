# GPT-RECAPTURE：重抓有更新，自動回到「待匯出」（2026-12-23）

基底 `origin/handoff/20261008-golive-spec` @ 80cd61a，分支 `feat/recapture-to-gpt`。設計由 Claude 定案，施工照做。

## 1. 問題
老闆把「交給 GPT」匯出的 CSV 整份交給 MUSE，MUSE 遇到商店已有的商品只補新資料。但同一淘寶商品重抓時：
- 舊草稿留在「已匯出」後面，看起來像沒抓到。
- 補貨／新增的款式不會加進來，新圖片、新標題不會存。
- `refillEmptyCaptureFields` 只要補到品牌／規格就提早 return，庫存更新被跳過（實例 a0e1ad5e）。

## 2. 適用範圍
- **GPT 草稿** = 既有草稿 `gpt_handoff_at` 不是 null、`shopify_product_id` 是 null、status 不是 archived → 走新流程（§3～§6）。
- 其他草稿：行為不變，只有 §7 的提早 return 修正會影響到。

## 3. 比對規則（新檔 `src/lib/import/gptRecapture.ts`，純函式 `planGptRecapture`＋寫入函式）
輸入：草稿、既有款式、`mapCaptureToDraftFields(body)` 的結果、`body.variants_flat`、now。
「舊 flats」= `raw_capture.payload.variants_flat`；「舊排除」= `readExcludedVariants(raw_capture)`。

### 3.1 款式
- 對應：先比 `source_sku_id`；比不到再比三個選項值（`normalizeOptionValueForMerge`，不比軸名）。用選項值對到、但 sku 變了 → 該列 `source_sku_id` 一併更新成新的，且庫存照樣更新。
- 既有款式的庫存／成本更新**沿用 `planCaptureRefresh`**，不要重寫一套，也不要改它的規則。
- 要加入的款式 = 新抓到、庫存狀態不是 `sold_out`、對不到既有款式的列（`mapped.variantRows`），而且不是「使用者刪掉的」：
  - 舊排除（reason `source_sold_out`）裡有 → `restock`（補貨）
  - 舊 flats 裡沒有 → `new`（新增）
  - 舊 flats 有、舊排除沒有、款式表也沒有 → 視為使用者刪掉，**不加回**。
- 排除原因是 `non_product_option` 的，照舊排除，不加入。
- 軸數不同（新抓到的列用到的選項軸數 ≠ 既有款式用到的軸數）→ 一款都不自動加，記 `axis_changed: true`。既有款式是 0 筆時不算（那由 refill 處理）。
- 加入的列：`sort_order` 接在最後；軸名用草稿現有的 `variant_dimensions` 軸名；SKU 用 `assignVariantSkus`（把既有列一起傳入，既有 SKU 不可變動，參考 `planRestoreExcludedVariant`）；`source_options` 保留；`image_url` 不可寫進資料庫；用 `findDuplicateVariantInsertRows` 擋重複。`variant_dimensions` 補上新值。
- 只能 insert，**不准用 `persistVariantsSafe`**（它會刪掉舊款式）。缺欄位時的重試方式照 restore route。
- 加入的列只要有一款沒有自己的成本（`cost_is_inherited` 為 true 或 `cny_price` 為 null）→ 移除 `server.variant_price_confirmed_at`、設 `price_requires_confirmation: true`；`price_confidence` 不是 `conflict` 時設 `needs_confirmation`。
- 既有款式**永遠不刪**。

### 3.2 只回報、不改資料
- `sold_out`：既有款式這次由非售完變成售完。
- `back_in_stock`：既有款式由售完變成有貨。
- `removed`：既有款式有 `source_sku_id`，但新 flats 完全沒有它（新 flats 是空的、或 `axis_changed` 時不判斷）。
- `price_changes`：同一 sku，新舊 flats 都有非 `dom.` 來源的 `cny_price`，差 ≥ 0.01 → `{label, from, to}`。**不准改成本**，除非 `planCaptureRefresh` 本來就會改。

### 3.3 標題
新標題非空且不同於 `taobao_title`：更新 `taobao_title`；`original_title` 只有在原本等於舊 `taobao_title` 時才跟著更新。記 `title_changed: true`。

### 3.4 圖片
- 用 `detailImageKey` 比對。已知 = 舊 payload 的 `main_image_urls`＋`detail_image_urls`。新主圖／新詳情圖 = 這次有、已知沒有的。使用者刪掉的圖因此不會回來。
- 詳情圖先走 `loadDetailImageHistory`＋`pickSharedDetailImages`（用這次**完整**清單算），再挑新的。
- 舊 payload 沒有任何圖片網址時，無法判斷新舊 → 不抓圖。
- 圖片在背景抓（route 的 `after()`）。新函式 `completeGptRecaptureImages`：抓新主圖、新詳情圖、新加入款式的款式圖；`sort_order` 接在同類圖片的最後（`fetchAndStoreCaptureImages` 加可選參數 `sortOrderStart`，不傳時行為完全不變）；把款式圖綁到這次加入且 `image_id` 為 null 的款式。
- 只有抓成功的網址才併進 payload 圖片清單，失敗的下次重抓會再試。失敗時寫進 `warnings`。
- 寫回前重新讀取草稿的 `raw_capture` 再合併，不可蓋掉期間的其他修改。

### 3.5 payload 更新
只更新 `payload.variants_flat`、`payload.title`、圖片清單、評價摘要；`client_meta` 不動。
- 新 flats 空的 → 保留舊的。
- 新 flat 沒有非 `dom.` 的 `cny_price` → 沿用同 sku 舊 flat 的 `cny_price`／`price_source`／`promo_price_cny`。
- `server.excluded_variants` = 這次排除的（扣掉已在款式表裡的）＋舊排除中這次 flats 沒出現的＋這次對不到既有款式而且是 `sold_out` 的列；依 sku（沒有 sku 用 label）去重，已加入的移除。

## 4. 紀錄 `raw_capture.server.gpt_recapture`（不需要 migration）
```ts
type GptRecapture = {
  at: string;
  previous_exported_at: string;
  fields_filled: string[];           // 規格／品牌／規格軸／款式
  added: Array<{ label: string; kind: "restock" | "new"; sku: string; source_sku_id: string | null }>;
  sold_out: string[];
  back_in_stock: string[];
  removed: string[];
  price_changes: Array<{ label: string; from: number; to: number }>;
  costs_filled: number;
  stock_updated: number;
  title_changed: boolean;
  reviews: boolean;
  axis_changed: boolean;
  new_main_image_ids: string[];
  new_detail_image_ids: string[];
};
```
- `label` = 選項值用「 / 」連起來。
- 草稿 `gpt_exported_at` 有值：開新紀錄，`previous_exported_at` = 它。
- `gpt_exported_at` 是 null、但已有 `gpt_recapture`（重抓兩次還沒匯出）：合併。清單聯集；同款式先售完後補貨以最後狀態為準；價格保留最早 `from`、最新 `to`，相等就移除。
- 從沒匯出過（`gpt_exported_at` null、沒有紀錄）：資料照樣更新、排到最前，但**不寫** `gpt_recapture`（對 MUSE 來說它還是新商品）。
- 有任何更新 → 同一次草稿更新寫入 `gpt_exported_at: null`、`gpt_handoff_at: now`。什麼都沒變 → 完全不寫資料庫，回 `exists`。
- `axis_changed` 本身算有更新。

## 5. 寫入順序與失敗
插入新款式 → 更新既有款式 → 更新草稿。任何一步失敗：刪掉這次插入的款式（只能用這次插入拿到的 id），回 `{ ok:false, error:"recapture_failed", message:"更新舊資料失敗，請再抓一次", status:500 }`。不可以失敗了還顯示「已存在」。

## 6. 回應與畫面
### 6.1 外掛訊息（外掛程式**不改**，沿用 `status:"refreshed"` 的 `message`；`refreshed` 物件形狀不變）
`已放回「待匯出」：` ＋ 用「、」連接有值的項目：`補貨 2 款（松煙、桃霏）`、`新增 1 款（…）`、`新圖 3 張`、`1 款售完（…）`、`1 款恢復有貨（…）`、`來源已下架 1 款（…）`、`1 款來源價格變動`、`已補 N 款成本`、`標題更新`、`已補品牌、規格`、`N 款庫存更新`（前面都沒有款式庫存項目時才列）、`評價摘要更新`、`規格分類改了，請看來源頁`。名稱最多列 3 個，超過接「等」。
沒變：沿用 `exists`，訊息 `之前已抓過，這次沒有變動`。

### 6.2 「交給 GPT」清單（`GptRawList.tsx`）
只在「待匯出」且有 `gpt_recapture` 時：
- `lib-meta` 裡、`lib-meta-text` 後面第一個放 `<span className="schip schip--ok" data-testid="gpt-recapture-chip">有更新</span>`。
- `lib-meta` 下方加一行 `<div className="lib-meta" data-testid="gpt-recapture-summary"><span className="lib-meta-text">…</span></div>`，文字 = 6.1 的項目用「 · 」連接（不含「已放回…」前綴），名稱列全部，可換行、不可撐破版面。新圖張數用 image id 清單長度。
- 不加按鈕、動畫、顏色、CSS。摘要文字和 6.1 共用同一個函式。

### 6.3 CSV（`gptRawExport.ts`）
表頭**最後面**加三欄（原 25 欄順序不動）：
- `更新狀態`：每列都填。有 `gpt_recapture` → `更新既有商品，不要新建`；沒有 → 空白（**不可以寫「新商品」**）。
- `本次更新內容`：只填第一列，每項一行。內容同 6.2，新圖改寫成欄內實際編號：`新主圖：主圖5、主圖6`、`新詳情圖：詳情圖8`；價格寫 `來源價格變動：落霞 39→45`。
- `款式更新`：每個款式列，`補貨`／`新增`／`售完`／`恢復有貨`／`來源已下架`／空白。新加入的用 `sku` 對，其他用 label 對。

## 7. 一般草稿的修正
refill 補到欄位後，除非這次 refill 寫入了款式，否則仍要跑 `refreshExistingCaptureDraft`；兩者都有時狀態維持 `updated`，message 用「；」相接。GPT 草稿：先 refill，再重新讀草稿與款式跑新流程，refill 補的欄位記進 `fields_filled`。

## 8. 不准做
- 不准改 `extension/`、CSS、migration、`verify-capture-4a.mjs`、`verify-cap2.mjs`；不准加按鈕／功能／套件。
- 不准連正式資料庫（`.env.local` 是正式庫）、不准呼叫 Shopify、不准部署、commit、push。
- 不准弱化既有測試；既有斷言只有在本規格明確改變行為時才能改，並在回報列出。

## 9. 驗收測試 `scripts/verify-gpt-recapture.mjs`（加進 package.json 與 verify-all.mjs；假資料庫，真模組）
1. 玉見光變實例：舊 4 款＋排除 2 款（松煙、桃霏）→ 重抓兩款有貨、碧海售完：加回 2 款補貨、4 款 id 與 SKU 不變、碧海列 sold_out、回待匯出、排除清單清空。
2. 閃耀鎏金實例：同時補品牌規格又有庫存變化 → 兩者都寫入。
3. 使用者刪掉的款式不回來；非商品選項不回來；全新 sku 標 `new`。
4. 沒有變動 → 0 次寫入、`exists`。
5. 只有新圖 → 回待匯出；已知圖／刪過的圖不重抓；失敗的網址沒進 payload；排序接續；款式圖有綁。
6. 還沒匯出又重抓 → 合併；從沒匯出過 → 沒有 `gpt_recapture`。
7. 軸數改變 → 不加款式、有提示。
8. 價格變動只回報、成本沒被改；加入沒成本的款式 → 需確認。
9. 草稿寫入失敗 → 插入的款式被刪、舊款式沒動、回 `recapture_failed`。
10. CSV 三欄；沒更新的商品前 25 欄與改動前逐字相同、新三欄空白。
11. 已上架草稿、未送 GPT 的草稿不走新流程。
12. 售完列對不到既有款式 → 進排除清單，下次有貨時標 `restock`。

完成標準：`node scripts/verify-gpt-recapture.mjs`、`pnpm verify:all`、`pnpm typecheck`、`pnpm build` 全過。
