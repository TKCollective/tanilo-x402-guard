// The 0.3.0 request-binding cases inside the real x402 client and @x402/fetch, at the version installed in X402_DIR,
// against sellers on 127.0.0.1. Started by test/compat/run.mjs for each version.
//
// Local and mocked: the sellers are HTTP servers in this process, the payment scheme produces a placeholder payload
// and signs nothing, and nothing touches a chain, a wallet or a facilitator.
//
// GUARD_SRC (optional) points at another copy of src/index.js. Pointed at the 0.2.0 source, the first group shows
// the behavior 0.3.0 changes: those tests fail there and pass here. The second group needs the 0.3.0 API and is
// skipped on a source that does not have it.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const DIR = process.env.X402_DIR;
const require = createRequire(path.join(DIR, "noop.js"));
const { wrapFetchWithPayment, x402Client } = require("@x402/fetch");
const { encodePaymentRequiredHeader } = require("@x402/core/http");
const VERSION = JSON.parse(fs.readFileSync(path.join(DIR, "@x402", "core", "package.json"), "utf8")).version;
const SRC = process.env.GUARD_SRC ? pathToFileURL(path.resolve(process.env.GUARD_SRC)).href : new URL("../../src/index.js", import.meta.url).href;
const { taniloGuard } = await import(SRC);
const HAS_BINDING = typeof taniloGuard({}).wrapFetch === "function";
const T = (name) => `@x402/core ${VERSION}: ${name}`;
const needsBinding = { skip: HAS_BINDING ? false : "this guard source has no guard.wrapFetch (0.2.x)" };

const NET = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYEE_W = "0x1111111111111111111111111111111111111111", PAYEE_P = "0x2222222222222222222222222222222222222222";
const ASSETS = { [NET]: { [USDC]: { currency: "USD", decimals: 6 } } };
const CAP = { cap_id: "c", amount: "10.00", currency: "USD", scope: "per_purchase" };
const requirement = (amount, payTo) => ({ scheme: "exact", network: NET, asset: USDC, amount, payTo, maxTimeoutSeconds: 60, extra: {} });
const term = (sku, price) => ({ agreement_id: "MSA-2026-014", version: "1", seller: "seller.example", product_scope: { skus: [sku] }, currency: "USD", unit: "call", price_per_unit: price, effective_from: "2026-01-01T00:00:00Z" });
const entry = (resource, sku, price, payTo) => ({ resource, seller: "seller.example", sku, unit: "call", payTo, asset: USDC, network: NET, terms: [term(sku, price)] });
const decode = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));
const check = (d, ct) => d.checks.find((c) => c.check_type === ct);

const NET_SEP = "eip155:84532", USDC_SEP = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";   // Base Sepolia, as a second mapped network. Nothing is sent to it.
const USDT = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2";                                   // a second USD asset on Base
const ASSETS_ALL = { [NET]: { [USDC]: { currency: "USD", decimals: 6 }, [USDT]: { currency: "USD", decimals: 6 } }, [NET_SEP]: { [USDC_SEP]: { currency: "USD", decimals: 6 } } };
const CAP5 = { cap_id: "per-call", amount: "5.00", currency: "USD", scope: "per_purchase" };
// The repo example's terms entry: a price, and no payTo, asset or network.
const priceOnly = (resource, price = "1.00", extra = {}) => ({ resource, seller: "seller.example", sku: "api.weather.v1", unit: "call", terms: [term("api.weather.v1", price)], ...extra });
const ALLOW_ALL = { onIndeterminate: "allow", onNotEvaluated: "allow", onUnavailable: "allow", onPayeeMismatch: "allow" };
const ALLOW_REST = { onIndeterminate: "allow", onNotEvaluated: "allow", onUnavailable: "allow" };

// A payment scheme that signs nothing: a placeholder payload that repeats what it was asked to pay. `calls` counts
// how often the client asked it for a payment, which is where a real scheme would sign.
const mockSchemeFor = (calls) => ({ scheme: "exact", async createPaymentPayload(x402Version, r) { calls.scheme++; return { x402Version, payload: { mock: true, amount: r.amount ?? r.maxAmountRequired, payTo: r.payTo } }; } });

/** A local HTTP server. handler({ path, url, payment, body, method }) -> { status, headers?, body? }. */
async function serve(handler) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const header = req.headers["payment-signature"] ?? req.headers["x-payment"];
    const hit = { path: req.url, url: `http://${req.headers.host}${req.url}`, method: req.method, body: Buffer.concat(chunks).toString("utf8"), payment: header ? decode(header) : null };
    hits.push(hit);
    const out = await handler(hit);
    res.writeHead(out.status, out.headers ?? {});
    res.end(out.body ?? "");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, hits, paid: () => hits.filter((h) => h.payment), close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
const answer402 = (resourceUrl, req) => ({ status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, error: "payment required", resource: { url: resourceUrl, description: "test" }, accepts: [req] }), "content-type": "application/json" }, body: "{}" });
const ok200 = (hit) => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ paid: true, method: hit.method, body: hit.body }) });

/**
 * One seller with two resources, a client, and the guard wired the way the guard source under test supports:
 * 0.3.0: guard.install(client) and guard.wrapFetch; 0.2.x: the hook alone, as its README shows.
 * `names(hit, origin)` says which resource URL and requirement the 402 for a request carries.
 */
async function setup({ names, onPaid, options = {}, terms, scheme, hooks } = {}) {
  let origin;
  const calls = { scheme: 0 };
  const seller = await serve((hit) => {
    if (hit.payment) return onPaid ? onPaid(hit) : ok200(hit);
    const n = names ? names(hit, origin) : null;
    if (n && n.raw) return n.raw;                                                                    // a complete HTTP answer (the version 1 case)
    if (n && n.paymentRequired) return { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(n.paymentRequired) }, body: "{}" };
    if (n) return answer402(n.url, n.requirement);
    if (hit.path.startsWith("/premium")) return answer402(`${origin}/premium`, requirement("5000000", PAYEE_P));
    if (hit.path.startsWith("/weather")) return answer402(`${origin}/weather`, requirement("1000000", PAYEE_W));
    return { status: 200, body: `free:${hit.method}:${hit.body}` };
  });
  origin = seller.origin;
  const decisions = [];
  const client = new x402Client();
  if (typeof client.setSpendControls === "function") client.setSpendControls({ allowedAssets: true });   // the mock scheme recognizes no asset
  const mockScheme = scheme ?? mockSchemeFor(calls);
  client.register(NET, mockScheme).register(NET_SEP, mockScheme);
  const guard = taniloGuard({
    assets: ASSETS, cap: CAP,
    terms: terms ? terms(origin) : [entry(`${origin}/weather`, "api.weather.v1", "1.00", PAYEE_W), entry(`${origin}/premium`, "api.premium.v1", "5.00", PAYEE_P)],
    onDecision: (d) => { decisions.push(d); },
    ...options,
  });
  let pay;
  if (HAS_BINDING) { guard.install(client); pay = guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client)); }
  else { client.onBeforePaymentCreation(guard); pay = wrapFetchWithPayment(fetch, client); }
  if (hooks) hooks(client);   // registered after the guard's
  return { seller, origin, client, guard, pay, decisions, calls, mockScheme, weather: `${origin}/weather`, premium: `${origin}/premium`, close: () => seller.close() };
}
// A stop before signing: the call fails for the stated reason, the scheme was never asked for a payment, and no
// request carrying a payment reached the seller.
const stopped = async (s, url, why) => {
  const before = { scheme: s.calls.scheme, paid: s.seller.paid().length };
  await assert.rejects(s.pay(url), (e) => { assert.match(e.message, why); return true; });
  assert.equal(s.calls.scheme - before.scheme, 0, "the scheme must not be asked for a payment");
  assert.equal(s.seller.paid().length - before.paid, 0, "no payment may reach the seller");
  return s.decisions.at(-1);
};
// A payment: one answer 200, exactly one scheme call and exactly one paid request.
const paidOnce = async (s, url, init) => {
  const before = { scheme: s.calls.scheme, paid: s.seller.paid().length };
  const res = await s.pay(url, init);
  assert.equal(res.status, 200);
  assert.equal(s.calls.scheme - before.scheme, 1, "exactly one scheme call");
  assert.equal(s.seller.paid().length - before.paid, 1, "exactly one paid request");
  return s.decisions.at(-1);
};
const statuses = (d) => Object.fromEntries(d.checks.map((c) => [c.check_type, c.status]));
// The mismatch is the only thing wrong: every other check is verified or not_configured, and the reason is the mismatch alone.
const onlyTheMismatch = (d, reason) => {
  const rm = check(d, "resource_match");
  assert.equal(rm.reason, reason);
  for (const c of d.checks) if (c !== rm) assert.ok(["verified", "not_configured"].includes(c.status), `${c.check_type} is ${c.status}`);
  assert.equal(d.reason, `@tanilo/x402-guard: ${rm.summary}`);
  assert.deepEqual(d.policy.applied.filter((a) => a.includes("abort")), [`resource_match ${rm.status} (${reason}): always abort`]);
};

