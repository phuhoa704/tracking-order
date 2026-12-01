import type { Metadata } from 'next';
import { FulfillmentView } from '@/views/FulfillmentView';

export const metadata: Metadata = {
  title: 'Fulfillment — VietOMS',
};

export default function FulfillmentPage() {
  return <FulfillmentView />;
}
