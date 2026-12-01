'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Search, AlertTriangle, ArrowRight, ChevronLeft, ChevronRight, X } from 'lucide-react';
import {
  OrderStatus,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_TRANSITIONS,
  CHANNEL_LABELS,
  SalesChannel,
  formatVND,
  formatVNDateTime,
} from '@oms/shared';
import { useOmsContext } from '@/components/OmsShell';

const STATUS_STYLE: Record<string, { badge: string; dot: string; step: number }> = {
  NEW: { badge: 'bg-primary-light text-primary-active border-primary-200', dot: 'bg-primary', step: 1 },
  CONFIRMED: { badge: 'bg-primary-light text-primary-active border-primary-200', dot: 'bg-primary', step: 2 },
  PACKING: { badge: 'bg-amber-50 text-amber-700 border-amber-200', dot: 'bg-warning', step: 3 },
  READY_TO_SHIP: { badge: 'bg-sky-50 text-sky-700 border-sky-200', dot: 'bg-primary', step: 3 },
  SHIPPING: { badge: 'bg-primary-light text-primary border-primary-200', dot: 'bg-primary', step: 4 },
  DELIVERED: { badge: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-success', step: 5 },
  DELIVERY_FAILED: { badge: 'bg-amber-50 text-amber-700 border-amber-200', dot: 'bg-warning', step: 4 },
  RETURNING: { badge: 'bg-red-50 text-error border-red-200', dot: 'bg-error', step: 0 },
  RETURNED: { badge: 'bg-red-50 text-error border-red-200', dot: 'bg-error', step: 0 },
  CANCELLED: { badge: 'bg-slate-100 text-secondary border-border', dot: 'bg-muted', step: 0 },
};

const FILTER_STATUSES = [
  '',
  'NEW',
  'CONFIRMED',
  'PACKING',
  'READY_TO_SHIP',
  'SHIPPING',
  'DELIVERED',
  'RETURNED',
];

const PAGE_SIZE = 10;

export function OrdersView() {
  const t = useTranslations('orders');
  const tCommon = useTranslations('common');
  const tConfirm = useTranslations('confirm');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const { oms, confirm } = useOmsContext();
  const {
    orders,
    statusFilter,
    setStatusFilter: onStatusFilterChange,
    search,
    setSearch: onSearchChange,
    busyId,
    transitionOrderStatus: onTransitionStatus,
  } = oms;

  const [page, setPage] = useState(1);

  useEffect(() => {
    setPage(1);
  }, [statusFilter, search, orders.length]);

  const totalPages = Math.max(1, Math.ceil(orders.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * PAGE_SIZE;
  const paginatedOrders = orders.slice(startIdx, startIdx + PAGE_SIZE);

  return (
    <div className="card-surface overflow-hidden">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4 bg-surface">
        <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100/80 p-1">
          {FILTER_STATUSES.map((st) => {
            const active = statusFilter === st;
            return (
              <button
                key={st || 'ALL'}
                onClick={() => onStatusFilterChange(st)}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all ${
                  active
                    ? 'bg-surface text-primary shadow-xs'
                    : 'text-secondary hover:text-foreground'
                }`}
              >
                {st ? ORDER_STATUS_LABELS[st as OrderStatus][locale] : t('all')}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted" />
          <input
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t('searchPlaceholder')}
            className="input-field !pl-9 !pr-8 !py-1.5"
          />
          {search && (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              className="absolute right-2.5 top-2.5 text-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
            <tr>
              <th className="px-5 py-3">{t('colOrder')}</th>
              <th className="px-5 py-3">{t('colCustomer')}</th>
              <th className="px-5 py-3">{t('colItems')}</th>
              <th className="px-5 py-3 text-right">{t('colTotal')}</th>
              <th className="px-5 py-3">{t('colStatus')}</th>
              <th className="px-5 py-3">{t('colAction')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {paginatedOrders.map((o) => {
              const nextStates = ORDER_STATUS_TRANSITIONS[o.status as OrderStatus] || [];
              const stMeta = STATUS_STYLE[o.status] || STATUS_STYLE.CANCELLED;

              return (
                <tr key={o.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-4 align-top">
                    <div className="font-mono text-[13px] font-semibold text-foreground">{o.orderCode}</div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-secondary">
                        {CHANNEL_LABELS[o.channel as SalesChannel] || o.channel}
                      </span>
                      {o.carrierCode && (
                        <span className="rounded-md bg-primary-light px-1.5 py-0.5 text-[11px] font-semibold text-primary">
                          {o.carrierCode}
                        </span>
                      )}
                    </div>
                    {o.trackingNumber && (
                      <div className="mt-1 font-mono text-[11px] text-secondary">{o.trackingNumber}</div>
                    )}
                    <div className="mt-1 text-[11px] text-muted">{formatVNDateTime(o.createdAt)}</div>
                  </td>

                  <td className="px-5 py-4 align-top">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      {o.recipientName}
                      {o.customer?.riskFlag && (
                        <span
                          title={`Returned ${o.customer.returnedOrders}/${o.customer.totalOrders} orders`}
                          className="inline-flex items-center gap-1 rounded-full bg-red-50 border border-red-200 px-2 py-0.5 text-[10px] font-semibold text-error"
                        >
                          <AlertTriangle className="h-3 w-3" /> {t('risk')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-secondary">{o.recipientPhone}</div>
                    <div className="mt-0.5 text-xs text-muted max-w-xs truncate">
                      {[o.shippingAddress, o.wardName, o.districtName, o.provinceName]
                        .filter(Boolean)
                        .join(', ')}
                    </div>
                  </td>

                  <td className="px-5 py-4 align-top space-y-1">
                    {o.items.map((it: any) => (
                      <div key={it.id} className="text-xs text-secondary">
                        <span className="font-mono font-medium text-foreground">{it.sku}</span>
                        <span className="text-muted"> × </span>
                        <span className="font-semibold tabular-nums text-foreground">{it.quantity}</span>
                      </div>
                    ))}
                  </td>

                  <td className="px-5 py-4 align-top text-right">
                    <div className="font-semibold text-foreground tabular-nums">{formatVND(o.totalAmount)}</div>
                    <div className="mt-0.5 text-xs text-muted tabular-nums">COD: {formatVND(o.codAmount)}</div>
                  </td>

                  <td className="px-5 py-4 align-top">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${stMeta.badge}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${stMeta.dot}`} />
                      {ORDER_STATUS_LABELS[o.status as OrderStatus]?.[locale] || o.status}
                    </span>

                    {stMeta.step > 0 && (
                      <div className="mt-2 flex items-center gap-1 w-24" aria-hidden="true">
                        {[1, 2, 3, 4, 5].map((n) => (
                          <span
                            key={n}
                            className={`h-1 flex-1 rounded-full ${
                              n <= stMeta.step
                                ? stMeta.step === 5
                                  ? 'bg-success'
                                  : 'bg-primary'
                                : 'bg-slate-200'
                            }`}
                          />
                        ))}
                      </div>
                    )}
                  </td>

                  <td className="px-5 py-4 align-top">
                    <div className="flex flex-wrap gap-1.5">
                      {nextStates.map((next) => (
                        <button
                          key={next}
                          disabled={busyId === o.id}
                          onClick={async () => {
                            if (next === OrderStatus.CANCELLED) {
                              const ok = await confirm({
                                title: tConfirm('cancelOrderTitle'),
                                description: tConfirm('cancelOrderDesc', { orderCode: o.orderCode }),
                                confirmLabel: ORDER_STATUS_LABELS[next][locale],
                                cancelLabel: tCommon('cancel'),
                                variant: 'danger',
                              });
                              if (!ok) return;
                            }
                            await onTransitionStatus(o.id, next);
                          }}
                          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium border transition-all active:scale-[0.98] disabled:opacity-50 ${
                            next === OrderStatus.CANCELLED
                              ? 'border-red-200 bg-surface text-error hover:bg-red-50'
                              : 'border-primary-200 bg-primary-light text-primary-active hover:bg-primary hover:text-white hover:border-primary'
                          }`}
                        >
                          <ArrowRight className="h-3 w-3" />
                          {ORDER_STATUS_LABELS[next][locale]}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
            {paginatedOrders.length === 0 && (
              <tr>
                <td colSpan={6} className="px-5 py-12 text-center text-sm text-muted">
                  {t('empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {orders.length > 0 && (
        <div className="flex items-center justify-between border-t border-border px-5 py-3 text-xs text-secondary bg-slate-50/40">
          <div className="tabular-nums">
            {startIdx + 1}–{Math.min(startIdx + PAGE_SIZE, orders.length)} / {orders.length}
          </div>
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="btn-secondary px-2 py-1 text-xs disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="px-2 font-medium text-foreground tabular-nums">
              {safePage} / {totalPages}
            </span>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="btn-secondary px-2 py-1 text-xs disabled:opacity-40"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
