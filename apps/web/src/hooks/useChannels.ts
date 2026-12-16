'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { SalesChannel } from '@oms/shared';
import { apiClient } from '@/lib/api';
import {
  SHOPEE_AUTHORIZE_HOSTS,
  TIKTOK_AUTHORIZE_HOSTS,
  isAllowedAuthorizeUrl,
} from '@/lib/authorize-url';

export interface MarketplaceConnection {
  id: string;
  channel: string;
  shopId: string;
  shopName: string;
  status: string;
  isSandbox: boolean;
  tokenExpiresAt: string | null;
}

export function useChannels(onDataChanged: () => void, onToast: (msg: string) => void) {
  const t = useTranslations('channels');
  const [channels, setChannels] = useState<any[]>([]);
  const [syncLogs, setSyncLogs] = useState<any[]>([]);
  const [webhookEvents, setWebhookEvents] = useState<any[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const loadChannels = useCallback(async () => {
    try {
      const [chRes, logRes] = await Promise.all([
        apiClient.get<any[]>('/channels'),
        apiClient.get<{ syncLogs: any[]; webhookEvents: any[] }>('/channels/logs'),
      ]);
      setChannels(chRes.data);
      setSyncLogs(logRes.data.syncLogs);
      setWebhookEvents(logRes.data.webhookEvents);
      return chRes.data;
    } catch (err: any) {
      onToast(err.message || 'Failed to load channels');
      return [];
    }
  }, [onToast]);

  useEffect(() => {
    loadChannels();
  }, [loadChannels]);

  const connectStore = useCallback(
    async (channel: SalesChannel, shopId: string, shopName: string) => {
      setBusy('connect');
      try {
        await apiClient.post('/channels/connect', {
          channel,
          shopId: shopId.trim(),
          shopName: shopName.trim(),
          isSandbox: true,
        });
        onToast('Marketplace store connected (Sandbox)');
        await loadChannels();
        return true;
      } catch (err: any) {
        onToast(err.message || 'Connect failed');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [loadChannels, onToast],
  );

  const startShopeeConnect = useCallback(async () => {
    setBusy('shopee-connect');
    try {
      const res = await apiClient.post<{ url: string }>('/channels/shopee/authorize');
      const url = res.data?.url;
      if (!isAllowedAuthorizeUrl(url, SHOPEE_AUTHORIZE_HOSTS)) {
        onToast(t('shopeeAuthorizeLinkRefused'));
        setBusy(null);
        return;
      }
      window.location.assign(url);
    } catch (err: any) {
      onToast(err.message || 'Connect failed');
      setBusy(null);
    }
  }, [onToast, t]);

  const completeShopeeConnect = useCallback(async (code: string, shopId: string, state: string) => {
    const res = await apiClient.post<MarketplaceConnection>('/channels/shopee/callback', {
      code,
      shopId,
      state,
    });
    return res.data;
  }, []);

  const startTikTokConnect = useCallback(async () => {
    setBusy('tiktok-connect');
    try {
      const res = await apiClient.post<{ url: string }>('/channels/tiktok/authorize');
      const url = res.data?.url;
      if (!isAllowedAuthorizeUrl(url, TIKTOK_AUTHORIZE_HOSTS)) {
        onToast(t('tiktokAuthorizeLinkRefused'));
        setBusy(null);
        return;
      }
      window.location.assign(url);
    } catch (err: any) {
      onToast(err.message || 'Connect failed');
      setBusy(null);
    }
  }, [onToast, t]);

  const completeTikTokConnect = useCallback(async (code: string, state: string) => {
    const res = await apiClient.post<MarketplaceConnection>('/channels/tiktok/callback', { code, state });
    return res.data;
  }, []);

  const triggerChannelAction = useCallback(
    async (
      connId: string,
      action: 'sync-orders' | 'push-inventory' | 'simulate-webhook' | 'import-listings',
    ) => {
      setBusy(`${connId}:${action}`);
      try {
        await apiClient.post(`/channels/${connId}/${action}`);
        const labels = {
          'sync-orders': 'Order sync job queued in BullMQ',
          'push-inventory': 'Inventory push job queued in BullMQ',
          'simulate-webhook': 'Simulated webhook queued & processing',
          'import-listings': 'Listing import job queued',
        };
        onToast(labels[action]);
        setTimeout(() => {
          loadChannels();
          onDataChanged();
        }, 900);
      } catch (err: any) {
        onToast(err.message || 'Action failed');
      } finally {
        setBusy(null);
      }
    },
    [loadChannels, onDataChanged, onToast],
  );

  const setAutoPushStock = useCallback(
    async (connId: string, enabled: boolean): Promise<boolean> => {
      setBusy(`${connId}:auto-push-stock`);
      try {
        const { data } = await apiClient.patch<{ id: string; autoPushStock: boolean }>(
          `/channels/${connId}/auto-push-stock`,
          { enabled },
        );
        setChannels((prev) =>
          prev.map((c) => (c.id === connId ? { ...c, autoPushStock: data.autoPushStock } : c)),
        );
        return true;
      } catch (err: any) {
        onToast(err.message || 'Failed to change Auto push stock');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [onToast],
  );

  const mapSku = useCallback(
    async (connId: string, variantId: string, externalItemId: string, externalSku: string) => {
      setBusy('map-sku');
      try {
        await apiClient.post(`/channels/${connId}/listings`, {
          variantId,
          externalItemId: externalItemId.trim(),
          externalSku: externalSku.trim(),
        });
        onToast('SKU mapping saved');
        await loadChannels();
        return true;
      } catch (err: any) {
        onToast(err.message || 'Failed to map SKU');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [loadChannels, onToast],
  );

  const deleteMapping = useCallback(
    async (listingId: string) => {
      setBusy(listingId);
      try {
        await apiClient.delete(`/channels/listings/${listingId}`);
        onToast('SKU mapping removed');
        await loadChannels();
      } catch (err: any) {
        onToast(err.message || 'Delete failed');
      } finally {
        setBusy(null);
      }
    },
    [loadChannels, onToast],
  );

  const retrySyncLog = useCallback(
    async (logId: string) => {
      setBusy(logId);
      try {
        await apiClient.post(`/channels/logs/${logId}/retry`);
        onToast('Retry job queued');
        setTimeout(loadChannels, 800);
      } catch (err: any) {
        onToast(err.message || 'Retry failed');
      } finally {
        setBusy(null);
      }
    },
    [loadChannels, onToast],
  );

  return {
    channels,
    syncLogs,
    webhookEvents,
    busy,
    loadChannels,
    connectStore,
    startShopeeConnect,
    completeShopeeConnect,
    startTikTokConnect,
    completeTikTokConnect,
    triggerChannelAction,
    setAutoPushStock,
    mapSku,
    deleteMapping,
    retrySyncLog,
  };
}
