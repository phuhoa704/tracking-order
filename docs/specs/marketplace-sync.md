# Marketplace sync

Agreed business behavior of the feature. Overwrite on change. No tasks, no history.

## Goal
Shops on marketplaces (Shopee first) feed real orders into OMS and receive stock from it, without wrong or cross-tenant data.

## Rules and decisions
- Live channels: Shopee first; TikTok Shop and Lazada later; carriers unchanged (resolved S-01 Q1).
- Environment: SHOPEE_ENV selects Shopee's test or live host; Partner ID/Key live only in the deployment's .env. Without credentials the adapter stays in sandbox/mock mode and connections are sandbox (resolved S-01 Q2).
- Orders arrive by scheduled polling every 10 minutes per live shop, plus the manual Sync orders button; the first sync of a shop pulls orders updated in the last 15 days (resolved S-01 Q3, Q5; docs/adr/001-marketplace-polling-first.md).
- An order containing an item whose SKU is neither mapped for that shop nor a master SKU is not imported; the sync log entry is FAILED and lists the unmapped SKUs; the next sync imports it once the SKU is mapped (resolved S-01 Q4). An external SKU is never attached to an unrelated catalog product.
- For an order already imported, a status change on the marketplace updates the OMS status and adds a history entry "Synced from <CHANNEL>"; items and amounts are not overwritten (resolved S-01 Q6).
- Stock push is manual (Push stock) and covers mapped listings only; pushed quantity = on hand minus reserved, summed over all warehouses, never below 0 (resolved S-01 Q7).
- Import listings creates a product and variants per Shopee listing (master SKU = seller SKU) and the mappings; an existing master SKU is only mapped; listings without a seller SKU are reported for manual mapping (resolved S-01 Q8).
- Owner and Manager connect and disconnect shops, map SKUs, import listings and push stock; other roles may view /channels and run Sync orders (resolved S-01 Q10).
- Simulate webhook and retrying a stock push are Owner and Manager actions too; retrying an order sync is open to every role. The role is the user's current membership role in the organization, not the role at sign-in. On /channels the management controls show only to Owner and Manager; Sync orders and the logs show to every role.
- Webhooks: the signature is checked on the raw request body; a wrong or missing signature is rejected with 401 when the channel has a secret configured; unsigned webhooks are accepted only in sandbox mode (no secret). Shopee signs the configured push URL plus "|" plus the raw body (unverified against Shopee docs).
- A webhook is processed only for the connection whose channel and shop id match the event; an event with no shop id or no matching shop is IGNORED with a reason, never attached to another organization's shop.
- Sync logs and webhook events are visible only to members of the organization owning the matching shop.
- Simulate webhook works only on sandbox connections and is hidden on live shops (resolved S-01 Q9).
- A shop (channel + shop id) belongs to one organization: POST /channels/connect answers 409 when another organization already holds it. A simulated webhook is routed to the connection that queued it (its id travels in the payload), not to the oldest connection with that shop id.
- Shopee requests are signed with the partner key (HMAC-SHA256); the host follows SHOPEE_ENV (test, also when empty; or live), and SHOPEE_API_HOST overrides it. Any other SHOPEE_ENV value stops the API at start. Errors and logs never contain the partner key, signatures, authorization codes or tokens.
- Startup safety: when Shopee credentials (SHOPEE_PARTNER_ID or SHOPEE_PARTNER_KEY) are set and ENCRYPTION_KEY is missing, empty or the .env.example value, the API refuses to start; without Shopee credentials the development fallback key stays.
- Without Shopee credentials, connecting a Shopee shop keeps returning sandbox tokens with no outgoing request; with credentials the authorization code is exchanged with Shopee for real shop tokens.
- Connect Shopee shop (OAuth): only Owner and Manager start Shopee's authorization and finish it; the button shows only to them. The authorization state is good once, for 10 minutes, and only for the user and organization that started it; an unknown, expired, used or foreign state is refused with 400 and nothing is exchanged. A shop held by another organization answers 409. A Shopee rejection of the code answers 502 with Shopee's error code and no secret. Without Shopee credentials both steps answer 400. The connected shop is live (not sandbox), named from Shopee's shop info, or `Shopee shop <id>` when that cannot be read; no token ever leaves the API.
- Live Shopee shop tokens are refreshed automatically: every 30 minutes, tokens expiring within 90 minutes (or already expired) are renewed and the new refresh token is stored. When Shopee refuses the refresh the shop becomes EXPIRED and a FAILED REFRESH_TOKEN log names Shopee's error code; a temporary failure (no answer, 429, 5xx) leaves it CONNECTED and retries at the next check. An EXPIRED shop shows a notice instead of Sync orders and Push stock; Owner and Manager see Reconnect, which runs Connect Shopee shop again and makes the same shop CONNECTED with fresh tokens.

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| AC-1 | A user of organization A never sees webhook events of shops connected only by organization B in GET /channels/logs | T-001 |
| AC-2 | A webhook with a valid signature over the raw body is accepted even when the raw body differs from re-serialized JSON | T-001 |
| AC-3 | A webhook with a missing, wrong or wrong-length signature is rejected with 401 when the channel's secret is configured | T-001 |
| AC-4 | A webhook without a shop id, or for a shop no organization has connected, is IGNORED and creates no order | T-001 |
| AC-5 | Simulate webhook on a live connection answers 400 and queues nothing | T-001 |
| AC-6 | The Shopee client uses the test host for SHOPEE_ENV test, empty or unset, the live host for live (any case), SHOPEE_API_HOST when set, and refuses any other SHOPEE_ENV value | T-002 |
| AC-7 | Public and shop requests carry a lowercase hex HMAC-SHA256 sign over partner id, path, timestamp (and access token and shop id for shop calls); the authorize URL holds the matching sign and the encoded redirect with state | T-002 |
| AC-8 | Exchanging an authorization code and refreshing a token send the signed request with the documented body and return access token, new refresh token and expiry (now + expire_in) | T-002 |
| AC-9 | Shop requests put the common params and sign in the query; GET params go in the query, POST params in the JSON body | T-002 |
| AC-10 | A Shopee error answer, a non-2xx status or a network failure throws an error with the code and request id and no secret; a non-numeric shop id or missing credentials fail before any request | T-002 |
| AC-11 | Without Shopee credentials the Shopee adapter returns sandbox tokens with no HTTP request; with credentials it returns the client's tokens | T-002 |
| AC-12 | With Shopee credentials set and ENCRYPTION_KEY missing, empty or the example value, the API refuses to start; otherwise tokens encrypt and decrypt | T-002 |
| AC-13 | POST /channels/connect answers 409 when another organization already holds the same channel and shop id | T-001 |
| AC-14 | Order staff, Warehouse staff and Accountant get 403 on connect, map SKU, remove mapping, push stock and simulate webhook, and nothing is written or queued; Owner and Manager keep the previous behavior | T-003 |
| AC-15 | Every role can list channels, read the logs and run Sync orders | T-003 |
| AC-16 | Retrying a PUSH_INVENTORY log answers 403 for roles other than Owner and Manager; retrying a SYNC_ORDERS log works for every role | T-003 |
| AC-17 | A user whose token says Owner but whose membership is another role, or who has no membership in the organization, gets 403 on the Owner/Manager endpoints | T-003 |
| AC-18 | Starting the Shopee authorization stores a one-time state for 10 minutes bound to the caller's organization and user; a callback with an unknown, expired, used or foreign state answers 400 and exchanges nothing | T-004 |
| AC-19 | Roles other than Owner and Manager get 403 on starting and finishing the Shopee authorization, and nothing is stored, exchanged or written | T-004 |
| AC-20 | A valid callback creates or updates a live (isSandbox false) CONNECTED connection with encrypted tokens and the Shopee shop name (fallback `Shopee shop <id>`); the answer holds no token field | T-004 |
| AC-21 | The callback answers 409 for a shop held by another organization, 502 without secrets when Shopee rejects the code, and 400 for both steps without Shopee credentials | T-004 |
| AC-22 | /channels/callback/shopee posts the callback once and returns to /channels with a success toast, or shows the error with a link back; Connect Shopee shop shows only to Owner and Manager | T-004 |
| AC-23 | When the refresh run finds a live CONNECTED Shopee shop whose tokenExpiresAt is within 90 minutes, already past, or null then it calls Shopee's refresh with the decrypted refresh token and shop id and stores the new access token and the new refresh token (encrypted) and the new tokenExpiresAt, with status still CONNECTED; shops expiring later than 90 minutes, sandbox shops, EXPIRED shops, other channels and shops without a refresh token are not refreshed | T-005 |
| AC-24 | When Shopee refuses the refresh (an error code, or a 4xx answer) then that shop becomes EXPIRED and one FAILED log row with jobType REFRESH_TOKEN, the shop's organization and connection, and Shopee's error code is written; neither the row nor the logger output contains the refresh token, the access token or the partner key; the other due shops are still refreshed | T-005 |
| AC-25 | When the refresh fails with a timeout, a network error, a 429 or a 5xx answer then the shop stays CONNECTED with its old tokens, no log row is written, and the next run tries again | T-005 |
| AC-26 | When the connection's refresh token changed between the read and the write (a Reconnect meanwhile) then the refresh run neither overwrites the new tokens nor marks the shop EXPIRED | T-005 |
| AC-27 | When an Owner or Manager opens /channels with an EXPIRED Shopee shop then that card shows the EXPIRED badge in red, the notice "Shopee authorization expired. An Owner or Manager must reconnect the shop.", a Reconnect button and no Sync Orders, Push Stock or Simulate Webhook button, and clicking Reconnect posts /channels/shopee/authorize and sends the browser to the returned url; when an Order staff member opens it then the card shows the badge and the notice but no Reconnect button, and CONNECTED cards keep the green badge and their buttons; when the logs list a FAILED REFRESH_TOKEN row then it shows no Retry button, while FAILED SYNC_ORDERS and PUSH_INVENTORY rows still show Retry | T-005 |

