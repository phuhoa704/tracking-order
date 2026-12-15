'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  RefreshCw,
  UploadCloud,
  Webhook,
  Link2,
  Trash2,
  CheckCircle2,
  XCircle,
  Clock,
  Store,
  RotateCcw,
  PackagePlus,
} from 'lucide-react';
import { SalesChannel, formatVNDateTime } from '@oms/shared';
import { useChannels } from '@/hooks';
import { useOmsContext } from '@/components/OmsShell';

export function ChannelsView() {
  const t = useTranslations('channels');
  const tCommon = useTranslations('common');
  const tConfirm = useTranslations('confirm');
  const { oms, user, showToast: onToast, confirm } = useOmsContext();
  const variants = oms.allVariants;
  const onDataChanged = oms.reload;
  const canManageChannels = user?.role === 'OWNER' || user?.role === 'MANAGER';

  const {
    channels,
    syncLogs,
    webhookEvents,
    busy,
    connectStore,
    startShopeeConnect,
    startTikTokConnect,
    triggerChannelAction,
    setAutoPushStock,
    mapSku,
    deleteMapping,
    retrySyncLog,
  } = useChannels(onDataChanged, onToast);

  const [newChannel, setNewChannel] = useState<SalesChannel>(SalesChannel.SHOPEE);
  const [newShopId, setNewShopId] = useState('');
  const [newShopName, setNewShopName] = useState('');

  const [mapConnId, setMapConnId] = useState('');
  const [mapVariantId, setMapVariantId] = useState(variants[0]?.id || '');
  const [mapExternalItemId, setMapExternalItemId] = useState('');
  const [mapExternalSku, setMapExternalSku] = useState('');

  const [jobTypeFilter, setJobTypeFilter] = useState('');
  const logJobTypes = useMemo(
    () => Array.from(new Set(syncLogs.map((log) => log.jobType))).sort(),
    [syncLogs],
  );
  const activeJobType = logJobTypes.includes(jobTypeFilter) ? jobTypeFilter : '';
  const shownLogs = activeJobType ? syncLogs.filter((log) => log.jobType === activeJobType) : syncLogs;

  useEffect(() => {
    if (!mapConnId && channels[0]) {
      setMapConnId(channels[0].id);
    }
  }, [channels, mapConnId]);

  useEffect(() => {
    if (!mapVariantId && variants[0]) {
      setMapVariantId(variants[0].id);
    }
  }, [variants, mapVariantId]);

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    const ok = await connectStore(newChannel, newShopId, newShopName);
    if (ok) {
      setNewShopId('');
      setNewShopName('');
    }
  }

  async function handleMapSku(e: React.FormEvent) {
    e.preventDefault();
    if (!mapConnId || !mapVariantId) return;
    const ok = await mapSku(mapConnId, mapVariantId, mapExternalItemId, mapExternalSku);
    if (ok) {
      setMapExternalItemId('');
      setMapExternalSku('');
    }
  }

  async function handleAutoPushStock(conn: any, enabled: boolean) {
    const ok = await setAutoPushStock(conn.id, enabled);
    if (ok) onToast(t(enabled ? 'autoPushStockTurnedOn' : 'autoPushStockTurnedOff', { shop: conn.shopName }));
  }

  function renderAutoPushStock(conn: any) {
    const liveAutoPushShop = (conn.channel === 'SHOPEE' || conn.channel === 'TIKTOK_SHOP') && !conn.isSandbox;
    if (!(liveAutoPushShop || conn.autoPushStock === true)) return null;
    if (!canManageChannels) {
      return (
        <span className="inline-flex items-center py-1.5 text-xs text-secondary">
          {conn.autoPushStock === true ? t('autoPushStockOn') : t('autoPushStockOff')}
        </span>
      );
    }
    return (
      <label className="inline-flex items-center gap-1.5 py-1.5 text-xs font-medium text-foreground">
        <input
          type="checkbox"
          className="rounded border-slate-300 accent-primary"
          checked={conn.autoPushStock === true}
          disabled={busy === `${conn.id}:auto-push-stock`}
          onChange={(e) => handleAutoPushStock(conn, e.target.checked)}
        />
        {t('autoPushStock')}
      </label>
    );
  }

  const allListings = channels.flatMap((c) =>
    (c.listings || []).map((l: any) => ({ ...l, shopName: c.shopName, channel: c.channel })),
  );

  return (
    <div className="space-y-6">
      {/* Connected Stores */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {channels.map((conn) => (
          <div key={conn.id} className="card-surface card-interactive p-5 flex flex-col justify-between">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-lg px-2 py-0.5 text-xs font-semibold ${
                      conn.channel === 'SHOPEE'
                        ? 'bg-amber-50 text-amber-700 border border-amber-200'
                        : conn.channel === 'LAZADA'
                          ? 'bg-primary-light text-primary-active border border-primary-200'
                          : 'bg-slate-900 text-white'
                    }`}
                  >
                    {conn.channel}
                  </span>
                  {conn.isSandbox && (
                    <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-secondary">
                      SANDBOX
                    </span>
                  )}
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                      conn.status === 'CONNECTED'
                        ? 'bg-emerald-50 border-emerald-200 text-success'
                        : 'bg-red-50 border-red-200 text-error'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${conn.status === 'CONNECTED' ? 'bg-success' : 'bg-error'}`}
                    />
                    {conn.status}
                  </span>
                </div>
                <h3 className="mt-2.5 font-semibold text-[15px] text-foreground truncate">{conn.shopName}</h3>
                <div className="text-xs text-secondary mt-1">
                  {t('shopId')} <span className="font-mono text-foreground">{conn.shopId}</span> · {t('mappedSkus')}{' '}
                  <strong className="tabular-nums text-foreground">{conn._count?.listings ?? 0}</strong>
                </div>
                {conn.lastSyncedAt && (
                  <div className="text-[11px] text-muted mt-1">
                    {t('lastSynced')} {formatVNDateTime(conn.lastSyncedAt)}
                  </div>
                )}
                {conn.tokenRefreshFailure && (
                  <p className="mt-1 text-xs text-error">
                    {t(conn.channel === 'TIKTOK_SHOP' ? 'tiktokRefreshFailedNotice' : 'refreshFailedNotice', {
                      error: conn.tokenRefreshFailure.errorMessage ?? 'UnknownError',
                      time: formatVNDateTime(conn.tokenRefreshFailure.createdAt),
                    })}
                  </p>
                )}
                {conn.channel === 'TIKTOK_SHOP' && conn.authorizationEndsAt && (
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <p className="text-xs text-error">
                      {t('tiktokAuthorizationEndsNotice', { date: formatVNDateTime(conn.authorizationEndsAt) })}
                    </p>
                    {canManageChannels && (
                      <button
                        type="button"
                        disabled={busy === 'tiktok-connect'}
                        onClick={startTikTokConnect}
                        className="btn-primary px-2.5 py-1.5 text-xs"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> {t('reconnect')}
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary-light text-primary">
                <Store className="h-4 w-4" />
              </div>
            </div>

            {conn.status === 'EXPIRED' ? (
              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3.5">
                <p className="text-xs text-error">
                  {t(conn.channel === 'TIKTOK_SHOP' ? 'tiktokExpiredNotice' : 'expiredNotice')}
                </p>
                {canManageChannels && conn.channel === 'SHOPEE' && (
                  <button
                    type="button"
                    disabled={busy === 'shopee-connect'}
                    onClick={startShopeeConnect}
                    className="btn-primary px-2.5 py-1.5 text-xs"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> {t('reconnect')}
                  </button>
                )}
                {canManageChannels && conn.channel === 'TIKTOK_SHOP' && !conn.isSandbox && (
                  <button
                    type="button"
                    disabled={busy === 'tiktok-connect'}
                    onClick={startTikTokConnect}
                    className="btn-primary px-2.5 py-1.5 text-xs"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> {t('reconnect')}
                  </button>
                )}
                {renderAutoPushStock(conn)}
              </div>
            ) : (
              <div className="mt-4 flex flex-wrap gap-2 border-t border-border/70 pt-3.5">
                <button
                  disabled={busy === `${conn.id}:sync-orders`}
                  onClick={() => triggerChannelAction(conn.id, 'sync-orders')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary-light px-2.5 py-1.5 text-xs font-medium text-primary-active hover:bg-primary hover:text-white border border-primary-200 transition-colors"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> {t('syncOrders')}
                </button>
                {canManageChannels && (
                  <button
                    disabled={busy === `${conn.id}:push-inventory`}
                    onClick={() => triggerChannelAction(conn.id, 'push-inventory')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-success hover:bg-emerald-100 border border-emerald-200 transition-colors"
                  >
                    <UploadCloud className="h-3.5 w-3.5" /> {t('pushStock')}
                  </button>
                )}
                {canManageChannels && conn.isSandbox && (
                  <button
                    disabled={busy === `${conn.id}:simulate-webhook`}
                    onClick={() => triggerChannelAction(conn.id, 'simulate-webhook')}
                    className="btn-secondary px-2.5 py-1.5 text-xs"
                  >
                    <Webhook className="h-3.5 w-3.5 text-secondary" /> {t('simulateWebhook')}
                  </button>
                )}
                {canManageChannels &&
                  (conn.channel === 'SHOPEE' || conn.channel === 'TIKTOK_SHOP') &&
                  !conn.isSandbox &&
                  conn.status === 'CONNECTED' && (
                    <button
                      disabled={busy === `${conn.id}:import-listings`}
                      onClick={() => triggerChannelAction(conn.id, 'import-listings')}
                      className="btn-secondary px-2.5 py-1.5 text-xs"
                    >
                      <PackagePlus className="h-3.5 w-3.5 text-secondary" /> {t('importListings')}
                    </button>
                  )}
                {renderAutoPushStock(conn)}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Connect Store + SKU Mapping */}
      {canManageChannels && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <form onSubmit={handleConnect} className="card-surface p-6 space-y-4">
            <h2 className="text-[15px] font-semibold text-foreground">{t('connectTitle')}</h2>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy === 'shopee-connect'}
                onClick={startShopeeConnect}
                className="btn-primary px-4 py-2 text-xs"
              >
                <Store className="h-3.5 w-3.5" /> {t('connectShopee')}
              </button>
              <button
                type="button"
                disabled={busy === 'tiktok-connect'}
                onClick={startTikTokConnect}
                className="btn-primary px-4 py-2 text-xs"
              >
                <Store className="h-3.5 w-3.5" /> {t('connectTikTok')}
              </button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <select
                value={newChannel}
                onChange={(e) => setNewChannel(e.target.value as SalesChannel)}
                className="input-field"
              >
                <option value={SalesChannel.SHOPEE}>Shopee</option>
                <option value={SalesChannel.TIKTOK_SHOP}>TikTok Shop</option>
                <option value={SalesChannel.LAZADA}>Lazada</option>
              </select>
              <input
                required
                value={newShopId}
                onChange={(e) => setNewShopId(e.target.value)}
                placeholder={t('shopIdPlaceholder')}
                className="input-field font-mono"
              />
              <input
                required
                value={newShopName}
                onChange={(e) => setNewShopName(e.target.value)}
                placeholder={t('storeNamePlaceholder')}
                className="input-field"
              />
            </div>
            <button type="submit" disabled={busy === 'connect'} className="btn-primary px-4 py-2 text-xs">
              {t('connectBtn')}
            </button>
          </form>

          <form onSubmit={handleMapSku} className="card-surface p-6 space-y-4">
            <h2 className="text-[15px] font-semibold text-foreground flex items-center gap-2">
              <Link2 className="h-4 w-4 text-primary" /> {t('mapSkuTitle')}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <select
                value={mapConnId}
                onChange={(e) => setMapConnId(e.target.value)}
                className="input-field"
              >
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    [{c.channel}] {c.shopName}
                  </option>
                ))}
              </select>
              <select
                value={mapVariantId}
                onChange={(e) => setMapVariantId(e.target.value)}
                className="input-field"
              >
                {variants.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.sku} — {v.productName}
                  </option>
                ))}
              </select>
              <input
                required
                value={mapExternalItemId}
                onChange={(e) => setMapExternalItemId(e.target.value)}
                placeholder={t('extItemPlaceholder')}
                className="input-field font-mono"
              />
              <input
                required
                value={mapExternalSku}
                onChange={(e) => setMapExternalSku(e.target.value)}
                placeholder={t('extSkuPlaceholder')}
                className="input-field font-mono"
              />
            </div>
            <button type="submit" disabled={busy === 'map-sku'} className="btn-primary px-4 py-2 text-xs">
              {t('saveMapBtn')}
            </button>
          </form>
        </div>
      )}

      {/* Mapped SKUs Table */}
      <div className="card-surface overflow-hidden">
        <div className="border-b border-border px-5 py-4 font-semibold text-[15px] text-foreground">
          {t('activeMappings')} ({allListings.length})
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
              <tr>
                <th className="px-5 py-3">{t('store')}</th>
                <th className="px-5 py-3">{t('extSku')}</th>
                <th className="px-5 py-3">{t('masterSku')}</th>
                <th className="px-5 py-3 text-right">{t('lastPushed')}</th>
                {canManageChannels && <th className="px-5 py-3 text-right">{tCommon('actions')}</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {allListings.map((l) => (
                <tr key={l.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-3.5 font-medium text-foreground">{l.shopName}</td>
                  <td className="px-5 py-3.5 font-mono text-xs text-foreground">
                    {l.externalSku} <span className="text-muted">({l.externalItemId})</span>
                  </td>
                  <td className="px-5 py-3.5">
                    <span className="rounded-md bg-primary-light px-2 py-0.5 font-mono text-xs font-semibold text-primary-active">
                      {l.variant?.sku}
                    </span>
                    <div className="text-xs text-muted mt-1">{l.variant?.product?.name}</div>
                  </td>
                  <td className="px-5 py-3.5 text-right font-semibold tabular-nums text-foreground">
                    {l.lastPushedStock ?? '—'}
                  </td>
                  {canManageChannels && (
                    <td className="px-5 py-3.5 text-right">
                      <button
                        onClick={async () => {
                          const ok = await confirm({
                            title: tConfirm('deleteMappingTitle'),
                            description: tConfirm('deleteMappingDesc', {
                              sku: l.externalSku,
                              store: l.shopName,
                            }),
                            confirmLabel: tCommon('delete'),
                            variant: 'danger',
                          });
                          if (ok) await deleteMapping(l.id);
                        }}
                        aria-label={tCommon('delete')}
                        className="rounded-lg p-1.5 text-muted hover:bg-red-50 hover:text-error transition-colors"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Sync & Webhook Logs */}
      <div className="card-surface overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <span className="font-semibold text-[15px] text-foreground">
            {t('logsTitle')} ({shownLogs.length})
          </span>
          <span className="text-xs text-muted tabular-nums">
            {t('recentWebhooks')} {webhookEvents.length}
          </span>
        </div>
        <div className="border-b border-border px-5 py-3">
          <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100/80 p-1">
            {['', ...logJobTypes].map((jobType) => {
              const active = activeJobType === jobType;
              return (
                <button
                  key={jobType || 'ALL'}
                  onClick={() => setJobTypeFilter(jobType)}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all ${
                    active
                      ? 'bg-surface text-primary shadow-xs'
                      : 'text-secondary hover:text-foreground'
                  }`}
                >
                  {jobType || t('allJobTypes')}
                </button>
              );
            })}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
              <tr>
                <th className="px-5 py-3">{tCommon('time')}</th>
                <th className="px-5 py-3">{t('jobType')}</th>
                <th className="px-5 py-3">{t('store')}</th>
                <th className="px-5 py-3">{tCommon('status')}</th>
                <th className="px-5 py-3">{t('summaryError')}</th>
                <th className="px-5 py-3 text-right">{tCommon('actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {shownLogs.map((log) => (
                <tr key={log.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-3 text-xs text-muted">{formatVNDateTime(log.createdAt)}</td>
                  <td className="px-5 py-3 font-mono text-xs font-medium text-foreground">{log.jobType}</td>
                  <td className="px-5 py-3 text-xs text-secondary">
                    {log.channelConnection?.shopName || t('allStores')}
                  </td>
                  <td className="px-5 py-3">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                        log.status === 'COMPLETED'
                          ? 'bg-emerald-50 text-success border-emerald-200'
                          : log.status === 'FAILED'
                            ? 'bg-red-50 text-error border-red-200'
                            : 'bg-amber-50 text-amber-700 border-amber-200'
                      }`}
                    >
                      {log.status === 'COMPLETED' && <CheckCircle2 className="h-3 w-3" />}
                      {log.status === 'FAILED' && <XCircle className="h-3 w-3" />}
                      {log.status !== 'COMPLETED' && log.status !== 'FAILED' && <Clock className="h-3 w-3" />}
                      {log.status}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-xs text-secondary">
                    {log.errorMessage ? (
                      <span className="text-error">{log.errorMessage}</span>
                    ) : (
                      log.summary || '—'
                    )}
                  </td>
                  <td className="px-5 py-3 text-right">
                    {log.status === 'FAILED' &&
                      (log.jobType === 'SYNC_ORDERS' || (canManageChannels && log.jobType === 'PUSH_INVENTORY')) && (
                      <button
                        onClick={() => retrySyncLog(log.id)}
                        className="btn-secondary px-2.5 py-1 text-xs"
                      >
                        <RotateCcw className="h-3 w-3" /> {t('retry')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {syncLogs.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-5 py-10 text-center text-xs text-muted">
                    {t('noLogs')}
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
