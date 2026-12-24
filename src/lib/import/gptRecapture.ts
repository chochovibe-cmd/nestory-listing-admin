/**
 * GPT-RECAPTURE: capturing a product that was already handed to GPT again. New / restocked 款式 are
 * inserted, images and title updated, and the draft goes back to「待匯出」.
 *
 * Existing variants are never deleted and their SKUs never change.
 * Spec: docs/GPT-RECAPTURE-重抓回待匯出-施工規格-2026-12-23.md
 */
import type { CaptureImportBody, CaptureImportRefreshed, CaptureVariantFlat } from "@/lib/import/captureTypes";
import { mapCaptureToDraftFields, mapVariantRows, type MappedCaptureDraft } from "@/lib/import/mapCaptureFields";
import { planCaptureRefresh, type RefreshDraftInput, type RefreshVariantInput } from "@/lib/import/refreshCapture";
import { normalizeSourceReviews } from "@/lib/import/sourceReviews";
import { detailImageKey, loadDetailImageHistory, pickSharedDetailImages } from "@/lib/import/captureSharedImages";
import { fetchAndStoreCaptureImages } from "@/lib/import/fetchRemoteImages";
import { mergeGptRecapture, readGptRecapture, gptRecaptureItems, type GptRecapture } from "@/lib/import/gptRecaptureSummary";
import { addToDimensions, readExcludedVariants, type ExcludedVariantEntry } from "@/lib/variants/restoreExcludedVariant";
import { cleanOptionValue, cleanVariantRows } from "@/lib/variants/variantNameRules";
import { normalizeOptionValueForMerge } from "@/lib/variants/variantCrossExpand";
import { assignVariantSkus } from "@/lib/variants/variantSku";
import { findDuplicateVariantInsertRows, isMissingVariantOverrideColumn, omitVariantOverrideColumns } from "@/lib/variants/variantPersist";
import { parseFlatSourceStock, readSourceStock } from "@/lib/variants/sourceStock";

export type GptRecaptureDraft = RefreshDraftInput & {
  taobao_title: string | null;
  original_title: string | null;
  variant_dimensions: unknown;
  gpt_exported_at: string | null;
};

export type GptRecaptureVariant = RefreshVariantInput & { sku: string | null; sort_order: number | null };

/** Background work for completeGptRecaptureImages. */
export type GptRecaptureImageJob = {
  sourceUrl: string;
  main: string[];
  detail: string[];
  variants: Array<{ id: string; url: string }>;
};

export type GptRecapturePlan = {
  /** Something the owner / MUSE should hear about: the draft returns to「待匯出」. */
  changed: boolean;
  /** Bookkeeping only (excluded list, a re-issued source sku): saved without re-queueing. */
  quiet: boolean;
  delta: GptRecapture;
  inserts: Array<{ row: Record<string, unknown>; imageUrl: string | null }>;
  variantUpdates: Array<{ id: string; patch: Record<string, unknown> }>;
  draftPatch: Record<string, unknown>;
  newMain: string[];
  newDetail: string[];
  refreshed: CaptureImportRefreshed["refreshed"];
};

type Row = Record<string, unknown>;
type Values = [string, string, string];
type Item = { sku: string; values: Values };
type Candidate = Item & { row: Row; excluded: "non_product_option" | "source_sold_out" | null };

const isPlainObject = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const valuesOf = (row: object): Values =>
  [1, 2, 3].map((axis) => trimmed((row as Row)[`option${axis}_value`])) as Values;
const labelOf = (values: Values) => values.filter(Boolean).join(" / ");
const exactKey = (values: Values) => values.map((v) => normalizeOptionValueForMerge(v)).join("\u0001");
const cleanedKey = (values: Values) => exactKey(values.map((v) => cleanOptionValue(v)) as Values);
const hasValues = (values: Values) => values.some(Boolean);
const sameItem = (a: Item, b: Item) =>
  (!!a.sku && a.sku === b.sku) || (hasValues(a.values) && cleanedKey(a.values) === cleanedKey(b.values));
const axisCount = (rows: object[]) =>
  rows.reduce<number>((max, row) => Math.max(max, ...valuesOf(row).map((v, i) => (v ? i + 1 : 0))), 0);
