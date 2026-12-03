# 001 · Marketplace orders arrive by polling first

Status: accepted

## Context
Real Shopee shops must feed orders into OMS now. Push webhooks need a stable public HTTPS URL registered in the Shopee app console; development runs on localhost behind a tunnel whose URL changes. Shopee's order list API is queried by time window (at most 15 days per call, unverified).

## Decision
Orders come in by a scheduled BullMQ sync every 10 minutes per live shop, using the shop's last successful sync time as the window start (first sync: 15 days back), plus the manual Sync orders button. Push webhooks are an optional fast path added once a stable domain exists; both paths go through the same idempotent ingest keyed on organization and external order id.

## Consequences
- New orders appear with up to 10 minutes delay until push webhooks are added.
- Ingest must be idempotent and update status of existing orders, since polling and webhooks may see the same order many times.
- Each live shop costs one API call batch per interval; marketplace rate limits (unverified) bound how far the interval can be lowered.
