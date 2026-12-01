/**
 * MER-01 `make dev`: prepares a local validator that scripts/dev/dev.sh started with the program
 * preloaded (`--upgradeable-program`, the local deployer as upgrade authority). Local only: it
 * refuses any cluster that is not a validator on a loopback host, so it can never touch devnet
 * (the devnet program, its keys and deployments/devnet.json are left alone).
 *
 *   node dist/scripts/dev/bootstrap.js init        Config, test USDC, a demo ticker-day; writes .localnet/env
 *   node dist/scripts/dev/bootstrap.js fund <WALLET>   10 SOL and 1,000 test USDC to a wallet
 *
 * Environment (dev.sh sets these):
 *   DEV_DIR       default .localnet (keys, deployment.json, env)
 *   DEV_RPC_URL   default http://127.0.0.1:18899
 *   DEV_TICKERS   default TSLA (feed ids from deployments/devnet.json, read only)
 *   DEV_STRIKES   cents, default 40000,41000,42000
 *   DEV_HOURS     trading window from now, default 6
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { MeridianChain } from "../../services/automation/src/chain/client.js";
import { PROGRAM_ID } from "../../services/automation/src/chain/idl.js";
import { ata, marketPda, tickerDayPda } from "../../services/automation/src/chain/pdas.js";
import { dateKey, etDate } from "../../services/automation/src/time.js";
import { HermesOracle, RpcCluster, type ProgramDeployer } from "../devnet/cluster.js";
import { deployDevnet, type DeploymentRecord } from "../devnet/deploy.js";
import { MainnetRefused } from "../devnet/guard.js";
import { loadDevnetKeys } from "../devnet/keys.js";
import { ixCreateAta, ixMintTo } from "../devnet/spl.js";

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "programs/meridian/idl/meridian.json"))) return dir;
    dir = dirname(dir);
  }
  throw new Error("repository root not found");
}

/** The program is loaded at validator start, so "deploy" has nothing to do. */
export class PreloadedProgram implements ProgramDeployer {
  async deploy() {
    return { signature: null };
  }
  async dump() {
    return true;
  }
}

/** Throws unless the endpoint is a local validator (never devnet, testnet or mainnet). */
export async function assertLocal(cluster: RpcCluster): Promise<void> {
  await cluster.assertSafe();
  if (cluster.kind !== "local") throw new MainnetRefused(`${cluster.url} is ${cluster.kind}; make dev runs against a local validator only`);
}

/** Every variable the local services read, pointing at the local stack. */
export interface DevPorts { pg: number; redis: number; rpc: number; api: number; txb: number; ws: number; app: number }

