"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/Button";
import { costInput, getCostChanges, parseCny } from "@/lib/csv/gptCostFill";
import type { GptRawListItem } from "@/lib/csv/gptRawExport";

type Props = {
  product: GptRawListItem;
  inputs: Record<string, string>;
  busy: boolean;
  saving: boolean;
  onChange: (id: string, value: string) => void;
  onFill: (value: number) => void;
  onSave: () => void;
};

export function GptCostPanel({ product, inputs, busy, saving, onChange, onFill, onSave }: Props) {
  const [fillValue, setFillValue] = useState("");
  const variants = useMemo(() => [...(product.product_variants ?? [])]
    .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id)), [product.product_variants]);
  const state = getCostChanges(variants, inputs);
  const missing = variants.filter((v) => !costInput(v, inputs).trim()).length;
  const fill = parseCny(fillValue);
  const displayPrice = typeof product.cny_price === "number" && product.cny_price > 0.01
    ? `頁面顯示價 ¥${product.cny_price}，可能只是最低款` : null;

  return <section id={`gpt-cost-${product.id}`} className="gpt-cost-panel" aria-label="手填成本價">
    <div className="gpt-cost-head">
      {displayPrice ? <span>{displayPrice}</span> : null}
      {missing > 0 ? <>
        <input type="text" inputMode="decimal" placeholder="每款同價" aria-label="每款同價（人民幣）"
          value={fillValue} disabled={busy || saving} onChange={(event) => setFillValue(event.target.value)} />
        <Button type="button" size="sm" disabled={busy || saving || fill === null} onClick={() => fill !== null && onFill(fill)}>填入空格</Button>
      </> : null}
    </div>
    <div className="gpt-cost-grid">
      {variants.map((variant, index) => {
        const value = costInput(variant, inputs);
        const parsed = parseCny(value);
        const isInvalid = Boolean(value.trim()) && parsed === null;
        const isMissing = !value.trim();
        const optionValues = [variant.option1_value, variant.option2_value, variant.option3_value].filter((item) => item?.trim());
        const name = optionValues.join(" / ") || `款式 ${index + 1}`;
        return <label className={`gpt-cost-cell${isMissing ? " is-missing" : ""}${isInvalid ? " is-invalid" : ""}`} key={variant.id}>
          <span>{name}</span><span aria-hidden="true">¥</span>
          <input type="text" inputMode="decimal" aria-label={`${name} 成本（人民幣）`}
            aria-invalid={isInvalid || undefined} value={value} disabled={busy || saving}
            onChange={(event) => onChange(variant.id, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || (event.nativeEvent as KeyboardEvent).isComposing) return;
              event.preventDefault();
              const inputs = Array.from(event.currentTarget.closest(".gpt-cost-grid")?.querySelectorAll<HTMLInputElement>("input") ?? []);
              const at = inputs.indexOf(event.currentTarget);
              if (at >= 0 && at < inputs.length - 1) inputs[at + 1].focus(); else onSave();
            }} />
        </label>;
      })}
    </div>
    <div className="gpt-cost-foot">
      <Button type="button" size="sm" variant="primary" disabled={busy || saving || !state.changes.length || state.invalid} onClick={onSave}>
        {saving ? "儲存中…" : "儲存成本"}
      </Button>
      <span>{state.changes.length ? `${state.changes.length} 款未儲存` : missing ? `還有 ${missing} 款空白` : "成本都填好了"}</span>
    </div>
  </section>;
}
