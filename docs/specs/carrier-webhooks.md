# Carrier webhooks

Agreed business behavior of the feature. Overwrite on change. No tasks, no history.

## Goal
Only the carrier a shop connected can report tracking events: every carrier connection gets its own secret webhook URL, made and replaced only by Owner and Manager, and carrier connection answers never carry a token or a secret.

## Rules and decisions
- GHN, GHTK and Viettel Post publish no webhook signature details we can check (unverified; resolved S-03 Q2), so OMS makes the secret itself: one secret per carrier connection, carried in the webhook URL as `?token=<secret>` (docs/adr/002-carrier-webhook-token.md). The carrier adapters do not call any carrier API yet; carrier payload field names stay unverified.
- A webhook URL is made by Owner or Manager for one carrier connection of their organization. The secret is 32 random bytes written as 43 base64url characters and is shown once, in the answer that makes it; OMS stores only its SHA-256 hash and the time it was made. Making it again replaces the secret: the earlier URL stops working, and the user registers the new URL in that carrier's portal.
- Every call to POST /webhooks/ghn, /ghtk and /vtp needs `?token=` holding the secret of a connection of that same carrier, sandbox connections included (resolved S-03 Q3); otherwise the answer is 401 "Invalid webhook token" and nothing is read or written. The secret is looked up by its hash only. A connection without a webhook URL accepts no call; demos use Simulate tracking.
- The connection found by the secret fixes the organization: a tracking number of another organization answers 404 like an unknown one. Simulate tracking changes only the shipments of the caller's organization.
- The secret never appears in a log line, an error, a carrier connection answer or the database in clear.
- Carrier connections follow the shop rule (resolved S-01 Q10): only Owner and Manager connect a carrier (POST /shipping/carriers/connect) and make its webhook URL; every role views the carriers on /fulfillment.
- No carrier connection answer (list, connect, webhook URL) carries the carrier API token, encrypted or not, or the stored secret hash.

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| AC-1 | When an Owner or Manager makes the webhook URL of a carrier connection of their organization, then the answer holds the path `/webhooks/<ghn, ghtk or vtp>?token=<43 base64url characters>` and the connection stores only the SHA-256 hex of that secret and the time it was made | T-025 |
| AC-2 | When the webhook URL of a connection is made again, then a different secret is returned and only the new secret's hash is stored | T-025 |
| AC-3 | When the connection is unknown or belongs to another organization, then the answer is 400 "Carrier connection not found" and nothing is written | T-025 |
| AC-4 | When Order staff, Warehouse staff or Accountant make a webhook URL or connect a carrier, then the answer is 403 "Your role may not perform this action" and nothing is written | T-025 |
| AC-5 | When any role lists or connects carriers, then no connection in the answer has an API token or secret hash field | T-025 |
| AC-6 | When POST /webhooks/ghn, /ghtk or /vtp gets the `?token=` secret of that carrier's connection and a payload naming a shipment of the connection's organization, then the answer is 200 `{"ok":true}` and the event is applied to that shipment | T-026 |
| AC-7 | When the token is missing, empty, repeated, malformed, unknown or the secret of a URL made again since, then the answer is 401 "Invalid webhook token", nothing is read or written, and the token never appears in the answer or in logs | T-026 |
| AC-8 | When the secret of one carrier's connection is sent to another carrier's webhook route, then the answer is 401 "Invalid webhook token" and nothing is read or written | T-026 |
| AC-9 | When a valid token comes with a tracking number of a shipment of another organization, then the answer is 404 "Shipment <CARRIER>/<tracking number> not found", the same as for an unknown tracking number, and nothing changes | T-026 |
| AC-10 | When a valid token comes with a payload that names no tracking number, then the answer is 200 `{"ok":true,"ignored":true}` and nothing is read or written | T-026 |
| AC-11 | When any role runs Simulate tracking on a shipment, then the event applies to the caller's organization only and the stock moves behave as before | T-026 |

## API and data
- POST /shipping/carriers/:id/webhook-secret (Owner, Manager): 201 `{ id, carrier, webhookPath, webhookSecretSetAt }`, `webhookPath` = `/webhooks/<carrier in lower case>?token=<secret>` relative to the API prefix `/api`; 400 "Carrier connection not found"; 403 other roles.
- POST /webhooks/ghn|ghtk|vtp?token=<secret> (public, no JWT): 200 `{ ok: true }`, or `{ ok: true, ignored: true }` when the payload names no tracking number; 401 "Invalid webhook token"; 404 "Shipment <CARRIER>/<tracking number> not found". Payload field names stay as the adapters read them (unverified, no carrier docs).
- GET /shipping/carriers (every role) and POST /shipping/carriers/connect (Owner, Manager; 403 other roles): connections with `id, carrier, accountName, shopId, isSandbox, status, webhookSecretSetAt, createdAt, updatedAt`.
- CarrierConnection: `webhookSecretHash` (SHA-256 hex, unique, nullable) and `webhookSecretSetAt` (nullable); both NULL until a webhook URL is made.
