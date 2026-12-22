import { Router } from "express";
import { z } from "zod";
import { pool } from "../db/pool";
import { redis } from "../lib/redis";
import { AppError } from "../lib/errors";
import { requireAuth, requireRole } from "../middleware/auth";

export const ridersRouter = Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

ridersRouter.post("/:id/location", requireAuth, requireRole("rider", "admin"), async (req, res, next) => {
  try {
    const { id } = req.params;
    if (req.user!.role === "rider" && req.user!.id !== id) {
      throw new AppError(403, "FORBIDDEN", "Cannot update another rider's location");
    }

    const parsed = locationSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid location payload", parsed.error.flatten());
    }

    const { lat, lng } = parsed.data;

   await (redis as any).geoadd("riders:geo", lng, lat, id);
    await redis.set(`rider:online:${id}`, "1", "EX", 60);

    await pool.query(
      `UPDATE users SET lat = $1, lng = $2, last_seen_at = NOW() WHERE id = $3 AND role = 'rider'`,
      [lat, lng, id]
    );

    res.status(200).json({ rider_id: id, lat, lng, online: true });
  } catch (err) {
    next(err);
  }
});

ridersRouter.get("/:id/offers", requireAuth, requireRole("rider", "admin"), async (req, res, next) => {
  try {
    const { id } = req.params;
    if (req.user!.role === "rider" && req.user!.id !== id) {
      throw new AppError(403, "FORBIDDEN", "Cannot view another rider's offers");
    }

    const result = await pool.query(
      `SELECT offer_id, order_id
       FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
       ORDER BY created_at ASC`,
      [id]
    );

    res.status(200).json({ offers: result.rows });
  } catch (err) {
    next(err);
  }
});

ridersRouter.post(
  "/:id/offers/:offerId/accept",
  requireAuth,
  requireRole("rider", "admin"),
  async (req, res, next) => {
    try {
      const { id: riderId, offerId } = req.params;
      if (req.user!.role === "rider" && req.user!.id !== riderId) {
        throw new AppError(403, "FORBIDDEN", "Cannot accept offer for another rider");
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const offerRes = await client.query(
          `SELECT offer_id, order_id, rider_id, status, expires_at
           FROM dispatch_offers
           WHERE offer_id = $1 FOR UPDATE`,
          [offerId]
        );
        if (!offerRes.rowCount || offerRes.rowCount === 0) {
          throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found");
        }

        const offer = offerRes.rows[0] as {
          offer_id: string;
          order_id: string;
          rider_id: string;
          status: string;
          expires_at: string;
        };

        if (offer.rider_id !== riderId) {
          throw new AppError(403, "FORBIDDEN", "Offer belongs to a different rider");
        }
        if (offer.status !== "PENDING" || new Date(offer.expires_at).getTime() <= Date.now()) {
          throw new AppError(409, "OFFER_EXPIRED", "Offer is no longer pending or has expired");
        }

        const orderRes = await client.query(
          `SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE`,
          [offer.order_id]
        );
        if (!orderRes.rowCount || orderRes.rowCount === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
        }

        const order = orderRes.rows[0] as { id: string; status: string; assigned_rider_id: string | null };
        if (order.assigned_rider_id) {
          throw new AppError(409, "ORDER_ALREADY_ASSIGNED", "Order already assigned to another rider");
        }

        const riderRes = await client.query(
          `SELECT capacity FROM users WHERE id = $1 FOR UPDATE`,
          [riderId]
        );
        const capacity = Number((riderRes.rows[0] as { capacity: number } | undefined)?.capacity ?? 2);

        const activeRes = await client.query(
          `SELECT COUNT(*)::int AS cnt
           FROM orders
           WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
          [riderId]
        );
        const activeCount = Number((activeRes.rows[0] as { cnt: number }).cnt);
        if (activeCount >= capacity) {
          throw new AppError(409, "CAPACITY_REACHED", "Rider is already at maximum capacity");
        }

        await client.query(
          `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE offer_id = $1`,
          [offerId]
        );
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'REJECTED'
           WHERE order_id = $1 AND offer_id <> $2 AND status = 'PENDING'`,
          [offer.order_id, offerId]
        );
        await client.query(
          `UPDATE orders SET assigned_rider_id = $1, updated_at = NOW() WHERE id = $2`,
          [riderId, offer.order_id]
        );
        await client.query(
          `INSERT INTO order_events (order_id, event_type, payload)
           VALUES ($1, 'RIDER_ASSIGNED', $2::jsonb)`,
          [offer.order_id, JSON.stringify({ rider_id: riderId, offer_id: offerId })]
        );

        await client.query("COMMIT");

        await redis.publish(
          `order:track:${offer.order_id}`,
          JSON.stringify({ type: "RIDER_ASSIGNED", order_id: offer.order_id, rider_id: riderId })
        );

        res.status(200).json({
          offer_id: offerId,
          order_id: offer.order_id,
          rider_id: riderId,
          status: "ACCEPTED",
        });
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      next(err);
    }
  }
);
