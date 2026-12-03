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
- Webhooks: the signature is checked on the raw request body; a wrong or missing signature is rejected with 401 when the channel has a secret configured; unsigned webhooks are accepted only in sandbox mode (no secret). Shopee signs the configured push URL plus "|" plus the raw body (unverified against Shopee docs).
- A webhook is processed only for the connection whose channel and shop id match the event; an event with no shop id or no matching shop is IGNORED with a reason, never attached to another organization's shop.
- Sync logs and webhook events are visible only to members of the organization owning the matching shop.
- Simulate webhook works only on sandbox connections and is hidden on live shops (resolved S-01 Q9).

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| AC-1 | A user of organization A never sees webhook events of shops connected only by organization B in GET /channels/logs | T-001 |
| AC-2 | A webhook with a valid signature over the raw body is accepted even when the raw body differs from re-serialized JSON | T-001 |
| AC-3 | A webhook with a missing, wrong or wrong-length signature is rejected with 401 when the channel's secret is configured | T-001 |
| AC-4 | A webhook without a shop id, or for a shop no organization has connected, is IGNORED and creates no order | T-001 |
| AC-5 | Simulate webhook on a live connection answers 400 and queues nothing | T-001 |

## API and data
- GET /channels/logs: `{ syncLogs, webhookEvents }`, both limited to the caller's organization (webhook events matched by channel and shop id of the organization's connections).
- POST /webhooks/shopee|tiktok|lazada: 200 `{ ok, deduplicated, webhookEventId }`; 401 on a bad signature.
- POST /channels/:id/simulate-webhook: 400 for a live (isSandbox false) connection.
- Env: SHOPEE_PARTNER_ID, SHOPEE_PARTNER_KEY, SHOPEE_ENV (test | live), SHOPEE_REDIRECT_URL, SHOPEE_PUSH_URL.
