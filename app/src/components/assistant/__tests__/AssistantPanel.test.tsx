/**
 * MER-102 · AST-01, AST-02: the assistant panel and its trade card. Hidden when the flag is off;
 * model text outside the card; card fields only from the action payload; Confirm opens the
 * wallet with the fetched bytes; wallet rejection reported as FAILED; dismiss reports DISMISSED.
 */
import { WalletSignTransactionError } from "@solana/wallet-adapter-base";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AssistantCard, AssistantClient, AssistantEvent } from "@/lib/assistant";
import { parseSseChunk } from "@/lib/assistant";
import { AssistantPanel, NOT_ADVICE } from "@/components/assistant/AssistantPanel";
import { fakeWallet, OWNER, setup, testConfig, unsignedTx, Wrap } from "../../../../__tests__/helpers";

const owner = OWNER.publicKey.toBase58();
const signedIn = () => sessionStorage.setItem(`meridian.jwt.${owner}`, JSON.stringify({ token: "jwt-stored", exp: 4102444800 }));

const CARD: AssistantCard = {
  actionId: "a9e2f1c0-0000-4000-8000-000000000001",
  kind: "TRADE",
  summary: {
    intent: "BUY_YES", orderType: "MARKET", qty: 80, worstPriceCents: 62, yesPriceCents: 62,
    maxCost: "49600000", payoutIfWin: "80000000", minProceeds: "0",
    copy: "You pay up to $49.60. You win $80.00 if NVDA closes at or above $190.00.",
  },
  warnings: ["PARTIAL_FILL_LIKELY"],
  expiresAtBlockHeight: 290118223,
  market: { marketId: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", symbol: "NVDA", strike: "190.00" },
};

function fakeAssistant(over: Partial<AssistantClient> = {}, events: AssistantEvent[] = [
  { event: "tool", data: { name: "get_markets", status: "done" } },
  { event: "action", data: CARD },
  { event: "text", data: { delta: "NVDA 190 Yes is 62¢ to buy. Here is the card." } },
  { event: "done", data: { messageId: 88121 } },
]) {
  return {
    startSession: vi.fn(async () => ({ sessionId: "3f1c0000-0000-4000-8000-000000000000", model: "claude-sonnet-5-5" })),
    send: vi.fn(async (_t, _s, _text, on: (e: AssistantEvent) => void) => {
      for (const e of events) on(e);
    }),
    fetchAction: vi.fn(async () => ({ actionId: CARD.actionId, transaction: unsignedTx(), summary: CARD.summary, warnings: CARD.warnings, rebuilt: false, changed: [], needsConfirm: false })),
    reportResult: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    ...over,
  };
}

function mount(o: { enabled?: boolean; assistant?: ReturnType<typeof fakeAssistant>; wallet?: ReturnType<typeof fakeWallet> } = {}) {
  signedIn();
  const assistant = o.assistant ?? fakeAssistant();
  const enabled = o.enabled ?? true;
  const h = setup({ wallet: o.wallet });
  h.services = { ...h.services, config: { ...testConfig, assistantEnabled: enabled }, ...(enabled ? { assistant: assistant as unknown as AssistantClient } : {}) };
  const r = render(<Wrap h={h} wallet={h.wallet}><AssistantPanel context={{ page: "trade", marketId: CARD.market!.marketId }} /></Wrap>);
  return { ...h, ...r, assistant };
}

async function ask(text = "I think NVDA closes above 190, risk $50") {
  const input = await screen.findByTestId("assistant-input");
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByTestId("assistant-send"));
  return screen.findByTestId("assistant-card");
}

