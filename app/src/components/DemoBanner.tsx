"use client";
/** MER-113: every page on a devnet build says it is a demo with test money, and links the guide. */
import Link from "next/link";
import { useServices } from "@/lib/services";

export function DemoBanner() {
  const { config } = useServices();
  if (config.chain !== "solana:devnet") return null;
  return (
    <div className="banner banner-info" role="note" data-testid="demo-banner">
      <strong>Devnet demo.</strong>
      <span>Test money only: nothing here is real USDC.</span>
      <Link href="/guide/" className="banner-right">How to try it</Link>
    </div>
  );
}