const entryItem = (entry: ExcludedVariantEntry): Item => {
  const [cleaned] = cleanVariantRows([entry.row as Parameters<typeof cleanVariantRows>[0][number]]);
  return { sku: trimmed(entry.row.source_sku_id), values: cleaned.values.map((v) => v ?? "") as Values };
};
const entryKey = (entry: ExcludedVariantEntry) => trimmed(entry.row.source_sku_id) || entry.label;

function candidatesOf(mapped: { variantRows: Row[]; excludedVariants: MappedCaptureDraft["excludedVariants"] }): Candidate[] {
  const soldOut = mapped.excludedVariants.filter((e) => e.reason === "source_sold_out");
  // Sold-out entries keep the source (simplified) names; compare them the way they would be stored.
  const cleaned = cleanVariantRows(soldOut.map((e) => e.row));
  const candidate = (row: Row, values: Values, excluded: Candidate["excluded"]): Candidate => ({
    sku: trimmed(row.source_sku_id), values, row, excluded
  });
  return [
    ...mapped.variantRows.map((row) => candidate(row, valuesOf(row), null)),
    ...soldOut.map((e, i) => candidate(e.row, cleaned[i].values.map((v) => v ?? "") as Values, "source_sold_out")),
    ...mapped.excludedVariants
      .filter((e) => e.reason === "non_product_option")
      .map((e) => candidate(e.row, entryItem(e).values, "non_product_option"))
  ];
}

const stockStatus = (row: Row) => readSourceStock(row.source_options)?.status ?? null;

/** A real (not DOM-read) price on a flat row. */
function sourcePrice(flat: CaptureVariantFlat | undefined): number | null {
  const cny = flat?.cny_price;
  return typeof cny === "number" && Number.isFinite(cny) && cny > 0 && !trimmed(flat?.price_source).startsWith("dom.")
    ? cny
    : null;
}

function flatsBySku(flats: CaptureVariantFlat[]): Map<string, CaptureVariantFlat> {
  const map = new Map<string, CaptureVariantFlat>();
  for (const flat of flats) {
    const sku = trimmed(flat?.sku);
    if (sku && !map.has(sku)) map.set(sku, flat);
  }
  return map;
}

const urlList = (value: unknown): string[] => (Array.isArray(value) ? value.map(trimmed).filter(Boolean) : []);
const imageKey = (url: string) => detailImageKey(url) ?? url;

