'use client';

import { useLocale, useTranslations } from 'next-intl';
import { BarChart3, TrendingUp, Truck, Award } from 'lucide-react';
import {
  CHANNEL_LABELS,
  ORDER_STATUS_LABELS,
  OrderStatus,
  SalesChannel,
  formatVND,
} from '@oms/shared';
import { useOmsContext } from '@/components/OmsShell';

export function AnalyticsView() {
  const t = useTranslations('analytics');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const { oms, finance } = useOmsContext();
  const summary = oms.summary;
  const analytics = finance.analytics;
  if (!summary) return null;

  const dailyGmv: { date: string; orders: number; gmv: number }[] = analytics?.dailyGmv || [];
  const maxGmv = Math.max(1, ...dailyGmv.map((d) => d.gmv));
  const carrierPerf: any[] = analytics?.carrierPerformance || [];
  const topSkus: any[] = analytics?.topSkus || [];
  const totalStatusOrders = Math.max(
    1,
    Object.values(OrderStatus).reduce((sum, st) => sum + (summary?.byStatus?.[st] ?? 0), 0),
  );

  return (
    <div className="space-y-6">
      {/* 7-Day GMV Bar Chart */}
      <div className="card-surface p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-6">
          <h2 className="text-[16px] font-semibold text-foreground flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <TrendingUp className="h-4 w-4" />
            </span>
            {t('dailyGmvTitle')}
          </h2>
          <span className="text-xs text-muted">{t('dailyGmvSub')}</span>
        </div>

        <div className="grid grid-cols-7 gap-3 items-end h-48 pt-4">
          {dailyGmv.map((day) => {
            const pct = Math.max(8, Math.round((day.gmv / maxGmv) * 100));
            return (
              <div key={day.date} className="group flex flex-col items-center h-full justify-end">
                <div className="text-[11px] font-semibold text-secondary group-hover:text-primary transition-colors mb-1.5 tabular-nums truncate">
                  {day.gmv > 0 ? `${Math.round(day.gmv / 1000)}k` : '0'}
                </div>
                <div className="w-full max-w-[44px] bg-slate-100 rounded-xl h-32 flex items-end overflow-hidden p-0.5">
                  <div
                    style={{ height: `${day.gmv > 0 ? pct : 4}%` }}
                    className={`w-full rounded-[10px] transition-all duration-300 ${
                      day.gmv > 0 ? 'bg-primary group-hover:bg-primary-hover' : 'bg-slate-200'
                    }`}
                  />
                </div>
                <div className="mt-2 font-mono text-[11px] font-medium text-secondary">
                  {day.date.slice(5)}
                </div>
                <div className="text-[11px] text-muted tabular-nums">
                  {day.orders} {t('ordersUnit')}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Carrier Performance & Top SKUs */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="card-surface p-6">
          <h2 className="text-[16px] font-semibold text-foreground mb-4 flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <Truck className="h-4 w-4" />
            </span>
            {t('carrierPerfTitle')}
          </h2>
          {carrierPerf.length > 0 ? (
            <table className="w-full text-left text-xs">
              <thead className="text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
                <tr>
                  <th className="pb-2.5">{t('carrier')}</th>
                  <th className="pb-2.5 text-right">{t('orders')}</th>
                  <th className="pb-2.5 text-right">{t('delivered')}</th>
                  <th className="pb-2.5 text-right">{t('returned')}</th>
                  <th className="pb-2.5 text-right">{t('returnRate')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {carrierPerf.map((c) => (
                  <tr key={c.carrier} className="hover:bg-slate-50/70">
                    <td className="py-3 font-semibold text-foreground">{c.carrier}</td>
                    <td className="py-3 text-right tabular-nums text-secondary">{c.total}</td>
                    <td className="py-3 text-right tabular-nums text-success font-medium">{c.delivered}</td>
                    <td className="py-3 text-right tabular-nums text-error font-medium">{c.returned}</td>
                    <td className="py-3 text-right">
                      <span
                        className={`rounded-full px-2 py-0.5 font-semibold tabular-nums ${
                          c.returnRate >= 20
                            ? 'bg-red-50 text-error border border-red-200'
                            : 'bg-emerald-50 text-success border border-emerald-200'
                        }`}
                      >
                        {c.returnRate}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-xs text-muted">{t('noCarrier')}</p>
          )}
        </div>

        <div className="card-surface p-6">
          <h2 className="text-[16px] font-semibold text-foreground mb-4 flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-50 text-warning">
              <Award className="h-4 w-4" />
            </span>
            {t('topSkusTitle')}
          </h2>
          <div className="space-y-3">
            {topSkus.map((sku) => (
              <div
                key={sku.sku}
                className="flex items-center justify-between border-b border-border/60 pb-2.5 last:border-b-0 last:pb-0 text-sm"
              >
                <div className="min-w-0 pr-3">
                  <div className="font-medium text-foreground truncate">{sku.productName}</div>
                  <div className="text-xs text-muted mt-0.5">
                    <span className="font-mono text-secondary">{sku.sku}</span> · {sku.variantName} ·{' '}
                    <strong className="text-foreground tabular-nums">{sku.units}</strong> {t('sold')}
                  </div>
                </div>
                <span className="font-semibold text-foreground tabular-nums shrink-0">
                  {formatVND(sku.revenue)}
                </span>
              </div>
            ))}
            {topSkus.length === 0 && <p className="text-xs text-muted">{t('noSales')}</p>}
          </div>
        </div>
      </div>

      {/* Status & Channel Breakdown */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="card-surface p-6">
          <h2 className="text-[16px] font-semibold text-foreground mb-4 flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <BarChart3 className="h-4 w-4" />
            </span>
            {t('byStatusTitle')}
          </h2>
          <div className="space-y-3">
            {Object.values(OrderStatus).map((st) => {
              const count = summary?.byStatus?.[st] ?? 0;
              const widthPct = Math.round((count / totalStatusOrders) * 100);
              return (
                <div key={st} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-secondary font-medium">{ORDER_STATUS_LABELS[st][locale]}</span>
                    <span className="font-semibold text-foreground tabular-nums">{count}</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div
                      style={{ width: `${widthPct}%` }}
                      className="h-full rounded-full bg-primary transition-all duration-300"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card-surface p-6">
          <h2 className="text-[16px] font-semibold text-foreground mb-4">{t('byChannelTitle')}</h2>
          <div className="space-y-3">
            {(summary?.byChannel || []).map((ch: any) => (
              <div
                key={ch.channel}
                className="flex items-center justify-between border-b border-border/60 pb-3 last:border-b-0 last:pb-0 text-sm"
              >
                <div>
                  <span className="font-medium text-foreground">
                    {CHANNEL_LABELS[ch.channel as SalesChannel] || ch.channel}
                  </span>
                  <span className="ml-2 text-xs text-muted tabular-nums">
                    ({ch.count} {t('ordersUnit')})
                  </span>
                </div>
                <span className="font-semibold text-foreground tabular-nums">{formatVND(ch.revenue)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
