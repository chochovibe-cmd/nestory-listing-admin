/**
 * CAP-1: orchestrate dedupe → insert draft → image fetch → variants.
 * CAP-2.6: fetch images (incl. variant thumbs) before persistVariants so image_id can bind.
 * Token-auth only; uses service role client.
 */
import { extractUrlMatchKey, queryDuplicateMatches } from "@/lib/drafts/checkDuplicate";
import { persistVariantsSafe } from "@/lib/variants/variantPersist";
import { assignVariantSkus } from "@/lib/variants/variantSku";
import type {
  CaptureImportBody,
  CaptureImportCreated,
  CaptureImportExists,
  CaptureImportRefreshed,
  CaptureImportUpdated
} from "@/lib/import/captureTypes";
import { mapCaptureToDraftFields } from "@/lib/import/mapCaptureFields";
import { refreshExistingCaptureDraft } from "@/lib/import/refreshCapture";
import {
  applyGptRecapture,
  isGptRecaptureDraft,
  type GptRecaptureImageJob
} from "@/lib/import/gptRecapture";
import {
  applyVariantImageIds,
  fetchAndStoreCaptureImages
} from "@/lib/import/fetchRemoteImages";
import { captureOpenPath } from "@/lib/drafts/mapDraftToWorkspaceForm";
import {
  formatSharedImagesExcludedWarning,
  loadDetailImageHistory,
  pickSharedDetailImages,
  type ExcludedDetailImage
} from "@/lib/import/captureSharedImages";
import { readExcludedDetailImages } from "@/lib/images/restoreExcludedDetailImage";

export type CreateCaptureDraftResult =
  | CaptureImportCreated
  | CaptureImportExists
  | CaptureImportUpdated
  | CaptureImportRefreshed
  /** GPT-RECAPTURE: internal only — the route strips it from the JSON and runs it with after(). */
  | (CaptureImportRefreshed & { recaptureImages: GptRecaptureImageJob })
  | { ok: false; error: string; message: string; status: number };

function isBlankText(value: unknown): boolean {
  return !String(value ?? "").trim();
}

function dimensionsLackValues(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return true;
  return value.every((d) => {
    if (!d || typeof d !== "object") return true;
    const vals = (d as { values?: unknown }).values;
    return !Array.isArray(vals) || vals.length === 0;
  });
}

function openPathForDraft(draftId: string): string {
  // CAP-2.5: workbench form with server seed (not legacy /drafts/[id] detail)
  return captureOpenPath(draftId);
}

function isMissingColumnError(message: string): boolean {
  return /raw_capture|capture_token|column .* does not exist/i.test(message);
}

function captureImageExpectedCount(mapped: {
  mainImageUrls: string[];
  detailImageUrls: string[];
  variantImageUrls: string[];
}): number {
  return new Set([
    ...mapped.mainImageUrls,
    ...mapped.detailImageUrls,
    ...mapped.variantImageUrls
  ].map((url) => url.trim()).filter(Boolean)).size;
}

/**
 * Matches an imported row to its stored row. The SKU is deliberately NOT part of it:
 * the NS- SKU only exists on the stored row (assigned after the draft insert).
 */
function variantIdentity(row: Record<string, unknown>): string {
  return JSON.stringify([
    row.option1_name ?? null,
    row.option1_value ?? null,
    row.option2_name ?? null,
    row.option2_value ?? null,
    row.option3_name ?? null,
    row.option3_value ?? null
  ]);
}