/** URLs of this capture that no earlier capture listed (so a deleted image never comes back). */
function unknownUrls(urls: string[], known: Set<string>): string[] {
  const seen = new Set(known);
  return urls.filter((url) => {
    const key = imageKey(url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function withExistingValues(dimensions: Array<{ name: string; values?: string[] }>, variants: Row[]) {
  return dimensions.map((dim, axis) => {
    if (dim.values?.length) return dim;
    const values = [...new Set(variants.map((v) => valuesOf(v)[axis]).filter(Boolean))];
    return values.length ? { ...dim, values } : dim;
  });
}

export function planGptRecapture(input: {
  draft: GptRecaptureDraft;
  variants: GptRecaptureVariant[];
  mapped: MappedCaptureDraft;
  body: CaptureImportBody;
  now: string;
  /** Fields the empty-field refill wrote just before this plan. */
  fieldsFilled?: string[];
  /** loadDetailImageHistory result; null = unavailable, keep every new detail image. */
  detailHistory?: Awaited<ReturnType<typeof loadDetailImageHistory>>;
}): GptRecapturePlan {
  const { draft, variants, mapped, body, now, fieldsFilled = [] } = input;
  const raw = isPlainObject(draft.raw_capture) ? draft.raw_capture : {};
  const payload = isPlainObject(raw.payload) ? raw.payload : {};
  const server = isPlainObject(raw.server) ? raw.server : {};
  const flats = Array.isArray(body.variants_flat) ? body.variants_flat : [];
  const oldFlats = Array.isArray(payload.variants_flat) ? (payload.variants_flat as CaptureVariantFlat[]) : [];
  const newBySku = flatsBySku(flats);
  const oldBySku = flatsBySku(oldFlats);
  const oldExcluded = readExcludedVariants(raw);
  const oldExcludedItems = oldExcluded.map((entry) => ({ entry, item: entryItem(entry) }));

  const candidates = candidatesOf(mapped);
  const oldMapped = mapVariantRows(oldFlats, raw.sku_table, null, { stockCheckedAt: now });
  const oldCandidates = candidatesOf({ variantRows: oldMapped.rows, excludedVariants: oldMapped.excluded });
  const inOldFlats = (c: Item) => (!!c.sku && oldBySku.has(c.sku)) || oldCandidates.some((old) => sameItem(old, c));

  // ── match stored variants: source sku first, then option values ──
  const claimed = new Set<Candidate>();
  const matched = new Map<string, { sku: string; candidate: Candidate | null }>();
  for (const variant of variants) {
    const sku = trimmed(variant.source_sku_id);
    if (!sku || !newBySku.has(sku)) continue;
    const candidate = candidates.find((c) => c.sku === sku && !claimed.has(c)) ?? null;
    if (candidate) claimed.add(candidate);
    matched.set(variant.id, { sku, candidate });
  }
  for (const key of [exactKey, cleanedKey]) {
    for (const variant of variants) {
      const values = valuesOf(variant);
      if (matched.has(variant.id) || !hasValues(values)) continue;
      const candidate = candidates.find((c) => !claimed.has(c) && key(c.values) === key(values));
      if (!candidate) continue;
      claimed.add(candidate);
      matched.set(variant.id, { sku: candidate.sku, candidate });
    }
  }

  // ── existing variants: cost / stock through planCaptureRefresh, under the current sku ──
  const remapped = variants.map((variant) => {
    const sku = matched.get(variant.id)?.sku;
    return sku ? { ...variant, source_sku_id: sku } : variant;
  });
  const refresh = planCaptureRefresh({
    draft,
    variants: remapped,
    flats,
    sourceReviews: normalizeSourceReviews(body.source_reviews),
    now
  });
  const patches = new Map(refresh.variantUpdates.map((u) => [u.id, { ...u.patch }]));
  variants.forEach((variant, i) => {
    if (remapped[i].source_sku_id !== variant.source_sku_id) {
      patches.set(variant.id, { ...patches.get(variant.id), source_sku_id: remapped[i].source_sku_id });
    }
  });

  const newAxes = axisCount(
    (mapped.variantRows.length ? candidates.filter((c) => !c.excluded) : candidates.filter((c) => c.excluded === "source_sold_out"))
      .map((c) => c.row)
  );
  const axisMismatch = variants.length > 0 && newAxes > 0 && newAxes !== axisCount(variants);
  // Reported once: later captures of the same new layout are not another change.
  const axisChanged =
    axisMismatch && newAxes !== axisCount(oldMapped.rows.length ? oldMapped.rows : oldMapped.excluded.map((e) => e.row));

  const soldOut: string[] = [];
  const backInStock: string[] = [];
  const removed: string[] = [];
  const priceChanges: GptRecapture["price_changes"] = [];
  const notePrice = (sku: string, label: string) => {
    const from = sourcePrice(oldBySku.get(sku));
    const to = sourcePrice(newBySku.get(sku));
    if (from != null && to != null && Math.abs(from - to) >= 0.01) priceChanges.push({ label, from, to });
  };
  for (const variant of variants) {
    const label = labelOf(valuesOf(variant));
    const match = matched.get(variant.id);
    if (match?.sku) {
      const before = readSourceStock(variant.source_options)?.status ?? null;
      const after = parseFlatSourceStock(newBySku.get(match.sku), now)?.status;
      if (after === "sold_out" && before !== "sold_out") soldOut.push(label);
      if (after === "in_stock" && before === "sold_out") backInStock.push(label);
      notePrice(match.sku, label);
    } else if (!match) {
      const sku = trimmed(variant.source_sku_id);
      // Newly gone only: the last capture still listed it.
      if (sku && flats.length > 0 && !axisMismatch && oldBySku.has(sku)) removed.push(label);
    }
  }
  if (variants.length === 0) {
    for (const [sku, flat] of newBySku) notePrice(sku, labelOf(valuesOf(flat)) || sku);
  }

  // ── additions ──
  const dimensions = Array.isArray(draft.variant_dimensions)
    ? (draft.variant_dimensions as Array<{ name: string; values?: string[] }>)
    : [];
  let nextDimensions = withExistingValues(dimensions, variants);
  const inserts: GptRecapturePlan["inserts"] = [];
  const addedItems: Item[] = [];
  const addedKinds: Array<"restock" | "new"> = [];
  let sortOrder = variants.reduce((max, v) => Math.max(max, (v.sort_order ?? 0) + 1), 0);
  if (!axisMismatch) {
    for (const candidate of candidates) {
      if (candidate.excluded || claimed.has(candidate) || stockStatus(candidate.row) === "sold_out") continue;
      const wasExcluded = oldExcludedItems.find((e) => sameItem(e.item, candidate));
      let kind: "restock" | "new";
      if (wasExcluded) {
        if (wasExcluded.entry.reason !== "source_sold_out") continue;
        kind = "restock";
      } else {
        if (inOldFlats(candidate)) continue; // listed before and not here now = the owner deleted it
        kind = "new";
      }
      const { image_url: imageUrl, ...row } = candidate.row;
      [1, 2, 3].forEach((axis) => {
        const name = dimensions[axis - 1]?.name;
        if (name && row[`option${axis}_value`]) row[`option${axis}_name`] = name;
      });
      const insert: Row & { draft_id: string } = { ...row, draft_id: draft.id, sort_order: sortOrder };
      const duplicate = findDuplicateVariantInsertRows([
        ...[...variants, ...inserts.map((i) => i.row)].map((v) => ({ ...(v as Row), draft_id: draft.id })),
        insert
      ]).includes(insert);
      if (duplicate) continue;
      sortOrder += 1;
      inserts.push({ row: insert, imageUrl: trimmed(imageUrl) || null });
      addedItems.push({ sku: candidate.sku, values: candidate.values });
      addedKinds.push(kind);
      nextDimensions = addToDimensions(nextDimensions, insert);
    }
  }
  const withSkus = assignVariantSkus(draft.id, [
    ...variants.map((v) => ({ sku: v.sku, sort_order: v.sort_order ?? 0, source_sku_id: null as string | null })),
    ...inserts.map((i) => ({
      sku: null as string | null,
      sort_order: i.row.sort_order as number,
      source_sku_id: (i.row.source_sku_id as string | null) ?? null
    }))
  ]).slice(variants.length);
  inserts.forEach((insert, i) => {
    insert.row.sku = withSkus[i].sku;
  });
  const added: GptRecapture["added"] = inserts.map((insert, i) => ({
    label: labelOf(valuesOf(insert.row)),
    kind: addedKinds[i],
    sku: insert.row.sku as string,
    source_sku_id: (insert.row.source_sku_id as string | null) ?? null
  }));

  // ── excluded list: keep what is still restorable, add this capture's, drop what is in the table ──
  const inTable: Item[] = [
    ...variants.map((v) => ({ sku: matched.get(v.id)?.sku || trimmed(v.source_sku_id), values: valuesOf(v) })),
    ...addedItems
  ];
  const excluded = new Map<string, ExcludedVariantEntry>();
  for (const { entry, item } of oldExcludedItems) {
    if (!inTable.some((t) => sameItem(t, item))) excluded.set(entryKey(entry), entry);
  }
  const unmatchedSoldOut: ExcludedVariantEntry[] = mapped.variantRows
    .filter((row) => stockStatus(row) === "sold_out")
    .map((row) => ({ label: valuesOf(row).filter(Boolean).join("／"), reason: "source_sold_out", row }));
  for (const entry of [...mapped.excludedVariants, ...unmatchedSoldOut]) {
    const item = entryItem(entry);
    if (inTable.some((t) => sameItem(t, item))) continue;
    const known = oldExcludedItems.find((e) => sameItem(e.item, item));
    // A 款式 the owner deleted must not slip back in through the restock list.
    if (!known && entry.reason === "source_sold_out" && inOldFlats(item) && !fieldsFilled.includes("款式")) continue;
    if (known) excluded.delete(entryKey(known.entry));
    excluded.set(entryKey(entry), entry);
  }
  const oldKeys = new Set(oldExcluded.map(entryKey));
  const excludedChanged = excluded.size !== oldKeys.size || [...excluded.keys()].some((k) => !oldKeys.has(k));

  // ── title and images ──
  const title = trimmed(mapped.draftRow.taobao_title);
  const titleChanged = !!title && title !== (draft.taobao_title ?? "");
  const known = [...urlList(payload.main_image_urls), ...urlList(payload.detail_image_urls)];
  const knownKeys = new Set(known.map(imageKey));
  let newMain: string[] = [];
  let newDetail: string[] = [];
  if (known.length > 0) {
    newMain = unknownUrls(mapped.mainImageUrls, knownKeys);
    const kept = input.detailHistory
      ? pickSharedDetailImages({
          detailImageUrls: mapped.detailImageUrls,
          sourceUrl: trimmed(body.source_url),
          history: input.detailHistory
        }).kept
      : mapped.detailImageUrls;
    newDetail = unknownUrls(kept, new Set([...knownKeys, ...newMain.map(imageKey)]));
  }

  const delta: GptRecapture = {
    at: now,
    previous_exported_at: draft.gpt_exported_at ?? "",
    fields_filled: fieldsFilled,
    added,
    sold_out: soldOut,
    back_in_stock: backInStock,
    removed,
    price_changes: priceChanges,
    costs_filled: refresh.prices,
    stock_updated: refresh.stock,
    title_changed: titleChanged,
    reviews: refresh.reviews,
    axis_changed: axisChanged,
    new_main_image_ids: [],
    new_detail_image_ids: []
  };
  const changed =
    gptRecaptureItems(delta).length > 0 || newMain.length + newDetail.length > 0;
  const quiet = !changed && (excludedChanged || patches.size > 0);

  // ── one draft patch ──
  const refreshedRaw = refresh.draftPatch?.raw_capture;
  const nextServer: Row = {
    ...(isPlainObject(refreshedRaw?.server) ? refreshedRaw.server : server),
    excluded_variants: [...excluded.values()]
  };
  const refreshedPayload = isPlainObject(refreshedRaw?.payload) ? refreshedRaw.payload : payload;
  const nextPayload: Row = { ...refreshedPayload };
  const capturedPayload = isPlainObject(mapped.rawCapture.payload) ? mapped.rawCapture.payload : {};
  if (flats.length > 0) {
    nextPayload.variants_flat = (capturedPayload.variants_flat as CaptureVariantFlat[]).map((flat) => {
      const old = oldBySku.get(trimmed(flat?.sku));
      if (sourcePrice(flat) != null || sourcePrice(old) == null) return flat;
      return {
        ...flat,
        cny_price: old!.cny_price,
        price_source: old!.price_source,
        promo_price_cny: flat.promo_price_cny ?? old!.promo_price_cny
      };
    });
  }
  if (title) nextPayload.title = capturedPayload.title;

  let warnings = refresh.draftPatch?.warnings;
  const needsCost = inserts.some((i) => i.row.cost_is_inherited === true || i.row.cny_price == null);
  if (needsCost) {
    delete nextServer.variant_price_confirmed_at;
    delete nextServer.variant_price_confirmed_by;
    nextServer.price_requires_confirmation = true;
    if (nextServer.price_confidence !== "conflict") nextServer.price_confidence = "needs_confirmation";
    // The refresh only looked at the old rows; keep the warnings it was about to clear.
    if (server.warnings !== undefined) nextServer.warnings = server.warnings;
    warnings = undefined;
  }

  if (changed) {
    const previous = readGptRecapture(server);
    if (draft.gpt_exported_at) nextServer.gpt_recapture = delta;
    else if (previous) nextServer.gpt_recapture = mergeGptRecapture(previous, delta);
  }

  const draftPatch: Row = {
    raw_capture: { ...raw, payload: nextPayload, server: nextServer },
    updated_at: now,
    ...(warnings ? { warnings } : {}),
    ...(changed ? { gpt_exported_at: null, gpt_handoff_at: now } : {}),
    ...(inserts.length ? { variant_dimensions: nextDimensions } : {}),
    ...(titleChanged ? { taobao_title: title } : {}),
    ...(titleChanged && (draft.original_title ?? "") === (draft.taobao_title ?? "") ? { original_title: title } : {})
  };

  return {
    changed,
    quiet,
    delta,
    inserts,
    variantUpdates: [...patches].map(([id, patch]) => ({ id, patch })),
    draftPatch,
    newMain,
    newDetail,
    refreshed: { prices: refresh.prices, stock: refresh.stock, price_skipped_reason: refresh.priceSkippedReason }
  };
}

/** A draft that was handed to GPT and is not on Shopify. Throws when it cannot be read. */
export async function isGptRecaptureDraft(db: any, draftId: string): Promise<boolean> {
  const { data, error } = await db
    .from("product_drafts")
    .select("id, gpt_handoff_at, shopify_product_id, status")
    .eq("id", draftId)
    .maybeSingle();
  if (error) {
    if (/column .* does not exist|schema cache/i.test(error.message ?? "")) return false;
    throw new Error(error.message);
  }
  return Boolean(data?.gpt_handoff_at) && !data.shopify_product_id && data.status !== "archived";
}

async function insertVariants(db: any, rows: Row[]): Promise<Array<{ id: string; sort_order: number }>> {
  const insert = (values: Row[]) => db.from("product_variants").insert(values).select("id, sort_order");
  let result = await insert(rows);
  if (result.error && isMissingVariantOverrideColumn(result.error.message)) {
    result = await insert(omitVariantOverrideColumns(rows, result.error.message));
  }
  if (result.error && isMissingVariantOverrideColumn(result.error.message)) {
    result = await insert(omitVariantOverrideColumns(rows));
  }
  if (result.error) throw new Error(result.error.message);
  return result.data ?? [];
}

export type GptRecaptureResult = {
  changed: boolean;
  message: string;
  refreshed: CaptureImportRefreshed["refreshed"];
  images: GptRecaptureImageJob | null;
};

/**
 * Writes the plan: insert new variants → update existing ones → update the draft. On any failure the
 * rows inserted here are removed, earlier updates are put back, and null is returned.
 */
export async function applyGptRecapture(input: {
  serviceSupabase: any;
  draftId: string;
  userId: string;
  body: CaptureImportBody;
  fieldsFilled?: string[];
  now?: string;
}): Promise<GptRecaptureResult | null> {
  const db = input.serviceSupabase;
  const insertedIds: string[] = [];
  const undo: Array<{ id: string; patch: Row }> = [];
  try {
    const { data: draft, error: draftError } = await db
      .from("product_drafts")
      .select("id, shopify_product_id, cny_price, warnings, raw_capture, taobao_title, original_title, variant_dimensions, gpt_exported_at")
      .eq("id", input.draftId)
      .maybeSingle();
    if (draftError || !draft) return null;
    const { data: variants, error: variantsError } = await db
      .from("product_variants")
      .select(
        "id, sku, sort_order, source_sku_id, option1_name, option1_value, option2_name, option2_value, option3_name, option3_value, cny_price, twd_price, compare_at_price, cost_is_inherited, sell_price_locked, compare_at_locked, price_locked, source_options"
      )
      .eq("draft_id", input.draftId);
    if (variantsError || !Array.isArray(variants)) return null;

    const now = input.now ?? new Date().toISOString();
    const mapped = mapCaptureToDraftFields(input.body, { userId: input.userId, receivedAt: now });
    const plan = planGptRecapture({
      draft: draft as GptRecaptureDraft,
      variants: variants as GptRecaptureVariant[],
      mapped,
      body: input.body,
      now,
      fieldsFilled: input.fieldsFilled,
      detailHistory: mapped.detailImageUrls.length ? await loadDetailImageHistory(db) : null
    });
    const unchanged = {
      changed: false,
      message: "之前已抓過，這次沒有變動",
      refreshed: plan.refreshed,
      images: null
    };
    if (!plan.changed && !plan.quiet) return unchanged;

    let inserted: Array<{ id: string; sort_order: number }> = [];
    if (plan.inserts.length) {
      inserted = await insertVariants(db, plan.inserts.map((i) => i.row));
      insertedIds.push(...inserted.map((row) => row.id));
    }
    for (const update of plan.variantUpdates) {
      const { error } = await db.from("product_variants").update(update.patch).eq("id", update.id);
      if (error) throw new Error(error.message);
      const before = (variants as Row[]).find((v) => v.id === update.id) as Row;
      undo.push({ id: update.id, patch: Object.fromEntries(Object.keys(update.patch).map((k) => [k, before[k] ?? null])) });
    }
    const { error: patchError } = await db.from("product_drafts").update(plan.draftPatch).eq("id", input.draftId);
    if (patchError) throw new Error(patchError.message);
    if (!plan.changed) return unchanged;

    const variantImages = plan.inserts.flatMap((insert) => {
      const id = inserted.find((row) => row.sort_order === insert.row.sort_order)?.id;
      return id && insert.imageUrl ? [{ id, url: insert.imageUrl }] : [];
    });
    const newImages = plan.newMain.length + plan.newDetail.length;
    const items = gptRecaptureItems(plan.delta, {
      maxNames: 3,
      imageLines: newImages ? [`新圖 ${newImages} 張`] : []
    });
    return {
      changed: true,
      message: `已放回「待匯出」：${items.join("、")}`,
      refreshed: plan.refreshed,
      images:
        newImages || variantImages.length
          ? { sourceUrl: trimmed(input.body.source_url), main: plan.newMain, detail: plan.newDetail, variants: variantImages }
          : null
    };
  } catch {
    try {
      if (insertedIds.length) await db.from("product_variants").delete().in("id", insertedIds);
      for (const update of undo) await db.from("product_variants").update(update.patch).eq("id", update.id);
    } catch {
      // The caller reports the failure either way.
    }
    return null;
  }
}

/** Background half: fetch the new images, append them after the old ones and bind new variants. */
export async function completeGptRecaptureImages(input: {
  serviceSupabase: any;
  userId: string;
  draftId: string;
  job: GptRecaptureImageJob;
}): Promise<void> {
  const db = input.serviceSupabase;
  const { job } = input;
  const warnings: string[] = [];
  let urlToImageId: Record<string, string> = {};
  let results: Array<{ image_type: string; ok: boolean; image_id?: string }> = [];
  try {
    const { data: existing, error } = await db
      .from("product_images")
      .select("image_type, sort_order")
      .eq("draft_id", input.draftId);
    if (error) throw new Error(error.message);
    const next = (type: string) =>
      (existing ?? []).reduce(
        (max: number, image: { image_type: string; sort_order: number | null }) =>
          image.image_type === type ? Math.max(max, (image.sort_order ?? 0) + 1) : max,
        0
      );
    const fetched = await fetchAndStoreCaptureImages({
      serviceSupabase: db,
      userId: input.userId,
      draftId: input.draftId,
      sourceUrl: job.sourceUrl,
      mainImageUrls: job.main,
      detailImageUrls: job.detail,
      variantImageUrls: [...new Set(job.variants.map((v) => v.url))],
      sortOrderStart: { main: next("main"), detail: next("detail"), variant: next("variant") }
    });
    urlToImageId = fetched.urlToImageId;
    results = fetched.results;
    warnings.push(...fetched.warnings);
    for (const variant of job.variants) {
      const imageId = urlToImageId[variant.url];
      if (!imageId) continue;
      const { error: bindError } = await db
        .from("product_variants")
        .update({ image_id: imageId })
        .eq("id", variant.id)
        .is("image_id", null);
      if (bindError) warnings.push(`款式圖片補綁失敗：${bindError.message}`);
    }
  } catch (err) {
    warnings.push(`圖片背景抓取異常：${err instanceof Error ? err.message : String(err)}`);
  }

  // Re-read so edits made while the images were downloading are kept.
  const { data: draft, error: draftError } = await db
    .from("product_drafts")
    .select("raw_capture, warnings")
    .eq("id", input.draftId)
    .maybeSingle();
  if (draftError || !isPlainObject(draft?.raw_capture)) return;
  const raw = draft.raw_capture as Row;
  const payload = isPlainObject(raw.payload) ? raw.payload : {};
  const server = isPlainObject(raw.server) ? raw.server : {};
  const merged = (old: unknown, urls: string[]) => [...new Set([...urlList(old), ...urls.filter((u) => urlToImageId[u])])];
  const ids = (type: string) => results.filter((r) => r.ok && r.image_type === type).map((r) => r.image_id as string);
  const record = readGptRecapture(server);
  const appendWarnings = (old: unknown) => [...new Set([...urlList(old), ...warnings])];

  await db
    .from("product_drafts")
    .update({
      warnings: appendWarnings(draft.warnings),
      raw_capture: {
        ...raw,
        payload: {
          ...payload,
          main_image_urls: merged(payload.main_image_urls, job.main),
          detail_image_urls: merged(payload.detail_image_urls, job.detail)
        },
        server: {
          ...server,
          warnings: appendWarnings(server.warnings),
          ...(record
            ? {
                gpt_recapture: {
                  ...record,
                  new_main_image_ids: [...record.new_main_image_ids, ...ids("main")],
                  new_detail_image_ids: [...record.new_detail_image_ids, ...ids("detail")]
                }
              }
            : {})
        }
      }
    })
    .eq("id", input.draftId);
}