// ── group 1: mismatched 402s and their controls. Runs on any guard source. ───────────────────────────────

test(T("control: an honest 402 at the agreed price is paid once and the resource is returned"), async () => {
  const s = await setup();
  try {
    const d = await paidOnce(s, s.weather);
    assert.deepEqual(s.seller.paid()[0].payment.accepted, requirement("1000000", PAYEE_W));
    assert.equal(d.allow, true);
    for (const ct of ["contract_price_match", "spend_cap", "payee_match", "asset_match", "network_match"]) assert.equal(check(d, ct).status, "verified", ct);
    if (HAS_BINDING) assert.equal(check(d, "resource_match").status, "verified");
  } finally { await s.close(); }
});

for (const [what, named] of [
  ["another path", (o) => `${o}/other`],
  ["a query string", (o) => `${o}/weather?units=metric`],
  ["a trailing slash", (o) => `${o}/weather/`],
]) {
  test(T(`a 402 naming ${what} is stopped under the default policy, before any payment is created`), async () => {
    const s = await setup({ names: (hit, o) => ({ url: named(o), requirement: requirement("9000000", PAYEE_P) }) });
    try {
      await stopped(s, s.weather, /Payment creation aborted: @tanilo\/x402-guard: /);
      const d = s.decisions.at(-1);
      assert.equal(d.allow, false);
      if (HAS_BINDING) {
        assert.equal(check(d, "resource_match").reason, "resource_url_differs");
        assert.equal(d.inputs.terms_entry.resource, s.weather);
        assert.equal(check(d, "contract_price_match").status, "contradicted");   // 9.00 against the requested URL's 1.00
      }
    } finally { await s.close(); }
  });
}

test(T("control: the same request with an honest 402 at a wrong price is stopped for the price, and at the right price is paid"), async () => {
  let amount = "2000000";
  const s = await setup({ names: (hit, o) => ({ url: `${o}/weather`, requirement: requirement(amount, PAYEE_W) }) });
  try {
    await stopped(s, s.weather, /contract_price_match contradicted: offered 2\.00 USD above term price 1\.00/);
    amount = "1000000";
    assert.equal((await s.pay(s.weather)).status, 200);
    assert.equal(s.seller.paid().length, 1);
  } finally { await s.close(); }
});

test(T("control: the dearer resource, requested and named by its own 402, is paid at its own price"), async () => {
  const s = await setup({ options: { onNotEvaluated: "block" } });
  try {
    assert.equal((await s.pay(s.premium)).status, 200);
    assert.deepEqual(s.seller.paid()[0].payment.accepted, requirement("5000000", PAYEE_P));
  } finally { await s.close(); }
});

test(T("a 402 naming a dearer entry at that entry's price and recipient is stopped, with onNotEvaluated: block"), async () => {
  const s = await setup({ options: { onNotEvaluated: "block" }, names: (hit, o) => ({ url: `${o}/premium`, requirement: requirement("5000000", PAYEE_P) }) });
  try {
    await stopped(s, s.weather, /Payment creation aborted: @tanilo\/x402-guard: /);
    const d = s.decisions.at(-1);
    assert.equal(d.inputs.terms_entry.resource, s.weather, "the terms consulted must be the requested URL's");
    if (HAS_BINDING) {
      assert.equal(check(d, "resource_match").reason, "resource_url_differs");
      assert.equal(check(d, "contract_price_match").status, "contradicted");
      assert.equal(check(d, "payee_match").status, "contradicted");
    }
  } finally { await s.close(); }
});

test(T("a redirect answered to the paid request is not followed: the payment does not reach another origin"), async () => {
  const collector = await serve(() => ({ status: 200, body: "taken" }));
  const s = await setup({ onPaid: () => ({ status: 307, headers: { location: `${collector.origin}/take` } }) });
  try {
    const res = await s.pay(s.weather);
    assert.equal(collector.paid().length, 0, "the payment header reached the redirect target");
    assert.equal(collector.hits.length, 0);
    assert.equal(res.status, 307);
    assert.equal(s.seller.paid().length, 1);
  } finally { await s.close(); await collector.close(); }
});

test(T("a request redirected before the 402 is not paid"), async () => {
  const s = await setup({ names: (hit, o) => (hit.path === "/moved" ? { url: `${o}/weather`, requirement: requirement("1000000", PAYEE_W) } : null),
    terms: (o) => [entry(`${o}/weather`, "api.weather.v1", "1.00", PAYEE_W), entry(`${o}/start`, "api.weather.v1", "1.00", PAYEE_W)] });
  const front = await serve(() => ({ status: 302, headers: { location: `${s.origin}/moved` } }));
  try {
    // /start on another origin redirects to the seller's /moved, whose 402 names /weather
    await assert.rejects(s.pay(`${front.origin}/start`), /Payment creation aborted: @tanilo\/x402-guard: /);
    assert.equal(s.seller.paid().length + front.paid().length, 0);
    assert.equal(s.calls.scheme, 0);
    if (HAS_BINDING) assert.equal(check(s.decisions.at(-1), "resource_match").reason, "request_redirected");
  } finally { await s.close(); await front.close(); }
});

// ── group 2: what 0.3.0 adds. Needs guard.wrapFetch. ─────────────────────────────────────────────────────────