## API and data
- GET /channels/logs: `{ syncLogs, webhookEvents }`, both limited to the caller's organization (webhook events matched by channel and shop id of the organization's connections).
- POST /webhooks/shopee|tiktok|lazada: 200 `{ ok, deduplicated, webhookEventId }`; 401 on a bad signature.
- POST /channels/:id/simulate-webhook: 400 for a live (isSandbox false) connection.
- POST /channels/connect: 409 when the channel + shop id is held by another organization.
- POST /channels/shopee/authorize: 201 `{ url }` (Shopee authorize URL with the state in the redirect); 400 without Shopee credentials; 403 for roles other than Owner and Manager.
- POST /channels/shopee/callback `{ code, shopId, state }`: 201 `{ id, channel, shopId, shopName, status, isSandbox, tokenExpiresAt }`; 400 bad input, bad state or no credentials; 403 other roles; 409 shop held by another organization; 502 Shopee rejected the code.
- 403 for roles other than Owner and Manager: POST /channels/connect, POST /channels/:id/listings, DELETE /channels/listings/:listingId, POST /channels/:id/push-inventory, POST /channels/:id/simulate-webhook, POST /channels/logs/:id/retry of a PUSH_INVENTORY log. Open to every role: GET /channels, GET /channels/logs, POST /channels/:id/sync-orders, retry of a SYNC_ORDERS log.
- Env: SHOPEE_PARTNER_ID, SHOPEE_PARTNER_KEY, SHOPEE_ENV (test | live), SHOPEE_API_HOST (optional host override, no trailing slash), SHOPEE_REDIRECT_URL, SHOPEE_PUSH_URL; ENCRYPTION_KEY must be a real secret when Shopee credentials are set.
