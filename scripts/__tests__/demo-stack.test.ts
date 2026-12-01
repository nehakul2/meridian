// MER-110 public demo stack (deployments/demo): keyless public tier only, one origin behind Caddy
// with /v1/admin blocked, public browser values only, devnet only.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { GENESIS } from "../devnet/guard.js";

const root = join(__dirname, "../..");
const demo = join(root, "deployments/demo");
const read = (f: string) => readFileSync(join(demo, f), "utf8");
const compose = read("compose.yml");
const caddy = read("Caddyfile");
const web = read("web.Dockerfile");
const publicEnv = read("public.env");
const devnet = JSON.parse(readFileSync(join(root, "deployments/devnet.json"), "utf8"));

/** Top-level service blocks of compose.yml, by name. */
function services(): Map<string, string> {
  const body = compose.slice(compose.indexOf("\nservices:\n") + 11, compose.indexOf("\nvolumes:\n"));
  const out = new Map<string, string>();
  for (const block of body.split(/\n(?=  [a-z][a-z0-9-]*:\n)/)) {
    const name = /^ {2}([a-z][a-z0-9-]*):/.exec(block)?.[1];
    if (name) out.set(name, block);
  }
  return out;
}

const envLines = (s: string) => s.split("\n").filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const);

describe("demo stack (MER-110)", () => {
  it("runs the public read tier only: no Automation scheduler, agents, monitor or assistant", () => {
    const names = [...services().keys()].sort();
    expect(names).toEqual(["api", "balances", "guard", "indexer", "migrate", "pg-writer", "postgres", "prices", "redis", "txb", "web", "ws"]);
    // The Automation image is used for its migrate command only.
    expect(services().get("migrate")).toMatch(/entrypoint: \["sh", "\/bootstrap\.sh"\]/);
  });

  it("gives no service a keypair, key path, admin signer or ops token", () => {
    const all = compose + publicEnv + read(".env.example");
    expect(all).not.toMatch(/KEYPAIR|\.devnet|keys\/|OPS_AGENT_TOKEN|ADMIN_AUTHORITY/);
    expect(Object.fromEntries(envLines(publicEnv))).toMatchObject({ ADMIN_SIGNERS: "", OPS_AGENTS: "" });
    expect(envLines(read(".env.example")).map(([k]) => k).sort()).toEqual(["DEMO_HOST", "HELIUS_DEVNET_URL", "HERMES_API_KEY", "JWT_SECRET", "PG_PASSWORD"]);
    for (const [k, v] of envLines(read(".env.example"))) expect(v, k).toBe("");
  });

  it("publishes ports from Caddy only", () => {
    for (const [name, block] of services()) {
      if (name === "web") expect(block).toMatch(/ports: \["80:80", "443:443"/);
      else expect(block, name).not.toMatch(/\bports:/);
    }
  });

  it("starts nothing that reads the chain before the devnet guard passes", () => {
    for (const name of ["indexer", "balances", "prices", "txb"]) {
      const block = services().get(name)!;
      expect(block.includes("guard: { condition: service_completed_successfully }") || block.includes("<<: *chain_deps"), name).toBe(true);
    }
  });

  it("routes one origin by path in Caddy and never serves /v1/admin", () => {
    expect(caddy).toMatch(/@admin path \/v1\/admin \/v1\/admin\/\*\n\thandle @admin \{\n\t\trespond "Not found" 404/);
    const routes = [...caddy.matchAll(/handle (\S+) \{\n\t\treverse_proxy (\S+)/g)].map((m) => [m[1], m[2]]);
    expect(routes).toEqual([["/v1/tx/*", "txb:8081"], ["/v1/ws", "ws:8082"], ["/v1/*", "api:8080"]]);
    // The admin block comes before every proxy route, so it wins.
    expect(caddy.indexOf("handle @admin")).toBeLessThan(caddy.indexOf("handle /v1/tx/*"));
    expect(caddy).toMatch(/root \* \/srv/);
  });

  it("bakes only public values into the app: demo host, public devnet RPC, devnet chain, assistant off", () => {
    expect(web).toMatch(/NEXT_PUBLIC_API_URL=https:\/\/\$\{DEMO_HOST\}/);
    expect(web).toMatch(/NEXT_PUBLIC_WS_URL=wss:\/\/\$\{DEMO_HOST\}\/v1\/ws/);
    expect(web).toMatch(/NEXT_PUBLIC_RPC_URL=https:\/\/api\.devnet\.solana\.com/);
    expect(web).toMatch(/NEXT_PUBLIC_CHAIN=solana:devnet/);
    expect(web).toMatch(/NEXT_PUBLIC_ASSISTANT_ENABLED=0/);
    expect(web).not.toMatch(/HELIUS|HERMES_API_KEY|JWT_SECRET|PG_PASSWORD/);
    expect(services().get("web")).toContain(`USDC_MINT: ${devnet.usdcMint}`);
  });

  it("uses the devnet deployment's public addresses", () => {
    const env = Object.fromEntries(envLines(publicEnv));
    expect(env).toMatchObject({
      MERIDIAN_PROGRAM_ID: devnet.programId, PROGRAM_ID: devnet.programId, USDC_MINT: devnet.usdcMint,
      FEE_VAULT: devnet.feeVault, BOND_VAULT: devnet.bondVault, MARKET_CREATOR: devnet.roles.marketCreator,
    });
    expect(Number(env.PX_INTERVAL_MS)).toBeGreaterThanOrEqual(5000);
  });

  it("names no mainnet URL anywhere in the stack", () => {
    for (const f of ["compose.yml", "Caddyfile", "web.Dockerfile", "public.env", ".env.example", "guard.sh", "bootstrap.sh", "status.sh"]) {
      expect(read(f), f).not.toMatch(/main-?net/i);
    }
  });

  it("keeps keys and local state out of every image's build context", () => {
    const ignore = readFileSync(join(root, ".dockerignore"), "utf8").split("\n");
    for (const p of [".devnet", ".localnet", "**/keys", "**/*-keypair.json", "**/.env", "**/node_modules"]) expect(ignore).toContain(p);
  });
});

describe("demo devnet guard (guard.sh)", () => {
  async function guard(genesis: string | null) {
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(genesis && body.includes("getGenesisHash") ? JSON.stringify({ jsonrpc: "2.0", id: 1, result: genesis }) : "{}");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/?api-key=secret-in-url`;
    try {
      const r = await promisify(execFile)("sh", [join(demo, "guard.sh")], { env: { PATH: process.env.PATH, HELIUS_DEVNET_URL: url } });
      return { code: 0, out: r.stdout + r.stderr };
    } catch (e) {
      const err = e as { code: number; stdout: string; stderr: string };
      return { code: err.code, out: err.stdout + err.stderr };
    } finally {
      srv.close();
    }
  }

  it("passes on devnet's genesis hash", async () => {
    expect(await guard(GENESIS.devnet)).toMatchObject({ code: 0 });
  });

  it("refuses mainnet, testnet and no answer, without printing the RPC URL", async () => {
    for (const g of [GENESIS.mainnet, GENESIS.testnet, null]) {
      const r = await guard(g);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/refusing to start/);
      expect(r.out).not.toContain("secret-in-url");
    }
  });
});
