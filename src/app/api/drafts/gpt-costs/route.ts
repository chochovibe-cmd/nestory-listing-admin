import { NextRequest } from "next/server";
import { canOperate, canReview } from "@/lib/auth/roles";
import { saveGptCostsWorkflow, type GptCostSaveRepository } from "@/lib/csv/gptCostSave";
import { createServerSupabaseClient, createServiceSupabaseClient } from "@/lib/supabase/server";
import { fetchAllRows } from "@/lib/supabase/fetchAllRows";
import type { UserRole } from "@/types/domain";

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.draftId !== "string" || !Array.isArray(body.costs)) {
    return Response.json({ error: "成本資料格式不正確" }, { status: 400 });
  }
  const auth = await createServerSupabaseClient();
  const { data: { user } } = await auth.auth.getUser();
  if (!user) return Response.json({ error: "請先登入" }, { status: 401 });
  const { data: profile } = await auth.from("profiles").select("role").eq("id", user.id).single();
  const role = profile?.role as UserRole | undefined;
  if (!canOperate(role)) return Response.json({ error: "沒有操作商品的權限" }, { status: 403 });

  const service = createServiceSupabaseClient();
  const repo: GptCostSaveRepository = {
    getDraft: async (id) => service.from("product_drafts").select("id,created_by,status,gpt_handoff_at,shopify_product_id,raw_capture").eq("id", id).maybeSingle(),
    getVariants: async (draftId, variantIds) => {
      return fetchAllRows((from, to) => {
        let query = service.from("product_variants").select("id,draft_id,cny_price").eq("draft_id", draftId);
        if (variantIds) query = query.in("id", variantIds);
        return query.order("id").range(from, to);
      });
    },
    updateCost: async (variantId, draftId, cny) => service.from("product_variants").update({ cny_price: cny, cost_is_inherited: false }).eq("id", variantId).eq("draft_id", draftId).select("id"),
    updateRawCapture: async (draftId, rawCapture) => {
      const { error } = await service.from("product_drafts").update({ raw_capture: rawCapture }).eq("id", draftId);
      return { error };
    },
  };
  const result = await saveGptCostsWorkflow(repo, {
    draftId: body.draftId,
    costs: body.costs,
    userId: user.id,
    canReview: canReview(role),
  });
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return Response.json({ saved: result.saved, confirmed: result.confirmed });
}