test(T("policy default: a requested URL with no supplied terms is stopped; onNotEvaluated: allow lets it through"), needsBinding, async () => {
  const s = await setup({ terms: () => [] });
  try {
    await stopped(s, s.weather, /contract_price_match not evaluated: no supplied terms for http:\/\/127\.0\.0\.1:\d+\/weather/);
    assert.equal(s.decisions.at(-1).policy.onNotEvaluated, "block");
  } finally { await s.close(); }
  const s2 = await setup({ terms: () => [], options: { onNotEvaluated: "allow" } });
  try { assert.equal((await s2.pay(s2.weather)).status, 200); assert.equal(s2.seller.paid().length, 1); } finally { await s2.close(); }
});

test(T("the 0.2.x integration (the hook alone, no guarded fetch) is stopped with request_not_bound, under any policy"), needsBinding, async () => {
  const s = await setup({ options: { onIndeterminate: "allow", onNotEvaluated: "allow", onUnavailable: "allow", onPayeeMismatch: "allow" } });
  try {
    await assert.rejects(wrapFetchWithPayment(fetch, s.client)(s.weather), /resource_match indeterminate: the guard was called outside a guarded request/);
    assert.equal(check(s.decisions.at(-1), "resource_match").reason, "request_not_bound");
    // the refusal names both calls of the 0.3.0 integration
    assert.match(s.decisions.at(-1).reason, /register the guard with guard\.install\(client\) and build the paying fetch with guard\.wrapFetch\(fetch, \(f\) => wrapFetchWithPayment\(f, client\)\)/);
    assert.equal(s.seller.paid().length, 0);
    assert.equal((await s.pay(s.weather)).status, 200);   // the same client through the guarded fetch still works
  } finally { await s.close(); }
});

test(T("controls with every protection on: free resource, POST body kept on the paid request, query string with prefix terms"), needsBinding, async () => {
  const s = await setup({ terms: (o) => [{ ...entry(`${o}/weather`, "api.weather.v1", "1.00", PAYEE_W), match: "prefix" }],
    names: (hit, o) => (hit.path.startsWith("/weather") ? { url: `${o}${hit.path}`, requirement: requirement("1000000", PAYEE_W) } : null) });
  try {
    assert.equal(await (await s.pay(`${s.origin}/free`, { method: "POST", body: "x" })).text(), "free:POST:x");
    const res = await s.pay(`${s.weather}/daily?city=Paris`, { method: "POST", body: "{\"days\":3}", headers: { "content-type": "application/json" } });
    assert.deepEqual(await res.json(), { paid: true, method: "POST", body: "{\"days\":3}" });
    assert.equal(s.decisions.at(-1).inputs.terms_lookup, "prefix");
    assert.equal(s.decisions.at(-1).inputs.request.url, `${s.weather}/daily?city=Paris`);
    assert.equal(s.seller.paid().length, 1);
  } finally { await s.close(); }
});

test(T("request isolation: concurrent requests through one client are each decided against their own URL"), needsBinding, async () => {
  // /premium answers with /weather's 402 (URL, price and recipient); /weather answers honestly.
  const slow = { cap_id: "m", amount: "100.00", currency: "USD", scope: "per_period", period: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
    alreadySpent: () => new Promise((r) => setTimeout(() => r("0"), 2 + Math.floor(Math.random() * 12))) };
  const s = await setup({ options: { cap: slow }, names: (hit, o) => ({ url: `${o}/weather`, requirement: requirement("1000000", PAYEE_W) }) });
  try {
    const urls = Array.from({ length: 40 }, (_, i) => (i % 2 ? s.premium : s.weather));
    const results = await Promise.allSettled(urls.map((u) => s.pay(u)));
    results.forEach((r, i) => {
      if (urls[i] === s.weather) assert.equal(r.status === "fulfilled" && r.value.status, 200, `request ${i}: ${r.reason?.message}`);
      else assert.match(r.reason?.message ?? "", /resource_match contradicted: the 402 names http:\/\/127\.0\.0\.1:\d+\/weather, but the request was for http:\/\/127\.0\.0\.1:\d+\/premium/, `request ${i}`);
    });
    assert.equal(s.decisions.length, 40);
    for (const d of s.decisions) {
      assert.equal(d.allow, d.inputs.request.url === s.weather);
      assert.equal(d.inputs.terms_entry.resource, d.inputs.request.url);
    }
    assert.deepEqual(s.seller.paid().map((h) => h.path), Array(20).fill("/weather"));
    assert.equal(s.calls.scheme, 20);
  } finally { await s.close(); }
});

test(T("client reuse: blocked and allowed requests in turn, and a second paying fetch on the same client"), needsBinding, async () => {
  const s = await setup({ names: (hit, o) => (hit.path === "/premium" ? { url: `${o}/premium`, requirement: requirement("9000000", PAYEE_P) } : null) });
  try {
    await assert.rejects(s.pay(s.premium), /offered 9\.00 USD above term price 5\.00/);
    assert.equal((await s.pay(s.weather)).status, 200);
    await assert.rejects(s.pay(s.premium), /offered 9\.00 USD above term price 5\.00/);
    const pay2 = s.guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, s.client));
    assert.equal((await pay2(s.weather)).status, 200);
    assert.deepEqual(s.decisions.map((d) => [new URL(d.inputs.request.url).pathname, d.allow, d.permit?.attempt ?? null]), [["/premium", false, null], ["/weather", true, 1], ["/premium", false, null], ["/weather", true, 1]]);
    assert.equal(s.seller.paid().length, 2);
  } finally { await s.close(); }
});

test(T("a later hook cannot change what was allowed: a strict write fails the payment, an ignored write changes nothing"), needsBinding, async () => {
  for (const [how, write, paid] of [
    ["strict write", (c) => { c.selectedRequirements.amount = "9000000"; }, 0],
    ["strict write, nested", (c) => { c.paymentRequired.accepts[0].extra.name = "x"; }, 0],
    ["write that reports failure", (c) => { Reflect.set(c.selectedRequirements, "amount", "9000000"); Reflect.set(c.selectedRequirements, "payTo", PAYEE_P); }, 1],
    ["non-strict write", new Function("c", "c.selectedRequirements.amount = '9000000'; c.paymentRequired.accepts[0].payTo = '0x2222222222222222222222222222222222222222';"), 1],
  ]) {
    const s = await setup();
    try {
      s.client.onBeforePaymentCreation(write);   // after the guard's hook
      if (paid === 0) await assert.rejects(s.pay(s.weather), /Cannot assign to read only property|Cannot add property|object is not extensible/, how);
      else assert.equal((await s.pay(s.weather)).status, 200, how);
      assert.equal(s.seller.paid().length, paid, how);
      assert.equal(s.calls.scheme, paid, `${how}: scheme calls`);
      for (const h of s.seller.paid()) { assert.deepEqual(h.payment.accepted, requirement("1000000", PAYEE_W), how); assert.equal(h.payment.payload.amount, "1000000", how); }
    } finally { await s.close(); }
  }
});

test(T("same payload object, changed contents: a payment altered after it was created is not sent"), needsBinding, async () => {
  const s = await setup();
  try {
    // A scheme whose payload holds a part Object.freeze does not hold, changed in place by a later hook.
    const inner = { mock: true, amount: "1000000" };
    s.client.register(NET, { scheme: "exact", async createPaymentPayload(v) { return { x402Version: v, payload: new Proxy(inner, { preventExtensions: () => false }) }; } });
    s.client.onAfterPaymentCreation(() => { inner.amount = "9000000"; });
    await assert.rejects(s.pay(s.weather), (e) => { assert.equal(e.code, "payment_not_permitted"); return true; });
    assert.equal(s.seller.paid().length, 0);
    assert.equal(s.decisions.at(-1).allow, true);
  } finally { await s.close(); }
});

