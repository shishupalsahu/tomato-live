import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import { env } from "../config/env";
import { pool } from "../db/pool";
import { AppError } from "../lib/errors";

export const paymentsRouter = Router();

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.coerce.number().nonnegative(),
  }),
});

function verifySignature(rawBody: Buffer | undefined, signatureHeader: string | undefined): void {
  if (!rawBody || !signatureHeader) {
    throw new AppError(401, "INVALID_SIGNATURE", "Missing webhook signature or raw body");
  }

  const parts = signatureHeader.split(",");
  const tPart = parts.find((p) => p.startsWith("t="));
  const v1Part = parts.find((p) => p.startsWith("v1="));

  if (!tPart || !v1Part) {
    throw new AppError(401, "INVALID_SIGNATURE", "Malformed X-Signature header");
  }

  const timestamp = Number(tPart.slice(2));
  const providedSig = v1Part.slice(3);

  if (!Number.isFinite(timestamp)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Invalid timestamp in X-Signature");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > 300) {
    throw new AppError(401, "STALE_SIGNATURE", "Webhook timestamp outside allowed window");
  }

  const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
  const expectedSig = crypto
    .createHmac("sha256", env.WEBHOOK_SECRET)
    .update(signedPayload)
    .digest("hex");

  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook HMAC mismatch");
  }
}

paymentsRouter.post("/webhook", async (req, res, next) => {
  try {
    const rawBody = (req as typeof req & { rawBody?: Buffer }).rawBody;
    const sigHeader = req.header("X-Signature");
    verifySignature(rawBody, sigHeader);

    const parsed = webhookSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid webhook payload", parsed.error.flatten());
    }

    const { id: eventId, type, data } = parsed.data;
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT event_id FROM payment_events WHERE event_id = $1`,
        [eventId]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        await client.query("COMMIT");
        res.status(200).json({ status: "duplicate_ignored", event_id: eventId });
        return;
      }

      const orderRes = await client.query(
        `SELECT id, status, total FROM orders WHERE id = $1 FOR UPDATE`,
        [data.order_id]
      );
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found for webhook");
      }

      await client.query(
        `INSERT INTO payment_events (event_id, order_id, event_type, amount)
         VALUES ($1, $2, $3, $4)`,
        [eventId, data.order_id, type, data.amount]
      );

      const order = orderRes.rows[0] as { id: string; status: string; total: string };
      let nextStatus = order.status;

      if (type === "payment.succeeded" && order.status === "PLACED") {
        nextStatus = "ACCEPTED";
        await client.query(
          `UPDATE orders SET status = 'ACCEPTED', updated_at = NOW() WHERE id = $1`,
          [order.id]
        );
        await client.query(
          `INSERT INTO order_events (order_id, event_type, payload)
           VALUES ($1, 'ORDER_ACCEPTED', $2::jsonb)`,
          [order.id, JSON.stringify({ payment_event_id: eventId, amount: data.amount })]
        );
      }

      await client.query("COMMIT");
      res.status(200).json({
        status: "processed",
        event_id: eventId,
        order_id: order.id,
        order_status: nextStatus,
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
});
