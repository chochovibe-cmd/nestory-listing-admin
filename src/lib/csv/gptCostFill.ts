export type CostVariant = { id: string; cny_price: number | null };
export type CostChange = { variantId: string; cny: number };

export function normalizeCny(value: string): string {
  return value.replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
    .replace(/[。．]/g, ".").trim().replace(/^[¥￥]\s*/, "");
}

export function isValidCny(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0.01 && value <= 999999 &&
    /^\d+(?:\.\d{1,2})?$/.test(String(value));
}

export function parseCny(value: string): number | null {
  const normalized = normalizeCny(value);
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(normalized)) return null;
  const number = Number(normalized);
  return isValidCny(number) ? number : null;
}

export function costInput(variant: CostVariant, inputs: Record<string, string>): string {
  return inputs[variant.id] ?? (variant.cny_price != null && variant.cny_price > 0.01 ? String(variant.cny_price) : "");
}

export function getCostChanges(variants: CostVariant[], inputs: Record<string, string>): { changes: CostChange[]; invalid: boolean } {
  const changes: CostChange[] = [];
  let invalid = false;
  for (const variant of variants) {
    const value = costInput(variant, inputs);
    if (!value.trim()) continue;
    const cny = parseCny(value);
    if (cny === null) invalid = true;
    else if (cny !== variant.cny_price) changes.push({ variantId: variant.id, cny });
  }
  return { changes, invalid };
}