function mergeWarnings(...groups: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const raw of group) {
      if (typeof raw !== "string") continue;
      const text = raw.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/**
 * Hard-block on same source_url (A12 key), excluding archived drafts.
 */
export async function findExistingCaptureDraft(
  serviceSupabase: { from: (table: string) => any },
  sourceUrl: string
): Promise<{ id: string; createdAt: string } | null> {
  const { urlMatches } = await queryDuplicateMatches(serviceSupabase, {
    sourceUrl
  });
  const active = urlMatches
    .filter((m) => m.status !== "archived")
    .slice()
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  if (!active.length) return null;
  return { id: active[0].id, createdAt: active[0].createdAt };
}

/**
 * CAP-2.7 follow-up: same URL may already have a draft from before SKU selectors
 * worked. Only fill blank spec / brand / dimensions / variant rows. Never overwrite
 * fields the operator already has.
 */
async function refillEmptyCaptureFields(input: {
  serviceSupabase: any;
  userId: string;
  draftId: string;
  sourceUrl: string;
  body: CaptureImportBody;
}): Promise<{
  result: CaptureImportUpdated | null;
  filledBits: string[];
  writeFailed: boolean;
}> {
  const nothing = { result: null, filledBits: [] as string[], writeFailed: false };
  const mapped = mapCaptureToDraftFields(input.body, { userId: input.userId });
  const hasNewSpec = !isBlankText(mapped.draftRow.spec_text);
  const hasNewBrand = !isBlankText(mapped.draftRow.product_brand);
  const mappedDims = mapped.draftRow.variant_dimensions;
  const hasNewDims = Array.isArray(mappedDims) && mappedDims.length > 0;
  const hasNewVariants = mapped.variantRows.length > 0;
  if (!hasNewSpec && !hasNewBrand && !hasNewDims && !hasNewVariants) {
    return nothing;
  }

  const { data: draft, error: draftError } = await input.serviceSupabase
    .from("product_drafts")
    .select("id, spec_text, product_brand, variant_dimensions")
    .eq("id", input.draftId)
    .maybeSingle();
  if (draftError || !draft?.id) return nothing;

  const { count: variantCount, error: countError } = await input.serviceSupabase
    .from("product_variants")
    .select("id", { count: "exact", head: true })
    .eq("draft_id", input.draftId);
  if (countError) return nothing;

  const specEmpty = isBlankText(draft.spec_text);
  const brandEmpty = isBlankText(draft.product_brand);
  const dimsNeedFill = dimensionsLackValues(draft.variant_dimensions);
  const variantsEmpty = !variantCount;

  const patch: Record<string, unknown> = {};
  const filledBits: string[] = [];
  if (specEmpty && hasNewSpec) {
    patch.spec_text = mapped.draftRow.spec_text;
    filledBits.push("規格");
  }
  if (brandEmpty && hasNewBrand) {
    patch.product_brand = mapped.draftRow.product_brand;
    filledBits.push("品牌");
  }
  if (dimsNeedFill && hasNewDims) {
    patch.variant_dimensions = mapped.draftRow.variant_dimensions;
    filledBits.push("規格軸");
  }

  let variantsWritten = 0;
  let writeFailed = false;
  const warnings = [...mapped.warnings];

  if (variantsEmpty && hasNewVariants) {
    // The refill path must remove temporary image_url just like new-draft capture.
    // Existing drafts have no new URL-to-product_images mapping here; leave image_id
    // unset rather than inserting an unsupported column or fabricating an image link.
    const withDraft = applyVariantImageIds(mapped.variantRows, {}).map((row) => ({
      ...row,
      draft_id: input.draftId
    }));
    const vr = await persistVariantsSafe(
      input.serviceSupabase,
      input.draftId,
      assignVariantSkus(input.draftId, withDraft)
    );
    if (!vr.ok) {
      writeFailed = true;
      warnings.push(`款式補寫失敗：${vr.error}`);
    } else {
      variantsWritten = vr.inserted;
      filledBits.push("款式");
    }
  }

  if (Object.keys(patch).length === 0 && variantsWritten === 0) {
    return { ...nothing, writeFailed };
  }

  if (Object.keys(patch).length > 0) {
    const { error: patchError } = await input.serviceSupabase
      .from("product_drafts")
      .update(patch)
      .eq("id", input.draftId);
    if (patchError) {
      writeFailed = true;
      warnings.push(`補寫規格欄位失敗：${patchError.message}`);
      if (variantsWritten === 0) return { ...nothing, writeFailed };
    }
  }

  return {
    filledBits,
    writeFailed,
    result: {
      ok: true,
      status: "updated",
      draft_id: input.draftId,
      open_path: openPathForDraft(input.draftId),
      message: `已補上空白欄位：${filledBits.join("、")}`,
      filled: {
        ...mapped.filled,
        spec_text: Boolean(patch.spec_text) || mapped.filled.spec_text,
        product_brand: Boolean(patch.product_brand) || mapped.filled.product_brand,
        variants: variantsWritten || mapped.filled.variants
      },
      warnings
    }
  };
}

const RECAPTURE_FAILED = {
  ok: false,
  error: "recapture_failed",
  message: "更新舊資料失敗，請再抓一次",
  status: 500
} as const;

export async function createCaptureDraft(input: {
  serviceSupabase: any;
  userId: string;
  body: CaptureImportBody;
  deferImages?: boolean;
}): Promise<CreateCaptureDraftResult> {
  const sourceUrl = (input.body.source_url ?? "").trim();
  if (!sourceUrl) {
    return {
      ok: false,
      error: "missing_source_url",
      message: "source_url 必填（查重鍵）",
      status: 400
    };
  }

  // Basic URL shape (not full SSRF — source_url is stored, images gated separately)
  try {
    // eslint-disable-next-line no-new
    new URL(sourceUrl);
  } catch {
    return {
      ok: false,
      error: "invalid_source_url",
      message: "source_url 不是合法網址",
      status: 400
    };
  }

  let existing: { id: string; createdAt: string } | null;
  try {
    existing = await findExistingCaptureDraft(input.serviceSupabase, sourceUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: "dedupe_failed",
      message: `查重失敗：${msg}`,
      status: 500
    };
  }

  if (existing) {
    let gptDraft: boolean;
    try {
      gptDraft = await isGptRecaptureDraft(input.serviceSupabase, existing.id);
    } catch {
      return RECAPTURE_FAILED;
    }
    const refill = await refillEmptyCaptureFields({
      serviceSupabase: input.serviceSupabase,
      userId: input.userId,
      draftId: existing.id,
      sourceUrl,
      body: input.body
    });
    // GPT-RECAPTURE: handed to GPT and not published → merge the changes and re-queue for export.
    if (gptDraft) {
      if (refill.writeFailed) return RECAPTURE_FAILED;
      const recapture = await applyGptRecapture({
        serviceSupabase: input.serviceSupabase,
        draftId: existing.id,
        userId: input.userId,
        body: input.body,
        fieldsFilled: refill.filledBits
      });
      if (!recapture) return RECAPTURE_FAILED;
      const found = {
        ok: true as const,
        draft_id: existing.id,
        open_path: openPathForDraft(existing.id),
        message: recapture.message
      };
      if (!recapture.changed) return { ...found, status: "exists" };
      const refreshedResult = { ...found, status: "refreshed" as const, refreshed: recapture.refreshed };
      return recapture.images ? { ...refreshedResult, recaptureImages: recapture.images } : refreshedResult;
    }
    // Variants were just written from this capture, so there is nothing left to refresh.
    if (refill.filledBits.includes("款式")) return refill.result!;
    // CAPTURE-FIX: refresh price / stock state from this capture, also after filling spec / brand.
    const refreshed = await refreshExistingCaptureDraft({
      serviceSupabase: input.serviceSupabase,
      draftId: existing.id,
      body: input.body
    });
    if (refill.result) {
      return refreshed
        ? { ...refill.result, message: `${refill.result.message}；${refreshed.message}` }
        : refill.result;
    }
    if (refreshed) {
      return {
        ok: true,
        status: "refreshed",
        draft_id: existing.id,
        open_path: openPathForDraft(existing.id),
        message: refreshed.message,
        refreshed: refreshed.refreshed
      };
    }
    return {
      ok: true,
      status: "exists",
      draft_id: existing.id,
      open_path: openPathForDraft(existing.id),
      message: "已存在草稿，未重複落稿"
    };
  }

  const mapped = mapCaptureToDraftFields(input.body, { userId: input.userId });
  const urlKey = extractUrlMatchKey(sourceUrl);

  let excludedDetailImages: ExcludedDetailImage[] = [];
  let sharedImageCheck: "skipped_too_many" | "history_unavailable" | null = null;
  if (mapped.detailImageUrls.length > 0) {
    const history = await loadDetailImageHistory(input.serviceSupabase);
    if (history === null) {
      sharedImageCheck = "history_unavailable";
    } else {
      const shared = pickSharedDetailImages({
        detailImageUrls: mapped.detailImageUrls,
        sourceUrl,
        history
      });
      mapped.detailImageUrls = shared.kept;
      excludedDetailImages = shared.excluded;
      if (excludedDetailImages.length > 0) {
        mapped.warnings.push(formatSharedImagesExcludedWarning(excludedDetailImages.length));
      }
      if (shared.skipped === "too_many") sharedImageCheck = "skipped_too_many";
    }
  }

  // Annotate raw_capture.server with url key before insert
  const imageFetchExpected = captureImageExpectedCount(mapped);
  const rawCapture = {
    ...mapped.rawCapture,
    server: {
      ...(mapped.rawCapture.server as Record<string, unknown>),
      url_match_key: urlKey || null,
      excluded_detail_images: excludedDetailImages,
      ...(sharedImageCheck ? { shared_image_check: sharedImageCheck } : {}),
      image_fetch_status:
        imageFetchExpected === 0 ? "complete" : input.deferImages ? "pending" : "running",
      image_fetch_expected: imageFetchExpected,
      image_fetch_started_at: imageFetchExpected > 0 ? new Date().toISOString() : null
    }
  };
  const draftRow = { ...mapped.draftRow, raw_capture: rawCapture };

  const { data: inserted, error: insertError } = await input.serviceSupabase
    .from("product_drafts")
    .insert(draftRow)
    .select("id")
    .single();

  if (insertError || !inserted?.id) {
    const msg = insertError?.message ?? "insert failed";
    if (isMissingColumnError(msg)) {
      return {
        ok: false,
        error: "migration_required",
        message: "請先在 Supabase SQL Editor 執行 migration 036（raw_capture／token 欄位）",
        status: 503
      };
    }
    return {
      ok: false,
      error: "insert_failed",
      message: `建立草稿失敗：${msg}`,
      status: 500
    };
  }

  const draftId = inserted.id as string;
  const warnings = [...mapped.warnings];

  if (input.deferImages) {
    // Persist variants immediately without image bindings. Background completion
    // only fills currently-empty image_id values on matching rows.
    if (mapped.variantRows.length > 0) {
      const withoutImages = applyVariantImageIds(mapped.variantRows, {}).map((row) => ({
        ...row,
        draft_id: draftId
      }));
      const vr = await persistVariantsSafe(
        input.serviceSupabase,
        draftId,
        assignVariantSkus(draftId, withoutImages)
      );
      if (!vr.ok) {
        warnings.push(`款式寫入失敗（草稿已建）：${vr.error}`);
      }
    }

    if (warnings.length !== mapped.warnings.length) {
      await input.serviceSupabase
        .from("product_drafts")
        .update({ warnings })
        .eq("id", draftId)
        .then(() => null)
        .catch(() => null);
    }

    return {
      ok: true,
      status: "created",
      draft_id: draftId,
      open_path: openPathForDraft(draftId),
      filled: mapped.filled,
      warnings,
      images: { ok: 0, failed: 0 }
    };
  }

  // CAP-2.6 synchronous compatibility path: images first
  // (main/detail/variant) → url→image_id map → then variants
  let imagesOk = 0;
  let imagesFailed = 0;
  let urlToImageId: Record<string, string> = {};
  let imageFetchLog: unknown[] = [];

  try {
    const imgResult = await fetchAndStoreCaptureImages({
      serviceSupabase: input.serviceSupabase,
      userId: input.userId,
      draftId,
      sourceUrl,
      mainImageUrls: mapped.mainImageUrls,
      detailImageUrls: mapped.detailImageUrls,
      variantImageUrls: mapped.variantImageUrls
    });
    imagesOk = imgResult.okCount;
    imagesFailed = imgResult.failedCount;
    urlToImageId = imgResult.urlToImageId ?? {};
    imageFetchLog = imgResult.imageFetchLog;
    warnings.push(...imgResult.warnings);
  } catch (err) {
    // Fetch pipeline must never block variant write (Fable CAP-2.6 risk #2)
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`圖片代抓流程異常（草稿已建，款式仍會寫入）：${msg}`);
    urlToImageId = {};
  }

  // Variants after images so image_id can bind; all image failures → image_id omitted/null
  if (mapped.variantRows.length > 0) {
    const withImages = applyVariantImageIds(mapped.variantRows, urlToImageId);
    const withDraft = withImages.map((r) => ({ ...r, draft_id: draftId }));
    const vr = await persistVariantsSafe(
      input.serviceSupabase,
      draftId,
      assignVariantSkus(draftId, withDraft)
    );
    if (!vr.ok) {
      warnings.push(`款式寫入失敗（草稿已建）：${vr.error}`);
    }
  }

  // Patch raw_capture.server.image_fetch + warnings on draft
  try {
    const nextRaw = {
      ...rawCapture,
      server: {
        ...(rawCapture.server as Record<string, unknown>),
        image_fetch_status: "complete",
        image_fetch_finished_at: new Date().toISOString(),
        image_fetch: imageFetchLog,
        warnings: [
          ...(((rawCapture.server as Record<string, unknown>)?.warnings as string[]) ?? []),
          ...warnings.filter((w) =>
            /圖片|代抓|Storage|image/i.test(w)
          )
        ]
      }
    };

    const { error: patchError } = await input.serviceSupabase
      .from("product_drafts")
      .update({
        warnings,
        raw_capture: nextRaw
      })
      .eq("id", draftId);

    if (patchError) {
      warnings.push(`更新 raw_capture／warnings 失敗：${patchError.message}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`更新 raw_capture 異常：${msg}`);
    await input.serviceSupabase
      .from("product_drafts")
      .update({ warnings })
      .eq("id", draftId)
      .then(() => null)
      .catch(() => null);
  }

  const filled = {
    ...mapped.filled,
    main_images: imagesOk > 0 ? mapped.filled.main_images : mapped.filled.main_images,
    detail_images: mapped.filled.detail_images
  };

  return {
    ok: true,
    status: "created",
    draft_id: draftId,
    open_path: openPathForDraft(draftId),
    filled,
    warnings,
    images: { ok: imagesOk, failed: imagesFailed }
  };
}


export async function completeCaptureDraftImages(input: {
  serviceSupabase: any;
  userId: string;
  draftId: string;
  body: CaptureImportBody;
}): Promise<void> {
  const sourceUrl = (input.body.source_url ?? "").trim();
  if (!sourceUrl) return;

  const mapped = mapCaptureToDraftFields(input.body, { userId: input.userId });
  const { data: captureDraft } = await input.serviceSupabase
    .from("product_drafts")
    .select("raw_capture")
    .eq("id", input.draftId)
    .maybeSingle();
  const excludedDetailUrls = new Set(
    readExcludedDetailImages(captureDraft?.raw_capture).map((entry) => entry.url)
  );
  if (excludedDetailUrls.size > 0) {
    mapped.detailImageUrls = mapped.detailImageUrls.filter((url) => !excludedDetailUrls.has(url));
  }
  let imageFetchLog: unknown[] = [];
  let backgroundWarnings: string[] = [];
  let imageStatus: "complete" | "failed" = "complete";
  let urlToImageId: Record<string, string> = {};

  try {
    const imgResult = await fetchAndStoreCaptureImages({
      serviceSupabase: input.serviceSupabase,
      userId: input.userId,
      draftId: input.draftId,
      sourceUrl,
      mainImageUrls: mapped.mainImageUrls,
      detailImageUrls: mapped.detailImageUrls,
      variantImageUrls: mapped.variantImageUrls
    });
    imageFetchLog = imgResult.imageFetchLog;
    backgroundWarnings = imgResult.warnings;
    urlToImageId = imgResult.urlToImageId ?? {};
  } catch (err) {
    imageStatus = "failed";
    const message = err instanceof Error ? err.message : String(err);
    backgroundWarnings = [`圖片背景抓取異常：${message}`];
  }

  if (Object.keys(urlToImageId).length > 0 && mapped.variantRows.length > 0) {
    const desiredRows = applyVariantImageIds(mapped.variantRows, urlToImageId)
      .filter((row) => typeof row.image_id === "string")
      .map((row) => ({ identity: variantIdentity(row), imageId: row.image_id as string }));

    if (desiredRows.length > 0) {
      const { data: currentVariants, error: currentError } = await input.serviceSupabase
        .from("product_variants")
        .select(
          "id,option1_name,option1_value,option2_name,option2_value,option3_name,option3_value,image_id"
        )
        .eq("draft_id", input.draftId);

      if (currentError) {
        backgroundWarnings.push(`款式圖片補綁讀取失敗：${currentError.message}`);
      } else {
        const desiredByIdentity = new Map(desiredRows.map((row) => [row.identity, row.imageId]));
        for (const current of currentVariants ?? []) {
          if (current.image_id) continue;
          const imageId = desiredByIdentity.get(variantIdentity(current as Record<string, unknown>));
          if (!imageId) continue;
          const { error: bindError } = await input.serviceSupabase
            .from("product_variants")
            .update({ image_id: imageId })
            .eq("id", current.id)
            .is("image_id", null);
          if (bindError) {
            backgroundWarnings.push(`款式圖片補綁失敗：${bindError.message}`);
          }
        }
      }
    }
  }

  const { data: currentDraft } = await input.serviceSupabase
    .from("product_drafts")
    .select("raw_capture,warnings")
    .eq("id", input.draftId)
    .maybeSingle();

  const currentRaw =
    currentDraft?.raw_capture &&
    typeof currentDraft.raw_capture === "object" &&
    !Array.isArray(currentDraft.raw_capture)
      ? (currentDraft.raw_capture as Record<string, unknown>)
      : mapped.rawCapture;
  const currentServer =
    currentRaw.server && typeof currentRaw.server === "object" && !Array.isArray(currentRaw.server)
      ? (currentRaw.server as Record<string, unknown>)
      : {};
  const nextWarnings = mergeWarnings(currentDraft?.warnings, mapped.warnings, backgroundWarnings);
  const serverWarnings = mergeWarnings(
    currentServer.warnings,
    backgroundWarnings.filter((warning) => /圖片|代抓|Storage|image/i.test(warning))
  );

  await input.serviceSupabase
    .from("product_drafts")
    .update({
      warnings: nextWarnings,
      raw_capture: {
        ...currentRaw,
        server: {
          ...currentServer,
          image_fetch_status: imageStatus,
          image_fetch_finished_at: new Date().toISOString(),
          image_fetch: imageFetchLog,
          warnings: serverWarnings
        }
      }
    })
    .eq("id", input.draftId);
}
