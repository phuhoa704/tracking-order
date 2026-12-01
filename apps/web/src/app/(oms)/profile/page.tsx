import type { Metadata } from 'next';
import { ProfileView } from '@/views/ProfileView';

export const metadata: Metadata = {
  title: 'Profile — VietOMS',
};

export default function ProfilePage() {
  return <ProfileView />;
}