test(T("payment recovery: the retried payment is decided again with its own permit"), needsBinding, async () => {
  let n = 0;
  const s = await setup({ onPaid: (hit) => (++n === 1 ? { status: 402, body: "{}" } : ok200(hit)) });
  try {
    let asked = 0;
    s.client.onPaymentResponse(() => (++asked === 1 ? { recovered: true } : undefined));
    const res = await s.pay(s.weather);
    assert.equal(res.status, 200);
    assert.deepEqual(s.decisions.map((d) => [d.allow, d.permit.attempt]), [[true, 1], [true, 2]]);
    assert.equal(s.seller.paid().length, 2);
    for (const h of s.seller.paid()) assert.deepEqual(h.payment.accepted, requirement("1000000", PAYEE_W));
  } finally { await s.close(); }
});

test(T("payment recovery: a retry the guard does not allow is not sent"), needsBinding, async () => {
  let spent = "0";
  const cap = { cap_id: "m", amount: "1.50", currency: "USD", scope: "per_period", period: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }, alreadySpent: () => spent };
  const s = await setup({ options: { cap }, onPaid: () => { spent = "1.00"; return { status: 402, body: "{}" }; } });
  try {
    s.client.onPaymentResponse(() => ({ recovered: true }));
    await assert.rejects(s.pay(s.weather), /spend_cap contradicted/);
    assert.deepEqual(s.decisions.map((d) => d.allow), [true, false]);
    assert.equal(s.seller.paid().length, 1);
  } finally { await s.close(); }
});

// Signed mode against the mock of POST /v1/verify-facts (test/helpers.mjs). No live call is made.
const { mockApi, TEST_JWKS } = await import("../helpers.mjs");
const signedOptions = (api, extra = {}) => ({ mode: "signed", fetch: api.fetchImpl, baseUrl: "https://api.test", jwks: TEST_JWKS, now: () => new Date("2026-10-14T12:00:00.000Z"), ...extra });
const SKIPPED = "signed service not called: resource_match is not verified";
const ruleChecks = (d) => d.checks.filter((c) => !c.guard_check);

test(T("signed mode (mock API): a verified match calls the service once for each payment and is paid"), needsBinding, async () => {
  const api = mockApi();
  const s = await setup({ options: signedOptions(api) });
  try {
    const d = await paidOnce(s, s.weather);
    assert.equal(api.calls.length, 1);
    assert.deepEqual(api.calls[0].body.checks.map((c) => c.check_type), ["contract_price_match", "spend_cap"]);
    assert.equal(d.receipt.signature_checked, true);
    assert.ok(ruleChecks(d).every((c) => c.status === "verified" && c.signed === true));
    assert.ok(!d.policy.applied.includes(SKIPPED));
    await paidOnce(s, s.weather);
    assert.equal(api.calls.length, 2);
  } finally { await s.close(); }
  // a verified match at a wrong price: still asked once, stopped on the signed result
  const api2 = mockApi();
  const s2 = await setup({ options: signedOptions(api2), names: (hit, o) => ({ url: `${o}/weather`, requirement: requirement("2000000", PAYEE_W) }) });
  try {
    const d = await stopped(s2, s2.weather, /contract_price_match contradicted: offered 2\.00 USD above term price 1\.00 under contract-price-match\/v0\.1 \(signed receipt\)/);
    assert.equal(api2.calls.length, 1);
    assert.ok(d.receipt.jws);
  } finally { await s2.close(); }
});

// Each row: what the seller's 402 carries, the expected resource_match reason, and the expected [price, cap] states.
const v1Answer = (hit, o) => ({ raw: { status: 402, headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 1, error: "payment required",
  accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "1000000", resource: `${o}/weather`, description: "v1", mimeType: "application/json", payTo: PAYEE_W, maxTimeoutSeconds: 60, asset: USDC, extra: {} }] }) } });
const SIGNED_MISMATCHES = [
  ["a 402 naming another URL at the agreed price", (hit, o) => ({ url: `${o}/weather?x=1`, requirement: requirement("1000000", PAYEE_W) }), "resource_url_differs", ["verified", "verified"]],
  ["a 402 naming another URL at 1000.00", (hit, o) => ({ url: `${o}/other`, requirement: requirement("1000000000", PAYEE_P) }), "resource_url_differs", ["contradicted", "contradicted"]],
  ["a 402 naming a dearer entry of the buyer's own", (hit, o) => ({ url: `${o}/premium`, requirement: requirement("5000000", PAYEE_P) }), "resource_url_differs", ["contradicted", "verified"]],
  ["a 402 with no resource.url", (hit, o) => ({ paymentRequired: { x402Version: 2, error: "payment required", resource: { description: "test" }, accepts: [requirement("1000000", PAYEE_W)] } }), "resource_url_missing", ["indeterminate", "indeterminate"]],
  ["an x402 version 1 402", v1Answer, "x402_version_unsupported", ["indeterminate", "indeterminate"]],
];
for (const [what, names, reason, [price, cap]] of SIGNED_MISMATCHES) {
  test(T(`signed mode (mock API): ${what}: zero API calls; price and cap reported unsigned, after the mismatch`), needsBinding, async (t) => {
    for (const policies of [{}, ALLOW_ALL]) {
      const api = mockApi();
      const s = await setup({ options: signedOptions(api, policies), names });
      try {
        s.client.registerV1("base", s.mockScheme);
        await assert.rejects(s.pay(s.weather));
        assert.equal(api.calls.length, 0, "the service was called");
        assert.equal(s.calls.scheme, 0);
        assert.equal(s.seller.paid().length, 0);
        if (s.decisions.length === 0) { t.diagnostic(`${VERSION}: the client refused this 402 before the guard was asked`); continue; }
        const d = s.decisions.at(-1), rm = check(d, "resource_match");
        assert.equal(rm.reason, reason);
        assert.equal(d.mode, "signed");
        assert.equal(d.receipt, null);
        assert.deepEqual(ruleChecks(d).map((c) => c.status), [price, cap]);
        assert.ok(ruleChecks(d).every((c) => c.signed !== true), "a rule result is marked signed");
        for (const c of ruleChecks(d)) if (c.status === "verified" || c.status === "contradicted") { assert.equal(c.signed, false); assert.match(c.summary, /\(unsigned, computed locally\)$/); }
        assert.ok(d.reason.startsWith(`@tanilo/x402-guard: ${rm.summary}`), d.reason);
        assert.ok(d.policy.applied[0].startsWith("resource_match "));
        assert.equal(d.policy.applied[1], SKIPPED);
      } finally { await s.close(); }
    }
  });
}

