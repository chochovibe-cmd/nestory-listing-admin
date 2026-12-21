import { isValidCny } from "@/lib/csv/gptCostFill";
import { isVariantPriceConfirmed } from "@/lib/shopify/publishReadiness";

export type GptCostWrite = { variantId: string; cny: number };
export type GptCostSaveResult =
  | { ok: true; saved: number; confirmed: boolean }
  | { ok: false; status: 400 | 403 | 404 | 409 | 500; error: string };

export interface GptCostSaveRepository {
  getDraft(id: string): Promise<{ data: any; error: any }>;
  getVariants(draftId: string, variantIds?: string[]): Promise<{ data: any[] | null; error: any }>;
  updateCost(variantId: string, draftId: string, cny: number): Promise<{ data: any[] | null; error: any }>;
  updateRawCapture(draftId: string, rawCapture: Record<string, unknown>): Promise<{ error: any }>;
}

const fail = (status: 400 | 403 | 404 | 409 | 500, error: string): GptCostSaveResult => ({ ok: false, status, error });

export async function saveGptCostsWorkflow(
  repo: GptCostSaveRepository,
  input: { draftId: string; costs: GptCostWrite[]; userId: string; canReview: boolean },
): Promise<GptCostSaveResult> {
  if (!input.draftId.trim() || !Array.isArray(input.costs) || input.costs.length < 1 || input.costs.length > 200) return fail(400, "成本資料格式不正確");
  const seen = new Set<string>();
  for (const cost of input.costs) {
    if (!cost || typeof cost.variantId !== "string" || !cost.variantId.trim() || !isValidCny(cost.cny)) return fail(400, "成本數字或款式資料不正確");
    if (seen.has(cost.variantId)) return fail(400, "款式不可重複");
    seen.add(cost.variantId);
  }

  const { data: draft, error: draftError } = await repo.getDraft(input.draftId);
  if (draftError) return fail(500, "讀取商品失敗");
  if (!draft) return fail(404, "找不到商品");
  if (draft.created_by !== input.userId && !input.canReview) return fail(403, "沒有權限修改這件商品");
  if (draft.status === "archived" || !draft.gpt_handoff_at || draft.shopify_product_id) return fail(409, "這件商品目前不能修改成本");

  const { data: targetVariants, error: targetError } = await repo.getVariants(input.draftId, input.costs.map((c) => c.variantId));
  if (targetError) return fail(500, "讀取款式失敗");
  if (!targetVariants || targetVariants.length !== input.costs.length || targetVariants.some((v) => v.draft_id !== input.draftId)) return fail(409, "有款式不屬於這件商品");
  for (const cost of input.costs) {
    const { data, error } = await repo.updateCost(cost.variantId, input.draftId, cost.cny);
    if (error || !data?.length) return fail(500, "部分成本沒有存到，請再按一次儲存");
  }

  const { data: allVariants, error: allError } = await repo.getVariants(input.draftId);
  if (allError || !allVariants) return fail(500, "部分成本沒有存到，請再按一次儲存");
  const complete = allVariants.length > 0 && allVariants.every((variant) => typeof variant.cny_price === "number" && variant.cny_price > 0.01);
  const { data: latestDraft, error: latestError } = await repo.getDraft(input.draftId);
  if (latestError || !latestDraft) return fail(500, "部分成本沒有存到，請再按一次儲存");
  let confirmed = isVariantPriceConfirmed(latestDraft.raw_capture);
  if (complete && !confirmed) {
    const raw = isPlainObject(latestDraft.raw_capture) ? { ...latestDraft.raw_capture } : null;
    const server = raw && isPlainObject(raw.server) ? { ...raw.server } : null;
    if (raw && server) {
      raw.server = { ...server, variant_price_confirmed_at: new Date().toISOString(), variant_price_confirmed_by: input.userId };
      const { error } = await repo.updateRawCapture(input.draftId, raw);
      if (error) return fail(500, "成本已儲存，但確認狀態更新失敗");
      confirmed = true;
    }
  }
  return { ok: true, saved: input.costs.length, confirmed };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
