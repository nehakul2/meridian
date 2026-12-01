/**
 * MER-113: fund a visitor's wallet for the public demo with devnet SOL and Meridian test USDC.
 * Neha runs it on the devnet ops machine (the only place the mint authority lives), from a
 * separate clone of main, with DEVNET_DIR pointing at the existing `.devnet` folder:
 *
 *   make fund-devnet WALLET=<address> [USDC=1000] [SOL=0.5]
 *
 * It only ever loads the automation payer key, which is the test USDC mint authority, and never
 * creates a key: a missing key or one that is not the recorded mint authority is refused, so a
 * wrong DEVNET_DIR cannot quietly generate a new payer.
 */
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TxSender } from "../../services/automation/src/chain/client.js";
import { ixFund } from "./cluster.js";
import type { DeploymentRecord } from "./deploy.js";
import { loadKeypair } from "./keys.js";
import { ata, ixCreateAta, ixMintTo } from "./spl.js";

export const MAX_USDC = 10_000;
export const MAX_SOL = 2;
const MICRO = 1_000_000n;

export interface FundRequest { wallet: string; usdc: number; sol: number }

export class FundRefused extends Error {}

/** Parses and caps the request; throws FundRefused with a message for the operator. */
export function parseFundRequest(env: { WALLET?: string; USDC?: string; SOL?: string }): FundRequest {
  const wallet = (env.WALLET ?? "").trim();
  try {
    if (!PublicKey.isOnCurve(new PublicKey(wallet).toBytes())) throw new Error("off curve");
  } catch {
    throw new FundRefused(`WALLET must be a wallet address (got "${wallet}")`);
  }
  const usdc = Number(env.USDC ?? "1000");
  const sol = Number(env.SOL ?? "0.5");
  if (!Number.isInteger(usdc) || usdc < 0 || usdc > MAX_USDC) throw new FundRefused(`USDC must be a whole number from 0 to ${MAX_USDC}`);
  if (!Number.isFinite(sol) || sol < 0 || sol > MAX_SOL) throw new FundRefused(`SOL must be from 0 to ${MAX_SOL}`);
  if (usdc === 0 && sol === 0) throw new FundRefused("nothing to send: USDC and SOL are both 0");
  return { wallet, usdc, sol };
}

/** Loads the mint authority from DEVNET_DIR/keys without ever creating it. */
export function loadMintAuthority(devnetDir: string, rec: DeploymentRecord): Keypair {
  const path = join(devnetDir, "keys", "automation-payer.json");
  if (!existsSync(path)) throw new FundRefused(`${path} not found: set DEVNET_DIR to the ops machine's existing .devnet folder`);
  const kp = loadKeypair(path);
  if (kp.publicKey.toBase58() !== rec.usdcMintAuthority) {
    throw new FundRefused(`${path} is ${kp.publicKey.toBase58()}, not the test USDC mint authority ${rec.usdcMintAuthority}`);
  }
  return kp;
}

/** One transaction: SOL transfer, the wallet's USDC account (idempotent), and the mint. */
export function fundInstructions(payer: Keypair, rec: DeploymentRecord, req: FundRequest) {
  const owner = new PublicKey(req.wallet);
  const mint = new PublicKey(rec.usdcMint);
  const ixs = [];
  if (req.sol > 0) ixs.push(ixFund(payer, owner, Math.round(req.sol * LAMPORTS_PER_SOL)));
  if (req.usdc > 0) {
    ixs.push(ixCreateAta(payer.publicKey, owner, mint));
    ixs.push(ixMintTo(mint, ata(owner, mint), payer.publicKey, BigInt(req.usdc) * MICRO));
  }
  return ixs;
}

export async function fundWallet(o: { sender: TxSender; payer: Keypair; record: DeploymentRecord; req: FundRequest; log: (m: string) => void }) {
  const sig = await o.sender.send(fundInstructions(o.payer, o.record, o.req), [o.payer]);
  o.log(`sent ${o.req.sol} SOL and ${o.req.usdc} test USDC to ${o.req.wallet}: https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  return sig;
}
