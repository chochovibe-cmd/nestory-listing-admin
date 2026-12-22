# GPT-COST-FILL：「交給 GPT」分頁直接手填成本價

基底：`handoff/20261008-golive-spec` @ 2b00edb。分支：`feat/gpt-cost-fill`。

## 為什麼
外掛 0.2.5 為了避免淘寶登出／驗證，已拿掉「逐款點擊讀價」。淘寶隱藏價格的商品，各款 `cny_price` 都是 NULL，
匯出 CSV 的「成本（人民幣）」就是空的。老闆要在「交給 GPT」分頁直接看到沒抓到的規格空格，手填後再匯出。

## 畫面（`src/components/listing/GptRawList.tsx`）
每件商品的 `.lib-row` **後面**（兄弟節點，用 keyed Fragment 包）接一塊 `.gpt-cost-panel`。沒有款式（0 variants）的商品不顯示。

1. **開關**：`.lib-actions` 裡，「回輸入區」上方加一顆 `<button type="button" className="mini-btn">`，`aria-expanded`、`aria-controls` 指向面板。
   - 關著且有缺：`填成本（N 空）`；關著且沒缺：`改成本`；開著：`收合成本`。
   - 預設：在「待匯出」且有缺 → 開；其餘 → 關。使用者點過就照使用者的。存完全部填滿後**不可自動收合**（面板保持開著，讓使用者可改錯字）。
2. **面板頂列** `.gpt-cost-head`：
   - 左邊文字：`頁面顯示價 ¥41.2，可能只是最低款`（商品 `cny_price` > 0.01 才顯示；沒有就不顯示這段）。
   - 有空格時：一個小輸入框（placeholder `每款同價`、aria-label `每款同價（人民幣）`）＋ `<Button size="sm">填入空格</Button>`。按下只把該數字填進目前是空的格子，不覆蓋已有數字，也不自動儲存。數字無效時按鈕 disabled。
   - 不可自動帶入頁面顯示價。
3. **格子** `.gpt-cost-grid`：該商品**全部**款式，照 sort_order。每格一個 `<label className="gpt-cost-cell">`：款式名（option1/2/3 value 用「 / 」接，全空時用「款式 1」序號）＋ `¥` ＋ `<input type="text" inputMode="decimal">`。
   - 已有成本 → 帶入現有值；沒有 → 空白，格子加 `.is-missing`（還沒填數字時才有）。
   - 內容無效（非數字、≤0.01、>999999、超過 2 位小數）→ 加 `.is-invalid` 與 `aria-invalid`。允許全形數字與「。」「．」：先正規化成半形再驗證。前後空白、開頭的 ¥／￥ 也去掉。
   - 按 Enter → 跳到下一格；最後一格按 Enter → 儲存。中文輸入法組字中（`event.nativeEvent.isComposing`）不處理。
4. **面板底列** `.gpt-cost-foot`：`<Button size="sm" variant="primary">儲存成本</Button>`，有未儲存的有效變更才可按；儲存中顯示 `儲存中…`。右邊狀態字：有未儲存變更 `N 款未儲存`；否則還有空格 `還有 N 款空白`；全部有成本 `成本都填好了`。
5. **空白不算錯**：可以只填一部分就儲存（有些款式是「加入會員」這種非商品，會留白）。已有值的格子被清空＝不變更，儲存後還原成原值。
6. **儲存後**：不可呼叫 `router.refresh()`（會清掉勾選）。用本地覆蓋（仿照現有 `overrides`）更新 `cny_price`／`cost_is_inherited`／價格確認狀態，讓「成本 ¥a–¥b」、價格提醒標籤、抓取健康標籤立刻變。
   Toast：`已儲存 N 款成本`；商品在「已匯出」時：`已儲存 N 款成本，要重新匯出 CSV 才會更新`。失敗：`儲存失敗：<原因>`，輸入內容要保留。
7. **匯出前自動儲存**：按「匯出」時，被勾選的商品若有未儲存的有效變更，先逐件儲存；任何一件失敗就停止匯出並提示。被勾選的商品若有無效數字 → 不匯出，toast `有成本數字不正確，請先修正`。還有空白時照樣可以匯出（跟現在一樣留空）。
8. `busy` 期間輸入框與按鈕 disabled，沿用現有 busy 機制（加一個 `"cost"`）。

輸入狀態放在 `GptRawList`（以 variant id 為 key），切換待匯出／已匯出不可遺失。面板抽成新檔 `src/components/listing/GptCostPanel.tsx`（純顯示＋回呼）。正規化／驗證／算變更寫成純函式放 `src/lib/csv/gptCostFill.ts`，前後端共用。