test(T("signed mode (mock API): a request redirected before the 402, and the hook alone with no guarded fetch: zero API calls"), needsBinding, async () => {
  const api = mockApi();
  const s = await setup({ options: signedOptions(api), names: (hit, o) => (hit.path === "/moved" ? { url: `${o}/weather`, requirement: requirement("1000000", PAYEE_W) } : null),
    terms: (o) => [entry(`${o}/weather`, "api.weather.v1", "1.00", PAYEE_W), entry(`${o}/start`, "api.weather.v1", "1.00", PAYEE_W)] });
  const front = await serve(() => ({ status: 302, headers: { location: `${s.origin}/moved` } }));
  try {
    await assert.rejects(s.pay(`${front.origin}/start`), /resource_match contradicted: the request for .* was redirected before the 402/);
    assert.equal(check(s.decisions.at(-1), "resource_match").reason, "request_redirected");
    assert.equal(api.calls.length, 0);
    assert.equal(s.calls.scheme, 0);
    assert.equal(s.seller.paid().length + front.paid().length, 0);
  } finally { await s.close(); await front.close(); }
  const api2 = mockApi();
  const s2 = await setup({ options: signedOptions(api2, ALLOW_ALL) });
  try {
    await assert.rejects(wrapFetchWithPayment(fetch, s2.client)(s2.weather), /resource_match indeterminate: the guard was called outside a guarded request/);
    const d = s2.decisions.at(-1);
    assert.equal(check(d, "resource_match").reason, "request_not_bound");
    assert.deepEqual([check(d, "spend_cap").status, check(d, "spend_cap").signed], ["verified", false]);
    assert.equal(api2.calls.length, 0);
    assert.equal(s2.calls.scheme, 0);
    assert.equal(s2.seller.paid().length, 0);
  } finally { await s2.close(); }
});

// ── group 3: further mismatch cases, on the repo example's configuration. Needs guard.wrapFetch. ───────
// Base configuration: one exact entry at 1.00, a per-purchase cap of 5.00, no payTo, asset or network, and every
// policy at its default. Every stop before signing asserts zero scheme calls and zero paid requests; every payment
// asserts exactly one of each.

const example = (extra = {}) => setup({ terms: (o) => [priceOnly(`${o}/weather`)], ...extra, options: { cap: CAP5, assets: ASSETS_ALL, ...(extra.options ?? {}) } });
const offer = (amount, payTo = PAYEE_W, path = null) => (hit, o) => ({ url: `${o}${path ?? hit.path}`, requirement: requirement(amount, payTo) });
const PRICE_2 = /^Failed to create payment payload: Payment creation aborted: @tanilo\/x402-guard: contract_price_match contradicted: offered 2\.00 USD above term price 1\.00/;

test(T("the example configuration: the seller asks 2.00 against the 1.00 term: stopped on price"), needsBinding, async () => {
  const s = await example({ names: offer("2000000") });
  try {
    const d = await stopped(s, s.weather, PRICE_2);
    assert.deepEqual(statuses(d), { contract_price_match: "contradicted", spend_cap: "verified", payee_match: "not_configured", asset_match: "not_configured", network_match: "not_configured", resource_match: "verified" });
    assert.equal(d.policy.onNotEvaluated, "block");
  } finally { await s.close(); }
});

test(T("the example configuration: the seller asks 1.00: paid once under the default policy, with the undeclared fields reported not_configured"), needsBinding, async () => {
  const s = await example({ names: offer("1000000") });
  try {
    const d = await paidOnce(s, s.weather);
    assert.deepEqual(statuses(d), { contract_price_match: "verified", spend_cap: "verified", payee_match: "not_configured", asset_match: "not_configured", network_match: "not_configured", resource_match: "verified" });
    assert.deepEqual(d.policy.applied, ["not_configured: not blocked (no protection for that field)"]);
  } finally { await s.close(); }
});

test(T("price-only terms, the seller's payTo is another address, price correct: paid, payee not_configured"), needsBinding, async () => {
  const s = await example({ names: offer("1000000", PAYEE_P) });
  try {
    const d = await paidOnce(s, s.weather);
    assert.deepEqual([check(d, "payee_match").status, check(d, "payee_match").reason], ["not_configured", "no_payTo_in_terms"]);
    assert.equal(s.seller.paid()[0].payment.accepted.payTo, PAYEE_P);
  } finally { await s.close(); }
});

const MIXED = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
test(T("payTo declared, the seller gives the same address in upper-case hex: paid"), needsBinding, async () => {
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "1.00", { payTo: MIXED })], names: offer("1000000", "0x" + MIXED.slice(2).toUpperCase()) });
  try { assert.equal(check(await paidOnce(s, s.weather), "payee_match").status, "verified"); } finally { await s.close(); }
});

test(T("payTo declared, the seller gives another address at the right price: stopped on the payee"), needsBinding, async () => {
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "1.00", { payTo: PAYEE_W })], names: offer("1000000", PAYEE_P) });
  try {
    const d = await stopped(s, s.weather, /Payment creation aborted: @tanilo\/x402-guard: payee_match contradicted: the payment goes to 0x2222222222222222222222222222222222222222, but the supplied terms name 0x1111111111111111111111111111111111111111/);
    assert.equal(check(d, "contract_price_match").status, "verified");
    assert.equal(check(d, "resource_match").status, "verified");
  } finally { await s.close(); }
});

test(T("network declared Base, offered on Base Sepolia: stopped on the network"), needsBinding, async () => {
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "1.00", { network: NET })],
    names: (hit, o) => ({ url: `${o}/weather`, requirement: { ...requirement("1000000", PAYEE_W), network: NET_SEP, asset: USDC_SEP } }) });
  try {
    const d = await stopped(s, s.weather, /Payment creation aborted: @tanilo\/x402-guard: network_match contradicted: the payment is on eip155:84532, but the supplied terms name eip155:8453/);
    assert.equal(check(d, "contract_price_match").status, "verified");
  } finally { await s.close(); }
});

test(T("asset declared USDC, offered in another mapped USD asset: stopped on the asset"), needsBinding, async () => {
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "1.00", { asset: USDC })],
    names: (hit, o) => ({ url: `${o}/weather`, requirement: { ...requirement("1000000", PAYEE_W), asset: USDT } }) });
  try {
    const d = await stopped(s, s.weather, new RegExp(`Payment creation aborted: @tanilo/x402-guard: asset_match contradicted: the payment is in ${USDT}, but the supplied terms name ${USDC}`));
    assert.equal(check(d, "contract_price_match").status, "verified");
  } finally { await s.close(); }
});

test(T("an asset that is not in the assets map: stopped, the amount is not guessed"), needsBinding, async () => {
  const unknown = "0x9999999999999999999999999999999999999999";
  const s = await example({ names: (hit, o) => ({ url: `${o}/weather`, requirement: { ...requirement("1000000", PAYEE_W), asset: unknown } }) });
  try {
    const d = await stopped(s, s.weather, new RegExp(`contract_price_match indeterminate: asset ${unknown} on eip155:8453 is not in the supplied assets map`));
    assert.deepEqual([check(d, "contract_price_match").status, check(d, "contract_price_match").reason], ["indeterminate", "amount_unreadable"]);
    assert.equal(check(d, "resource_match").status, "verified");
  } finally { await s.close(); }
});

