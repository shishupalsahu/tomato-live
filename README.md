# Tomato Live

Race-condition-safe backend for high-volume food delivery order dispatch, signed payment webhooks, live SSE tracking, 60s-TTL rider geo-ingestion, and grounded AI support built with Node.js, TypeScript, Express, PostgreSQL (Supabase), and Redis (Upstash).

## Features

- **Role-Based Auth & Eval Actors:** JWT authentication with test actor seeding (`POST /api/eval/actors`).
- **Idempotent Order Creation:** `Idempotency-Key` support backed by PostgreSQL (`idempotency_keys`).
- **Signed Payment Webhooks:** Timestamped HMAC signature verification (`t=...,v1=...`), Zod payload validation, replay deduplication (`payment_events`), and `PLACED -> ACCEPTED` transition.
- **Order State Machine:** Strict status transitions (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus `CANCELLED`) with audit trail (`order_events`).
- **Async Dispatch & Locking:** Queue-based dispatch worker with Redis locks, 30s offer TTLs, and PostgreSQL row-level locking (`FOR UPDATE`) to prevent double assignment.
- **Rider Geo Tracking & SSE ETA:** Location pings stored in Redis GEO (60s TTL) + PostgreSQL snapshots, live SSE stream, and Haversine ETA calculations.
- **Grounded AI Support:** Order/delay lookup endpoint (`POST /api/support/ask`) backed by live DB state.
- **API Docs:** Interactive OpenAPI/Swagger UI at `/docs`.

## Live Deployment

- **Base URL:** https://tomato-live-em9p.onrender.com
- **Health Check:** https://tomato-live-em9p.onrender.com/health
- **API Docs (Swagger):** https://tomato-live-em9p.onrender.com/docs

> Note: Hosted on Render's free tier, so the first request after inactivity may take 30–60 seconds to wake up.


## Setup

1. Install dependencies:
   ```bash
   npm install

2. Configure environment variables (.env):
   ```bash
   PORT=3000
   NODE_ENV=development
   JWT_SECRET=your_jwt_secret
   DATABASE_URL=postgresql://[...pooler.supabase.com:6543/postgres?sslmode=require](https://...pooler.supabase.com:6543/postgres?sslmode=require)
   REDIS_URL=rediss://default:<token>@<host>.upstash.io:6379
   WEBHOOK_SECRET=whsec_aiopen_r2_test
   ENABLE_EVAL_HOOKS=true


3. Apply database schema:
   ```bash
   Run src/db/schema.sql inside the Supabase SQL Editor. 

4. Start in development mode 
   ```bash
   npm run dev

5. Build and run for production:
   ```bash
   npm run build
   npm start

## Key Endpoints
- GET /health — DB & Redis health check
- GET /docs — API documentation
- POST /api/eval/actors — Seed test riders, restaurants, and customers
- POST /api/orders — Create order (requires Idempotency-Key)
- GET /api/orders/:id — Fetch order details
- POST /api/orders/:id/status — Advance order status
- POST /api/payments/webhook — Signed payment webhook (X-Signature: t=<ts>,v1=<hex>)
- POST /api/riders/:id/location — Update rider coordinates
- GET /api/riders/:id/offers — List pending dispatch offers
- POST /api/support/ask — Grounded order delay/support answer

## Architecture
See ARCHITECTURE.md for system diagrams, data models, and concurrency trade-offs.
