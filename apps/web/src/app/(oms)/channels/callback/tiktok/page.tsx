import type { Metadata } from 'next';
import { TikTokCallbackView } from '@/views/TikTokCallbackView';

export const metadata: Metadata = {
  title: 'Channels — VietOMS',
};

type SearchParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

export default async function TikTokCallbackPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;
  const code = first(params.code);
  const state = first(params.state);
  const error = first(params.error);

  return <TikTokCallbackView code={code} state={state} denied={error !== ''} />;
}
