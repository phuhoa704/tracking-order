'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Warehouse, Send, Download, Compass, MessageSquare } from 'lucide-react';
import { formatVNDateTime } from '@oms/shared';
import { useOperations } from '@/hooks';
import { useOmsContext } from '@/components/OmsShell';

export function OperationsView() {
  const t = useTranslations('operations');
  const tCommon = useTranslations('common');
  const { oms, showToast: onToast } = useOmsContext();
  const orders = oms.orders;

  const {
    warehouses,
    notifications,
    routePreview,
    busy,
    createWarehouse,
    testRoute,
    sendZns,
    downloadMisaCsv,
  } = useOperations(onToast);

  const [whName, setWhName] = useState('');
  const [whCode, setWhCode] = useState('');
  const [whProvince, setWhProvince] = useState('48');

  const [testProvince, setTestProvince] = useState('01');

  const [znsOrderId, setZnsOrderId] = useState(orders[0]?.id || '');
  const [znsTemplate, setZnsTemplate] = useState<'ORDER_CONFIRMED' | 'ORDER_SHIPPING' | 'ORDER_DELIVERED'>(
    'ORDER_SHIPPING',
  );

  useEffect(() => {
    if (!znsOrderId && orders[0]) {
      setZnsOrderId(orders[0].id);
    }
  }, [orders, znsOrderId]);

  async function handleCreateWarehouse(e: React.FormEvent) {
    e.preventDefault();
    const ok = await createWarehouse({ name: whName, code: whCode, provinceCode: whProvince });
    if (ok) {
      setWhName('');
      setWhCode('');
    }
  }

  return (
    <div className="space-y-6">
      {/* Multi-Warehouse Directory & Smart Routing */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="card-surface p-6 space-y-4">
          <h2 className="text-[16px] font-semibold text-foreground flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <Warehouse className="h-4 w-4" />
            </span>
            {t('warehousesTitle')} ({warehouses.length})
          </h2>

          <div className="space-y-2.5">
            {warehouses.map((w) => (
              <div
                key={w.id}
                className="flex items-center justify-between rounded-xl border border-border bg-slate-50/50 p-3.5 text-sm hover:border-slate-300 transition-colors"
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-primary-active">{w.code}</span>
                    <span className="font-medium text-foreground">{w.name}</span>
                    {w.isDefault && (
                      <span className="rounded-md bg-primary-light px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                        {t('default')}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-muted mt-1">
                    {t('province')} <span className="font-mono">{w.provinceCode || '—'}</span> · {t('orders')}{' '}
                    <strong className="text-foreground tabular-nums">{w.orderCount}</strong>
                  </div>
                </div>
                <div className="text-right text-xs tabular-nums">
                  <div className="font-semibold text-foreground">
                    {t('onHand')} {w.totalOnHand}
                  </div>
                  <div className="text-warning mt-0.5">
                    {t('reserved')} {w.totalReserved}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <form
            onSubmit={handleCreateWarehouse}
            className="border-t border-border/80 pt-4 grid grid-cols-1 gap-2 sm:grid-cols-3"
          >
            <input
              required
              value={whCode}
              onChange={(e) => setWhCode(e.target.value)}
              placeholder={t('whCodePlaceholder')}
              className="input-field font-mono text-xs !py-1.5"
            />
            <input
              required
              value={whName}
              onChange={(e) => setWhName(e.target.value)}
              placeholder={t('whNamePlaceholder')}
              className="input-field text-xs !py-1.5"
            />
            <div className="flex gap-1.5">
              <select
                value={whProvince}
                onChange={(e) => setWhProvince(e.target.value)}
                className="input-field flex-1 text-xs !py-1.5"
              >
                <option value="79">HCM (79)</option>
                <option value="01">Hà Nội (01)</option>
                <option value="48">Đà Nẵng (48)</option>
                <option value="92">Cần Thơ (92)</option>
              </select>
              <button
                type="submit"
                disabled={busy === 'warehouse'}
                className="btn-primary px-3 py-1.5 text-xs"
              >
                {tCommon('add')}
              </button>
            </div>
          </form>
        </div>

        {/* Smart Routing Tester + MISA Export */}
        <div className="space-y-6">
          <div className="card-surface p-6 space-y-3.5">
            <h2 className="text-[16px] font-semibold text-foreground flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-success">
                <Compass className="h-4 w-4" />
              </span>
              {t('routingTitle')}
            </h2>
            <p className="text-xs text-secondary">{t('routingSub')}</p>
            <div className="flex items-center gap-2">
              <select
                value={testProvince}
                onChange={(e) => setTestProvince(e.target.value)}
                className="input-field flex-1"
              >
                <option value="01">TP. Hà Nội (01) — Miền Bắc</option>
                <option value="31">TP. Hải Phòng (31) — Miền Bắc</option>
                <option value="48">TP. Đà Nẵng (48) — Miền Trung</option>
                <option value="79">TP. Hồ Chí Minh (79) — Miền Nam</option>
                <option value="92">TP. Cần Thơ (92) — Miền Nam</option>
              </select>
              <button
                disabled={busy === 'route'}
                onClick={() => testRoute(testProvince)}
                className="btn-primary px-4 py-2 text-xs shrink-0"
              >
                {t('testRoute')}
              </button>
            </div>
            {routePreview && (
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3.5 text-xs text-emerald-900">
                {t('routedTo')} <strong>{routePreview.selectedWarehouse.name}</strong> (
                <code className="font-mono font-semibold">{routePreview.selectedWarehouse.code}</code>) —{' '}
                {routePreview.reason}
              </div>
            )}
          </div>

          <div className="card-surface p-6 flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold text-foreground">{t('misaTitle')}</h2>
              <p className="text-xs text-secondary mt-1">{t('misaSub')}</p>
            </div>
            <button
              disabled={busy === 'misa'}
              onClick={downloadMisaCsv}
              className="btn-primary !bg-success hover:!bg-emerald-700 px-4 py-2 text-xs shrink-0"
            >
              <Download className="h-4 w-4" /> {t('exportMisa')}
            </button>
          </div>
        </div>
      </div>

      {/* Zalo ZNS Notification Center */}
      <div className="card-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-[16px] font-semibold text-foreground flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
                <MessageSquare className="h-4 w-4" />
              </span>
              {t('znsTitle')}
            </h2>
            <p className="text-xs text-secondary mt-1">{t('znsSub')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={znsOrderId}
              onChange={(e) => setZnsOrderId(e.target.value)}
              className="input-field !w-auto text-xs !py-1.5"
            >
              {orders.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.orderCode} — {o.recipientName} ({o.recipientPhone})
                </option>
              ))}
            </select>
            <select
              value={znsTemplate}
              onChange={(e) => setZnsTemplate(e.target.value as any)}
              className="input-field !w-auto font-mono text-xs !py-1.5"
            >
              <option value="ORDER_CONFIRMED">ORDER_CONFIRMED</option>
              <option value="ORDER_SHIPPING">ORDER_SHIPPING</option>
              <option value="ORDER_DELIVERED">ORDER_DELIVERED</option>
            </select>
            <button
              disabled={busy === 'zns' || !znsOrderId}
              onClick={() => sendZns(znsOrderId, znsTemplate)}
              className="btn-primary px-3.5 py-1.5 text-xs"
            >
              <Send className="h-3.5 w-3.5" /> {t('sendZns')}
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
              <tr>
                <th className="px-5 py-3">{tCommon('time')}</th>
                <th className="px-5 py-3">{t('template')}</th>
                <th className="px-5 py-3">{t('recipient')}</th>
                <th className="px-5 py-3">{t('preview')}</th>
                <th className="px-5 py-3">{tCommon('status')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {notifications.map((n) => (
                <tr key={n.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-3 text-muted">{formatVNDateTime(n.createdAt)}</td>
                  <td className="px-5 py-3 font-mono font-semibold text-primary-active">{n.templateCode}</td>
                  <td className="px-5 py-3">
                    <div className="font-medium text-foreground">{n.recipientName}</div>
                    <div className="font-mono text-muted">{n.recipientPhone}</div>
                  </td>
                  <td className="px-5 py-3 text-secondary max-w-md">{n.messagePreview}</td>
                  <td className="px-5 py-3">
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 font-medium text-success">
                      <span className="h-1.5 w-1.5 rounded-full bg-success" />
                      {n.status} {n.isSandbox ? '(Sandbox)' : ''}
                    </span>
                  </td>
                </tr>
              ))}
              {notifications.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-muted">
                    {t('noZns')}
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
