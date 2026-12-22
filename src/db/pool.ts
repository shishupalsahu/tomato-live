import { Pool } from "pg";
import { env } from "../config/env";

const needsSsl =
  env.DATABASE_URL.includes("sslmode=require") ||
  env.DATABASE_URL.includes("neon.tech") ||
  env.NODE_ENV === "production";

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
});

export async function checkDbConnection(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT 1");
  } finally {
    client.release();
  }
}
