'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  Truck,
  Printer,
  ClipboardList,
  Calculator,
  PackageCheck,
  CheckCircle2,
  XCircle,
  RotateCcw,
  Webhook,
  Copy,
} from 'lucide-react';
import { formatVND, formatVNDateTime } from '@oms/shared';
import { useShipping } from '@/hooks';
import { useOmsContext } from '@/components/OmsShell';

function printA6ThermalLabels(shipmentsToPrint: any[], orgName: string) {
  if (!shipmentsToPrint.length) return;
  const win = window.open('', '_blank', 'width=480,height=680');
  if (!win) return;

  const cardsHtml = shipmentsToPrint
    .map((s) => {
      const o = s.order;
      const addr = [o?.shippingAddress, o?.wardName, o?.districtName, o?.provinceName]
        .filter(Boolean)
        .join(', ');
      const itemsList = (o?.items || [])
        .map((it: any) => `<li>${it.sku} × ${it.quantity} — ${it.productName}</li>`)
        .join('');

      return `
        <div class="label">
          <div class="row header">
            <div class="carrier">${s.carrier}</div>
            <div class="code">${s.trackingNumber}</div>
          </div>
          <div class="barcode">|||| |||| || ||| |||| ||| ||||</div>
          <div class="meta">Order: <strong>${o?.orderCode || ''}</strong> · ${s.weightGrams}g</div>
          <div class="section">
            <div class="sec-title">NGƯỜI GỬI (SENDER)</div>
            <div><strong>${orgName}</strong></div>
          </div>
          <div class="section">
            <div class="sec-title">NGƯỜI NHẬN (RECIPIENT)</div>
            <div><strong>${o?.recipientName || ''}</strong> — ${o?.recipientPhone || ''}</div>
            <div>${addr}</div>
          </div>
          <div class="section">
            <div class="sec-title">SẢN PHẨM (ITEMS)</div>
            <ul>${itemsList}</ul>
          </div>
          <div class="cod-box">
            <span>TIỀN THU HỘ (COD):</span>
            <strong>${formatVND(s.codAmount)}</strong>
          </div>
        </div>
      `;
    })
    .join('');

  win.document.write(`
    <!doctype html>
    <html>
      <head>
        <title>In Vận Đơn A6 — VietOMS</title>
        <style>
          @page { size: 100mm 150mm; margin: 4mm; }
          body { font-family: Arial, sans-serif; margin: 0; padding: 8px; background: #fff; color: #000; }
          .label { width: 96mm; border: 2px solid #000; padding: 8px; margin-bottom: 12px; page-break-after: always; box-sizing: border-box; }
          .row { display: flex; justify-content: space-between; align-items: center; }
          .header { border-bottom: 2px solid #000; padding-bottom: 6px; }
          .carrier { font-size: 20px; font-weight: 900; }
          .code { font-family: monospace; font-size: 13px; font-weight: bold; }
          .barcode { text-align: center; font-family: monospace; font-size: 22px; letter-spacing: 2px; padding: 6px 0; border-bottom: 1px dashed #000; }
          .meta { font-size: 11px; padding: 4px 0; border-bottom: 1px solid #000; }
          .section { padding: 6px 0; border-bottom: 1px dashed #666; font-size: 12px; }
          .sec-title { font-size: 10px; font-weight: bold; color: #444; margin-bottom: 2px; }
          ul { margin: 2px 0 0 16px; padding: 0; font-size: 11px; }
          .cod-box { display: flex; justify-content: space-between; align-items: center; padding-top: 8px; font-size: 14px; }
          .cod-box strong { font-size: 18px; }
        </style>
      </head>
      <body>${cardsHtml}<script>window.onload = () => window.print();</script></body>
    </html>
  `);
  win.document.close();
}

