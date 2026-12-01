"use client";
/** MER-113: how a visitor (for example a reviewer) tries the public devnet demo. */
import Link from "next/link";
import { useServices } from "@/lib/services";

export function DemoGuide() {
  const { config } = useServices();
  return (
    <div className="stack" style={{ maxWidth: 720, display: "flex", flexDirection: "column", gap: 16 }}>
      <h1>Try the demo</h1>
      <p className="muted">
        Meridian runs on Solana devnet. Everything uses test SOL and a test USDC token, so you can trade freely.
        Contracts settle at the official 4:00 PM ET close on trading days.
      </p>
      <ol className="card" style={{ paddingLeft: 36 }} data-testid="demo-steps">
        <li>Install a Solana wallet such as Phantom or Solflare in your browser.</li>
        <li>In the wallet&apos;s settings, turn on developer or testnet mode and choose <strong>Devnet</strong>.</li>
        <li>
          Send your wallet address to the person who shared this link. They&apos;ll send you test USDC and a little devnet SOL for fees.
          You can also get more SOL from <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">faucet.solana.com</a>.
        </li>
        <li>Click <strong>Connect</strong> at the top right. Your first trade asks you to sign a message to prove you own the wallet; this costs nothing.</li>
        <li>
          Open <Link href="/markets/">Markets</Link>, pick a strike, and buy Yes or No. Your wallet shows the transaction before you approve it.
          Trades go straight from your wallet to the chain.
        </li>
        <li>After the close, winning contracts pay $1.00 each. Claim them from <Link href="/portfolio/">Portfolio</Link>.</li>
      </ol>
      <p className="muted small">
        Test USDC mint: <code>{config.usdcMint}</code>. Markets open on US trading days, so on weekends and holidays you&apos;ll only see past markets in History.
      </p>
    </div>
  );
}