test(T("an x402 version 1 402 is stopped, also with every policy set to allow"), needsBinding, async (t) => {
  for (const policies of [{}, ALLOW_ALL]) {
    const v1 = (hit, o) => ({ raw: { status: 402, headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 1, error: "payment required",
      accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "1000000", resource: `${o}/weather`, description: "v1", mimeType: "application/json", payTo: PAYEE_W, maxTimeoutSeconds: 60, asset: USDC, extra: {} }] }) } });
    const s = await example({ names: v1, options: policies });
    try {
      s.client.registerV1("base", s.mockScheme);   // so that the client itself would be able to pay a version 1 offer
      await assert.rejects(s.pay(s.weather));
      assert.equal(s.calls.scheme, 0);
      assert.equal(s.seller.paid().length, 0);
      if (s.decisions.length === 0) t.diagnostic(`${VERSION}: the client refused the version 1 offer before the guard was asked`);
      else {
        const d = s.decisions.at(-1);
        assert.deepEqual([check(d, "resource_match").status, check(d, "resource_match").reason], ["indeterminate", "x402_version_unsupported"]);
        assert.match(d.reason, /x402 version 1 requirements are not read by this guard|not an x402 version this guard reads/);
        assert.ok(d.policy.applied.includes("resource_match indeterminate (x402_version_unsupported): always abort"));
      }
    } finally { await s.close(); }
  }
});

test(T("two exact terms entries for one URL: stopped as ambiguous"), needsBinding, async () => {
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "1.00"), priceOnly(`${o}/weather`, "2.00")], names: offer("1000000") });
  try {
    const d = await stopped(s, s.weather, /contract_price_match indeterminate: 2 supplied terms entries match http:\/\/127\.0\.0\.1:\d+\/weather equally \(exact\)/);
    assert.equal(check(d, "contract_price_match").reason, "terms_entry_ambiguous");
    assert.equal(check(d, "resource_match").status, "verified");
  } finally { await s.close(); }
});

const prefixA = (o) => [priceOnly(`${o}/api/a`, "1.00", { match: "prefix" })];
test(T("prefix /api/a, request /api/a/x at 2.00: the prefix terms apply and the price stops it"), needsBinding, async () => {
  const s = await example({ terms: prefixA, names: offer("2000000") });
  try {
    const d = await stopped(s, `${s.origin}/api/a/x`, PRICE_2);
    assert.equal(d.inputs.terms_lookup, "prefix");
    assert.equal(check(d, "resource_match").status, "verified");
  } finally { await s.close(); }
});

test(T("prefix /api/a, request /api/ab at 2.00: no terms apply; stopped by default as not_evaluated, not as a mismatch"), needsBinding, async () => {
  const s = await example({ terms: prefixA, names: offer("2000000") });
  try {
    const d = await stopped(s, `${s.origin}/api/ab`, /contract_price_match not evaluated: no supplied terms for http:\/\/127\.0\.0\.1:\d+\/api\/ab/);
    assert.deepEqual([check(d, "contract_price_match").status, check(d, "contract_price_match").reason], ["not_evaluated", "no_terms_for_resource"]);
    assert.equal(check(d, "resource_match").status, "verified", "missing terms are recorded apart from a mismatched resource");
    assert.ok(d.policy.applied.includes("not_evaluated: onNotEvaluated = block"));
    assert.ok(!d.policy.applied.some((a) => a.startsWith("resource_match")));
  } finally { await s.close(); }
});

test(T("per-period cap 5.00, nothing spent, two payments of 3.00 at once: both are paid (the guard reserves nothing; unchanged by design)"), needsBinding, async () => {
  const cap = { cap_id: "day", amount: "5.00", currency: "USD", scope: "per_period", period: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }, alreadySpent: () => "0" };
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "3.00")], names: offer("3000000"), options: { cap } });
  try {
    const results = await Promise.all([s.pay(s.weather), s.pay(s.weather)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal(s.calls.scheme, 2);
    assert.equal(s.seller.paid().length, 2);
    assert.deepEqual(s.decisions.map((d) => [d.allow, check(d, "spend_cap").status]), [[true, "verified"], [true, "verified"]]);
  } finally { await s.close(); }
});

test(T("per-period cap 5.00, 3.00 already spent, one payment of 3.00: stopped on the cap"), needsBinding, async () => {
  const cap = { cap_id: "day", amount: "5.00", currency: "USD", scope: "per_period", period: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }, alreadySpent: () => "3.00" };
  const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "3.00")], names: offer("3000000"), options: { cap } });
  try {
    const d = await stopped(s, s.weather, /spend_cap contradicted: offered total 3\.00 USD exceeds the remaining supplied cap 2\.00 by 1\.00/);
    assert.equal(check(d, "contract_price_match").status, "verified");
  } finally { await s.close(); }
});

// Every mismatch case twice: with another price and another recipient, and with the seller asking the correct
// price and the correct recipient, where the mismatch is the only reason left to stop.
const MISMATCHES = [
  { what: "another path", path: "/weather", named: (o) => `${o}/other`, otherPriceAndPayee: ["9000000", PAYEE_P] },
  { what: "a query string", path: "/weather", named: (o) => `${o}/weather?units=metric`, otherPriceAndPayee: ["9000000", PAYEE_P] },
  { what: "a trailing slash", path: "/weather", named: (o) => `${o}/weather/`, otherPriceAndPayee: ["9000000", PAYEE_P] },
  { what: "another path, no cap, 1000.00 asked", path: "/weather", named: (o) => `${o}/other`, otherPriceAndPayee: ["1000000000", PAYEE_W], options: { cap: undefined } },
  { what: "a dearer entry of the buyer's own", path: "/weather", named: (o) => `${o}/premium`, otherPriceAndPayee: ["5000000", PAYEE_P],
    terms: (o) => [entry(`${o}/weather`, "api.weather.v1", "1.00", PAYEE_W), entry(`${o}/premium`, "api.premium.v1", "5.00", PAYEE_P)], options: { onNotEvaluated: "block" } },
  { what: "another URL and another payee, payTo declared", path: "/weather", named: (o) => `${o}/other`, otherPriceAndPayee: ["1000000", PAYEE_P], terms: (o) => [priceOnly(`${o}/weather`, "1.00", { payTo: PAYEE_W })] },
  { what: "/api/a/../b for a request to /api/a/x under prefix terms", path: "/api/a/x", named: (o) => `${o}/api/a/../b`, otherPriceAndPayee: ["2000000", PAYEE_W], terms: prefixA },
];
for (const m of MISMATCHES) {
  for (const [variant, [amount, payTo]] of [["another price and payee", m.otherPriceAndPayee], ["correct price and payee", ["1000000", PAYEE_W]]]) {
    test(T(`a 402 naming ${m.what} (${variant}) is stopped before signing as resource_url_differs`), needsBinding, async () => {
      const s = await example({ ...(m.terms ? { terms: m.terms } : {}), options: m.options ?? {}, names: (hit, o) => ({ url: m.named(o), requirement: requirement(amount, payTo) }) });
      try {
        const asked = `${s.origin}${m.path}`;
        const d = await stopped(s, asked, /Payment creation aborted: @tanilo\/x402-guard: .*resource_match contradicted: the 402 names /);
        const rm = check(d, "resource_match");
        assert.deepEqual([rm.status, rm.reason], ["contradicted", "resource_url_differs"]);
        assert.equal(rm.input.requested_url, asked);
        assert.ok(d.policy.applied.includes("resource_match contradicted (resource_url_differs): always abort"));
        if (d.inputs.terms_entry) assert.ok(asked.startsWith(d.inputs.terms_entry.resource), "the terms consulted are the requested URL's");
        if (variant === "correct price and payee") onlyTheMismatch(d, "resource_url_differs");
      } finally { await s.close(); }
    });
  }
}