## 樣式（`src/app/globals.css`，接在 `.gpt-capture-bar` 後面）
只用現有 tokens，不新增顏色、陰影、動畫；**禁止 `!important`**（基線 12 不變）。
- `.lib-row.has-cost-panel { border-bottom: none; }`；`.gpt-cost-panel { padding: 0 0 12px; border-bottom: 1px solid var(--border-soft); }`
- `.gpt-cost-grid`：`grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 6px 14px;`
- `.gpt-cost-cell`：flex、置中對齊、gap 6px；款式名 `flex:1; min-width:0`、12px、可換行、`overflow-wrap:anywhere`；輸入框 `width: 84px; flex: none; min-height: 36px; padding: 6px 8px;` 13px、靠右對齊。注意 globals 裡 `input[type="text"]` 的優先度，選擇器要壓得過（例如 `.gpt-cost-cell input[type="text"]`），且要確認後面同優先度規則不會蓋掉。
- `.is-missing` 輸入框邊框 `var(--warn)`；`.is-invalid` 邊框 `var(--danger)`。
- `.gpt-cost-head`／`.gpt-cost-foot`：flex、wrap、gap 8px、12px 字、`color: var(--text-muted)`；每款同價輸入框寬 96px。
- ≤959px：輸入框 `min-height: 44px; font-size: 16px`（避免 iPhone 自動放大）、格子一欄。

## API：`POST /api/drafts/gpt-costs`（新檔）
Body：`{ draftId: string, costs: [{ variantId: string, cny: number }] }`，1–200 筆。寫法、錯誤格式比照 `api/drafts/gpt-handoff/batch/route.ts`。
- 401 未登入；403 非 `canOperate`，或（不是自己的草稿且不是 `canReview`）；400 格式／數字不合法／variantId 重複；404 找不到商品；409 商品已封存、`gpt_handoff_at` 為空、已有 `shopify_product_id`，或有 variantId 不屬於這件商品。**所有檢查都在任何寫入之前完成**，不屬於該商品的 id 一律整包拒絕。
- 寫入：每款只更新 `cny_price` 與 `cost_is_inherited: false`，條件同時帶 `.eq("id", …)` 與 `.eq("draft_id", …)`，並 `.select("id")` 確認有更新到。任何一筆失敗 → 500 `部分成本沒有存到，請再按一次儲存`（重送是冪等的）。
- 寫完重讀該商品全部款式：若**每一款**都有可用成本（>0.01）→ 在 `raw_capture.server` 併入 `variant_price_confirmed_at`（now ISO）與 `variant_price_confirmed_by`（user.id），其他 raw_capture 內容原封不動；raw_capture 或 server 不是物件時跳過。已確認過就不重寫。
- 不動：twd_price、商品層 cny_price、gpt_exported_at、gpt_handoff_at、庫存、圖片。
- 回傳 `{ saved: number, confirmed: boolean }`。

## 價格提醒
`gptPriceWarningsFromCosts` 加第 4 個選填參數 `confirmed = false`：true 時不出「來源價格需確認」，缺成本的提醒照舊。`gptPriceWarnings` 用 `isVariantPriceConfirmed(product.raw_capture)`、清單用 `isVariantPriceConfirmed({ server: p.capture_server })` 帶入。CSV 表頭與欄位順序不可變。

## 資料讀取
`src/app/drafts/new/page.tsx` GPT 清單的款式查詢加 `option1_value, option2_value, option3_value`；`GptRawListItem` 型別同步；`shopify_product_id` 不需要加。

## 檢查
更新 `scripts/verify-gpt-handoff.mjs`（select 字串斷言同步改），並新增檢查：正規化／驗證（全形、¥、小數位、0.01、負數、空白）、變更計算（空白不送、同值不送）、確認後提醒消失但缺成本仍在、手填後 CSV 成本欄有值；API 用假的 supabase 或抽出的純流程函式測到：別件商品的 variantId 整包拒絕且零寫入、已封存／已上架拒絕、全部填滿才寫確認旗標且保留 raw_capture 其他內容、部分填不寫旗標。
全部要過：`node scripts/verify-gpt-handoff.mjs`、`npm run typecheck`、`npm run build`，以及 `verify-price-guard`、`verify-pricing`、`verify-publish-guard`。

## 不准做
不准加規格以外的按鈕、區塊、顏色、動畫、文字；不准改外掛 `extension/`；不准加 migration；不准碰正式資料庫、Shopify、Vercel；不准 commit、push；不准改匯出圖片流程。