export function FulfillmentView() {
  const t = useTranslations('fulfillment');
  const tConfirm = useTranslations('confirm');
  const { oms, org, user, showToast: onToast, confirm } = useOmsContext();
  const canManageCarriers = user?.role === 'OWNER' || user?.role === 'MANAGER';
  const orders = oms.orders;
  const orgName = org?.name || 'VietOMS Store';
  const onDataChanged = oms.reload;

  const {
    carriers,
    shipments,
    pickingList,
    feeQuote,
    busy,
    estimateFee,
    createBulkWaybills,
    simulateTracking,
    makeWebhookUrl,
  } = useShipping(onDataChanged, onToast);

  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [selectedCarrier, setSelectedCarrier] = useState<'GHN' | 'GHTK' | 'VTP'>('GHN');
  const [webhookUrls, setWebhookUrls] = useState<Record<string, string>>({});

  const unshippedOrders = orders.filter(
    (o) => !o.trackingNumber && ['NEW', 'CONFIRMED', 'PACKING'].includes(o.status),
  );

  function toggleOrder(id: string) {
    setSelectedOrderIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function handleBulkCreate() {
    const ok = await createBulkWaybills(selectedCarrier, selectedOrderIds);
    if (ok) setSelectedOrderIds([]);
  }

  async function handleMakeWebhookUrl(connectionId: string, carrier: string, replace: boolean) {
    const ok = await confirm(
      replace
        ? {
            title: tConfirm('replaceWebhookTitle', { carrier }),
            description: tConfirm('replaceWebhookDesc', { carrier }),
            confirmLabel: t('replaceWebhookUrl'),
            variant: 'danger',
          }
        : {
            title: tConfirm('makeWebhookTitle', { carrier }),
            description: tConfirm('makeWebhookDesc', { carrier }),
            confirmLabel: t('makeWebhookUrl'),
            variant: 'primary',
          },
    );
    if (!ok) return;
    const url = await makeWebhookUrl(connectionId);
    if (!url) return;
    setWebhookUrls((prev) => ({ ...prev, [connectionId]: url }));
    onToast(t('webhookUrlMade', { carrier }));
  }

  async function copyWebhookUrl(connectionId: string, url: string) {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(url);
      onToast(t('webhookUrlCopied'));
    } catch {
      const input = document.getElementById(`webhook-url-${connectionId}`) as HTMLInputElement | null;
      input?.focus();
      input?.select();
      onToast(t('webhookCopyFailed'));
    }
  }

  return (
    <div className="space-y-6">
      {/* Connected 3PL Carriers */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {carriers.map((c) => (
          <div key={c.id} className="card-surface card-interactive p-5 flex flex-col">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-lg px-2 py-0.5 text-xs font-semibold ${
                      c.carrier === 'GHN'
                        ? 'bg-amber-50 text-amber-700 border border-amber-200'
                        : c.carrier === 'VTP'
                          ? 'bg-red-50 text-error border border-red-200'
                          : 'bg-emerald-50 text-success border border-emerald-200'
                    }`}
                  >
                    {c.carrier}
                  </span>
                  {c.isSandbox && (
                    <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-secondary">
                      STAGING
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
                    <span className="h-1.5 w-1.5 rounded-full bg-success" />
                    {c.status}
                  </span>
                </div>
                <div className="mt-2 font-medium text-[15px] text-foreground truncate">{c.accountName}</div>
                {c.shopId && <div className="text-xs font-mono text-muted mt-0.5">ID: {c.shopId}</div>}
              </div>
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary-light text-primary">
                <Truck className="h-5 w-5" strokeWidth={1.75} />
              </div>
            </div>
            {canManageCarriers && (
              <div className="mt-4 border-t border-border/70 pt-3.5 space-y-2">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                  <span className="font-medium text-foreground">{t('webhookUrlLabel')}</span>
                  <span className="text-secondary">
                    {c.webhookSecretSetAt
                      ? t('webhookSetAt', { time: formatVNDateTime(c.webhookSecretSetAt) })
                      : t('webhookNotSet')}
                  </span>
                </div>
                <button
                  disabled={busy === `${c.id}:webhook`}
                  onClick={() => handleMakeWebhookUrl(c.id, c.carrier, Boolean(c.webhookSecretSetAt))}
                  className="btn-secondary px-2.5 py-1.5 text-xs"
                >
                  <Webhook className="h-3.5 w-3.5 text-primary" />
                  {c.webhookSecretSetAt ? t('replaceWebhookUrl') : t('makeWebhookUrl')}
                </button>
                {webhookUrls[c.id] && (
                  <div className="space-y-1.5">
                    <label htmlFor={`webhook-url-${c.id}`} className="block text-xs font-medium text-foreground">
                      {t('webhookUrlLabel')}
                    </label>
                    <div className="flex gap-2">
                      <input
                        id={`webhook-url-${c.id}`}
                        readOnly
                        value={webhookUrls[c.id]}
                        className="input-field font-mono text-xs !py-1.5 min-w-0"
                      />
                      <button
                        onClick={() => copyWebhookUrl(c.id, webhookUrls[c.id])}
                        className="btn-secondary px-2.5 py-1.5 text-xs shrink-0"
                      >
                        <Copy className="h-3.5 w-3.5 text-primary" />
                        {t('copy')}
                      </button>
                    </div>
                    <p className="text-xs text-secondary">{t('webhookUrlOnce', { carrier: c.carrier })}</p>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Pending Waybill Creation */}
      <div className="card-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-[16px] font-semibold text-foreground">
              {t('pendingTitle')} ({unshippedOrders.length} {t('ordersCount')})
            </h2>
            <p className="text-xs text-secondary mt-0.5">{t('pendingSub')}</p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={selectedCarrier}
              onChange={(e) => setSelectedCarrier(e.target.value as 'GHN' | 'GHTK' | 'VTP')}
              className="input-field !w-auto !py-1.5 text-xs font-medium"
            >
              <option value="GHN">Giao Hàng Nhanh (GHN)</option>
              <option value="GHTK">Giao Hàng Tiết Kiệm (GHTK)</option>
              <option value="VTP">Viettel Post (VTP)</option>
            </select>
            <button
              disabled={busy === 'bulk-waybill' || selectedOrderIds.length === 0}
              onClick={handleBulkCreate}
              className="btn-primary px-3.5 py-1.5 text-xs"
            >
              <PackageCheck className="h-4 w-4" />
              {t('createWaybills', { count: selectedOrderIds.length })}
            </button>
          </div>
        </div>

        {feeQuote && (
          <div className="mx-5 mt-4 rounded-xl bg-primary-light/80 border border-primary-200 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-foreground">
              <span className="font-semibold">
                {t('feeQuoteFor')}{' '}
                <span className="font-mono text-primary-active">{feeQuote.orderCode}</span>
              </span>{' '}
              <span className="text-secondary">({feeQuote.weightGrams}g)</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {feeQuote.quotes.map((q: any) => (
                <span
                  key={q.carrier}
                  className="rounded-lg bg-surface px-2.5 py-1 border border-primary-200/80 shadow-2xs tabular-nums"
                >
                  <strong className="text-foreground">{q.carrier}</strong>:{' '}
                  <span className="font-semibold text-primary">{formatVND(q.feeVnd)}</span>{' '}
                  <span className="text-muted">({q.estimatedDays})</span>
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="overflow-x-auto mt-2">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
              <tr>
                <th className="px-5 py-3 w-10">
                  <input
                    type="checkbox"
                    className="rounded border-slate-300 accent-primary"
                    checked={unshippedOrders.length > 0 && selectedOrderIds.length === unshippedOrders.length}
                    onChange={(e) =>
                      setSelectedOrderIds(e.target.checked ? unshippedOrders.map((o) => o.id) : [])
                    }
                  />
                </th>
                <th className="px-5 py-3">{t('order')}</th>
                <th className="px-5 py-3">{t('recipientDest')}</th>
                <th className="px-5 py-3 text-right">{t('cod')}</th>
                <th className="px-5 py-3 text-right">{t('feeQuote')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {unshippedOrders.map((o) => (
                <tr key={o.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-3.5">
                    <input
                      type="checkbox"
                      className="rounded border-slate-300 accent-primary"
                      checked={selectedOrderIds.includes(o.id)}
                      onChange={() => toggleOrder(o.id)}
                    />
                  </td>
                  <td className="px-5 py-3.5">
                    <div className="font-mono text-[13px] font-semibold text-foreground">{o.orderCode}</div>
                    <div className="text-xs text-muted mt-0.5">{o.status}</div>
                  </td>
                  <td className="px-5 py-3.5">
                    <div className="font-medium text-foreground">
                      {o.recipientName} <span className="font-mono text-xs text-secondary">({o.recipientPhone})</span>
                    </div>
                    <div className="text-xs text-muted mt-0.5">
                      {[o.shippingAddress, o.districtName, o.provinceName].filter(Boolean).join(', ')}
                    </div>
                  </td>
                  <td className="px-5 py-3.5 text-right font-semibold tabular-nums text-foreground">
                    {formatVND(o.codAmount)}
                  </td>
                  <td className="px-5 py-3.5 text-right">
                    <button
                      disabled={busy === `fee:${o.id}`}
                      onClick={() => estimateFee(o.id)}
                      className="btn-secondary px-2.5 py-1 text-xs"
                    >
                      <Calculator className="h-3.5 w-3.5 text-primary" /> {t('estimate')}
                    </button>
                  </td>
                </tr>
              ))}
              {unshippedOrders.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-xs text-muted">
                    {t('allHaveWaybills')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Picking List */}
      <div className="card-surface overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <h2 className="text-[16px] font-semibold text-foreground flex items-center gap-2">
            <ClipboardList className="h-[18px] w-[18px] text-primary" />
            {t('pickingTitle')} ({pickingList.orderCount} {t('ordersCount')})
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
              <tr>
                <th className="px-5 py-3">SKU</th>
                <th className="px-5 py-3">Product / Variant</th>
                <th className="px-5 py-3">{t('order')}</th>
                <th className="px-5 py-3 text-right">{t('qtyToPick')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {pickingList.items.map((it) => (
                <tr key={it.sku} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-3.5">
                    <span className="rounded-md bg-primary-light px-2 py-0.5 font-mono text-xs font-semibold text-primary-active">
                      {it.sku}
                    </span>
                  </td>
                  <td className="px-5 py-3.5">
                    <div className="font-medium text-foreground">{it.productName}</div>
                    <div className="text-xs text-muted">{it.variantName}</div>
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-secondary">{it.orderCodes.join(', ')}</td>
                  <td className="px-5 py-3.5 text-right text-lg font-semibold tabular-nums text-foreground">
                    {it.totalQuantity}
                  </td>
                </tr>
              ))}
              {pickingList.items.length === 0 && (
                <tr>
                  <td colSpan={4} className="px-5 py-8 text-center text-xs text-muted">
                    {t('noPicking')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Active Shipments & Tracking Timeline */}
      <div className="card-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <h2 className="text-[16px] font-semibold text-foreground">
            {t('activeShipments')} ({shipments.length})
          </h2>
          {shipments.length > 0 && (
            <button
              onClick={() => printA6ThermalLabels(shipments, orgName)}
              className="btn-secondary px-3 py-1.5 text-xs"
            >
              <Printer className="h-3.5 w-3.5 text-primary" /> {t('printAll')} ({shipments.length})
            </button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
              <tr>
                <th className="px-5 py-3">{t('waybillCarrier')}</th>
                <th className="px-5 py-3">{t('orderRecipient')}</th>
                <th className="px-5 py-3">{t('statusEvent')}</th>
                <th className="px-5 py-3 text-right">{t('feeCod')}</th>
                <th className="px-5 py-3 text-right">{t('actionsSim')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {shipments.map((s) => (
                <tr key={s.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-4 align-top">
                    <div className="font-mono text-[13px] font-semibold text-foreground">{s.trackingNumber}</div>
                    <span
                      className={`mt-1.5 inline-block rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                        s.carrier === 'GHN'
                          ? 'bg-amber-50 text-amber-700 border border-amber-200'
                          : s.carrier === 'VTP'
                            ? 'bg-red-50 text-error border border-red-200'
                            : 'bg-emerald-50 text-success border border-emerald-200'
                      }`}
                    >
                      {s.carrier}
                    </span>
                  </td>
                  <td className="px-5 py-4 align-top">
                    <div className="font-mono text-xs font-semibold text-foreground">{s.order?.orderCode}</div>
                    <div className="text-xs text-secondary mt-0.5">
                      {s.order?.recipientName} · <span className="font-mono">{s.order?.recipientPhone}</span>
                    </div>
                  </td>
                  <td className="px-5 py-4 align-top">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-primary-light border border-primary-200 px-2.5 py-0.5 text-xs font-medium text-primary-active">
                      <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                      {s.status}
                    </span>
                    {s.events?.length > 0 && (
                      <ol className="mt-2 space-y-1.5 border-l-2 border-primary-100 pl-3">
                        {s.events.slice(0, 2).map((ev: any, idx: number) => (
                          <li key={ev.id || idx} className="relative text-xs">
                            <span
                              className={`absolute -left-[17px] top-1.5 h-2 w-2 rounded-full ${
                                idx === 0 ? 'bg-primary' : 'bg-slate-300'
                              }`}
                            />
                            <div className={idx === 0 ? 'text-foreground font-medium' : 'text-muted'}>
                              {ev.description}
                            </div>
                            <div className="text-[11px] text-muted">{formatVNDateTime(ev.occurredAt)}</div>
                          </li>
                        ))}
                      </ol>
                    )}
                  </td>
                  <td className="px-5 py-4 align-top text-right tabular-nums">
                    <div className="text-xs text-muted">{formatVND(s.shippingFee)}</div>
                    <div className="font-semibold text-foreground mt-0.5">COD: {formatVND(s.codAmount)}</div>
                  </td>
                  <td className="px-5 py-4 align-top text-right">
                    <div className="flex flex-wrap justify-end gap-1.5">
                      <button
                        onClick={() => printA6ThermalLabels([s], orgName)}
                        className="btn-secondary px-2.5 py-1 text-xs"
                      >
                        <Printer className="h-3 w-3 text-secondary" /> {t('a6Label')}
                      </button>
                      {s.status === 'CREATED' && (
                        <button
                          disabled={busy === `${s.id}:PICKED`}
                          onClick={() => simulateTracking(s.id, 'PICKED')}
                          className="rounded-lg border border-primary-200 bg-primary-light px-2.5 py-1 text-xs font-medium text-primary-active hover:bg-primary hover:text-white transition-colors"
                        >
                          {t('simPicked')}
                        </button>
                      )}
                      {['PICKED', 'IN_TRANSIT', 'DELIVERING'].includes(s.status) && (
                        <>
                          <button
                            disabled={busy === `${s.id}:DELIVERED`}
                            onClick={() => simulateTracking(s.id, 'DELIVERED')}
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-success hover:bg-emerald-100 transition-colors"
                          >
                            <CheckCircle2 className="h-3 w-3" /> {t('delivered')}
                          </button>
                          <button
                            disabled={busy === `${s.id}:DELIVERY_FAILED`}
                            onClick={() => simulateTracking(s.id, 'DELIVERY_FAILED')}
                            className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-100 transition-colors"
                          >
                            <XCircle className="h-3 w-3" /> {t('failed')}
                          </button>
                        </>
                      )}
                      {['DELIVERY_FAILED', 'RETURNING'].includes(s.status) && (
                        <button
                          disabled={busy === `${s.id}:RETURNED`}
                          onClick={() => simulateTracking(s.id, 'RETURNED')}
                          className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-error hover:bg-red-100 transition-colors"
                        >
                          <RotateCcw className="h-3 w-3" /> {t('restockReturn')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {shipments.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-10 text-center text-xs text-muted">
                    {t('noShipments')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
