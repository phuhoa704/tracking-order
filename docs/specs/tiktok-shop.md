# Live TikTok Shop connection

Agreed business behavior of the feature. Overwrite on change. No tasks, no history.

## Goal
An Owner or Manager connects a real Vietnamese TikTok Shop to OMS; its orders arrive through the same idempotent ingest as Shopee orders, without wrong or cross-tenant data and without exposing TikTok credentials or tokens.

## Rules and decisions
- Vietnamese shops only (resolved S-05 Q2): a shop of another region is refused at connect with a message; other regions come later.
- Docs source (resolved S-05 Q1): every TikTok host, path, parameter, header, signature rule, token lifetime and limit comes from the TikTok Shop Partner Center docs (developer guide https://partner.tiktokshop.com/docv2/page/tts-developer-guide and the pages docs/architecture.md "Marketplace live mode" names); anything not yet checked there stays marked unverified.
- Credentials: the app key, app secret and service id live only in the deployment's .env (TIKTOK_APP_KEY, TIKTOK_APP_SECRET, TIKTOK_SERVICE_ID). App key and app secret are set together or not at all: with only one of them the API refuses to start, with a message naming the variables and never their values.
- With TikTok app key and secret set, the API also refuses to start without a secret ENCRYPTION_KEY (blank or the .env.example value) or with a JWT_SECRET that is the .env.example value or shorter than 32 characters, as with Shopee credentials, because real TikTok tokens are stored encrypted.
- Without TikTok app key and secret, TikTok runs in sandbox mode as before: every TikTok shop gets the sample order on Sync orders and Push stock answers in sandbox mode, and no call reaches TikTok. With them, sandbox TikTok shops keep exactly that sandbox behavior.
- A live (not sandbox) TikTok shop, with app key and secret set, never gets made-up data: while the live order fetch or stock push is not built, its Sync orders ends FAILED with "TikTok Shop order fetch is not available yet" and its Push stock with "TikTok Shop stock push is not available yet", and no listing's last pushed stock changes.
- The seller authorization link needs the app's service id; without it the link cannot be made and the answer says TikTok Shop is not configured. The redirect URL is set on the app in Partner Center (the OMS page /channels/callback/tiktok), not sent in the link.
- TikTok errors, logs and stored texts never carry the app secret, access or refresh tokens, authorization codes, signatures or a request URL; TikTok's own error code, request id and one-line message may be kept.
- Connecting a shop: only an Owner or a Manager can start the TikTok authorization and finish it; other roles are refused. The link carries a one-time state that works once, within 10 minutes, and only for the same user and organization that started it; a refused or reused state connects nothing and asks to start again from Channels.
- When TikTok sends the seller back, OMS exchanges TikTok's code once, reads the shops the authorization covers and connects the one Vietnamese shop (region VN) as a live, connected TikTok Shop under its TikTok name. Its tokens are stored encrypted and never shown. Authorizing the same shop again replaces its tokens and connects it again.
- An authorization that covers no Vietnamese shop is refused with "Only Vietnamese TikTok shops can be connected"; one that covers more than one Vietnamese shop is refused with "TikTok Shop authorization failed: more than one Vietnamese shop". A shop already connected by another organization is refused with "This shop is already connected by another organization". In every refusal nothing is stored.
- A TikTok code that was already used or has expired answers "TikTok authorization code expired or already used. Start again from Channels."; any other TikTok failure answers "TikTok Shop authorization failed: <TikTok error code>". Nothing is stored and the seller starts again.
- Without TikTok app key and secret, Connect TikTok Shop answers "TikTok Shop credentials are not configured"; with them but without the service id, it answers "TikTok Shop service id is not configured" and no authorization starts.
- A live TikTok shop is connected only through Connect TikTok Shop, with the tokens TikTok issues: adding a TikTok shop by hand (shop id and name) always makes a sandbox shop that never calls TikTok, and asking for a live one that way is refused with "Live TikTok shops are connected with Connect TikTok Shop".
- On /channels, Owners and Managers see Connect TikTok Shop next to Connect Shopee shop; it sends them to TikTok's authorization page, or shows why it cannot start (TikTok Shop not configured). Other roles do not see it.
- TikTok sends the seller back to /channels/callback/tiktok, which finishes the connection once and returns to /channels with "TikTok Shop <name> connected"; when it fails it shows the reason and a link back to Channels. A refusal on TikTok's side, or a return without an authorization code, connects nothing and asks to start again from Channels.
- An expired live TikTok shop shows "TikTok Shop authorization expired. An Owner or Manager must reconnect the shop." and, for Owners and Managers, Reconnect, which starts the same authorization; a sandbox TikTok shop has no Reconnect.

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| 1 | Every TikTok Open API call is signed as the TikTok docs say, sends the shop access token only in the x-tts-access-token header and goes to the documented Open API host | T-046 |
| 2 | Exchanging an authorization code and refreshing a token use the documented token server and fields; token expiry times are read as dates, not durations | T-046 |
| 3 | A TikTok error answer becomes an error naming TikTok's code and request id, never a secret, token, code, signature or URL | T-046 |
| 4 | Only one of TIKTOK_APP_KEY and TIKTOK_APP_SECRET set: the API does not start; with both set, a missing ENCRYPTION_KEY or weak JWT_SECRET stops it too | T-046 |
| 5 | Without app key and secret every TikTok shop stays in sandbox mode; with them sandbox shops are unchanged and live shops get no made-up orders or pushes | T-046 |
| 6 | An Owner or Manager gets a TikTok authorization link with a one-time state bound to them; other roles are refused | T-047 |
| 7 | Finishing the authorization connects the authorized Vietnamese shop as a live connected TikTok Shop with encrypted tokens, and the answer carries no token | T-047 |
| 8 | A state that is unknown, expired, already used, or issued to another user or organization is refused before any TikTok call | T-047 |
| 9 | No Vietnamese shop, more than one, a shop held by another organization, or a TikTok failure connects nothing and answers a message without secrets | T-047 |
| 10 | Without app key and secret, or without the service id, Connect TikTok Shop answers that TikTok Shop is not configured and starts nothing | T-047 |
| 11 | A TikTok shop added by hand is always sandbox and never calls TikTok; a live TikTok shop only ever holds tokens issued by TikTok | T-047 |
| 12 | Owners and Managers see Connect TikTok Shop on /channels and are sent to TikTok's authorization page; a refusal to start is shown as a message; other roles do not see it | T-048 |
| 13 | The TikTok callback page finishes the connection once and returns to /channels with a success message, or shows the reason with a way back to Channels | T-048 |
| 14 | A refused authorization or a return without a code connects nothing and asks to start again from Channels | T-048 |
| 15 | An expired live TikTok shop shows a TikTok expiry notice and Reconnect for Owners and Managers; the texts exist in English and Vietnamese | T-048 |

## API and data
- POST /api/channels/tiktok/authorize → { url } (Owner, Manager).
- POST /api/channels/tiktok/callback { code, state } → the connection: id, channel, shopId, shopName, status, isSandbox, tokenExpiresAt (Owner, Manager).
- No new column: shopId is the TikTok shop id; the shop cipher is not stored. Settings: TIKTOK_APP_KEY, TIKTOK_APP_SECRET, TIKTOK_SERVICE_ID (.env.example, README.md).
- Web: /channels (Connect TikTok Shop, Reconnect on expired live TikTok shops) and /channels/callback/tiktok (posts code and state to POST /api/channels/tiktok/callback).
