/** MER-113: devnet demo banner on every page, and the visitor guide. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DemoBanner } from "@/components/DemoBanner";
import { DemoGuide } from "@/components/DemoGuide";
import { ServicesProvider } from "@/lib/services";
import { renderWith, setup, testConfig } from "./helpers";

describe("DemoBanner (MER-113)", () => {
  it("says devnet demo, test money only, and links the guide on a devnet build", () => {
    renderWith(<DemoBanner />);
    const banner = screen.getByTestId("demo-banner");
    expect(banner.textContent).toMatch(/Devnet demo\..*Test money only/);
    expect(screen.getByRole("link", { name: "How to try it" }).getAttribute("href")).toMatch(/^\/guide\/?$/);
  });

  it("is not shown on any other chain", () => {
    const h = setup();
    render(
      <ServicesProvider value={{ ...h.services, config: { ...testConfig, chain: "solana:localnet" } }}>
        <DemoBanner />
      </ServicesProvider>,
    );
    expect(screen.queryByTestId("demo-banner")).toBeNull();
  });

  it("is part of the app shell, so every page shows it", async () => {
    const { readFileSync } = await import("node:fs");
    const shell = readFileSync(`${process.cwd()}/src/components/AppShell.tsx`, "utf8");
    expect(shell).toMatch(/<DemoBanner \/>/);
  });
});

describe("DemoGuide (MER-113)", () => {
  it("walks a visitor through wallet, devnet, funding, connect, trade and claim", () => {
    renderWith(<DemoGuide />);
    const steps = screen.getByTestId("demo-steps").querySelectorAll("li");
    expect(steps.length).toBe(6);
    const text = screen.getByTestId("demo-steps").textContent ?? "";
    for (const s of ["Devnet", "test USDC", "faucet.solana.com", "Connect", "Markets", "Portfolio"]) expect(text).toContain(s);
    expect(screen.getByText(testConfig.usdcMint)).toBeTruthy();
  });
});
