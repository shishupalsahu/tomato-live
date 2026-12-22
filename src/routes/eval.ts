import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import { env } from "../config/env";
import { pool } from "../db/pool";
import { AppError } from "../lib/errors";
import { signActorToken } from "../middleware/auth";

export const evalRouter = Router();

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(500),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitter(coord: number, delta = 0.01): number {
  const offset = (Math.random() * 2 - 1) * delta;
  return Number((coord + offset).toFixed(6));
}

evalRouter.post("/actors", async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw new AppError(404, "NOT_FOUND", "Eval hooks are disabled");
    }

    const parsed = actorsSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid actors payload", parsed.error.flatten());
    }

    const { riders, restaurants, customers, near, rider_capacity } = parsed.data;
    const client = await pool.connect();

    const createdRiders: Array<{ id: string; token: string; capacity: number }> = [];
    const createdRestaurants: Array<{ id: string; token: string }> = [];
    const createdCustomers: Array<{ id: string; token: string }> = [];

    try {
      await client.query("BEGIN");

      for (let i = 0; i < riders; i++) {
        const id = `rider_${crypto.randomUUID().slice(0, 8)}`;
        const lat = jitter(near.lat, 0.02);
        const lng = jitter(near.lng, 0.02);

        await client.query(
          `INSERT INTO users (id, role, name, capacity, lat, lng, last_seen_at)
           VALUES ($1, 'rider', $2, $3, $4, $5, NOW())`,
          [id, `Rider ${i + 1}`, rider_capacity, lat, lng]
        );

        createdRiders.push({
          id,
          token: signActorToken({ id, role: "rider", capacity: rider_capacity }),
          capacity: rider_capacity,
        });
      }

      for (let i = 0; i < restaurants; i++) {
        const id = `rest_${crypto.randomUUID().slice(0, 8)}`;
        const lat = jitter(near.lat, 0.015);
        const lng = jitter(near.lng, 0.015);

        await client.query(
          `INSERT INTO users (id, role, name, capacity, lat, lng, last_seen_at)
           VALUES ($1, 'restaurant', $2, 1, $3, $4, NOW())`,
          [id, `Restaurant ${i + 1}`, lat, lng]
        );

        createdRestaurants.push({
          id,
          token: signActorToken({ id, role: "restaurant" }),
        });
      }

      for (let i = 0; i < customers; i++) {
        const id = `cust_${crypto.randomUUID().slice(0, 8)}`;
        const lat = jitter(near.lat, 0.03);
        const lng = jitter(near.lng, 0.03);

        await client.query(
          `INSERT INTO users (id, role, name, capacity, lat, lng, last_seen_at)
           VALUES ($1, 'customer', $2, 1, $3, $4, NOW())`,
          [id, `Customer ${i + 1}`, lat, lng]
        );

        createdCustomers.push({
          id,
          token: signActorToken({ id, role: "customer" }),
        });
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    res.status(201).json({
      riders: createdRiders,
      restaurants: createdRestaurants,
      customers: createdCustomers,
    });
  } catch (err) {
    next(err);
  }
});
