"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { showToast } from "@/components/Toast";
import { gptPriceWarningsFromCosts, type GptRawListItem } from "@/lib/csv/gptRawExport";
import { assessCaptureHealth } from "@/lib/import/captureHealth";
import { undoArchiveDrafts, UNDO_TOAST_MS } from "@/lib/drafts/quickUndo";
import { GptCostPanel } from "@/components/listing/GptCostPanel";
import { costInput, getCostChanges, type CostChange } from "@/lib/csv/gptCostFill";
import { isVariantPriceConfirmed } from "@/lib/shopify/publishReadiness";
import { gptRecaptureItems, readGptRecapture } from "@/lib/import/gptRecaptureSummary";
import { gptPrepareRetryDelay } from "@/lib/csv/gptExportRetry";

function timestamp(value?: string | null) {
  if (!value) return "";
  const d = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function GptRawList({ products, captureUnsentIds }: { products: GptRawListItem[]; captureUnsentIds: string[] }) {
  const router = useRouter();
  const [exported, setExported] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"export" | "archive" | "send" | "cost" | null>(null);
  const [cdnProgress, setCdnProgress] = useState<{ done: number; total: number } | null>(null);
  const pendingSelectRef = useRef<Set<string> | null>(null);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [costInputs, setCostInputs] = useState<Record<string, string>>({});
  const [costOverrides, setCostOverrides] = useState<Record<string, number>>({});
  const [confirmedOverrides, setConfirmedOverrides] = useState<Record<string, string>>({});
  const [openPanels, setOpenPanels] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  // Keep the download result visible immediately while the server refresh catches up.
  const current = useMemo(() => products.filter((p) => !hidden.has(p.id)).map((p) => ({
    ...p,
    gpt_exported_at: overrides[p.id] ?? p.gpt_exported_at,
    capture_server: confirmedOverrides[p.id] ? { ...(p.capture_server as Record<string, unknown>), variant_price_confirmed_at: confirmedOverrides[p.id] } : p.capture_server,
    product_variants: p.product_variants.map((variant) => costOverrides[variant.id] === undefined ? variant : {
      ...variant, cny_price: costOverrides[variant.id], cost_is_inherited: false
    })
  })), [products, hidden, overrides, costOverrides, confirmedOverrides]);
  const rows = current.filter((p) => Boolean(p.gpt_exported_at) === exported);
  const ids = rows.filter((p) => selected.has(p.id)).map((p) => p.id);
  const N = captureUnsentIds.length;
  useEffect(() => {
    const pending = pendingSelectRef.current;
    if (pending && !exported) {
      const ready = products.filter((p) => pending.has(p.id) && !p.gpt_exported_at).map((p) => p.id);
      if (ready.length) {
        pendingSelectRef.current = null;
        setSelected(new Set(ready));
        return;
      }
    }
    setSelected(new Set());
  }, [exported, products]);
  useEffect(() => { setOverrides({}); setHidden(new Set()); setCostOverrides({}); setConfirmedOverrides({}); }, [products]);

  async function saveCosts(product: GptRawListItem, changes: CostChange[]) {
    setSavingId(product.id);
    try {
      const response = await fetch("/api/drafts/gpt-costs", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draftId: product.id, costs: changes })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "請稍後再試");
      setCostOverrides((prev) => ({ ...prev, ...Object.fromEntries(changes.map((change) => [change.variantId, change.cny])) }));
      if (payload.confirmed) setConfirmedOverrides((prev) => ({ ...prev, [product.id]: new Date().toISOString() }));
      setCostInputs((prev) => {
        const next = { ...prev };
        for (const variant of product.product_variants) delete next[variant.id];
        return next;
      });
      setOpenPanels((prev) => ({ ...prev, [product.id]: true }));
      showToast(`已儲存 ${payload.saved} 款成本${product.gpt_exported_at ? "，要重新匯出 CSV 才會更新" : ""}`, "success");
      return true;
    } catch (error) {
      showToast(`儲存失敗：${error instanceof Error ? error.message : "請稍後再試"}`, "error");
      return false;
    } finally { setSavingId(null); }
  }

  async function saveProductCosts(product: GptRawListItem) {
    const { changes, invalid } = getCostChanges(product.product_variants, costInputs);
    if (busy || invalid || !changes.length) return;
    setBusy("cost");
    try { await saveCosts(product, changes); }
    finally { setBusy(null); }
  }

  async function sendAllCaptures() {
    if (!N || busy) return;
    setBusy("send");
    try {
      const response = await fetch("/api/drafts/gpt-handoff/batch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draftIds: captureUnsentIds })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        showToast(`送出失敗：${typeof payload.error === "string" ? payload.error : "請稍後再試"}`, "error");
        router.refresh();
        return;
      }
      const { sentIds, skipped }: { sentIds: string[]; skipped: number } = payload;
      pendingSelectRef.current = new Set(sentIds);
      showToast(`已送出 ${sentIds.length} 件，已幫你勾好，按「匯出原始 CSV」就能下載${skipped > 0 ? `（${skipped} 件已送過或有變動，略過）` : ""}`, "success");
      window.dispatchEvent(new CustomEvent("nestory:gpt-handoff-changed"));
    } catch (error) {
      showToast(`送出失敗：${error instanceof TypeError ? "連線失敗，請稍後再試" : "請稍後再試"}`, "error");
      router.refresh();
    } finally { setBusy(null); }
  }

  async function exportCsv() {
    if (!ids.length || busy) return;
    const pending = rows.filter((p) => selected.has(p.id)).map((product) => ({ product, ...getCostChanges(product.product_variants, costInputs) }));
    if (pending.some((item) => item.invalid)) {
      showToast("有成本數字不正確，請先修正", "error");
      return;
    }
    setBusy("export");
    setCdnProgress(null);
    try {
      if (ids.length > 100) throw new Error("一次最多匯出 100 件");
      for (const item of pending) {
        if (item.changes.length && !await saveCosts(item.product, item.changes)) return;
      }
      const requestExport = async (body: Record<string, unknown>) => {
        for (let retries = 0; ; retries++) {
          let res: Response;
          try {
            res = await fetch("/api/exports/gpt-raw", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body)
            });
          } catch (error) {
            const delay = body.action === "prepare" ? gptPrepareRetryDelay(error, retries) : null;
            if (delay === null) throw error;
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
            continue;
          }
          if (res.ok) return res;
          const delay = body.action === "prepare" ? gptPrepareRetryDelay(res.status, retries) : null;
          if (delay !== null) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
            continue;
          }
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload.error || "無法產生檔案，請稍後再試");
        }
      };
      const plan = await (await requestExport({ action: "plan", draftIds: ids })).json() as {
        images: Array<{ draftId: string; imageId: string }>; batchSize: number;
      };
      if (!Array.isArray(plan.images) || !Number.isInteger(plan.batchSize) || plan.batchSize < 1 || plan.batchSize > 4) {
        throw new Error("圖片準備清單無效，請重新匯出");
      }
      const proofs: Record<string, unknown> = Object.create(null);
      setCdnProgress({ done: 0, total: plan.images.length });
      for (let start = 0; start < plan.images.length; start += plan.batchSize) {
        const batch = plan.images.slice(start, start + plan.batchSize);
        const prepared = await (await requestExport({
          action: "prepare",
          draftIds: [...new Set(batch.map((item) => item.draftId))],
          imageIds: batch.map((item) => item.imageId)
        })).json();
        if (!prepared.proofs || batch.some((item) => !Object.hasOwn(prepared.proofs, item.imageId))) {
          throw new Error("圖片準備未完成，請重新匯出");
        }
        Object.assign(proofs, prepared.proofs);
        setCdnProgress({ done: start + batch.length, total: plan.images.length });
      }
      const response = await requestExport({ action: "export", draftIds: ids, proofs });
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const a = document.createElement("a");
      a.href = url;
      a.download = `交給GPT-原始資料-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${ids.length}件.csv`;
      document.body.appendChild(a); a.click(); a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      const now = d.toISOString();
      setOverrides((prev) => ({ ...prev, ...Object.fromEntries(ids.map((id) => [id, now])) }));
      setSelected(new Set());
      showToast(`已匯出 ${ids.length} 件，檔案已下載`, "success");
      router.refresh();
    } catch (error) {
      showToast(`匯出失敗：${error instanceof TypeError ? "連線失敗，請稍後再試" : error instanceof Error ? error.message : "請稍後再試"}`, "error");
    } finally { setBusy(null); setCdnProgress(null); }
  }

  async function archive() {
    if (!ids.length || busy) return;
    setBusy("archive");
    try {
      const response = await fetch("/api/drafts/batch/archive", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draftIds: ids, action: "archive" })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "批次封存失敗");
      const archivedIds: string[] = payload.archivedIds ?? [];
      setHidden((prev) => new Set([...prev, ...archivedIds]));
      setSelected(new Set());
      showToast(payload.message || `已封存 ${archivedIds.length} 筆`, "success", UNDO_TOAST_MS.archive, {
        actionLabel: archivedIds.length ? "復原" : undefined,
        onAction: archivedIds.length ? async () => {
          const result = await undoArchiveDrafts(archivedIds);
          showToast(result.message, result.ok ? "success" : "error");
          if (result.ok) setHidden((prev) => new Set([...prev].filter((id) => !archivedIds.includes(id))));
          router.refresh();
        } : undefined
      });
      router.refresh();
    } catch (error) {
      showToast(error instanceof TypeError ? "批次封存連線失敗" : error instanceof Error ? error.message : "批次封存失敗", "error");
    } finally { setBusy(null); }
  }

  return <>
    <div className="pill-group" role="group" aria-label="匯出狀態">
      <button type="button" className={`pill-btn${!exported ? " active" : ""}`} onClick={() => setExported(false)}>待匯出 {current.filter((p) => !p.gpt_exported_at).length}</button>
      <button type="button" className={`pill-btn${exported ? " active" : ""}`} onClick={() => setExported(true)}>已匯出 {current.filter((p) => p.gpt_exported_at).length}</button>
    </div>
    {!exported && captureUnsentIds.length > 0 ? (
      <div className="notice gpt-capture-bar" role="status">
        <span>還有 {N} 件擷取草稿還沒送</span>
        <Button type="button" size="sm" variant="primary" disabled={Boolean(busy)} onClick={() => void sendAllCaptures()}>
          {busy === "send" ? "送出中…" : `全部送給 GPT（${N}）`}
        </Button>
      </div>
    ) : null}
    <div className="rc-batch-strip">
      <label className="rc-header-select-all">
        <input type="checkbox" aria-label="全選目前列表" disabled={Boolean(busy) || !rows.length}
          checked={rows.length > 0 && ids.length === rows.length}
          ref={(el) => { if (el) el.indeterminate = ids.length > 0 && ids.length < rows.length; }}
          onChange={() => setSelected(ids.length === rows.length ? new Set() : new Set(rows.map((p) => p.id)))} />
        <span>{ids.length ? `已選 ${ids.length} 筆` : "勾選商品以匯出"}</span>
      </label>
      <div className="rc-batch-actions batch-actions">
        <Button type="button" size="sm" variant="primary" disabled={Boolean(busy) || !ids.length} onClick={() => void exportCsv()}>{busy === "export" ? (cdnProgress?.total ? `圖片 ${cdnProgress.done}/${cdnProgress.total}…` : "匯出中…") : `⬇ ${exported ? "重新匯出" : "匯出原始 CSV"}（${ids.length}）`}</Button>
        <Button type="button" size="sm" disabled={Boolean(busy) || !ids.length} onClick={() => void archive()}>封存</Button>
      </div>
    </div>
    {!rows.length ? <div className="empty-state"><p className="empty-state-desc">{exported ? "還沒有匯出過。" : "沒有待匯出的商品。左邊選「交給 GPT」再送出，就會出現在這裡。"}</p></div> : rows.map((p) => {
      const image = [...(p.product_images ?? [])].filter((i) => i.image_type === "main").sort((a, b) => a.sort_order - b.sort_order)[0];
      const imageUrl = image?.processed_file_url || image?.original_file_url;
      const variants = p.product_variants ?? [];
      const missing = variants.filter((v) => v.cny_price == null || v.cny_price <= 0.01).length;
      const panelOpen = variants.length > 0 && (openPanels[p.id] ?? (!exported && missing > 0));
      const costs = (variants.length ? variants.map((v) => v.cny_price) : [p.cny_price]).filter((v): v is number => typeof v === "number" && v > 0.01);
      const min = Math.min(...costs), max = Math.max(...costs);
      const title = p.original_title || p.taobao_title || "";
      const warnings = gptPriceWarningsFromCosts(
        p.server_price_confidence ?? p.client_price_confidence,
        p.cny_price,
        variants.map((v) => v.cny_price),
        isVariantPriceConfirmed({ server: p.capture_server })
      );
      const captureHealth = assessCaptureHealth({
        rawCapture: { client_meta: p.capture_client_meta, server: p.capture_server },
        productCny: p.cny_price,
        variants: variants.map((variant) => ({
          cny_price: variant.cny_price,
          cost_is_inherited: variant.cost_is_inherited
        })),
        detailImageCount: (p.product_images ?? []).filter((item) => item.image_type === "detail").length,
        shopifyProductId: null
      });
      const recapture = exported ? null : readGptRecapture(p.capture_server);
      return <Fragment key={p.id}><div className={`lib-row${panelOpen ? " has-cost-panel" : ""}`}>
        <input className="rc-checkbox" type="checkbox" aria-label={`選取 ${title}`} checked={selected.has(p.id)} disabled={Boolean(busy)} onChange={() => setSelected((prev) => { const next = new Set(prev); if (next.has(p.id)) next.delete(p.id); else next.add(p.id); return next; })} />
        {imageUrl ? <img className="lib-thumb" style={{ width: 48, height: 48 }} src={imageUrl} alt="" /> : <span className="lib-thumb lib-thumb--empty" style={{ width: 48, height: 48 }}>—</span>}
        <div className="lib-body">
          <div className="lib-title" style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{p.source_url ? <a href={p.source_url} target="_blank" rel="noopener noreferrer">{title}</a> : title}</div>
          <div className="lib-meta"><span className="lib-meta-text">{p.source_platform} · {variants.length} 款 · {costs.length ? `成本 ¥${min}${min === max ? "" : `–¥${max}`}` : "成本未抓到"} · 送出 {timestamp(p.gpt_handoff_at)}{p.gpt_exported_at ? ` · 已匯出 ${timestamp(p.gpt_exported_at)}` : ""}</span>
            {recapture ? <span className="schip schip--ok" data-testid="gpt-recapture-chip">有更新</span> : null}
            {warnings ? <span className="schip schip--warn" style={{ maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" }}>{warnings}</span> : null}
            {captureHealth.incomplete ? <span className="schip schip--error" data-testid="capture-health-chip" style={{ maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" }}>
              ⚠ 抓取可能不完整，建議重抓：{captureHealth.issues.map((issue) => issue.label).join("、")}
            </span> : null}
          </div>
          {recapture ? <div className="lib-meta" data-testid="gpt-recapture-summary"><span className="lib-meta-text" style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{gptRecaptureItems(recapture).join(" · ")}</span></div> : null}
        </div>
        <div className="lib-actions">
          {variants.length > 0 && <button type="button" className="mini-btn" disabled={Boolean(busy)} aria-expanded={panelOpen} aria-controls={`gpt-cost-${p.id}`} onClick={() => setOpenPanels((prev) => ({ ...prev, [p.id]: !panelOpen }))}>{panelOpen ? "收合成本" : missing ? `填成本（${missing} 空）` : "改成本"}</button>}
          <a className="mini-btn" href={`/drafts/new?draft=${p.id}`}>回輸入區</a>
        </div>
      </div>
      {panelOpen && <GptCostPanel product={p} inputs={costInputs} busy={Boolean(busy)} saving={savingId === p.id}
        onChange={(id, value) => setCostInputs((prev) => ({ ...prev, [id]: value }))}
        onFill={(value) => setCostInputs((prev) => ({ ...prev, ...Object.fromEntries(variants.filter((variant) => !costInput(variant, prev).trim()).map((variant) => [variant.id, String(value)])) }))}
        onSave={() => void saveProductCosts(p)} />}
      </Fragment>;
    })}
  </>;
}
