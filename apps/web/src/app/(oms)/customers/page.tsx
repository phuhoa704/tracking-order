import type { Metadata } from 'next';
import { CustomersView } from '@/views/CustomersView';

export const metadata: Metadata = {
  title: 'Customers — VietOMS',
};

export default function CustomersPage() {
  return <CustomersView />;
}
