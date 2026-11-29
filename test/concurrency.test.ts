import { describe, expect, it } from "vitest";
import { Ktemia, KtemiaError } from "../packages/ktemia/src/index.js";

/** A fetch that answers after `delayMs`, records the peak number in flight, and sends X-Concurrency-Limit. */
function slowFetch(limitHeader: string | null, delayMs = 20) {
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = (async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, delayMs));
    inFlight--;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (limitHeader) headers["X-Concurrency-Limit"] = limitHeader;
    return new Response(JSON.stringify({ plan: { name: "pro" } }), { status: 200, headers });
  }) as unknown as typeof fetch;
  return { fetchImpl, peak: () => peak };
}

describe("client-side concurrency cap", () => {
  it("learns the plan limit from X-Concurrency-Limit and never exceeds it", async () => {
    const f = slowFetch("2");
    const kt = new Ktemia({ apiKey: "k", fetch: f.fetchImpl });
    await kt.keyStatus(); // first response teaches the limit
    await Promise.all(Array.from({ length: 8 }, () => kt.keyStatus()));
    expect(f.peak()).toBe(2);
  });

  it("uses a fixed maxConcurrent and ignores the header", async () => {
    const f = slowFetch("10");
    const kt = new Ktemia({ apiKey: "k", fetch: f.fetchImpl, maxConcurrent: 1 });
    await Promise.all(Array.from({ length: 5 }, () => kt.keyStatus()));
    expect(f.peak()).toBe(1);
  });

  it("can be turned off", async () => {
    const f = slowFetch("2");
    const kt = new Ktemia({ apiKey: "k", fetch: f.fetchImpl, maxConcurrent: false });
    await kt.keyStatus();
    await Promise.all(Array.from({ length: 6 }, () => kt.keyStatus()));
    expect(f.peak()).toBe(6);
  });

  it("does not cap before a limit is known", async () => {
    const f = slowFetch(null);
    const kt = new Ktemia({ apiKey: "k", fetch: f.fetchImpl });
    await Promise.all(Array.from({ length: 4 }, () => kt.keyStatus()));
    expect(f.peak()).toBe(4);
  });

  it("explains a concurrency refusal as a rate limit, in seconds singular", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many requests running at once. The free plan allows 2 at the same time." },
        }),
        { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "1", "X-Concurrency-Limit": "2" } },
      )) as unknown as typeof fetch;
    const kt = new Ktemia({ apiKey: "k", fetch: fetchImpl, maxRetries: 0 });
    const err = await kt.keyStatus().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KtemiaError);
    const e = err as KtemiaError;
    expect(e.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(e.retryable).toBe(true);
    expect(e.message).toContain("allows 2 at the same time");
    expect(e.message).toContain("rate limit, not the monthly quota: wait 1 second and retry");
  });
});
