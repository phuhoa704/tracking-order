# 002 · Carrier webhooks authenticate by an OMS secret in the URL

Status: accepted

## Context
POST /webhooks/ghn, /ghtk and /vtp change shipments and move order stock, and accept any caller. GHN, GHTK and Viettel Post signature or token schemes for webhooks are not documented to us (unverified). The web proxy (`apps/web/src/app/api/[...path]/route.ts`) forwards only `authorization`, `content-type`, `accept` and `x-forwarded-for`, and whether each carrier portal can send a custom header is unverified; a webhook URL is the one thing every carrier portal takes.

## Decision
Each carrier connection gets an OMS-made secret (32 random bytes, base64url) carried as the query parameter `token` of its webhook URL. OMS stores only the SHA-256 hash (unique column on CarrierConnection) and finds the connection by that hash; the connection fixes the carrier and the organization whose shipments the call may change. Owner and Manager make or replace it; the URL is shown once.

## Consequences
- Every carrier webhook URL must be registered again in each carrier portal after the URL is made, and again after each replacement.
- The secret travels in the URL, so it can land in access logs of proxies in front of OMS; replacing the URL is the remedy for a leak.
- A carrier-native signature check can be added later beside the token once carrier docs exist; the URL scheme stays.
