"use client";
/**
 * Trading assistant panel (Phase 10, MER-102; trading_assistant_agent.md Sections 3.2, 10.2).
 * Shown only behind `assistant_enabled`. The assistant's words appear outside the card; the
 * card shows only the Tx Builder's summary from the action payload, which is what the wallet
 * signs. Confirm fetches the unsigned bytes and hands them to the wallet; the outcome is
 * reported back. The assistant never messages first: nothing appears until the user asks.
 */
import { useWallet } from "@solana/wallet-adapter-react";
import { useRef, useState } from "react";
import type { AssistantCard } from "@/lib/assistant";
import { useAuth } from "@/lib/auth";
import { explorerTx } from "@/lib/config";
import { cents, INTENT_LABEL, usd } from "@/lib/format";
import { useServices } from "@/lib/services";
import { signSendConfirm, type TxPhase } from "@/lib/tx";

type Item =
  | { id: number; role: "user"; text: string }
  | { id: number; role: "assistant"; text: string; cards: AssistantCard[] }
  | { id: number; role: "error"; text: string };

export const NOT_ADVICE = "Replies are not a recommendation or a forecast. Only the card and your wallet are binding.";

type CardState =
  | { kind: "proposed" }
  | { kind: "working"; step: string }
  | { kind: "changed"; changed: string[] }
  | { kind: "done"; phase: TxPhase }
  | { kind: "dismissed" }
  | { kind: "error"; message: string };

const isNo = (i?: string) => i === "BUY_NO" || i === "SELL_NO";

export function TradeCard({ card: initial }: { card: AssistantCard }) {
  const { assistant, rpc, config } = useServices();
  const auth = useAuth();
  const { signTransaction } = useWallet();
  const [card, setCard] = useState(initial);
  const [state, setState] = useState<CardState>({ kind: "proposed" });
  const s = card.summary;
  const buying = s.intent === "BUY_YES" || s.intent === "BUY_NO";

  async function confirm() {
    if (!assistant) return;
    setState({ kind: "working", step: "Preparing" });
    let bytes;
    try {
      bytes = await assistant.fetchAction(auth.token, card.actionId);
    } catch (e) {
      setState({ kind: "error", message: (e as Error).message });
      return;
    }
    if (bytes.needsConfirm || !bytes.transaction) {
      // The quote aged out and a number changed on rebuild: show the new card, ask again.
      setCard({ ...card, summary: bytes.summary, warnings: bytes.warnings });
      setState({ kind: "changed", changed: bytes.changed });
      return;
    }
    setState({ kind: "working", step: "Approve in your wallet" });
    let reported = false;
    const final = await signSendConfirm(
      { transaction: bytes.transaction, lastValidBlockHeight: card.expiresAtBlockHeight, summary: bytes.summary as never, warnings: bytes.warnings },
      signTransaction,
      rpc,
      (p) => {
        if (p.kind === "pending" && !reported) {
          reported = true;
          void assistant.reportResult(auth.token, card.actionId, { status: "SUBMITTED", signature: p.signature }).catch(() => undefined);
        }
        if (p.kind === "pending" || p.kind === "confirmed" || p.kind === "failed" || p.kind === "rejected") setState({ kind: "done", phase: p });
      },
    );
    if (!reported && (final.kind === "rejected" || final.kind === "failed")) {
      const error = final.kind === "rejected" ? "User rejected" : final.message;
      await assistant.reportResult(auth.token, card.actionId, { status: "FAILED", error }).catch(() => undefined);
    }
  }

  async function dismiss() {
    if (!assistant) return;
    await assistant.dismiss(auth.token, card.actionId).catch(() => undefined);
    setState({ kind: "dismissed" });
  }

  const open = state.kind === "proposed" || state.kind === "changed";
  return (
    <div className="card assistant-card" data-testid="assistant-card" data-action-id={card.actionId}>
      {s.copy ? <p className="assistant-card-copy" data-testid="card-copy">{s.copy}</p> : null}
      <dl className="assistant-card-fields">
        {s.intent ? <><dt>Order</dt><dd data-testid="card-intent">{INTENT_LABEL[s.intent] ?? s.intent}{s.orderType ? ` (${s.orderType === "MARKET" ? "market" : "limit"})` : ""}</dd></> : null}
        {card.market ? <><dt>Market</dt><dd data-testid="card-strike">{card.market.symbol} at or above ${card.market.strike}</dd></> : null}
        {s.qty !== undefined ? <><dt>Contracts</dt><dd data-testid="card-qty">{s.qty}</dd></> : null}
        {s.worstPriceCents !== undefined ? <><dt>{s.orderType === "MARKET" ? "Worst price" : "Limit price"}</dt><dd data-testid="card-price">{cents(s.worstPriceCents)} {isNo(s.intent) ? "No" : "Yes"}</dd></> : null}
        {buying && s.maxCost ? <><dt>Max cost</dt><dd data-testid="card-max-cost">{usd(s.maxCost)}</dd></> : null}
        {!buying && s.minProceeds && s.intent ? <><dt>You receive at least</dt><dd data-testid="card-min-proceeds">{usd(s.minProceeds)}</dd></> : null}
        {buying && s.payoutIfWin ? <><dt>Payout if right</dt><dd data-testid="card-payout">{usd(s.payoutIfWin)}</dd></> : null}
        {s.payout ? <><dt>You receive</dt><dd data-testid="card-payout">{usd(s.payout)}</dd></> : null}
      </dl>
      {card.warnings.length ? <ul className="assistant-card-warnings" data-testid="card-warnings">{card.warnings.map((w) => <li key={w}>{w.replace(/_/g, " ").toLowerCase()}</li>)}</ul> : null}
      {state.kind === "changed" ? <div className="notice notice-warn" data-testid="card-changed">The quote expired and these numbers changed ({state.changed.join(", ")}). Review them and confirm again.</div> : null}
      {open ? (
        <div className="assistant-card-actions">
          <button className="btn btn-primary" onClick={() => void confirm()} data-testid="card-confirm">Confirm</button>
          <button className="btn" onClick={() => void dismiss()} data-testid="card-dismiss">Dismiss</button>
        </div>
      ) : null}
      {state.kind === "working" ? <div className="notice notice-info" data-testid="card-status" data-state="working"><span className="spinner" /> {state.step}…</div> : null}
      {state.kind === "dismissed" ? <div className="muted small" data-testid="card-status" data-state="dismissed">Dismissed. Nothing was sent.</div> : null}
      {state.kind === "error" ? <div className="notice notice-danger" data-testid="card-status" data-state="error">{state.message}</div> : null}
      {state.kind === "done" ? (
        <div className={`notice ${state.phase.kind === "confirmed" ? "notice-ok" : state.phase.kind === "pending" ? "notice-info" : "notice-danger"}`} data-testid="card-status" data-state={state.phase.kind}>
          {state.phase.kind === "confirmed" ? "Confirmed on-chain." : state.phase.kind === "pending" ? "Sent. Waiting for confirmation…" : state.phase.kind === "rejected" ? "You rejected it in your wallet, so nothing was sent." : state.phase.kind === "failed" ? state.phase.message : ""}
          {"signature" in state.phase && state.phase.signature ? <> <a href={explorerTx(state.phase.signature, config)} target="_blank" rel="noreferrer">View</a></> : null}
        </div>
      ) : null}
    </div>
  );
}

