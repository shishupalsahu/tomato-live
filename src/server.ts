import express from "express";
import cors from "cors";
import swaggerUi from "swagger-ui-express";
import { env } from "./config/env";
import { checkDbConnection } from "./db/pool";
import { checkRedisConnection } from "./lib/redis";
import { errorHandler } from "./lib/errors";
import { evalRouter } from "./routes/eval";
import { paymentsRouter } from "./routes/payments";
import { ordersRouter } from "./routes/orders";
import { ridersRouter } from "./routes/riders";
import { trackRouter } from "./routes/track";
import { supportRouter } from "./routes/support";
import { startDispatchWorker } from "./workers/dispatchWorker";

const app = express();

app.use(cors());
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  })
);

const openApiSpec = {
  openapi: "3.0.0",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description: "Order dispatch, live tracking, payments webhook, and AI support backend",
  },
  paths: {
    "/health": { get: { summary: "Health check" } },
    "/api/eval/actors": { post: { summary: "Create test actors and JWT tokens" } },
    "/api/payments/webhook": { post: { summary: "Signed payment webhook" } },
    "/api/orders": { post: { summary: "Create idempotent order" } },
    "/api/orders/{id}": { get: { summary: "Fetch order details" } },
    "/api/orders/{id}/status": { post: { summary: "Transition order status" } },
    "/api/riders/{id}/location": { post: { summary: "Ingest rider location ping" } },
    "/api/riders/{id}/offers": { get: { summary: "List pending rider offers" } },
    "/api/riders/{id}/offers/{offerId}/accept": { post: { summary: "Accept dispatch offer" } },
    "/api/orders/{id}/track": { get: { summary: "SSE live order tracking stream" } },
    "/api/support/ask": { post: { summary: "Grounded AI order support" } },
  },
};
app.get("/", (_req, res) => {
  res.json({
    service: "tomato-live",
    status: "ok",
    health: "/health",
    docs: "/docs",
  });
});

app.get("/health", async (_req, res) => {
  try {
    await checkDbConnection();
    await checkRedisConnection();
    res.status(200).json({ status: "ok" });
  } catch (err) {
    res.status(503).json({ status: "degraded", error: String(err) });
  }
});

app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.use("/api/eval", evalRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/orders", trackRouter);
app.use("/api/riders", ridersRouter);
app.use("/api/support", supportRouter);

app.use(errorHandler);

app.listen(env.PORT, () => {
  console.log(`tomato-live listening on port ${env.PORT}`);
  startDispatchWorker();
});
