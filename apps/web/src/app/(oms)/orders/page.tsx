import type { Metadata } from 'next';
import { OrdersView } from '@/views/OrdersView';

export const metadata: Metadata = {
  title: 'Orders — VietOMS',
};

export default function OrdersPage() {
  return <OrdersView />;
}
