import { Router } from "express";
import Redis from "ioredis";
import { env } from "../config/env";
import { pool } from "../db/pool";
import { AppError } from "../lib/errors";
import { requireAuth } from "../middleware/auth";

export const trackRouter = Router();

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function computeSnapshot(orderId: string) {
  const res = await pool.query(
    `SELECT o.id, o.status, o.assigned_rider_id, o.pickup_lat, o.pickup_lng,
            o.dropoff_lat, o.dropoff_lng, o.updated_at,
            r.lat AS rider_lat, r.lng AS rider_lng, r.last_seen_at AS rider_last_seen_at
     FROM orders o
     LEFT JOIN users r ON r.id = o.assigned_rider_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (!res.rowCount) return null;

  const row = res.rows[0] as {
    id: string;
    status: string;
    assigned_rider_id: string | null;
    pickup_lat: number;
    pickup_lng: number;
    dropoff_lat: number;
    dropoff_lng: number;
    updated_at: string;
    rider_lat: number | null;
    rider_lng: number | null;
    rider_last_seen_at: string | null;
  };

  let etaMinutes = 25;
  if (row.status === "DELIVERED") {
    etaMinutes = 0;
  } else if (row.rider_lat !== null && row.rider_lng !== null) {
    const targetLat = row.status === "PICKED_UP" ? row.dropoff_lat : row.pickup_lat;
    const targetLng = row.status === "PICKED_UP" ? row.dropoff_lng : row.pickup_lng;
    const distKm = haversineKm(row.rider_lat, row.rider_lng, targetLat, targetLng);
    const speedKmh = 20;
    const legMinutes = Math.max(1, Math.round((distKm / speedKmh) * 60));
    const afterPickupKm =
      row.status === "PICKED_UP"
        ? 0
        : haversineKm(row.pickup_lat, row.pickup_lng, row.dropoff_lat, row.dropoff_lng);
    etaMinutes = legMinutes + Math.round((afterPickupKm / speedKmh) * 60);
  }

  return {
    order_id: row.id,
    status: row.status,
    assigned_rider_id: row.assigned_rider_id,
    rider_location:
      row.rider_lat !== null && row.rider_lng !== null
        ? { lat: row.rider_lat, lng: row.rider_lng, last_seen_at: row.rider_last_seen_at }
        : null,
    eta_minutes: etaMinutes,
    updated_at: row.updated_at,
  };
}

trackRouter.get("/:id/track", requireAuth, async (req, res, next) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const initial = await computeSnapshot(id);
    if (!initial) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);

    const sub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    const channel = `order:track:${id}`;

    const onMessage = async (_ch: string, message: string) => {
      try {
        const snap = await computeSnapshot(id);
        res.write(
          `event: update\ndata: ${JSON.stringify({ event: JSON.parse(message), snapshot: snap })}\n\n`
        );
      } catch {
        // Ignore transient write errors on closed stream
      }
    };

    await sub.subscribe(channel);
    sub.on("message", onMessage);

    const interval = setInterval(async () => {
      try {
        const snap = await computeSnapshot(id);
        if (snap) {
          res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
        }
      } catch {
        // Ignore poll errors
      }
    }, 5000);

    req.on("close", () => {
      clearInterval(interval);
      sub.removeListener("message", onMessage);
      void sub.unsubscribe(channel).finally(() => sub.quit());
      res.end();
    });
  } catch (err) {
    next(err);
  }
});
