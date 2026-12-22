import crypto from "crypto";
import { pool } from "../db/pool";
import { redis } from "../lib/redis";

const OFFER_TTL_SECONDS = 30;
const LOCK_TTL_MS = 10_000;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getCandidateRiders(lat: number, lng: number, excludedIds: string[]): Promise<string[]> {
  try {
    const raw = (await redis.georadius(
      "riders:geo",
      lng,
      lat,
      8,
      "km",
      "ASC",
      "COUNT",
      30
    )) as unknown[];
    const ids = raw.map((item) => String(item)).filter((id) => !excludedIds.includes(id));
    const onlineIds: string[] = [];
    for (const id of ids) {
      const online = await redis.exists(`rider:online:${id}`);
      if (online === 1) onlineIds.push(id);
    }
    if (onlineIds.length > 0) return onlineIds;
  } catch {
    // Fallback to Postgres if GEO index is empty/unavailable
  }

  const res = await pool.query(
    `SELECT id FROM users
     WHERE role = 'rider'
       AND last_seen_at > NOW() - INTERVAL '60 seconds'
       AND NOT (id = ANY($1::text[]))
     ORDER BY ((lat - $2) * (lat - $2) + (lng - $3) * (lng - $3)) ASC
     LIMIT 20`,
    [excludedIds, lat, lng]
  );
  return res.rows.map((r) => String((r as { id: string }).id));
}

async function dispatchOrder(orderId: string): Promise<void> {
  const lockKey = `dispatch:lock:${orderId}`;
  const acquired = await redis.set(lockKey, "1", "PX", LOCK_TTL_MS, "NX");
  if (!acquired) return;

  try {
    const triedRiders: string[] = [];

    for (let attempt = 0; attempt < 10; attempt++) {
      const orderRes = await pool.query(
        `SELECT id, status, assigned_rider_id, pickup_lat, pickup_lng
         FROM orders WHERE id = $1`,
        [orderId]
      );
      if (!orderRes.rowCount) return;

      const order = orderRes.rows[0] as {
        status: string;
        assigned_rider_id: string | null;
        pickup_lat: number;
        pickup_lng: number;
      };
      if (order.assigned_rider_id || order.status !== "READY") return;

      const candidates = await getCandidateRiders(order.pickup_lat, order.pickup_lng, triedRiders);
      let chosenRider: string | null = null;

      for (const riderId of candidates) {
        const capRes = await pool.query(
          `SELECT u.capacity,
                  (SELECT COUNT(*)::int FROM orders o
                   WHERE o.assigned_rider_id = u.id AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')) AS active_cnt
           FROM users u WHERE u.id = $1`,
          [riderId]
        );
        const row = capRes.rows[0] as { capacity: number; active_cnt: number } | undefined;
        if (row && row.active_cnt < row.capacity) {
          chosenRider = riderId;
          break;
        }
        triedRiders.push(riderId);
      }

      if (!chosenRider) {
        await sleep(2000);
        continue;
      }

      triedRiders.push(chosenRider);
      const offerId = `off_${crypto.randomUUID().slice(0, 10)}`;

      await pool.query(
        `INSERT INTO dispatch_offers (offer_id, order_id, rider_id, status, expires_at)
         VALUES ($1, $2, $3, 'PENDING', NOW() + ($4 || ' seconds')::interval)`,
        [offerId, orderId, chosenRider, OFFER_TTL_SECONDS]
      );

      await sleep(OFFER_TTL_SECONDS * 1000);

      const checkOffer = await pool.query(
        `SELECT status FROM dispatch_offers WHERE offer_id = $1`,
        [offerId]
      );
      const offerStatus = (checkOffer.rows[0] as { status: string } | undefined)?.status;
      if (offerStatus === "ACCEPTED") return;

      await pool.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE offer_id = $1 AND status = 'PENDING'`,
        [offerId]
      );
    }
  } finally {
    await redis.del(lockKey);
  }
}

export function startDispatchWorker(): void {
  const loop = async () => {
    while (true) {
      try {
        const item = await redis.brpop("dispatch:queue", 5);
        if (!item) continue;
        const payload = JSON.parse(item[1]) as { order_id?: string };
        if (payload.order_id) {
          void dispatchOrder(payload.order_id).catch((err) => {
            console.error("Dispatch error for order", payload.order_id, err);
          });
        }
      } catch (err) {
        console.error("Dispatch queue loop error:", err);
        await sleep(1000);
      }
    }
  };
  void loop();
}
