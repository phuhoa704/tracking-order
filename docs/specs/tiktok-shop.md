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

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| 1 | Every TikTok Open API call is signed as the TikTok docs say, sends the shop access token only in the x-tts-access-token header and goes to the documented Open API host | T-046 |
| 2 | Exchanging an authorization code and refreshing a token use the documented token server and fields; token expiry times are read as dates, not durations | T-046 |
| 3 | A TikTok error answer becomes an error naming TikTok's code and request id, never a secret, token, code, signature or URL | T-046 |
| 4 | Only one of TIKTOK_APP_KEY and TIKTOK_APP_SECRET set: the API does not start; with both set, a missing ENCRYPTION_KEY or weak JWT_SECRET stops it too | T-046 |
| 5 | Without app key and secret every TikTok shop stays in sandbox mode; with them sandbox shops are unchanged and live shops get no made-up orders or pushes | T-046 |

## API and data
- No new endpoint or column. Settings: TIKTOK_APP_KEY, TIKTOK_APP_SECRET, TIKTOK_SERVICE_ID (.env.example, README.md).
