// MER-113 make fund-devnet: caps and checks on the request, mint authority loaded but never
// created, and the transaction run for real in LiteSVM (SOL arrives, USDC account created, test
// USDC minted, idempotent on a second run).
import { Keypair, LAMPORTS_PER_SOL, PublicKey, Signer, Transaction, TransactionInstruction } from "@solana/web3.js";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM, TransactionMetadata } from "litesvm";
import { describe, expect, it } from "vitest";
import type { TxSender } from "../../services/automation/src/chain/client.js";
import type { DeploymentRecord } from "../devnet/deploy.js";
import { FundRefused, fundWallet, loadMintAuthority, MAX_SOL, MAX_USDC, parseFundRequest } from "../devnet/fund.js";
import { ata, ixsCreateMint, MINT_LEN, tokenAmount } from "../devnet/spl.js";

const wallet = Keypair.generate().publicKey.toBase58();

describe("fund-devnet request (MER-113)", () => {
  it("defaults to 1000 USDC and 0.5 SOL", () => {
    expect(parseFundRequest({ WALLET: wallet })).toEqual({ wallet, usdc: 1000, sol: 0.5 });
  });

  it("refuses a bad address, an off-curve address (a PDA), amounts over the caps and an empty request", () => {
    const pda = PublicKey.findProgramAddressSync([Buffer.from("x")], new PublicKey("LAsZhW497YdYdPcpNrjhM5FkJdQiLe4ogrgVAttRvix"))[0].toBase58();
    for (const env of [
      { WALLET: "not-an-address" }, { WALLET: pda }, {},
      { WALLET: wallet, USDC: String(MAX_USDC + 1) }, { WALLET: wallet, USDC: "1.5" }, { WALLET: wallet, USDC: "-1" },
      { WALLET: wallet, SOL: String(MAX_SOL + 0.1) }, { WALLET: wallet, USDC: "0", SOL: "0" },
    ]) expect(() => parseFundRequest(env), JSON.stringify(env)).toThrow(FundRefused);
  });
});

describe("mint authority (MER-113)", () => {
  const payer = Keypair.generate();
  const rec = { usdcMintAuthority: payer.publicKey.toBase58() } as DeploymentRecord;

  it("loads the automation payer when it is the recorded mint authority", () => {
    const dir = mkdtempSync(join(tmpdir(), "fund-"));
    mkdirSync(join(dir, "keys"));
    writeFileSync(join(dir, "keys/automation-payer.json"), JSON.stringify([...payer.secretKey]));
    expect(loadMintAuthority(dir, rec).publicKey.equals(payer.publicKey)).toBe(true);
  });

  it("refuses a missing key without creating one, and a key that is not the mint authority", () => {
    const empty = mkdtempSync(join(tmpdir(), "fund-"));
    expect(() => loadMintAuthority(empty, rec)).toThrow(/not found: set DEVNET_DIR/);
    expect(readdirSync(empty)).toEqual([]);
    const other = mkdtempSync(join(tmpdir(), "fund-"));
    mkdirSync(join(other, "keys"));
    writeFileSync(join(other, "keys/automation-payer.json"), JSON.stringify([...Keypair.generate().secretKey]));
    expect(() => loadMintAuthority(other, rec)).toThrow(/not the test USDC mint authority/);
  });
});

describe("fund transaction on LiteSVM (MER-113)", () => {
  it("sends SOL, creates the USDC account and mints; a second run adds to it", async () => {
    const svm = new LiteSVM();
    const payer = Keypair.generate();
    const mint = Keypair.generate();
    svm.airdrop(payer.publicKey, BigInt(10 * LAMPORTS_PER_SOL));
    const sender: TxSender = {
      async send(ixs: TransactionInstruction[], signers: Signer[]) {
        const tx = new Transaction().add(...ixs);
        tx.recentBlockhash = svm.latestBlockhash();
        tx.feePayer = signers[0]!.publicKey;
        tx.sign(...signers);
        const r = svm.sendTransaction(tx);
        if (!(r instanceof TransactionMetadata)) throw new Error(r.toString());
        svm.expireBlockhash();
        return "sig";
      },
    } as TxSender;
    await sender.send(ixsCreateMint(payer.publicKey, mint.publicKey, payer.publicKey, 6, Number(svm.minimumBalanceForRentExemption(BigInt(MINT_LEN)))), [payer, mint]);
    const rec = { usdcMint: mint.publicKey.toBase58(), usdcMintAuthority: payer.publicKey.toBase58() } as DeploymentRecord;
    const owner = Keypair.generate().publicKey;
    const logs: string[] = [];

    await fundWallet({ sender, payer, record: rec, req: { wallet: owner.toBase58(), usdc: 1000, sol: 0.5 }, log: (m) => logs.push(m) });
    expect(svm.getBalance(owner)).toBe(BigInt(0.5 * LAMPORTS_PER_SOL));
    expect(tokenAmount(svm.getAccount(ata(owner, mint.publicKey))?.data)).toBe(1_000_000_000n);
    expect(logs[0]).toMatch(/cluster=devnet/);

    await fundWallet({ sender, payer, record: rec, req: { wallet: owner.toBase58(), usdc: 250, sol: 0 }, log: () => {} });
    expect(tokenAmount(svm.getAccount(ata(owner, mint.publicKey))?.data)).toBe(1_250_000_000n);
    expect(svm.getBalance(owner)).toBe(BigInt(0.5 * LAMPORTS_PER_SOL));
  });
});
