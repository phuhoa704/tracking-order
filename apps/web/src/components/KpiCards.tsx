'use client';

import { useTranslations } from 'next-intl';
import { ShoppingBag, TrendingUp, Wallet, AlertTriangle } from 'lucide-react';
import { formatVND } from '@oms/shared';

interface Props {
  summary: {
    totalOrders: number;
    gmvVnd: number;
    pendingCodVnd: number;
    lowStockSkus: number;
  };
}

export function KpiCards({ summary }: Props) {
  const t = useTranslations('kpi');

  const cards = [
    {
      label: t('activeOrders'),
      value: summary.totalOrders.toLocaleString('vi-VN'),
      icon: ShoppingBag,
      iconBg: 'bg-primary-light text-primary',
      valueColor: 'text-foreground',
    },
    {
      label: t('totalGmv'),
      value: formatVND(summary.gmvVnd),
      icon: TrendingUp,
      iconBg: 'bg-emerald-50 text-success',
      valueColor: 'text-foreground',
    },
    {
      label: t('pendingCod'),
      value: formatVND(summary.pendingCodVnd),
      icon: Wallet,
      iconBg: 'bg-primary-light text-primary',
      valueColor: 'text-primary',
    },
    {
      label: t('lowStock'),
      value: summary.lowStockSkus.toLocaleString('vi-VN'),
      icon: AlertTriangle,
      iconBg: summary.lowStockSkus > 0 ? 'bg-amber-50 text-warning' : 'bg-slate-100 text-muted',
      valueColor: summary.lowStockSkus > 0 ? 'text-warning' : 'text-foreground',
    },
  ];

  return (
    <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {cards.map((card) => {
        const Icon = card.icon;
        return (
          <div key={card.label} className="card-surface card-interactive p-5">
            <div className="flex items-start justify-between gap-3">
              <span className="text-[13px] font-medium text-secondary">{card.label}</span>
              <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${card.iconBg}`}>
                <Icon className="h-[18px] w-[18px]" strokeWidth={1.85} />
              </div>
            </div>
            <div className={`mt-3 text-[28px] font-semibold tracking-tight tabular-nums leading-none ${card.valueColor}`}>
              {card.value}
            </div>
          </div>
        );
      })}
    </div>
  );
}
