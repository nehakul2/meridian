import { describe, expect, it } from "vitest";
import { pollOnce, toDecimal, type Fetch } from "../src/prices.js";

const TSLA = "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1";

describe("live underlying price poller", () => {
  it("formats Pyth mantissa and exponent as a decimal string", () => {
    expect(toDecimal("41219000", -5)).toBe("412.19000");
    expect(toDecimal("1234", -5)).toBe("0.01234");
    expect(toDecimal("-150", -2)).toBe("-1.50");
    expect(toDecimal("7", 2)).toBe("700");
  });

  it("asks Hermes for every enabled feed with the bearer key and writes each ticker", async () => {
    const urls: string[] = [];
    const auth: string[] = [];
    const f: Fetch = async (url, init) => {
      urls.push(url);
      auth.push(init.headers.Authorization ?? "");
      return {
        ok: true, status: 200, text: async () => "",
        json: async () => ({ parsed: [{ id: TSLA, price: { price: "41219000", conf: "12000", expo: -5, publish_time: 1_796_066_514 } }] }),
      };
    };
    const got: [string, unknown][] = [];
    const n = await pollOnce({ applyPrice: async (t, px) => (got.push([t, px]), true) }, new Map([["TSLA", TSLA]]), { baseUrl: "https://h.example/", apiKey: "k", fetch: f });
    expect(n).toBe(1);
    expect(urls[0]).toBe(`https://h.example/v2/updates/price/latest?ids[]=${TSLA}&parsed=true&encoding=hex`);
    expect(auth[0]).toBe("Bearer k");
    expect(got).toEqual([["TSLA", { price: "412.19000", conf: "0.12000", publishTime: 1_796_066_514 }]]);
  });

  it("surfaces a Hermes refusal (e.g. 403 not entitled) as an error", async () => {
    const f: Fetch = async () => ({ ok: false, status: 403, text: async () => "Not entitled", json: async () => ({}) });
    await expect(pollOnce({ applyPrice: async () => true }, new Map([["AAPL", "ab"]]), { baseUrl: "https://h", fetch: f })).rejects.toThrow(/403: Not entitled/);
  });
});
