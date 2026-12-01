import type { Metadata } from 'next';
import { ChannelsView } from '@/views/ChannelsView';

export const metadata: Metadata = {
  title: 'Channels — VietOMS',
};

export default function ChannelsPage() {
  return <ChannelsView />;
}