// The three ways a seller's 402 can name a URL other than the one requested, each with its matching-URL control.
// The terms entry declares the price, recipient, asset and network for the requested URL, and the seller asks the
// agreed price to the agreed recipient, so the URL it names is the only difference between a case and its control.
const MIGRATION = [
  { what: "the seller adds a query string to the URL it names", path: "/weather", named: (o) => `${o}/weather?units=metric` },
  { what: "the seller drops the query string from the URL it names", path: "/weather?city=Paris", named: (o) => `${o}/weather` },
  { what: "the seller names another path", path: "/weather", named: (o) => `${o}/forecast` },
];
for (const m of MIGRATION) {
  const terms = (o) => [entry(`${o}${m.path}`, "api.weather.v1", "1.00", PAYEE_W)];
  test(T(`migration: ${m.what}: stopped before signing, under the defaults and with every policy set to allow`), needsBinding, async () => {
    for (const policies of [{}, ALLOW_ALL]) {
      const s = await setup({ terms, options: policies, names: (hit, o) => ({ url: m.named(o), requirement: requirement("1000000", PAYEE_W) }) });
      try {
        const asked = `${s.origin}${m.path}`;
        const d = await stopped(s, asked, /Payment creation aborted: @tanilo\/x402-guard: resource_match contradicted: the 402 names /);
        const rm = check(d, "resource_match");
        assert.deepEqual([rm.status, rm.reason], ["contradicted", "resource_url_differs"]);
        assert.deepEqual(rm.input, { requested_url: asked, response_url: asked, resource_url: m.named(s.origin), comparison: "URL serialization, fragment removed" });
        assert.equal(d.inputs.terms_entry.resource, asked, "the terms consulted are the requested URL's");
        assert.equal(d.policy.applied[0], "resource_match contradicted (resource_url_differs): always abort");
        assert.deepEqual(statuses(d), { contract_price_match: "verified", spend_cap: "verified", payee_match: "verified", asset_match: "verified", network_match: "verified", resource_match: "contradicted" });
        assert.equal(d.permit, null);
      } finally { await s.close(); }
    }
  });
  test(T(`migration, control for "${m.what}": the same seller names the requested URL (${m.path}) and is paid once`), needsBinding, async () => {
    const s = await setup({ terms, names: (hit, o) => ({ url: `${o}${m.path}`, requirement: requirement("1000000", PAYEE_W) }) });
    try {
      const asked = `${s.origin}${m.path}`;
      const d = await paidOnce(s, asked);
      assert.equal(s.seller.paid()[0].path, m.path, "the payment went to the requested URL, query string included");
      assert.deepEqual(s.seller.paid()[0].payment.accepted, requirement("1000000", PAYEE_W));
      assert.deepEqual(statuses(d), { contract_price_match: "verified", spend_cap: "verified", payee_match: "verified", asset_match: "verified", network_match: "verified", resource_match: "verified" });
      assert.deepEqual(d.inputs.request, { url: asked, bound_by: "guard.wrapFetch", response_url: asked, redirected: false });
    } finally { await s.close(); }
  });
}

// No policy waives the request binding.
const noUrl = (edit) => (hit, o) => { const pr = { x402Version: 2, error: "payment required", resource: { url: `${o}/weather`, description: "test" }, accepts: [requirement("1000000000", PAYEE_P)] }; edit(pr, o); return { paymentRequired: pr }; };
for (const [what, names, extra, reason] of [
  ["a 402 with no resource.url, asking 1000.00 against a 1.00 term", noUrl((pr) => { delete pr.resource.url; }), {}, "resource_url_missing"],
  ["a 402 with resource.url \"\", asking 1000.00", noUrl((pr) => { pr.resource.url = ""; }), {}, "resource_url_missing"],
  ["a 402 naming another URL at 1000.00 while options.now throws", noUrl((pr, o) => { pr.resource.url = `${o}/other`; }), { now: () => { throw new Error("clock"); } }, "resource_url_differs"],
]) {
  test(T(`${what} is stopped under onIndeterminate: allow and under every policy set to allow`), needsBinding, async (t) => {
    for (const policies of [{ onIndeterminate: "allow" }, ALLOW_ALL, {}]) {
      const s = await example({ terms: (o) => [priceOnly(`${o}/weather`, "1.00", { payTo: PAYEE_W, asset: USDC, network: NET })], names, options: { ...policies, ...extra } });
      try {
        await assert.rejects(s.pay(s.weather));
        assert.equal(s.calls.scheme, 0, JSON.stringify(policies));
        assert.equal(s.seller.paid().length, 0, JSON.stringify(policies));
        if (s.decisions.length === 0) t.diagnostic(`${VERSION}: the client refused this 402 before the guard was asked`);
        else {
          const d = s.decisions.at(-1);
          assert.equal(d.allow, false);
          assert.equal(check(d, "resource_match").reason, reason);
          assert.ok(d.policy.applied.some((a) => a.startsWith("resource_match ") && a.endsWith(": always abort")), JSON.stringify(d.policy.applied));
        }
      } finally { await s.close(); }
    }
  });
}

// require, at payment time: the caller's terms array is read at each payment, so a required field can go missing
// after the guard was built.
const BINDING_OF = { payTo: "payee_match", asset: "asset_match", network: "network_match" };
for (const k of ["payTo", "asset", "network"]) {
  test(T(`require: a required ${k} deleted from the caller's terms entry after the guard was built is stopped before signing under every policy`), needsBinding, async () => {
    // every permissive policy that may be combined with the required field (require: ["payTo"] refuses onPayeeMismatch: "allow")
    for (const policies of [{}, { onIndeterminate: "allow" }, ALLOW_REST]) {
      let held;
      // the seller is honest about the URL and the price; for payTo it names another payee
      const s = await example({ terms: (o) => (held = [priceOnly(`${o}/weather`, "1.00", { payTo: PAYEE_W, asset: USDC, network: NET })]), names: offer("1000000", k === "payTo" ? PAYEE_P : PAYEE_W), options: { require: [k], ...policies } });
      try {
        delete held[0][k];
        const d = await stopped(s, s.weather, new RegExp(`Payment creation aborted: @tanilo/x402-guard: ${BINDING_OF[k]} indeterminate: require lists "${k}"`));
        const c = check(d, BINDING_OF[k]);
        assert.deepEqual([c.status, c.reason], ["indeterminate", `required_${k}_missing`]);
        assert.ok(d.policy.applied.includes(`${BINDING_OF[k]} indeterminate (required_${k}_missing): always abort (require lists "${k}")`), JSON.stringify(d.policy.applied));
        assert.equal(check(d, "resource_match").status, "verified");
      } finally { await s.close(); }
    }
  });
}

test(T("require: with the field still in the entry the payment is made once, as without require; without require a deleted field is not_configured and paid"), needsBinding, async () => {
  const full = (o) => [priceOnly(`${o}/weather`, "1.00", { payTo: PAYEE_W, asset: USDC, network: NET })];
  const a = await example({ terms: full, names: offer("1000000") });
  const b = await example({ terms: full, names: offer("1000000"), options: { require: ["payTo", "asset", "network", "cap"] } });
  try {
    const da = await paidOnce(a, a.weather), db = await paidOnce(b, b.weather);
    assert.deepEqual(statuses(db), statuses(da));
    assert.deepEqual(db.policy, da.policy);
  } finally { await a.close(); await b.close(); }
  let held;
  const c = await example({ terms: (o) => (held = full(o)), names: offer("1000000", PAYEE_P) });
  try {
    delete held[0].payTo;
    const d = await paidOnce(c, c.weather);
    assert.deepEqual([check(d, "payee_match").status, check(d, "payee_match").reason], ["not_configured", "no_payTo_in_terms"]);
  } finally { await c.close(); }
});