describe("AssistantPanel", () => {
  it("is hidden when assistant_enabled is off", async () => {
    mount({ enabled: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("assistant-panel")).toBeNull();
  });

  it("renders model text outside the card and card fields only from the action payload, with the footer note", async () => {
    const a = fakeAssistant();
    mount({ assistant: a });
    expect(screen.getByTestId("assistant-footer").textContent).toBe(NOT_ADVICE);
    const card = await ask();
    expect(a.startSession).toHaveBeenCalledWith(expect.any(Function), { page: "trade", marketId: CARD.market!.marketId });
    const text = await screen.findByTestId("msg-assistant");
    expect(text.textContent).toContain("Here is the card.");
    expect(card.contains(text)).toBe(false);
    const c = within(card);
    expect(c.getByTestId("card-copy").textContent).toBe(CARD.summary.copy);
    expect(c.getByTestId("card-intent").textContent).toBe("Buy Yes (market)");
    expect(c.getByTestId("card-strike").textContent).toBe("NVDA at or above $190.00");
    expect(c.getByTestId("card-qty").textContent).toBe("80");
    expect(c.getByTestId("card-price").textContent).toBe("62¢ Yes");
    expect(c.getByTestId("card-max-cost").textContent).toBe("$49.60");
    expect(c.getByTestId("card-payout").textContent).toBe("$80.00");
    expect(c.getByTestId("card-warnings").textContent).toContain("partial fill likely");
    // Nothing from the model's text is on the card.
    expect(card.textContent).not.toContain("Here is the card");
  });

  it("Confirm fetches the unsigned tx and opens the wallet with it; the signature is reported as SUBMITTED", async () => {
    const a = fakeAssistant();
    const signTransaction = vi.fn(async () => ({ serialize: () => new Uint8Array([1, 2, 3]) }));
    const h = mount({ assistant: a, wallet: fakeWallet({ signTransaction: signTransaction as never }) });
    const card = await ask();
    expect(signTransaction).not.toHaveBeenCalled(); // nothing is signed before Confirm (AST-01)
    fireEvent.click(within(card).getByTestId("card-confirm"));
    await waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(1));
    expect(a.fetchAction).toHaveBeenCalledWith(expect.any(Function), CARD.actionId);
    await waitFor(() => expect(a.reportResult).toHaveBeenCalledWith(expect.any(Function), CARD.actionId, { status: "SUBMITTED", signature: "5igSig" }));
    expect(h.rpc.sendRaw).toHaveBeenCalled();
    await waitFor(() => expect(within(card).getByTestId("card-status").getAttribute("data-state")).toBe("confirmed"));
  });

  it("a wallet rejection is reported as FAILED and nothing is sent", async () => {
    const a = fakeAssistant();
    const signTransaction = vi.fn(async () => {
      throw new WalletSignTransactionError("User rejected the request.");
    });
    const h = mount({ assistant: a, wallet: fakeWallet({ signTransaction: signTransaction as never }) });
    const card = await ask();
    fireEvent.click(within(card).getByTestId("card-confirm"));
    await waitFor(() => expect(a.reportResult).toHaveBeenCalledWith(expect.any(Function), CARD.actionId, { status: "FAILED", error: "User rejected" }));
    expect(h.rpc.sendRaw).not.toHaveBeenCalled();
    expect(within(card).getByTestId("card-status").getAttribute("data-state")).toBe("rejected");
  });

  it("Dismiss reports DISMISSED", async () => {
    const a = fakeAssistant();
    mount({ assistant: a });
    const card = await ask();
    fireEvent.click(within(card).getByTestId("card-dismiss"));
    await waitFor(() => expect(a.dismiss).toHaveBeenCalledWith(expect.any(Function), CARD.actionId));
    expect(within(card).getByTestId("card-status").getAttribute("data-state")).toBe("dismissed");
    expect(within(card).queryByTestId("card-confirm")).toBeNull();
  });

  it("a rebuilt card whose numbers changed asks for Confirm again without opening the wallet", async () => {
    const changed = { ...CARD.summary, maxCost: "50100000", copy: "You pay up to $50.10. You win $80.00 if NVDA closes at or above $190.00." };
    const a = fakeAssistant({ fetchAction: vi.fn(async () => ({ actionId: CARD.actionId, transaction: null, summary: changed, warnings: [], rebuilt: true, changed: ["maxCost", "copy"], needsConfirm: true })) });
    const signTransaction = vi.fn();
    mount({ assistant: a, wallet: fakeWallet({ signTransaction: signTransaction as never }) });
    const card = await ask();
    fireEvent.click(within(card).getByTestId("card-confirm"));
    await screen.findByTestId("card-changed");
    expect(within(card).getByTestId("card-max-cost").textContent).toBe("$50.10");
    expect(within(card).getByTestId("card-copy").textContent).toBe(changed.copy);
    expect(signTransaction).not.toHaveBeenCalled();
    expect(within(card).getByTestId("card-confirm")).toBeTruthy();
  });

  it("parses the SSE stream across chunk boundaries", () => {
    const a = parseSseChunk('event: text\ndata: {"delta":"Hi"}\n\nevent: act');
    expect(a.events).toEqual([{ event: "text", data: { delta: "Hi" } }]);
    const b = parseSseChunk(`${a.rest}ion\ndata: {"actionId":"x"}\n\n`);
    expect(b.events[0]).toMatchObject({ event: "action", data: { actionId: "x" } });
  });
});
