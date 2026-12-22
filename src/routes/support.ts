import { Router } from "express";
import { z } from "zod";
import { pool } from "../db/pool";
import { AppError } from "../lib/errors";
import { requireAuth } from "../middleware/auth";

export const supportRouter = Router();

const askSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1),
});

function classifyDelay(status: string, assignedRiderId: string | null, ageMinutes: number) {
  if (status === "DELIVERED") {
    return { is_late: false, category: "NONE", reason: "Order has already been delivered." };
  }
  if (status === "CANCELLED") {
    return { is_late: false, category: "CANCELLED", reason: "Order was cancelled." };
  }
  if (status === "READY" && !assignedRiderId && ageMinutes > 5) {
    return {
      is_late: true,
      category: "RIDER_AVAILABILITY",
      reason: "Order is READY but waiting for an available rider offer acceptance.",
    };
  }
  if (status === "PLACED" && ageMinutes > 3) {
    return {
      is_late: true,
      category: "PAYMENT_OR_ACCEPTANCE",
      reason: "Order is still PLACED awaiting payment confirmation or restaurant acceptance.",
    };
  }
  if (ageMinutes > 25) {
    return {
      is_late: true,
      category: "TRANSIT_OR_PREP_DELAY",
      reason: "Order elapsed time exceeds normal SLA threshold.",
    };
  }
  return { is_late: false, category: "ON_TRACK", reason: "Order is within expected SLA." };
}

supportRouter.post("/ask", requireAuth, async (req, res, next) => {
  try {
    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid support request", parsed.error.flatten());
    }

    const { order_id, question } = parsed.data;

    // Grounded tool call: read real order & rider state from DB
    const orderRes = await pool.query(
      `SELECT o.id, o.status, o.total, o.assigned_rider_id, o.created_at, o.updated_at,
              r.lat AS rider_lat, r.lng AS rider_lng, r.last_seen_at AS rider_last_seen_at
       FROM orders o
       LEFT JOIN users r ON r.id = o.assigned_rider_id
       WHERE o.id = $1`,
      [order_id]
    );

    if (!orderRes.rowCount) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found; cannot answer from real data");
    }

    const order = orderRes.rows[0] as {
      id: string;
      status: string;
      total: string;
      assigned_rider_id: string | null;
      created_at: string;
      updated_at: string;
      rider_lat: number | null;
      rider_lng: number | null;
      rider_last_seen_at: string | null;
    };

    const ageMinutes = Math.max(
      0,
      Math.round((Date.now() - new Date(order.created_at).getTime()) / 60000)
    );
    const delay = classifyDelay(order.status, order.assigned_rider_id, ageMinutes);

    const riderInfo = order.assigned_rider_id
      ? `assigned to rider ${order.assigned_rider_id}`
      : "not yet assigned to a rider";

    const answer = `Order ${order.id} is currently ${order.status} and ${riderInfo}. ${delay.reason}`;

    res.status(200).json({
      order_id: order.id,
      question,
      answer,
      grounded_facts: {
        status: order.status,
        total: Number(order.total),
        assigned_rider_id: order.assigned_rider_id,
        rider_location:
          order.rider_lat !== null && order.rider_lng !== null
            ? { lat: order.rider_lat, lng: order.rider_lng, last_seen_at: order.rider_last_seen_at }
            : null,
        age_minutes: ageMinutes,
      },
      delay_classification: delay,
    });
  } catch (err) {
    next(err);
  }
});
