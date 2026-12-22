import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import { pool } from "../db/pool";
import { redis } from "../lib/redis";
import { AppError } from "../lib/errors";
import { requireAuth, requireRole } from "../middleware/auth";

export const ordersRouter = Router();

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  total: z.coerce.number().positive(),
  pickup: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  dropoff: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
});

const statusSchema = z.object({
  status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
});

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  PLACED: ["CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

function hashBody(body: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

ordersRouter.post("/", requireAuth, requireRole("customer", "admin"), async (req, res, next) => {
  try {
    const idempotencyKey = req.header("Idempotency-Key");
    if (!idempotencyKey) {
      throw new AppError(400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required");
    }

    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid order payload", parsed.error.flatten());
    }

    const actorId = req.user!.id;
    const endpoint = "POST /api/orders";
    const reqHash = hashBody(parsed.data);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const idem = await client.query(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE key = $1 AND actor_id = $2 AND endpoint = $3`,
        [idempotencyKey, actorId, endpoint]
      );

      if (idem.rowCount && idem.rowCount > 0) {
        const row = idem.rows[0] as {
          request_hash: string;
          response_status: number;
          response_body: unknown;
        };
        if (row.request_hash !== reqHash) {
          throw new AppError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key reused with different payload");
        }
        await client.query("COMMIT");
        res.status(row.response_status).json(row.response_body);
        return;
      }

      const orderId = `ord_${crypto.randomUUID().slice(0, 10)}`;
      const { restaurant_id, total, pickup, dropoff } = parsed.data;

      const insertRes = await client.query(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, status, total,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
        )
        VALUES ($1, $2, $3, 'PLACED', $4, $5, $6, $7, $8)
        RETURNING id, customer_id, restaurant_id, assigned_rider_id, status, total,
                  pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, created_at`,
        [orderId, actorId, restaurant_id, total, pickup.lat, pickup.lng, dropoff.lat, dropoff.lng]
      );

      const orderRow = insertRes.rows[0] as {
        id: string;
        customer_id: string;
        restaurant_id: string;
        assigned_rider_id: string | null;
        status: string;
        total: string;
      };

      const body = {
        id: orderRow.id,
        status: orderRow.status,
        total: Number(orderRow.total),
        customer_id: orderRow.customer_id,
        restaurant_id: orderRow.restaurant_id,
        assigned_rider_id: orderRow.assigned_rider_id,
      };

      await client.query(
        `INSERT INTO idempotency_keys (key, actor_id, endpoint, request_hash, response_status, response_body)
         VALUES ($1, $2, $3, $4, 201, $5::jsonb)`,
        [idempotencyKey, actorId, endpoint, reqHash, JSON.stringify(body)]
      );

      await client.query(
        `INSERT INTO order_events (order_id, event_type, payload)
         VALUES ($1, 'ORDER_PLACED', $2::jsonb)`,
        [orderId, JSON.stringify({ total: body.total })]
      );

      await client.query("COMMIT");
      res.status(201).json(body);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

ordersRouter.get("/:id", requireAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `SELECT id, customer_id, restaurant_id, assigned_rider_id, status, total,
              pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, updated_at
       FROM orders WHERE id = $1`,
      [id]
    );

    if (!result.rowCount || result.rowCount === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    const row = result.rows[0] as {
      id: string;
      customer_id: string;
      restaurant_id: string;
      assigned_rider_id: string | null;
      status: string;
      total: string;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      updated_at: string;
    };

    res.status(200).json({
      id: row.id,
      status: row.status,
      total: Number(row.total),
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      assigned_rider_id: row.assigned_rider_id,
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
      updated_at: row.updated_at,
    });
  } catch (err) {
    next(err);
  }
});

ordersRouter.post(
  "/:id/status",
  requireAuth,
  requireRole("restaurant", "rider", "admin"),
  async (req, res, next) => {
    try {
      const parsed = statusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid status payload", parsed.error.flatten());
      }

      const { id } = req.params;
      const nextStatus = parsed.data.status;
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        const existingRes = await client.query(
          `SELECT id, status, total FROM orders WHERE id = $1 FOR UPDATE`,
          [id]
        );
        if (!existingRes.rowCount || existingRes.rowCount === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
        }

        const currentStatus = (existingRes.rows[0] as { status: string }).status;
        const allowed = ALLOWED_TRANSITIONS[currentStatus] ?? [];
        if (!allowed.includes(nextStatus)) {
          throw new AppError(
            409,
            "INVALID_TRANSITION",
            `Cannot transition order from ${currentStatus} to ${nextStatus}`
          );
        }

        const updatedRes = await client.query(
          `UPDATE orders
           SET status = $1,
               ready_at = CASE WHEN $1 = 'READY' THEN NOW() ELSE ready_at END,
               updated_at = NOW()
           WHERE id = $2
           RETURNING id, status, total, assigned_rider_id`,
          [nextStatus, id]
        );

        await client.query(
          `INSERT INTO order_events (order_id, event_type, payload)
           VALUES ($1, 'STATUS_CHANGED', $2::jsonb)`,
          [id, JSON.stringify({ from: currentStatus, to: nextStatus })]
        );

        await client.query("COMMIT");

        if (nextStatus === "READY") {
          await redis.lpush("dispatch:queue", JSON.stringify({ order_id: id, enqueued_at: Date.now() }));
        }

        const row = updatedRes.rows[0] as {
          id: string;
          status: string;
          total: string;
          assigned_rider_id: string | null;
        };

        res.status(200).json({
          id: row.id,
          status: row.status,
          total: Number(row.total),
          assigned_rider_id: row.assigned_rider_id,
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
