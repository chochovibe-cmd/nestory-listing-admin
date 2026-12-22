# GPT-EXPORT-DUP-IMAGE：同一張圖重複時匯出失敗（2026-12-22）

## 現象與根因（已用正式站紀錄證實）
- 「交給 GPT」匯出 5 件商品，三次嘗試：06:20Z 停在第 9 批、07:35Z 停在第 20 批（最後一批）、07:36Z 成功。
- 兩次失敗的批次裡，都有一張圖的內容（SHA256）和**上一批剛上傳**的圖完全相同（款式圖＝詳情圖，但來源網址不同）。
- 流程：`findFile(filename)` 查不到（Shopify 檔案搜尋索引延遲數秒）→ `upload` 用 `RAISE_ERROR`，因同名被拒 → 立刻再 `findFile` 一次仍查不到 → 丟錯 → 整次匯出失敗。
- 同一批內兩張內容相同、網址不同的圖也有同樣的競爭問題。
- route 的 `catch {}` 吞掉原因，正式站沒有任何紀錄。

## 要做
1. `src/lib/csv/gptExportCdn.ts`
   - `ResolveDeps` 加兩個可選項：`cache?: GptCdnUrlCache`、`wait?: (ms: number) => Promise<void>`（測試注入，預設 setTimeout）。
   - 新增 `createGptCdnUrlCache(ttlMs = 10 分鐘)`：以**內容檔名**（`gptCdnFilename`）為 key，存「進行中或已完成的 Promise<string>」。同 key 共用同一個工作；失敗要移除；過期要移除；最多 500 筆，超過先移除最舊的。
   - `resolveGptCdnImage`：下載並算出 filename 後，有 cache 就走 cache，否則直接執行。
   - 上傳失敗且沒有 fileGid 時，把「再查一次」改成 `upload` 結果 code 不是 `CONFIG` 才輪詢 `lookup(filename)`：最多 10 次，第一次立即查，之後每次間隔 1500ms；查到就走原本 ready 流程；輪詢中的單次 lookup 例外視為沒查到、繼續輪詢，但「多筆同名」錯誤要直接丟出。都查不到才丟原本的錯誤，訊息後面附上 upload 的 error 文字。
   - 不可改成其他 duplicateResolutionMode，不可盲目重新上傳。
   - `waitForReady`：改為最多 15 次、間隔 1000ms（原 6 次 × 800ms；實測 Shopify 處理可達十幾秒）。
2. `src/app/api/exports/gpt-raw/route.ts`
   - 模組層建立一個 cache，傳給 `resolveGptCdnImage`。
   - `prepare` 的 catch 改成 `catch (error)`，用 `console.error("[gpt-raw] prepare failed", { imageIds, message })` 記錄；不可記錄 token、secret、proof、使用者資料。回給前端的文字與狀態碼不變。
3. `src/components/listing/GptRawList.tsx`
   - 只有 `prepare` 這一步：遇到連線失敗（TypeError）或 HTTP 5xx（503 除外）時，自動重試同一批，最多再試 2 次，先等 4 秒、再等 8 秒。4xx 與 503 不重試。`plan` 和 `export` 不重試。
   - 已完成批次的 proofs 保留，不重頭來。重試期間畫面維持原本的進度顯示，不加新文字、按鈕或樣式。
4. `scripts/verify-gpt-handoff.mjs` 補測試（注入 deps，不連網、不真的等待）：
   - 上傳因同名被拒，lookup 前 3 次回 null、第 4 次才查到 → 成功，且 upload 只呼叫一次。
   - 兩張不同網址但內容相同，共用 cache 並行 resolve → upload 只呼叫一次、兩者同網址。
   - 先後兩批、lookup 一直回 null（索引延遲），共用 cache → 第二張直接成功。
   - cache 中失敗的工作不會留住，下一次可以成功。
   - code 為 `CONFIG` 時不輪詢。
   - 既有測試全部保留；原本「上傳失敗」測試仍要丟 /上傳失敗/。
   - 重試規則抽成可測的純函式（例如放 `src/lib/csv/gptExportRetry.ts`），測 5xx／TypeError 重試、4xx／503 不重試、次數上限。
5. `docs/施工清單.md` 加一行進度，狀態寫「已修，未上線」。

## 不准做
- 不准加按鈕、文字、顏色、動畫、CSS；不准改匯出 CSV 內容、欄位、檔名或 `gpt_exported_at` 寫入時機。
- 不准改 `filesUpload.ts` 的行為（其他上架流程也在用）。
- 不准連正式站、Supabase 或 Shopify；不准 commit、push、部署；不准刪檔。
- 不准動 `.tmp-chrome-b9-sticky/`。

## 完成標準
`node scripts/verify-gpt-handoff.mjs`、`npx tsc --noEmit`、`npm run build` 都要過。