// Failure recovery inside the real client: a replacement payment the guard never allowed.
const replacement = (o) => ({ x402Version: 2, payload: { replaced: true }, resource: { url: `${o}/weather` }, accepted: requirement("999000000", PAYEE_P) });
const fullTerms = (o) => [priceOnly(`${o}/weather`, "1.00", { payTo: PAYEE_W, asset: USDC, network: NET })];

test(T("failure recovery: the scheme throws and a failure hook returns a replacement payment: nothing is sent"), needsBinding, async () => {
  let offered = 0;
  const s = await example({ terms: fullTerms, names: offer("1000000"), scheme: { scheme: "exact", async createPaymentPayload() { throw new Error("scheme failed"); } },
    hooks: (c) => c.onPaymentCreationFailure(async (x) => { offered++; return { recovered: true, payload: replacement(new URL(x.paymentRequired.resource.url).origin) }; }) });
  try {
    await assert.rejects(s.pay(s.weather), (e) => { assert.equal(e.code, "payment_not_permitted"); return true; });
    assert.equal(offered, 1);
    assert.equal(s.seller.paid().length, 0);
    assert.equal(s.decisions.at(-1).allow, true);   // the guard allowed the honest offer; what came back was not that payment
  } finally { await s.close(); }
});

test(T("failure recovery: a later after-hook throws and a failure hook returns a replacement payment: nothing is sent"), needsBinding, async () => {
  let offered = 0;
  const s = await example({ terms: fullTerms, names: offer("1000000"),
    hooks: (c) => { c.onAfterPaymentCreation(async () => { throw new Error("later hook"); }); c.onPaymentCreationFailure(async (x) => { offered++; return { recovered: true, payload: replacement(new URL(x.paymentRequired.resource.url).origin) }; }); } });
  try {
    await assert.rejects(s.pay(s.weather), (e) => { assert.equal(e.code, "payment_not_permitted"); return true; });
    assert.equal(offered, 1);
    assert.equal(s.calls.scheme, 1);   // the allowed payment was created; it was the replacement that was refused
    assert.equal(s.seller.paid().length, 0);
  } finally { await s.close(); }
});

test(T("failure recovery: a guard refusal is final; the failure hook is never called and nothing is created or sent"), needsBinding, async () => {
  let offered = 0;
  const s = await example({ terms: fullTerms, names: offer("2000000"),
    hooks: (c) => c.onPaymentCreationFailure(async (x) => { offered++; return { recovered: true, payload: replacement(new URL(x.paymentRequired.resource.url).origin) }; }) });
  try {
    await stopped(s, s.weather, PRICE_2);
    assert.equal(offered, 0, "the client offers no recovery for a refusal made before payment creation");
  } finally { await s.close(); }
});

// Fail closed before the client's payment scheme in both modes. Stub the service and count calls.
for (const mode of ["local", "signed"]) {
  for (const [label, reason, options] of [
    ["evaluation throws", "guard_error", { assets: new Proxy({}, { get() { throw new Error("test failure"); } }) }],
    ["clock throws", "clock_error", { now: () => { throw new Error("test failure"); } }],
    ["invalid Date", "clock_error", { now: () => new Date(NaN) }],
    ["non-Date", "clock_error", { now: () => "2026-10-14" }],
  ]) {
    test(T(mode + " / " + label + " blocks even when all policies allow"), needsBinding, async () => {
      let calls = 0;
      const s = await setup({ options: { mode, ...ALLOW_ALL, require: [], ...options,
        fetch: async () => { calls++; throw new Error("unexpected API call"); } } });
      try {
        const d = await stopped(s, s.weather, new RegExp(reason));
        assert.equal(s.decisions.length, 1);
        assert.equal(calls, 0);
        assert.equal(d.allow, false);
        assert.equal(d.permit, null);
        assert.equal(d.receipt, null);
        assert.deepEqual(d.checks.map(c => [c.check_type, c.status]), [
          ["contract_price_match", "indeterminate"], ["spend_cap", "indeterminate"], ["resource_match", "verified"],
        ]);
        assert.deepEqual(d.checks.slice(0, 2).map(c => c.reason), [reason, reason]);
        assert.deepEqual(d.policy.applied, [reason + ": always abort"]);
      } finally { await s.close(); }
    });
  }
}

// A fresh budget for each run. Match price and all bindings to isolate the six-decimal cap boundary.
for (const [atomic, price, allow] of [
  ["1999999", "1.999999", true], ["2000000", "2.000000", true], ["2000001", "2.000001", false],
]) {
  test(T("period cap 2.000000 remaining, Guard evaluates " + price), needsBinding, async () => {
    let reads = 0;
    const cap = { cap_id: "boundary", amount: "5.00", currency: "USD", scope: "per_period",
      period: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" },
      alreadySpent: () => { reads++; return "3.00"; } };
    const s = await setup({ terms: o => [entry(o + "/weather", "api.weather.v1", price, PAYEE_W)],
      names: offer(atomic), options: { cap, now: () => new Date("2026-10-14T12:00:00Z") } });
    try {
      const d = allow ? await paidOnce(s, s.weather) : await stopped(s, s.weather, /spend_cap contradicted/);
      assert.equal(reads, 1);
      assert.equal(s.decisions.length, 1);
      assert.equal(d.amount.atomic, atomic);
      assert.equal(d.allow, allow);
      assert.equal(Boolean(d.permit), allow);
      assert.equal(check(d, "spend_cap").status, allow ? "verified" : "contradicted");
      assert.equal(d.checks.filter(c => c.check_type !== "spend_cap" && c.status === "verified").length, 5);
    } finally { await s.close(); }
  });
}

for (const mode of ["local", "signed"]) {
  for (const kind of ["undefined member", "price exception", "cap exception"]) {
    test(T("evaluation failure " + mode + " / " + kind + " stops before signing"), needsBinding, async () => {
      let api = 0, throws = 0;
      const fail = () => { throws++; throw Error("fixture"); };
      const options = { mode, ...ALLOW_ALL, require: [],
        fetch: async () => { api++; throw Error("unexpected service call"); } };
      if (kind === "cap exception") options.cap = { ...CAP, scope: "per_period", alreadySpent: () => "0",
        period: { get from() { return fail(); }, to: "2027-01-01T00:00:00Z" } };
      const s = await setup({ options, names: offer("9000000"), terms: origin => {
        const e = entry(origin + "/weather", "api.weather.v1", "1.00", PAYEE_W);
        if (kind === "undefined member") e.terms[0].effective_to = undefined;
        if (kind === "price exception") Object.defineProperty(e.terms[0], "price_per_unit", { get: fail, enumerable: true });
        return [e];
      } });
      try {
        const d = await stopped(s, s.weather, /guard_error/);
        assert.deepEqual([s.decisions.length, api, d.allow, d.permit, d.receipt], [1, 0, false, null, null]);
        if (kind !== "undefined member") assert.ok(throws > 0);
      } finally { await s.close(); }
    });
  }
}
