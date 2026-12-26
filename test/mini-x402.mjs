// SIMULATION, for the unit tests only. A small stand-in for the x402 client and @x402/fetch's
// wrapFetchWithPayment, written from the 2.28.0 sources (hook order, what each hook receives, what is sent and
// when, the recovery path), plus an in-memory network. No sockets, no chain, no signing.
//
// It exists so the request-binding tests run with `npm test` and nothing installed. It is not the SDK: the same
// cases run inside the real @x402/core and @x402/fetch in test/compat/x402.security.mjs.

const b64 = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
export const decodeHeader = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));

export class MiniClient {
  constructor() {
    this.before = []; this.after = []; this.failure = []; this.response = [];
    this.schemeCalls = 0;   // how many times the scheme was asked to make (in real use: sign) a payment
    // Stands in for a payment scheme: a placeholder payload, nothing signed.
    this.scheme = async (x402Version, requirements) => ({ x402Version, payload: { mock: true, amount: requirements.amount, payTo: requirements.payTo } });
  }
  onBeforePaymentCreation(h) { this.before.push(h); return this; }
  onAfterPaymentCreation(h) { this.after.push(h); return this; }
  onPaymentCreationFailure(h) { this.failure.push(h); return this; }
  onPaymentResponse(h) { this.response.push(h); return this; }
  async createPaymentPayload(paymentRequired) {
    const requirements = paymentRequired.accepts[0];
    const context = { paymentRequired, selectedRequirements: requirements };
    for (const hook of this.before) {
      const result = await hook(context);
      if (result && result.abort) throw new Error(`Payment creation aborted: ${result.reason}`);
    }
    try {
      this.schemeCalls++;
      const partial = await this.scheme(paymentRequired.x402Version, requirements);
      const paymentPayload = { x402Version: partial.x402Version, payload: partial.payload, resource: paymentRequired.resource, accepted: requirements };
      const created = { ...context, paymentPayload };
      for (const hook of this.after) await hook(created);
      return paymentPayload;
    } catch (error) {
      for (const hook of this.failure) {
        const result = await hook({ ...context, error });
        if (result && result.recovered) return result.payload;
      }
      throw error;
    }
  }
}

export function miniWrapFetchWithPayment(fetch, client) {
  return async (input, init) => {
    const request = new Request(input, init);
    const cloned = request.clone();
    const response = await fetch(request);
    if (response.status !== 402) return response;
    const paymentRequired = decodeHeader(response.headers.get("PAYMENT-REQUIRED"));
    let payload;
    try { payload = await client.createPaymentPayload(paymentRequired); }
    catch (e) { throw new Error(`Failed to create payment payload: ${e.message}`); }
    if (cloned.headers.has("PAYMENT-SIGNATURE")) throw new Error("Payment already attempted");
    cloned.headers.set("PAYMENT-SIGNATURE", b64(payload));
    const second = await fetch(cloned.clone());
    let recovered = false;
    for (const hook of client.response) {
      const r = await hook({ paymentPayload: payload, requirements: payload.accepted, status: second.status });
      if (r && r.recovered) { recovered = true; break; }
    }
    if (!recovered) return second;
    const fresh = await client.createPaymentPayload(paymentRequired);
    cloned.headers.set("PAYMENT-SIGNATURE", b64(fresh));
    return fetch(cloned);
  };
}

/**
 * An in-memory network. routes: { "<url>": (request, hit) => ({ status, headers?, body? }) }.
 * Follows redirects the way fetch does unless the request says redirect: "manual", and marks the response.
 * hits: every request that reached a route, with the decoded payment it carried (or null).
 */
export function fakeNet(routes, { delayMs = 0 } = {}) {
  const hits = [];
  const fetch = async (input, init) => {
    let req = new Request(input, init), redirected = false;
    for (let hop = 0; hop < 5; hop++) {
      const key = new URL(req.url).href;
      const header = req.headers.get("PAYMENT-SIGNATURE") ?? req.headers.get("X-PAYMENT");
      const hit = { url: key, payment: header ? decodeHeader(header) : null };
      hits.push(hit);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const route = routes[key];
      const out = route ? await route(req, hit) : { status: 404 };
      const location = out.headers?.location;
      if (out.status >= 300 && out.status < 400 && location && req.redirect !== "manual") {
        req = new Request(new URL(location, key), { method: req.method, headers: req.headers });
        redirected = true;
        continue;
      }
      const res = new Response(out.body ?? null, { status: out.status, headers: out.headers });
      Object.defineProperty(res, "url", { value: key });
      Object.defineProperty(res, "redirected", { value: redirected });
      return res;
    }
    throw new Error("too many redirects");
  };
  return { fetch, hits, paid: () => hits.filter((h) => h.payment !== null) };
}

/** A seller route: 402 naming `resourceUrl` with one requirement, and 200 to a request that carries a payment. */
export function sellerRoute({ resourceUrl, requirement, onPaid }) {
  return (req) => {
    if (req.headers.get("PAYMENT-SIGNATURE")) return onPaid ? onPaid(req) : { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ paid: true }) };
    const paymentRequired = { x402Version: 2, error: "payment required", resource: { url: resourceUrl }, accepts: [requirement] };
    return { status: 402, headers: { "PAYMENT-REQUIRED": b64(paymentRequired), "content-type": "application/json" }, body: "{}" };
  };
}

/**
 * Test double: runs fn inside a guarded request for `url`, as if the seller at `url` had answered 402 itself. It
 * goes through the supported interface only: guard.wrapFetch, over a one-response stand-in for fetch, with a
 * stand-in for the paying fetch that makes the first request and then calls fn. Resolves to what fn returns.
 */
export async function inGuardedRequest(guard, url, fn) {
  let result;
  const answer402 = async () => new Response("{}", { status: 402, headers: { "content-type": "application/json" } });
  const paying = guard.wrapFetch(answer402, (guardedFetch) => async (input) => {
    await guardedFetch(input);
    result = await fn();
    return new Response(null, { status: 204 });
  });
  await paying(url);
  return result;
}
