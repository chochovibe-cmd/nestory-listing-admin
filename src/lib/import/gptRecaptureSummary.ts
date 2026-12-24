/**
 * GPT-RECAPTURE: record shape and summary text shared by the capture response, the「交給 GPT」list
 * and the CSV export. Client-safe: no imports.
 */
export type GptRecapture = {
  at: string;
  previous_exported_at: string;
  /** 規格／品牌／規格軸／款式 */
  fields_filled: string[];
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

export function readGptRecapture(server: unknown): GptRecapture | null {
  if (!server || typeof server !== "object" || Array.isArray(server)) return null;
  const value = (server as Record<string, unknown>).gpt_recapture;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Partial<GptRecapture>;
  const list = <T,>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
  return {
    at: record.at ?? "",
    previous_exported_at: record.previous_exported_at ?? "",
    fields_filled: list(record.fields_filled),
    added: list(record.added),
    sold_out: list(record.sold_out),
    back_in_stock: list(record.back_in_stock),
    removed: list(record.removed),
    price_changes: list(record.price_changes),
    costs_filled: Number(record.costs_filled) || 0,
    stock_updated: Number(record.stock_updated) || 0,
    title_changed: record.title_changed === true,
    reviews: record.reviews === true,
    axis_changed: record.axis_changed === true,
    new_main_image_ids: list(record.new_main_image_ids),
    new_detail_image_ids: list(record.new_detail_image_ids)
  };
}

export function gptRecaptureItems(
  record: GptRecapture,
  options: {
    /** Names listed per item before「等」; omit to list all. */
    maxNames?: number;
    /** Overrides the「新圖 N 張」line(s); the CSV uses real column numbers. */
    imageLines?: string[];
    priceLines?: string[];
  } = {}
): string[] {
  const { maxNames = Number.POSITIVE_INFINITY } = options;
  const names = (labels: string[]) =>
    `（${labels.slice(0, maxNames).join("、")}${labels.length > maxNames ? "等" : ""}）`;
  const restock = record.added.filter((a) => a.kind === "restock").map((a) => a.label);
  const added = record.added.filter((a) => a.kind === "new").map((a) => a.label);
  const images = record.new_main_image_ids.length + record.new_detail_image_ids.length;

  const items: string[] = [];
  if (restock.length) items.push(`補貨 ${restock.length} 款${names(restock)}`);
  if (added.length) items.push(`新增 ${added.length} 款${names(added)}`);
  items.push(...(options.imageLines ?? (images ? [`新圖 ${images} 張`] : [])));
  if (record.sold_out.length) items.push(`${record.sold_out.length} 款售完${names(record.sold_out)}`);
  if (record.back_in_stock.length) items.push(`${record.back_in_stock.length} 款恢復有貨${names(record.back_in_stock)}`);
  if (record.removed.length) items.push(`來源已下架 ${record.removed.length} 款${names(record.removed)}`);
  if (record.price_changes.length) {
    items.push(...(options.priceLines ?? [`${record.price_changes.length} 款來源價格變動`]));
  }
  if (record.costs_filled) items.push(`已補 ${record.costs_filled} 款成本`);
  if (record.title_changed) items.push("標題更新");
  if (record.fields_filled.length) items.push(`已補${record.fields_filled.join("、")}`);
  const hasVariantItem =
    record.added.length + record.sold_out.length + record.back_in_stock.length + record.removed.length > 0;
  if (record.stock_updated && !hasVariantItem) items.push(`${record.stock_updated} 款庫存更新`);
  if (record.reviews) items.push("評價摘要更新");
  if (record.axis_changed) items.push("規格分類改了，請看來源頁");
  return items;
}

/** Two recaptures without an export in between read as one update. */
export function mergeGptRecapture(prev: GptRecapture, next: GptRecapture): GptRecapture {
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  const without = (a: string[], b: string[]) => a.filter((label) => !b.includes(label));

  const added = [...prev.added];
  for (const entry of next.added) {
    if (!added.some((a) => a.sku === entry.sku)) added.push(entry);
  }

  const prices = new Map(prev.price_changes.map((c) => [c.label, { ...c }]));
  for (const change of next.price_changes) {
    const old = prices.get(change.label);
    prices.set(change.label, old ? { ...old, to: change.to } : { ...change });
  }

  const listedAgain = [...next.back_in_stock, ...next.sold_out, ...next.added.map((a) => a.label)];
  return {
    at: next.at,
    previous_exported_at: prev.previous_exported_at,
    fields_filled: union(prev.fields_filled, next.fields_filled),
    added,
    sold_out: union(without(prev.sold_out, next.back_in_stock), next.sold_out),
    back_in_stock: union(without(prev.back_in_stock, next.sold_out), next.back_in_stock),
    removed: union(without(prev.removed, listedAgain), next.removed),
    price_changes: [...prices.values()].filter((c) => Math.abs(c.from - c.to) >= 0.01),
    costs_filled: prev.costs_filled + next.costs_filled,
    // The same variant can change twice, so adding the two counts would overstate it.
    stock_updated: Math.max(prev.stock_updated, next.stock_updated),
    title_changed: prev.title_changed || next.title_changed,
    reviews: prev.reviews || next.reviews,
    axis_changed: prev.axis_changed || next.axis_changed,
    new_main_image_ids: union(prev.new_main_image_ids, next.new_main_image_ids),
    new_detail_image_ids: union(prev.new_detail_image_ids, next.new_detail_image_ids)
  };
}
