// MER-01 make dev: the bootstrap runs against a local validator only (never devnet), and the env
// file it writes points every service at the local stack.
import { describe, expect, it } from "vitest";
import { assertLocal, envFile, PreloadedProgram } from "../dev/bootstrap.js";
import { HermesOracle, RpcCluster } from "../devnet/cluster.js";
import { GENESIS, MainnetRefused } from "../devnet/guard.js";
import type { DeploymentRecord } from "../devnet/deploy.js";

function cluster(url: string, genesis: string) {
  const c = new RpcCluster(url, new HermesOracle({ baseUrl: "https://hermes.example" }), new PreloadedProgram());
  (c.conn as unknown as { getGenesisHash: () => Promise<string> }).getGenesisHash = async () => genesis;
  return c;
}

describe("make dev bootstrap", () => {
  it("accepts only a validator on a loopback host; devnet, testnet and mainnet are refused", async () => {
    await expect(assertLocal(cluster("http://127.0.0.1:18899", "LocalGenesis1111111111111111111111111111111"))).resolves.toBeUndefined();
    await expect(assertLocal(cluster("http://127.0.0.1:18899", GENESIS.devnet))).rejects.toBeInstanceOf(MainnetRefused);
    await expect(assertLocal(cluster("https://api.devnet.solana.com", GENESIS.devnet))).rejects.toThrow(/local validator only/);
    await expect(assertLocal(cluster("http://127.0.0.1:18899", GENESIS.mainnet))).rejects.toBeInstanceOf(MainnetRefused);
    await expect(assertLocal(cluster("http://10.0.0.5:8899", "LocalGenesis1111111111111111111111111111111"))).rejects.toBeInstanceOf(MainnetRefused);
  });

  it("writes an env file for the local ports with key paths, never key material", () => {
    const rec = {
      usdcMint: "Mint1111111111111111111111111111111111111111", feeVault: "Fee11111111111111111111111111111111111111111",
      bondVault: "Bond1111111111111111111111111111111111111111",
      roles: { admin: "Admin111111111111111111111111111111111111111", marketCreator: "Creator1111111111111111111111111111111111111" },
    } as unknown as DeploymentRecord;
    const out = envFile({
      rec, genesis: "G", keysDir: "/repo/.localnet/keys", jwtSecret: "s", adminSigner: "Signer",
      ports: { pg: 55432, redis: 56379, rpc: 18899, api: 18080, txb: 18081, ws: 18082, app: 3100 },
    });
    const env = Object.fromEntries(out.split("\n").filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    expect(env).toMatchObject({
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:55432/meridian", REDIS_URL: "redis://127.0.0.1:56379",
      RPC_URL: "http://127.0.0.1:18899", RPC_WS_URL: "ws://127.0.0.1:18900", USDC_MINT: rec.usdcMint, BOND_VAULT: rec.bondVault,
      MARKET_CREATOR: rec.roles.marketCreator, ADMIN_SIGNERS: "Signer", NEXT_PUBLIC_EXPECTED_GENESIS: "G",
      NEXT_PUBLIC_API_URL: "http://127.0.0.1:18080", SETTLER_KEYPAIR: "/repo/.localnet/keys/settler.json",
    });
    for (const v of Object.values(env)) {
      expect(v).not.toMatch(/^\[/);
      expect(v).not.toMatch(/devnet\.solana\.com|main-?net/i);
    }
  });
});
