// MER-111 demo data bootstrap (deployments/demo/bootstrap.sh): migrations, calendar for this year
// and next, every devnet ticker inserted (foreign keys for historical TickerDays) with only the
// demo tickers enabled. Runs through the Automation CLI, never its scheduler.
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const demo = join(root, "deployments/demo");
const compose = readFileSync(join(demo, "compose.yml"), "utf8");
const devnet = JSON.parse(readFileSync(join(root, "deployments/devnet.json"), "utf8"));

/** Runs bootstrap.sh with a fake `node` that records each Automation CLI call. */
async function run(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "demo-boot-"));
  const log = join(dir, "calls");
  writeFileSync(join(dir, "node"), `#!/bin/sh\nshift\necho "TICKERS=\${TICKERS:-} $*" >> "${log}"\n`);
  chmodSync(join(dir, "node"), 0o755);
  const r = await promisify(execFile)("sh", [join(demo, "bootstrap.sh")], { env: { PATH: `${dir}:${process.env.PATH}`, ...env } });
  return { out: r.stdout, calls: readFileSync(log, "utf8").trim().split("\n") };
}

describe("demo bootstrap (MER-111)", () => {
  it("migrates, loads two calendar years, then the devnet tickers with only TSLA enabled by default", async () => {
    const year = new Date().getUTCFullYear();
    const { calls, out } = await run();
    expect(calls).toEqual([
      "TICKERS= migrate",
      `TICKERS= calendar-load ${year}`,
      `TICKERS= calendar-load ${year + 1}`,
      "TICKERS=TSLA tickers-load /deploy/devnet.json",
    ]);
    expect(out).toMatch(/tickers enabled TSLA/);
  });

  it("enables the tickers named in DEMO_TICKERS", async () => {
    const { calls } = await run({ DEMO_TICKERS: "TSLA,QQQ" });
    expect(calls.at(-1)).toBe("TICKERS=TSLA,QQQ tickers-load /deploy/devnet.json");
  });

  it("is wired as the migrate one-shot that every reader of Postgres waits for", () => {
    expect(compose).toMatch(/entrypoint: \["sh", "\/bootstrap\.sh"\]/);
    expect(compose).toMatch(/"\.\.\/devnet\.json:\/deploy\/devnet\.json:ro"/);
    expect(compose).toMatch(/DEMO_TICKERS: \$\{DEMO_TICKERS:-TSLA\}/);
    const waiting = compose.match(/migrate: \{ condition: service_completed_successfully \}/g) ?? [];
    expect(waiting.length).toBeGreaterThanOrEqual(3); // chain readers (anchor), pg-writer, api
  });

  it("never runs the Automation scheduler: every call names a CLI command", () => {
    const src = readFileSync(join(demo, "bootstrap.sh"), "utf8");
    const calls = [...src.matchAll(/^\s*(?:TICKERS=\S+ )?cli (\S+)/gm)].map((m) => m[1]);
    expect(calls).toEqual(["migrate", "calendar-load", "calendar-load", "tickers-load"]);
  });

  it("loads every ticker the devnet program was configured with, each with a 32-byte feed id", () => {
    expect(Object.keys(devnet.tickers)).toContain("TSLA");
    for (const [sym, feed] of Object.entries(devnet.tickers)) expect(feed, sym).toMatch(/^[0-9a-f]{64}$/);
  });

  it("status.sh checks the public app, the health route and that /v1/admin is blocked", () => {
    const s = readFileSync(join(demo, "status.sh"), "utf8");
    expect(s).toMatch(/\/v1\/health/);
    expect(s).toMatch(/\/v1\/admin\/backfill/);
    expect(s).toMatch(/\[ "\$admin" = 404 \]/);
  });
});
