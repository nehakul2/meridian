/**
 * Assistant Service entry point (component C10, a separate deployment). Reads only the public
 * API and the Tx Builder over HTTP; owns md:asst:* in Redis and assistant_* in Postgres.
 */
import { Redis } from "ioredis";
import pg from "pg";
import { buildAssistant } from "./app.js";
import { configFromEnv } from "./config.js";
import { HttpEdge } from "./edge.js";
import { ClaudeRunner, ModelRunner } from "./model.js";
import { ReferenceRunner } from "./reference-model.js";
import { PgStore } from "./store.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

async function main() {
  const cfg = configFromEnv();
  const redis = new Redis(need("REDIS_URL"));
  const pool = new pg.Pool({ connectionString: need("ASSISTANT_DATABASE_URL"), max: 8 });
  // ASSISTANT_RUNNER=reference runs the deterministic stand-in (local dev without an API key).
  const runner: ModelRunner = process.env.ASSISTANT_RUNNER === "reference" ? new ReferenceRunner() : new ClaudeRunner(cfg);
  const { app } = await buildAssistant({
    cfg, redis, store: new PgStore(pool), runner, jwtSecret: need("JWT_SECRET"),
    edge: new HttpEdge({ apiUrl: need("API_INTERNAL_URL"), txbUrl: need("TXB_INTERNAL_URL") }),
    logger: true,
  });
  await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8090) });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
