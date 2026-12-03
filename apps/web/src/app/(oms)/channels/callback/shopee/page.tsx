import type { Metadata } from 'next';
import { ShopeeCallbackView } from '@/views/ShopeeCallbackView';

export const metadata: Metadata = {
  title: 'Channels — VietOMS',
};

type SearchParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

export default async function ShopeeCallbackPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;
  let code = first(params.code);
  let shopId = first(params.shop_id);
  let state = first(params.state);

  // Shopee appends its parameters to a redirect URL that already holds ?state=, possibly with a second '?'.
  const separator = state.indexOf('?');
  if (separator !== -1) {
    const rest = new URLSearchParams(state.slice(separator + 1));
    state = state.slice(0, separator);
    code = code || (rest.get('code') ?? '');
    shopId = shopId || (rest.get('shop_id') ?? '');
  }

  return <ShopeeCallbackView code={code} shopId={shopId} state={state} />;
}