export function envFile(o: {
  rec: DeploymentRecord; genesis: string; keysDir: string; ports: DevPorts; jwtSecret: string; adminSigner: string;
}): string {
  const p = o.ports;
  const pg = `postgres://postgres:postgres@127.0.0.1:${p.pg}/meridian`;
  const lines: [string, string][] = [
    ["DATABASE_URL", pg], ["PG_URL", pg], ["PG_READ_URL", pg],
    ["REDIS_URL", `redis://127.0.0.1:${p.redis}`],
    ["RPC_URL", `http://127.0.0.1:${p.rpc}`], ["RPC_WS_URL", `ws://127.0.0.1:${p.rpc + 1}`], ["AUTOMATION_RPC_URL", `http://127.0.0.1:${p.rpc}`],
    ["USDC_MINT", o.rec.usdcMint], ["FEE_VAULT", o.rec.feeVault], ["BOND_VAULT", o.rec.bondVault],
    ["ADMIN_AUTHORITY", o.rec.roles.admin], ["ADMIN_SIGNERS", o.adminSigner], ["MARKET_CREATOR", o.rec.roles.marketCreator],
    ["AUTOMATION_PAYER_KEYPAIR", join(o.keysDir, "automation-payer.json")], ["MARKET_CREATOR_KEYPAIR", join(o.keysDir, "market-creator.json")],
    ["SETTLER_KEYPAIR", join(o.keysDir, "settler.json")],
    ["JWT_SECRET", o.jwtSecret], ["SIWS_DOMAIN", "localhost"],
    ["API_PORT", String(p.api)], ["TXB_PORT", String(p.txb)], ["WS_PORT", String(p.ws)], ["APP_PORT", String(p.app)],
    ["NEXT_PUBLIC_API_URL", `http://127.0.0.1:${p.api}`], ["NEXT_PUBLIC_TXB_URL", `http://127.0.0.1:${p.txb}`],
    ["NEXT_PUBLIC_WS_URL", `ws://127.0.0.1:${p.ws}`], ["NEXT_PUBLIC_RPC_URL", `http://127.0.0.1:${p.rpc}`],
    ["NEXT_PUBLIC_EXPECTED_GENESIS", o.genesis], ["NEXT_PUBLIC_CHAIN", "solana:localnet"], ["NEXT_PUBLIC_USDC_MINT", o.rec.usdcMint],
    ["NEXT_PUBLIC_EXPLORER_CLUSTER", "custom"],
  ];
  return `# Written by make dev (scripts/dev/bootstrap.ts) for the local stack only. Regenerated on every run.\n${lines.map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
}

async function main(argv: string[]): Promise<number> {
  const root = repoRoot();
  const devDir = resolve(root, process.env.DEV_DIR ?? ".localnet");
  const keysDir = join(devDir, "keys");
  const url = process.env.DEV_RPC_URL ?? "http://127.0.0.1:18899";
  const log = (m: string) => console.error(`[bootstrap] ${m}`);
  const cluster = new RpcCluster(url, new HermesOracle({ baseUrl: "https://hermes.pyth.network" }), new PreloadedProgram());
  await assertLocal(cluster);
  const deployerPath = join(keysDir, "deployer.json");
  if (!existsSync(deployerPath)) throw new Error(`${deployerPath} not found: start the stack with make dev (dev.sh creates it)`);
  const keys = loadDevnetKeys(keysDir, deployerPath);
  const recPath = join(devDir, "deployment.json");

  if (argv[0] === "fund") {
    const wallet = new PublicKey(argv[1] ?? "");
    const rec = JSON.parse(readFileSync(recPath, "utf8")) as DeploymentRecord;
    const usdc = new PublicKey(rec.usdcMint);
    await cluster.conn.confirmTransaction(await cluster.conn.requestAirdrop(wallet, 10 * LAMPORTS_PER_SOL), "confirmed");
    await cluster.sender.send([ixCreateAta(keys.payer.publicKey, wallet, usdc), ixMintTo(usdc, ata(wallet, usdc), keys.payer.publicKey, 1_000_000_000n)], [keys.payer]);
    log(`funded ${wallet.toBase58()}: 10 SOL, 1,000 test USDC`);
    return 0;
  }
  if (argv[0] !== "init") {
    log("usage: bootstrap.js init | fund <WALLET>");
    return 2;
  }

  // SOL for the deployer (it funds the role keys) from the local faucet.
  if ((await cluster.lamports(keys.deployer.publicKey)) < 50 * LAMPORTS_PER_SOL) {
    await cluster.conn.confirmTransaction(await cluster.conn.requestAirdrop(keys.deployer.publicKey, 100 * LAMPORTS_PER_SOL), "confirmed");
  }
  const devnet = JSON.parse(readFileSync(join(root, "deployments/devnet.json"), "utf8")) as { tickers: Record<string, string> };
  const tickers = (process.env.DEV_TICKERS ?? "TSLA").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const feeds = Object.fromEntries(tickers.map((t) => {
    const f = devnet.tickers[t];
    if (!f) throw new Error(`no feed id for ${t} in deployments/devnet.json`);
    return [t, f];
  }));
  const previous = existsSync(recPath) ? (JSON.parse(readFileSync(recPath, "utf8")) as DeploymentRecord) : null;
  const rec = await deployDevnet({
    cluster, keys, feeds, previous, commit: "local", programKeypair: PROGRAM_ID,
    soPath: join(root, "target/deploy/meridian.so"), idlPath: join(root, "programs/meridian/idl/meridian.json"),
    funding: { payer: 20, other: 1 }, settings: { disputeWindowS: 60, feeBps: 0 }, log,
  });
  rec.cluster = "local";
  mkdirSync(devDir, { recursive: true });
  writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);

  // A demo trading day, open now, so the app has markets (Automation needs vendor keys and the
  // Pyth receiver, which a plain local validator lacks; see README "Local stack").
  const chain = new MeridianChain(cluster.reader, cluster.sender, { payer: keys.payer, creator: keys.creator, settler: keys.settler });
  const now = await cluster.now();
  const date = dateKey(etDate(now));
  const hours = Number(process.env.DEV_HOURS ?? 6);
  const strikes = (process.env.DEV_STRIKES ?? "40000,41000,42000").split(",").map((s) => BigInt(s.trim()));
  for (const t of tickers) {
    if (!(await cluster.reader.getAccount(tickerDayPda(t, date)))) {
      await chain.createTickerDay(t, date, now - 120, now - 60, now + Math.round(hours * 3600));
      log(`created ticker-day ${t} ${date}, open for ${hours} h`);
    }
    for (const s of strikes) {
      if (!(await cluster.reader.getAccount(marketPda(t, date, s)))) await chain.createStrikeMarket(t, date, s);
    }
    log(`strikes ${strikes.map((s) => `$${Number(s) / 100}`).join(", ")} for ${t}`);
  }

  // An admin wallet for /v1/admin and a demo trader, funded.
  const admin = loadOrCreate(join(keysDir, "dev-admin-signer.json"));
  const demo = loadOrCreate(join(keysDir, "demo-trader.json"));
  const usdc = new PublicKey(rec.usdcMint);
  await cluster.conn.confirmTransaction(await cluster.conn.requestAirdrop(demo.publicKey, 10 * LAMPORTS_PER_SOL), "confirmed");
  await cluster.sender.send([ixCreateAta(keys.payer.publicKey, demo.publicKey, usdc), ixMintTo(usdc, ata(demo.publicKey, usdc), keys.payer.publicKey, 1_000_000_000n)], [keys.payer]);
  const ports = JSON.parse(process.env.DEV_PORTS ?? "{}") as Partial<DevPorts>;
  const jwtPath = join(devDir, "jwt-secret");
  if (!existsSync(jwtPath)) writeFileSync(jwtPath, Buffer.from(Keypair.generate().secretKey.slice(0, 32)).toString("hex"), { mode: 0o600 });
  writeFileSync(join(devDir, "env"), envFile({
    rec, genesis: await cluster.conn.getGenesisHash(), keysDir, jwtSecret: readFileSync(jwtPath, "utf8").trim(), adminSigner: admin.publicKey.toBase58(),
    ports: { pg: 55432, redis: 56379, rpc: 18899, api: 18080, txb: 18081, ws: 18082, app: 3100, ...ports },
  }));
  writeFileSync(join(devDir, "tickers.json"), `${JSON.stringify({ tickers: feeds }, null, 2)}\n`);
  log(`demo trader ${demo.publicKey.toBase58()} (keypair ${join(keysDir, "demo-trader.json")}): 10 SOL, 1,000 USDC`);
  return 0;
}

function loadOrCreate(path: string): Keypair {
  if (existsSync(path)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]));
  const kp = Keypair.generate();
  writeFileSync(path, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  return kp;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    console.error(e);
    process.exit(1);
  });
}