export function AssistantPanel({ context }: { context?: { page?: string; marketId?: string } }) {
  const { assistant, config } = useServices();
  const auth = useAuth();
  const [items, setItems] = useState<Item[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const session = useRef<string | null>(null);
  const nextId = useRef(1);

  if (!config.assistantEnabled || !assistant) return null;

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t || busy || !assistant) return;
    setText("");
    setBusy(true);
    const uid = nextId.current++;
    const aid = nextId.current++;
    setItems((xs) => [...xs, { id: uid, role: "user", text: t }, { id: aid, role: "assistant", text: "", cards: [] }]);
    const patch = (f: (x: Extract<Item, { role: "assistant" }>) => Extract<Item, { role: "assistant" }>) =>
      setItems((xs) => xs.map((x) => (x.id === aid && x.role === "assistant" ? f(x) : x)));
    try {
      if (!session.current) session.current = (await assistant.startSession(auth.token, context)).sessionId;
      await assistant.send(auth.token, session.current, t, (ev) => {
        if (ev.event === "text") patch((x) => ({ ...x, text: x.text + ev.data.delta }));
        if (ev.event === "action") patch((x) => ({ ...x, cards: [...x.cards, ev.data] }));
        if (ev.event === "error") patch((x) => ({ ...x, text: ev.data.message }));
      });
    } catch (err) {
      setItems((xs) => [...xs.filter((x) => x.id !== aid), { id: aid, role: "error", text: (err as Error).message || "The assistant is unavailable; the trade form works as usual." }]);
    } finally {
      setBusy(false);
    }
  }

  const signedIn = auth.status === "signed_in";
  return (
    <section className="card assistant-panel" data-testid="assistant-panel" aria-label="Trading assistant">
      <div className="card-head"><h3>Assistant</h3><span className="muted tiny">beta</span></div>
      <div className="assistant-log" data-testid="assistant-log">
        {items.length === 0 ? <div className="empty small">Ask about a market, or describe a view and how much you want to risk.</div> : null}
        {items.map((x) =>
          x.role === "user" ? <div key={x.id} className="assistant-msg user" data-testid="msg-user">{x.text}</div>
          : x.role === "error" ? <div key={x.id} className="notice notice-danger" data-testid="msg-error">{x.text}</div>
          : (
            <div key={x.id} className="assistant-msg assistant">
              {x.text ? <div className="assistant-text" data-testid="msg-assistant">{x.text}</div> : busy ? <span className="spinner" /> : null}
              {x.cards.map((c) => <TradeCard key={c.actionId} card={c} />)}
            </div>
          ),
        )}
      </div>
      <form className="assistant-input" onSubmit={(e) => void send(e)}>
        <input
          aria-label="Message the assistant" data-testid="assistant-input" value={text} maxLength={2000} disabled={!signedIn || busy}
          placeholder={signedIn ? "e.g. I think NVDA closes above 190, risk $50" : "Sign in to use the assistant"}
          onChange={(e) => setText(e.target.value)}
        />
        <button className="btn btn-primary" type="submit" disabled={!signedIn || busy || !text.trim()} data-testid="assistant-send">Send</button>
      </form>
      <p className="muted tiny assistant-footer" data-testid="assistant-footer">{NOT_ADVICE}</p>
    </section>
  );
}
