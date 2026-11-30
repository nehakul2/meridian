/**
 * Assistant session state in Redis (Section 5.2), under its own `md:asst:` prefix: session
 * hash, the last turns for context assembly, per-wallet rate limits and the daily token budget.
 */
import type { Redis } from "ioredis";
import type { AssistantConfig } from "./config.js";
import type { HistTurn } from "./model.js";

export const SK = {
  sess: (id: string) => `md:asst:sess:${id}`,
  hist: (id: string) => `md:asst:hist:${id}`,
  rl: (owner: string) => `md:asst:rl:${owner}`,
  rlTx: (owner: string) => `md:asst:rl:tx:${owner}`,
  budget: (owner: string, date: string) => `md:asst:budget:${owner}:${date}`,
};

export class Sessions {
  constructor(private readonly redis: Redis, private readonly cfg: AssistantConfig, private readonly nowS: () => number) {}

  async open(id: string, owner: string, model: string, page: Record<string, unknown> | null) {
    const k = SK.sess(id);
    await this.redis.multi()
      .hset(k, { owner, model, turns: "0", tokens_used: "0", last_active: String(this.nowS()), page: JSON.stringify(page ?? null) })
      .expire(k, this.cfg.sessionIdleS)
      .exec();
  }

  async get(id: string): Promise<{ owner: string; page: { page?: string; marketId?: string } | null } | null> {
    const h = await this.redis.hgetall(SK.sess(id));
    if (!h.owner) return null;
    return { owner: h.owner, page: h.page ? JSON.parse(h.page) : null };
  }

  async history(id: string): Promise<HistTurn[]> {
    const l = await this.redis.lrange(SK.hist(id), 0, -1);
    return l.map((s) => JSON.parse(s) as HistTurn);
  }

  async record(id: string, turns: HistTurn[], tokens: number) {
    const k = SK.hist(id);
    const m = this.redis.multi();
    for (const t of turns) m.rpush(k, JSON.stringify(t));
    m.ltrim(k, -2 * this.cfg.historyTurns, -1).expire(k, this.cfg.sessionIdleS);
    m.hincrby(SK.sess(id), "turns", 1).hincrby(SK.sess(id), "tokens_used", tokens).hset(SK.sess(id), "last_active", String(this.nowS())).expire(SK.sess(id), this.cfg.sessionIdleS);
    await m.exec();
  }

  private async bump(key: string, ttl: number): Promise<number> {
    const r = await this.redis.multi().incr(key).expire(key, ttl, "NX").exec();
    return Number(r?.[0]?.[1] ?? 0);
  }

  /** Messages per minute per wallet (md:asst:rl:{owner}, 60 s). */
  async allowMessage(owner: string): Promise<boolean> {
    return (await this.bump(SK.rl(owner), 60)) <= this.cfg.limits.messagesPerMinute;
  }

  /** prepare_* calls per minute per wallet (md:asst:rl:tx:{owner}, 60 s). */
  async allowPrepare(owner: string): Promise<boolean> {
    return (await this.bump(SK.rlTx(owner), 60)) <= this.cfg.limits.preparesPerMinute;
  }

  private today() {
    return new Date(this.nowS() * 1000).toISOString().slice(0, 10);
  }

  async budgetLeft(owner: string): Promise<number> {
    const used = Number((await this.redis.get(SK.budget(owner, this.today()))) ?? 0);
    return this.cfg.limits.dailyTokenBudget - used;
  }

  async spend(owner: string, tokens: number) {
    const k = SK.budget(owner, this.today());
    await this.redis.multi().incrby(k, tokens).expire(k, 86_400, "NX").exec();
  }
}
