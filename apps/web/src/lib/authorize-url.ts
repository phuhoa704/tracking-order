// Mirrors TIKTOK_AUTHORIZE_URL in apps/api/src/channels/adapters/tiktok-client.ts, the non-US seller
// authorization link (https://partner.tiktokshop.com/docv2/page/67dcce3875141c049b7349a7).
export const TIKTOK_AUTHORIZE_HOSTS: readonly string[] = ['services.tiktokshop.com'];

// Mirrors SHOPEE_LIVE_HOST and SHOPEE_TEST_HOST in apps/api/src/channels/adapters/shopee-client.ts
// (unverified against Shopee's docs).
export const SHOPEE_AUTHORIZE_HOSTS: readonly string[] = [
  'partner.shopeemobile.com',
  'partner.test-stable.shopeemobile.com',
];

export function isAllowedAuthorizeUrl(value: unknown, hosts: readonly string[]): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    hosts.includes(url.host)
  );
}

// Native history call, not router.replace(pathname): Next.js patches history.replaceState into a router
// restore without a server request, so the page keeps its server props. router.replace would render the
// page again with empty searchParams and remount the view (docs/gotchas.md "Clearing the query in Next.js App Router").
export function removeCallbackQuery(): void {
  window.history.replaceState(null, '', window.location.pathname);
}
