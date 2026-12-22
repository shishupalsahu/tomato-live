# Architecture — Tomato Live

## System Diagram

```text
Client / Automated Tests
   ├── POST /api/eval/actors        ──▶ PostgreSQL (users + JWT)
   ├── POST /api/orders             ──▶ PostgreSQL (idempotency_keys + orders)
   ├── POST /api/payments/webhook   ──▶ HMAC verify + payment_events + PLACED->ACCEPTED
   ├── POST /api/orders/:id/status  ──▶ State machine + Redis LPUSH dispatch:queue
   ├── POST /api/riders/:id/location──▶ Redis GEO + 60s TTL + PostgreSQL snapshot
   ├── GET  /api/orders/:id/track   ──▶ SSE + Redis Pub/Sub + Haversine ETA
   └── POST /api/support/ask        ──▶ Grounded DB lookup + delay classifier

Background Worker (dispatchWorker.ts)
   └── BRPOP dispatch:queue ──▶ Redis NX lock ──▶ 30s offer TTL ──▶ FOR UPDATE accept
