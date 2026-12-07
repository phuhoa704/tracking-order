# Sign-in

Agreed business behavior of sign-in. Overwrite on change. No tasks, no history.

## Goal
Sign-in resists password guessing: repeated failures for one email and bursts from one IP address are refused with a generic message, and the login page shows it, and the API refuses to start with a weak JWT_SECRET.

## Rules and decisions
- 5 failed sign-ins for one email within 15 minutes lock that email for 15 minutes (resolved S-02 Q3). The window is fixed from the first attempt; at the 5th attempt the lock is set to last 15 minutes again.
- Emails are matched after trimming and lowercasing, so letter case and surrounding spaces share one count.
- More than 20 sign-in requests per minute from one IP address are refused, whatever the emails (resolved S-02 Q3). A refused IP request does not count against the email.
- Both refusals answer 429 with the message "Too many sign-in attempts. Try again later." The text is the same whether or not the email has an account. The Vietnamese UI shows "Quá nhiều lần thử đăng nhập. Vui lòng thử lại sau."; the English UI shows the message verbatim.
- A locked email is refused even with the right password.
- Counting happens before the password check (one atomic Redis script per key), so parallel requests cannot try more than 5 passwords. A locked email is refused before any user lookup or password hashing.
- A wrong password or unknown email answers 401 as before and leaves its count. A successful sign-in clears that email's failure count.
- Counters live in Redis on the BullMQ connection (resolved S-02 Q3); the schema does not change. Redis keys hold a hash of the email, never the email.
- Redis down: sign-in fails (fail closed); Redis is already required by BullMQ.
- Client IP address: the browser reaches the API only through the web proxy, which forwards the rightmost entry of the incoming `X-Forwarded-For` header. The API trusts that header only from the proxy addresses in `API_TRUST_PROXY` (comma-separated: `loopback`, `uniquelocal`, IPs or CIDRs; default `loopback`, also when blank); a request from any other peer is counted by its own socket address. An invalid value stops the API at start.
- JWT_SECRET: every check runs on the trimmed value. Shopee credentials are set when SHOPEE_PARTNER_ID or SHOPEE_PARTNER_KEY is non-blank after trimming. A blank secret and the former built-in value `dev-oms-vietnam-super-secret-jwt-key-32chars` are always refused; the `.env.example` value is refused only while Shopee credentials are set, so a copied `.env.example` still starts the API for local development. With Shopee credentials set the secret needs at least 32 characters; without them there is no length rule. An accepted secret is used exactly as given (untrimmed), so tokens already issued stay valid. No error message contains the value.
- Known limit: when the web app is exposed without a reverse proxy that sets `X-Forwarded-For`, a client can choose the address that is counted; the per-email lock still holds.

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| AC-1 | When 5 sign-ins for one email have failed within 15 minutes, then the next POST /auth/login for that email answers 429 with message "Too many sign-in attempts. Try again later.", also with the right password, and neither the user lookup nor bcrypt runs for it | T-016 |
| AC-2 | When an email with no account gets 5 failed sign-ins, then the 6th answers the same 429 status and body as for an existing account; emails that differ only in letter case or surrounding spaces share one count | T-016 |
| AC-3 | When the counters are written, then the email counter expires 900 s after its first attempt and is set to 900 s again at its 5th attempt, and the IP counter expires 60 s after its first request | T-016 |
| AC-4 | When a sign-in succeeds after 4 failures for that email, then its count is cleared and 5 further failures are needed before the 429 | T-016 |
| AC-5 | When more than 20 sign-in requests come from one IP address within a minute (any emails), then the 21st and later answer 429 with the same message without counting their emails, while a request from another address is answered normally (401 for a wrong password) | T-016 |
| AC-6 | When `API_TRUST_PROXY` is unset or blank, then the trusted proxy setting is `loopback` and a request from a loopback peer is counted under its X-Forwarded-For address; when `API_TRUST_PROXY` names an address other than the peer, then the header is ignored and the peer address is counted | T-016 |
| AC-7 | When counters are stored, then their Redis keys are `auth:login:ip:<address>` and `auth:login:email:<sha256 hex of the trimmed lowercased email>` and no key contains the email | T-016 |
| AC-8 | When 21 POST requests reach http://localhost:3030/api/auth/login with one random 203.0.113.x X-Forwarded-For address and a new unknown email each, then the 21st answers 429 with "Too many sign-in attempts. Try again later.", and a following request with another 203.0.113.x address answers 401 | T-016 |
| AC-9 | When the login page signs in 5 times with a new unknown email and a wrong password, then each shows "Invalid email or password" and the 6th shows "Too many sign-in attempts. Try again later."; with the Vietnamese UI the 6th shows "Quá nhiều lần thử đăng nhập. Vui lòng thử lại sau." | T-016 |
| AC-10 | When JWT_SECRET is unset, blank or whitespace only, or its trimmed value is the former built-in value (also with surrounding spaces, a tab or a line break), or its trimmed value is the `.env.example` value while SHOPEE_PARTNER_ID or SHOPEE_PARTNER_KEY is non-blank, then the API refuses to start: the secret check, the JWT strategy and the JWT module each throw an error that names JWT_SECRET and contains neither the value nor its trimmed form | T-017 |
| AC-11 | When Shopee credentials are set and the trimmed JWT_SECRET has fewer than 32 characters (also 31 characters padded with spaces to 40), then the API refuses to start with `JWT_SECRET must be at least 32 characters when Shopee credentials are set`, without the value | T-017 |
| AC-12 | When Shopee credentials are set and the trimmed JWT_SECRET has 32 characters or more and is not refused by AC-10 (exactly 32 characters; 32 characters with a leading and a trailing space), then the secret is used exactly as given: the JWT strategy starts and a token signed by the JWT module verifies with that value and not with the value plus one character | T-017 |
| AC-13 | When SHOPEE_PARTNER_ID and SHOPEE_PARTNER_KEY are both unset or blank, then a short non-blank secret (16 characters) and the `.env.example` value are used exactly as given and the API starts | T-017 |

## API and data
- POST /auth/login: 200 with token as before; 401 for a wrong password or unknown email; 429 `{ statusCode: 429, message: "Too many sign-in attempts. Try again later." }` for a locked email or an IP over its limit.
- Redis keys: `auth:login:ip:<address>` (counter, 60 s) and `auth:login:email:<sha256 hex of the trimmed lowercased email>` (counter, 900 s). No database table.
- Environment: `API_TRUST_PROXY` (default `loopback`), `JWT_SECRET` (required; rules above).
