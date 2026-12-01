'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { OrderStatus, ORDER_STATUS_LABELS, PaymentMethod, SalesChannel } from '@oms/shared';
import { apiClient } from '@/lib/api';

export interface CreateOrderPayload {
  channel: SalesChannel;
  paymentMethod: PaymentMethod;
  recipientName: string;
  recipientPhone: string;
  shippingAddress: string;
  provinceCode?: string;
  districtCode?: string;
  wardCode?: string;
  shippingFee?: number;
  discountAmount?: number;
  carrierCode?: string;
  customerNote?: string;
  items: { variantId: string; quantity: number }[];
}

export function useOmsData(enabled: boolean, onToast: (msg: string) => void) {
  const [summary, setSummary] = useState<any>(null);
  const [orders, setOrders] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!enabled) return;
    try {
      const params: Record<string, string> = {};
      if (statusFilter) params.status = statusFilter;
      if (search) params.search = search;

      const [sumRes, ordRes, prodRes, custRes] = await Promise.all([
        apiClient.get('/orders/summary'),
        apiClient.get('/orders', { params }),
        apiClient.get('/products'),
        apiClient.get('/customers'),
      ]);

      setSummary(sumRes.data);
      setOrders(ordRes.data);
      setProducts(prodRes.data);
      setCustomers(custRes.data);
    } catch (err: any) {
      onToast(err.message || 'Failed to load data');
    }
  }, [enabled, statusFilter, search, onToast]);

  useEffect(() => {
    if (enabled) {
      reload();
    }
  }, [enabled, reload]);

  const transitionOrderStatus = useCallback(
    async (orderId: string, nextStatus: OrderStatus) => {
      setBusyId(orderId);
      try {
        await apiClient.patch(`/orders/${orderId}/status`, { status: nextStatus });
        onToast(`Order moved to ${ORDER_STATUS_LABELS[nextStatus].vi}`);
        await reload();
      } catch (err: any) {
        onToast(err.message || 'Transition failed');
      } finally {
        setBusyId(null);
      }
    },
    [onToast, reload],
  );

  const adjustStock = useCallback(
    async (variantId: string, delta: number) => {
      setBusyId(variantId);
      try {
        await apiClient.patch(`/products/variants/${variantId}/stock`, {
          delta,
          note: 'Quick dashboard adjustment',
        });
        onToast(`Stock adjusted by ${delta > 0 ? `+${delta}` : delta}`);
        await reload();
      } catch (err: any) {
        onToast(err.message || 'Failed to adjust stock');
      } finally {
        setBusyId(null);
      }
    },
    [onToast, reload],
  );

  const createOrder = useCallback(async (payload: CreateOrderPayload) => {
    const { data } = await apiClient.post('/orders', payload);
    return data;
  }, []);

  const allVariants = useMemo(
    () =>
      products.flatMap((p) =>
        p.variants.map((v: any) => ({
          id: v.id,
          sku: v.sku,
          name: v.name,
          productName: p.name,
          sellPrice: v.sellPrice,
          available: v.available,
        })),
      ),
    [products],
  );

  return {
    summary,
    orders,
    products,
    customers,
    allVariants,
    statusFilter,
    setStatusFilter,
    search,
    setSearch,
    busyId,
    reload,
    transitionOrderStatus,
    adjustStock,
    createOrder,
  };
}
