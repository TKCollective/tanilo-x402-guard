// 0.3.0: the supplied terms are chosen by the URL the buyer requested, never by the URL the seller writes in its
// 402; a hook call with no requested URL is always stopped; onNotEvaluated defaults to "block"; every allowed
// attempt gets its own permit, checked again when the payment is created and when it is sent.
//
// Everything here is local and simulated: the hook called directly, or a stand-in for the x402 client and
// wrapFetchWithPayment over an in-memory network (test/mini-x402.mjs). The same cases run inside the real
// @x402/core and @x402/fetch in test/compat/x402.security.mjs. Every test checks the reason for the decision,
// not only whether the payment went through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { taniloGuard } from "../src/index.js";
import { ASSETS, NOW, NET, USDC_BASE, TERMS, mockApi, TEST_JWKS } from "./helpers.mjs";
import * as binding from "../src/binding.js";
import { MiniClient, miniWrapFetchWithPayment, fakeNet, sellerRoute, inGuardedRequest } from "./mini-x402.mjs";

const WEATHER = "https://seller.example/weather", PREMIUM = "https://seller.example/premium";
const PAYEE_W = "0x1111111111111111111111111111111111111111", PAYEE_P = "0x2222222222222222222222222222222222222222";
const term = (sku, price) => ({ agreement_id: "MSA-2026-014", version: "1", seller: "seller.example", product_scope: { skus: [sku] }, currency: "USD", unit: "call", price_per_unit: price, effective_from: "2026-01-01T00:00:00Z" });
const entry = (resource, sku, price, payTo, extra = {}) => ({ resource, seller: "seller.example", sku, unit: "call", payTo, asset: USDC_BASE, network: NET, terms: [term(sku, price)], ...extra });
const TWO = [entry(WEATHER, "api.weather.v1", "1.00", PAYEE_W), entry(PREMIUM, "api.premium.v1", "5.00", PAYEE_P)];
const CAP = { cap_id: "c", amount: "10.00", currency: "USD", scope: "per_purchase" };
const ALLOW_ALL = { onIndeterminate: "allow", onNotEvaluated: "allow", onUnavailable: "allow", onPayeeMismatch: "allow" };
// Every permissive policy that can be combined with require: ["payTo"] (onPayeeMismatch: "allow" cannot: the guard refuses to start).
const ALLOW_REST = { onIndeterminate: "allow", onNotEvaluated: "allow", onUnavailable: "allow" };

const G = (o = {}) => taniloGuard({ terms: TWO, cap: CAP, assets: ASSETS, now: NOW, ...o });   // every policy at its default
const requirement = (amount, payTo, extra = {}) => ({ scheme: "exact", network: NET, asset: USDC_BASE, amount, payTo, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" }, ...extra });
const c402 = (resourceUrl, amount = "1000000", payTo = PAYEE_W) => {
  const r = requirement(amount, payTo);
  return { paymentRequired: { x402Version: 2, resource: { url: resourceUrl }, accepts: [r] }, selectedRequirements: r };
};
const rec = () => { const decisions = []; return { decisions, onDecision: (d) => { decisions.push(d); } }; };
const check = (d, ct) => d.checks.find((c) => c.check_type === ct);
// The hook, called inside a guarded request for `url` (a local test double over guard.wrapFetch).
const at = (guard, url, context) => inGuardedRequest(guard, url, () => guard(context));

function flow({ routes, options = {}, client = new MiniClient(), delayMs = 0 } = {}) {
  const r = rec();
  const guard = G({ ...r, ...options });
  guard.install(client);
  const net = fakeNet(routes, { delayMs });
  const pay = guard.wrapFetch(net.fetch, (f) => miniWrapFetchWithPayment(f, client));
  return { guard, client, net, pay, decisions: r.decisions };
}
const honest = (url, amount, payTo) => sellerRoute({ resourceUrl: url, requirement: requirement(amount, payTo) });

// ── the requested URL decides, at the hook ──────────────────────────────────────────────────────────────────────────

test("control: the 402 names the requested URL at the agreed price: allowed, every check verified, one permit", async () => {
  const r = rec();
  assert.equal(await at(G(r), WEATHER, c402(WEATHER)), undefined);
  const d = r.decisions[0];
  assert.equal(d.allow, true);
  assert.deepEqual(d.checks.map((c) => [c.check_type, c.status]), [
    ["contract_price_match", "verified"], ["spend_cap", "verified"], ["payee_match", "verified"], ["asset_match", "verified"], ["network_match", "verified"], ["resource_match", "verified"]]);
  assert.deepEqual(d.policy.applied, ["every check verified"]);
  assert.deepEqual(check(d, "resource_match").input, { requested_url: WEATHER, response_url: WEATHER, resource_url: WEATHER, comparison: "URL serialization, fragment removed" });
  assert.equal(check(d, "resource_match").guard_check, true);
  assert.equal(d.inputs.terms_lookup, "exact");
  assert.equal(d.inputs.request.url, WEATHER);
  assert.equal(d.permit.attempt, 1);
  assert.match(d.permit.requirements_sha256, /^sha256-[0-9a-f]{64}$/);
});

const UNMATCHED = [
  ["another path", "https://seller.example/other"],
  ["a query string", `${WEATHER}?units=metric`],
  ["a trailing slash", `${WEATHER}/`],
  ["another origin", "https://other.example/weather"],
  ["another scheme", "http://seller.example/weather"],
  ["another port", "https://seller.example:8443/weather"],
  ["a different percent-encoding", "https://seller.example/%77eather"],
  ["not a URL", "weather"],
];
for (const [what, named] of UNMATCHED) {
  test(`a 402 naming ${what} is stopped as resource_url_differs, under the defaults and with every policy set to allow`, async () => {
    for (const options of [{}, ALLOW_ALL, { onNotEvaluated: "block" }]) {
      const r = rec();
      const out = await at(G({ ...r, ...options }), WEATHER, c402(named));
      assert.equal(out?.abort, true, JSON.stringify(options));
      const d = r.decisions[0], rm = check(d, "resource_match");
      assert.equal(rm.status, "contradicted");
      assert.equal(rm.reason, "resource_url_differs");
      assert.ok(d.policy.applied.includes("resource_match contradicted (resource_url_differs): always abort"), JSON.stringify(d.policy.applied));
      assert.ok(out.reason.includes(`resource_match contradicted: the 402 names ${named}, but the request was for ${WEATHER}`), out.reason);
      // the terms that were looked up are the requested URL's, whatever the 402 names
      assert.equal(d.inputs.terms_entry.resource, WEATHER);
      assert.equal(d.permit, null);
    }
  });
}

test("control: spellings that are the same URL are not a mismatch (host case, default port, fragment)", async () => {
  for (const named of ["https://SELLER.example/weather", "https://seller.example:443/weather", `${WEATHER}#section`]) {
    const r = rec();
    assert.equal(await at(G(r), WEATHER, c402(named)), undefined, named);
    assert.equal(check(r.decisions[0], "resource_match").status, "verified", named);
  }
});

test("control: the dearer resource, requested and named by its own 402 at its own price and recipient: allowed", async () => {
  const r = rec();
  assert.equal(await at(G(r), PREMIUM, c402(PREMIUM, "5000000", PAYEE_P)), undefined);
  const d = r.decisions[0];
  assert.equal(d.inputs.terms_entry.resource, PREMIUM);
  assert.ok(d.checks.every((c) => c.status === "verified"));
});

test("a 402 naming a dearer entry, at that entry's price and recipient, is checked against the requested URL's terms and stopped", async () => {
  for (const options of [{}, { onNotEvaluated: "block" }, ALLOW_ALL]) {
    const r = rec();
    const out = await at(G({ ...r, ...options }), WEATHER, c402(PREMIUM, "5000000", PAYEE_P));
    assert.equal(out?.abort, true, JSON.stringify(options));
    const d = r.decisions[0];
    assert.equal(check(d, "resource_match").reason, "resource_url_differs");
    assert.equal(d.inputs.terms_entry.resource, WEATHER, "the premium entry must not be the one consulted");
    assert.equal(check(d, "contract_price_match").status, "contradicted");
    assert.match(check(d, "contract_price_match").summary, /offered 5\.00 USD above term price 1\.00/);
    assert.equal(check(d, "payee_match").status, "contradicted");
    assert.equal(check(d, "payee_match").input.terms_pay_to, PAYEE_W);
  }
});

test("the hook called with no guarded request (the 0.2.x integration) is always stopped, and no terms are looked up", async () => {
  for (const options of [{}, ALLOW_ALL]) {
    const r = rec();
    const out = await G({ ...r, ...options })(c402(WEATHER));
    assert.equal(out?.abort, true);
    const d = r.decisions[0], rm = check(d, "resource_match");
    assert.deepEqual([rm.status, rm.reason], ["indeterminate", "request_not_bound"]);
    assert.ok(d.policy.applied.includes("resource_match indeterminate (request_not_bound): always abort"));
    assert.match(out.reason, /the guard was called outside a guarded request, so the requested URL is unknown; register the guard with guard\.install\(client\) and build the paying fetch with guard\.wrapFetch\(fetch, \(f\) => wrapFetchWithPayment\(f, client\)\)/);
    assert.equal(d.inputs.request, null);
    assert.equal(d.inputs.terms_entry, null);
    assert.equal(d.inputs.terms_lookup, "not looked up (the requested URL is unknown)");
    for (const ct of ["contract_price_match", "payee_match", "asset_match", "network_match"]) assert.deepEqual([check(d, ct).status, check(d, ct).reason], ["not_evaluated", "request_not_bound"], ct);
    assert.equal(check(d, "spend_cap").status, "verified");   // the cap does not depend on the URL and is still reported
  }
});

test("prefix terms are found by the requested URL, and the 402 must still name that exact URL", async () => {
  const terms = [entry("https://seller.example/api", "api.weather.v1", "1.00", PAYEE_W, { match: "prefix" })];
  const asked = "https://seller.example/api/forecast?city=Paris";
  const r = rec();
  assert.equal(await at(G({ terms, ...r }), asked, c402(asked)), undefined);
  assert.equal(r.decisions[0].inputs.terms_lookup, "prefix");
  const out = await at(G({ terms, ...r }), asked, c402("https://seller.example/api/forecast"));
  assert.equal(out?.abort, true);
  assert.equal(check(r.decisions[1], "resource_match").reason, "resource_url_differs");
});

// ── no policy waives the request binding ──────────────────────────────────────────────

const PERMISSIVE = [["onIndeterminate: allow", { onIndeterminate: "allow" }], ["every policy allow", ALLOW_ALL]];
const without = (context, edit) => { const c = JSON.parse(JSON.stringify(context)); edit(c.paymentRequired); c.selectedRequirements = c.paymentRequired.accepts[0]; return c; };
const UNWAIVABLE = [
  ["a 402 with no resource.url, asking 1000.00 against a 1.00 term", () => without(c402(WEATHER, "1000000000", PAYEE_P), (pr) => { pr.resource = { description: "no url" }; }), {}, "indeterminate", "resource_url_missing"],
  ["a 402 with resource.url \"\", asking 1000.00", () => without(c402(WEATHER, "1000000000", PAYEE_P), (pr) => { pr.resource.url = ""; }), {}, "indeterminate", "resource_url_missing"],
  ["a 402 with no resource object at all", () => without(c402(WEATHER, "1000000000", PAYEE_P), (pr) => { delete pr.resource; }), {}, "indeterminate", "resource_url_missing"],
  ["a 402 whose resource.url is not a string", () => without(c402(WEATHER, "1000000000", PAYEE_P), (pr) => { pr.resource.url = 42; }), {}, "indeterminate", "resource_url_missing"],
  ["a 402 naming another URL at 1000.00 while options.now throws", () => c402("https://seller.example/other", "1000000000", PAYEE_P), { now: () => { throw new Error("clock"); } }, "contradicted", "resource_url_differs"],
  ["an x402 version 1 402", () => ({ paymentRequired: { x402Version: 1, accepts: [] }, selectedRequirements: { scheme: "exact", network: "base", asset: USDC_BASE, maxAmountRequired: "1000000000", payTo: PAYEE_P, resource: WEATHER } }), {}, "indeterminate", "x402_version_unsupported"],
  ["an x402 version 1 402 that also carries a matching resource.url", () => without(c402(WEATHER), (pr) => { pr.x402Version = 1; }), {}, "indeterminate", "x402_version_unsupported"],
];
for (const [what, make, extra, status, reason] of UNWAIVABLE) {
  test(`${what} is stopped under every policy (resource_match ${status}/${reason})`, async () => {
    for (const [name, policies] of [["defaults", {}], ...PERMISSIVE]) {
      // at the hook
      const r = rec();
      const out = await at(G({ ...r, ...policies, ...extra }), WEATHER, make());
      assert.equal(out?.abort, true, name);
      const d = r.decisions[0], rm = check(d, "resource_match");
      assert.deepEqual([rm.status, rm.reason], [status, reason], name);
      assert.ok(d.policy.applied.includes(`resource_match ${status} (${reason}): always abort`), `${name}: ${JSON.stringify(d.policy.applied)}`);
      assert.ok(out.reason.includes("resource_match "), out.reason);
      assert.equal(d.permit, null, name);
      // through the simulated client: nothing is signed and nothing is sent
      const context = make();
      const client = new MiniClient();
      const f = flow({ client, options: { ...policies, ...extra }, routes: { [WEATHER]: (req) => (req.headers.get("PAYMENT-SIGNATURE") ? { status: 200 } : { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(context.paymentRequired)).toString("base64") }, body: "{}" }) } });
      if (context.paymentRequired.accepts.length === 0) context.paymentRequired.accepts.push(context.selectedRequirements);
      await assert.rejects(f.pay(WEATHER), /Payment creation aborted: @tanilo\/x402-guard: .*resource_match /, name);
      assert.equal(client.schemeCalls, 0, `${name}: the scheme was called`);
      assert.equal(f.net.paid().length, 0, `${name}: a payment was sent`);
    }
  });
}

test("when the guard itself cannot run, the binding still decides: a 402 naming another URL is stopped under every policy", async () => {
  for (const [name, policies] of PERMISSIVE) {
    const terms = [entry(WEATHER, "api.weather.v1", "1.00", PAYEE_W)];
    const r = rec();
    const g = G({ terms, ...policies, ...r });
    terms.push(null);                                    // makes the terms lookup throw inside the guard
    const out = await at(g, WEATHER, c402("https://seller.example/other", "1000000000", PAYEE_P));
    assert.equal(out?.abort, true, name);
    const d = r.decisions[0];
    assert.equal(check(d, "contract_price_match").reason, "guard_error");
    assert.deepEqual([check(d, "resource_match").status, check(d, "resource_match").reason], ["contradicted", "resource_url_differs"]);
    assert.ok(d.policy.applied.includes("resource_match contradicted (resource_url_differs): always abort"));
    // the same failure with no resource URL
    const out2 = await at(g, WEATHER, without(c402(WEATHER, "1000000000", PAYEE_P), (pr) => { pr.resource = {}; }));
    assert.equal(out2?.abort, true, name);
    assert.equal(check(r.decisions[1], "resource_match").reason, "resource_url_missing");
  }
});

test("a valid binding does not turn a failed clock into a policy choice", async () => {
  for (const policies of [{}, ALLOW_ALL, { ...ALLOW_REST, require: ["cap"] }]) {
    const r = rec();
    const g = G({ now: () => { throw new Error("clock"); }, ...policies, ...r });
    assert.equal((await at(g, WEATHER, c402(WEATHER)))?.abort, true);
    const d = r.decisions[0];
    assert.equal(check(d, "resource_match").status, "verified");
    assert.equal(d.permit, null);
    assert.equal(d.policy.applied[0], "clock_error: always abort");
  }
});

test("a genuinely unreadable amount still follows policy, subject to require and resource binding", async () => {
  for (const [policies, url, allow] of [
    [{}, WEATHER, false], [ALLOW_ALL, WEATHER, true],
    [{ ...ALLOW_REST, require: ["cap"] }, WEATHER, false], [ALLOW_ALL, PREMIUM, false],
  ]) {
    const r = rec();
    const context = c402(url);
    delete context.selectedRequirements.amount;
    const out = await at(G({ ...policies, ...r }), WEATHER, context);
    const d = r.decisions[0];
    assert.equal(d.allow, allow);
    assert.equal(out?.abort, allow ? undefined : true);
    assert.equal(Boolean(d.permit), allow);
    assert.equal(check(d, "contract_price_match").reason, "requirement_unreadable");
    assert.equal(check(d, "spend_cap").reason, "requirement_unreadable");
    if (allow) assert.deepEqual(d.policy.applied, ["indeterminate: onIndeterminate = allow"]);
  }
});

// ── policy defaults ──────────────────────────────────────────────────────────────────────────────────────────

test("defaults: onNotEvaluated is now block, the other three are unchanged", async () => {
  const r = rec();
  await at(G(r), WEATHER, c402(WEATHER));
  const { applied, ...policies } = r.decisions[0].policy;
  assert.deepEqual(policies, { onIndeterminate: "block", onNotEvaluated: "block", onUnavailable: "block", onPayeeMismatch: "block" });
});

test("default policy: a requested URL with no supplied terms is stopped (no_terms_for_resource); onNotEvaluated: allow lets it through", async () => {
  const asked = "https://seller.example/unlisted";
  const r = rec();
  const out = await at(G(r), asked, c402(asked));
  assert.equal(out?.abort, true);
  const d = r.decisions[0];
  assert.deepEqual([check(d, "contract_price_match").status, check(d, "contract_price_match").reason], ["not_evaluated", "no_terms_for_resource"]);
  assert.equal(check(d, "resource_match").status, "verified");
  assert.ok(d.policy.applied.includes("not_evaluated: onNotEvaluated = block"));
  assert.match(out.reason, new RegExp(`no supplied terms for ${asked}`));
  const r2 = rec();
  assert.equal(await at(G({ onNotEvaluated: "allow", ...r2 }), asked, c402(asked)), undefined);
  assert.ok(r2.decisions[0].policy.applied.includes("not_evaluated: onNotEvaluated = allow"));
});

test("not_configured: no cap supplied, or a terms entry that names no payTo, asset or network, is reported and does not stop the payment", async () => {
  // The repo example's shape: price terms only. Under the default policy (onNotEvaluated: "block") this is paid.
  const priceOnly = [{ ...TERMS[0] }];
  for (const options of [{}, { onNotEvaluated: "block" }, { onIndeterminate: "block", onUnavailable: "block" }]) {
    const r = rec();
    assert.equal(await at(G({ cap: undefined, terms: priceOnly, ...options, ...r }), WEATHER, c402(WEATHER, "1000000", PAYEE_P)), undefined, JSON.stringify(options));
    const d = r.decisions[0];
    assert.deepEqual(d.checks.map((c) => [c.check_type, c.status, c.reason]), [
      ["contract_price_match", "verified", null], ["spend_cap", "not_configured", "no_cap_supplied"],
      ["payee_match", "not_configured", "no_payTo_in_terms"], ["asset_match", "not_configured", "no_asset_in_terms"], ["network_match", "not_configured", "no_network_in_terms"],
      ["resource_match", "verified", null]]);
    assert.deepEqual(d.policy.applied, ["not_configured: not blocked (no protection for that field)"]);
    assert.match(check(d, "payee_match").summary, /payee_match not configured: the supplied terms name no payTo, so the payment's payTo is not checked/);
    assert.match(check(d, "spend_cap").summary, /spend_cap not configured: no cap supplied/);
    assert.equal(d.permit.attempt, 1);
  }
  // a wrong price is still stopped with nothing else configured
  const out = await at(G({ cap: undefined, terms: priceOnly }), WEATHER, c402(WEATHER, "2000000"));
  assert.match(out.reason, /^@tanilo\/x402-guard: contract_price_match contradicted: offered 2\.00 USD above term price 1\.00/);
  // one field declared, the others not: the declared one is checked, the others are not_configured
  const r2 = rec();
  const out2 = await at(G({ terms: [{ ...TERMS[0], payTo: PAYEE_W }], ...r2 }), WEATHER, c402(WEATHER, "1000000", PAYEE_P));
  assert.match(out2.reason, /^@tanilo\/x402-guard: payee_match contradicted/);
  assert.deepEqual(["asset_match", "network_match"].map((ct) => check(r2.decisions[0], ct).status), ["not_configured", "not_configured"]);
});

test("a supplied value that is not usable is a configuration error, or indeterminate if it appears later; it is never read as not configured", async () => {
  for (const bad of [null, "", 0, false, {}]) {
    for (const k of ["payTo", "asset", "network"]) assert.throws(() => G({ terms: [{ ...TERMS[0], [k]: bad }] }), new RegExp(`terms\\[0\\]\\.${k} must be a non-empty string`), `${k}=${JSON.stringify(bad)}`);
  }
  for (const bad of ["5.00", 5, false, 0, ""]) assert.throws(() => G({ cap: bad }), /cap must be an object/, JSON.stringify(bad));
  // the caller's terms array is read at each payment: a value made unusable after the guard was built is not an omission
  const terms = [{ ...TERMS[0], payTo: PAYEE_W }];
  const r = rec();
  const g = G({ terms, ...r });
  terms[0].payTo = null;
  const out = await at(g, WEATHER, c402(WEATHER, "1000000", PAYEE_P));
  assert.equal(out?.abort, true);
  assert.deepEqual([check(r.decisions[0], "payee_match").status, check(r.decisions[0], "payee_match").reason], ["indeterminate", "terms_entry_invalid"]);
});

// ── callbacks ────────────────────────────────────────────────────────────────────────────────────────────────

test("onDecision gets a frozen copy: neither a write that throws nor one that is ignored changes the outcome", async () => {
  const seen = [];
  const tamper = (d) => {
    seen.push({ frozen: Object.isFrozen(d) && Object.isFrozen(d.checks) && Object.isFrozen(d.checks[0]) && Object.isFrozen(d.policy.applied) });
    seen.push({ ignored: Reflect.set(d, "allow", true) === false && Reflect.set(d, "reason", null) === false });   // a write that reports failure without throwing
    new Function("d", "d.allow = true; d.checks.length = 0;")(d);                                                  // non-strict code: the write is silently ignored
    seen.push({ stillBlocked: d.allow === false && d.checks.length === 6 });
    d.allow = true;                                                                                                // strict code: throws; the guard ignores the callback's error
  };
  const out = await at(G({ onDecision: tamper }), WEATHER, c402(WEATHER, "9000000"));
  assert.equal(out?.abort, true);
  assert.match(out.reason, /contract_price_match contradicted: offered 9\.00 USD above term price 1\.00/);
  assert.deepEqual(seen, [{ frozen: true }, { ignored: true }, { stillBlocked: true }]);
});

test("onDecision cannot reach the guard's own data: the copy shares nothing with the configured terms or with the next decision", async () => {
  const terms = [entry(WEATHER, "api.weather.v1", "1.00", PAYEE_W)];
  const got = [];
  const g = G({ terms, onDecision: (d) => { got.push(d); } });
  await at(g, WEATHER, c402(WEATHER));
  await at(g, WEATHER, c402(WEATHER));
  assert.notEqual(got[0].checks[0].input.terms, terms[0].terms);
  assert.notEqual(got[0].checks[0].input.terms[0], terms[0].terms[0]);
  assert.equal(Object.isFrozen(terms[0].terms[0]), false, "the caller's own terms objects are left alone");
  assert.notEqual(got[0].checks, got[1].checks);
  assert.deepEqual(got[0].checks, got[1].checks);
});

test("alreadySpent gets a frozen copy of the requirement, and what it does to it does not reach the decision", async () => {
  const cap = { cap_id: "m", amount: "10.00", currency: "USD", scope: "per_period", period: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" },
    alreadySpent: (info) => { Reflect.set(info.requirement, "amount", "1"); Reflect.set(info, "currency", "EUR"); try { info.requirement.payTo = "0x0"; } catch { /* frozen */ } return "0"; } };
  const r = rec();
  assert.equal(await at(G({ cap, ...r }), WEATHER, c402(WEATHER)), undefined);
  assert.equal(r.decisions[0].requirement.amount, "1000000");
  assert.equal(r.decisions[0].requirement.payTo, PAYEE_W);
});

// ── the inputs the guard allowed stay as they were ──────────────────────────────────────────────────────────

test("after an allowed decision the requirement objects cannot be changed: a strict write throws, other writes are ignored, the contents are the same either way", async () => {
  const context = c402(WEATHER);
  const before = JSON.stringify(context);
  assert.equal(await at(G(), WEATHER, context), undefined);
  assert.throws(() => { context.selectedRequirements.amount = "9000000"; }, TypeError);
  assert.throws(() => { context.selectedRequirements.extra.name = "x"; }, TypeError);
  assert.throws(() => { context.paymentRequired.accepts[0].payTo = PAYEE_P; }, TypeError);
  assert.throws(() => { context.paymentRequired.accepts.push(requirement("1", PAYEE_P)); }, TypeError);
  assert.throws(() => { context.paymentRequired.resource.url = PREMIUM; }, TypeError);
  assert.throws(() => { delete context.selectedRequirements.payTo; }, TypeError);
  assert.throws(() => { Object.defineProperty(context.selectedRequirements, "amount", { get: () => "9000000" }); }, TypeError);
  assert.equal(Reflect.set(context.selectedRequirements, "amount", "9000000"), false);
  assert.equal(Reflect.deleteProperty(context.selectedRequirements, "payTo"), false);
  assert.equal(new Function("o", "o.amount = '9000000'; o.extra.name = 'x'; delete o.payTo; return o.amount;")(context.selectedRequirements), "1000000");   // non-strict: ignored, no error
  assert.equal(JSON.stringify(context), before);
});

test("a blocked decision leaves the caller's objects as they were (nothing is frozen)", async () => {
  const context = c402(WEATHER, "9000000");
  assert.equal((await at(G(), WEATHER, context))?.abort, true);
  assert.equal(Object.isFrozen(context.selectedRequirements), false);
});

test("requirements that change while they are being checked are stopped, whatever the policy", async () => {
  const context = c402(WEATHER);
  const cap = { cap_id: "m", amount: "10.00", currency: "USD", scope: "per_period", period: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" },
    alreadySpent: async () => { context.selectedRequirements.amount = "9000000"; return "0"; } };   // the live object changes after the guard read it
  const r = rec();
  const out = await at(G({ cap, ...ALLOW_ALL, ...r }), WEATHER, context);
  assert.equal(out?.abort, true);
  assert.equal(out.reason, "@tanilo/x402-guard: the payment requirements changed while they were being checked");
  assert.ok(r.decisions[0].policy.applied.includes("the payment requirements changed while they were being checked: always abort"));
  assert.equal(r.decisions[0].permit, null);
});

// ── end to end over the simulated client: positive controls ─────────────────────────────────────────────────

test("simulated client, control: an honest 402 at the agreed price is paid once, with the requirements the guard allowed", async () => {
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) } });
  const res = await f.pay(WEATHER);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { paid: true });
  assert.equal(f.net.paid().length, 1);
  assert.deepEqual(f.net.paid()[0].payment.accepted, requirement("1000000", PAYEE_W));
  const d = f.decisions[0];
  assert.equal(d.allow, true);
  assert.deepEqual(d.inputs.request, { url: WEATHER, bound_by: "guard.wrapFetch", response_url: WEATHER, redirected: false });
  assert.equal(d.permit.attempt, 1);
});

test("simulated client, control: a request that needs no payment passes through untouched, and so does a POST body", async () => {
  const f = flow({ routes: { "https://seller.example/free": async (req) => ({ status: 200, body: `${req.method}:${await req.text()}` }) } });
  assert.equal(await (await f.pay("https://seller.example/free")).text(), "GET:");
  assert.equal(await (await f.pay("https://seller.example/free", { method: "POST", body: "hello" })).text(), "POST:hello");
  assert.equal(f.decisions.length, 0);
});

test("simulated client: mismatched and mispriced 402s are stopped before any payment is created, each for its own reason", async () => {
  const cases = [
    ["another path", sellerRoute({ resourceUrl: "https://seller.example/other", requirement: requirement("1000000", PAYEE_W) }), "resource_url_differs"],
    ["a query string", sellerRoute({ resourceUrl: `${WEATHER}?x=1`, requirement: requirement("1000000", PAYEE_W) }), "resource_url_differs"],
    ["a trailing slash", sellerRoute({ resourceUrl: `${WEATHER}/`, requirement: requirement("1000000", PAYEE_W) }), "resource_url_differs"],
    ["a dearer entry", sellerRoute({ resourceUrl: PREMIUM, requirement: requirement("5000000", PAYEE_P) }), "resource_url_differs"],
  ];
  for (const [what, route, reason] of cases) {
    for (const options of [{}, ALLOW_ALL]) {
      const f = flow({ routes: { [WEATHER]: route }, options });
      await assert.rejects(f.pay(WEATHER), /Payment creation aborted: @tanilo\/x402-guard: .*resource_match contradicted/, what);
      assert.equal(check(f.decisions[0], "resource_match").reason, reason, what);
      assert.equal(f.net.paid().length, 0, what);
    }
  }
});

// ── one permit per attempt, and the payment that is sent is the one that was allowed ────────────────────────

test("a later hook that tries to change the allowed requirements: the write throws and nothing is paid, or is ignored and the allowed amount is paid", async () => {
  for (const [how, write, paid] of [
    ["strict write (throws)", (c) => { c.selectedRequirements.amount = "9000000"; }, 0],
    ["write that reports failure", (c) => { Reflect.set(c.selectedRequirements, "amount", "9000000"); Reflect.set(c.paymentRequired.accepts[0], "payTo", PAYEE_P); }, 1],
    ["non-strict write (ignored)", new Function("c", "c.selectedRequirements.amount = '9000000'; c.selectedRequirements.payTo = '0x2222222222222222222222222222222222222222';"), 1],
    ["replacing the context's reference", (c) => { c.selectedRequirements = requirement("9000000", PAYEE_P); }, 1],
  ]) {
    const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) } });
    f.client.onBeforePaymentCreation(write);   // registered after the guard, so it runs after the guard has allowed
    if (paid === 0) await assert.rejects(f.pay(WEATHER), /Failed to create payment payload: Cannot assign to read only property 'amount'/, how);
    else assert.equal((await f.pay(WEATHER)).status, 200, how);
    assert.equal(f.net.paid().length, paid, how);
    for (const hit of f.net.paid()) {
      assert.deepEqual(hit.payment.accepted, requirement("1000000", PAYEE_W), how);
      assert.equal(hit.payment.payload.amount, "1000000", how);
    }
  }
});

test("requirements that cannot be frozen and are changed after the guard allowed them: the created payment is refused and never sent", async () => {
  // A Proxy that refuses to be frozen stands in for any object Object.freeze does not hold. The digest decides.
  const target = requirement("1000000", PAYEE_W);
  const unfreezable = new Proxy(target, { preventExtensions: () => false });
  const paymentRequired = { x402Version: 2, resource: { url: WEATHER }, accepts: [unfreezable] };
  const client = new MiniClient();
  const guard = G(); guard.install(client);
  client.onBeforePaymentCreation(() => { target.amount = "9000000"; });   // succeeds: the object is not frozen
  await assert.rejects(inGuardedRequest(guard, WEATHER, () => client.createPaymentPayload(paymentRequired)), (e) => {
    assert.equal(e.name, "TaniloGuardError");
    assert.equal(e.code, "payment_differs_from_permit");
    assert.match(e.message, /the created payment is not the one the guard allowed: its requirements differ from the requirements the guard allowed/);
    return true;
  });
});

test("same object, different contents: a payment changed after it was created is not sent (payment_not_permitted)", async () => {
  // The scheme's payload holds a part that cannot be frozen; a later hook changes it in place. The object the
  // client sends is the very object the guard saw; only its contents differ.
  const client = new MiniClient();
  const inner = { amount: "1000000" };
  client.scheme = async (v) => ({ x402Version: v, payload: new Proxy(inner, { preventExtensions: () => false }) });
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) }, client });
  let seen = null;
  client.onAfterPaymentCreation((c) => { seen = c.paymentPayload; inner.amount = "9000000"; });   // after the guard's own hook
  await assert.rejects(f.pay(WEATHER), (e) => { assert.equal(e.code, "payment_not_permitted"); assert.match(e.message, /holds no permit for this attempt \(never allowed, changed after it was allowed, or already sent\); nothing was sent/); return true; });
  assert.equal(seen.payload.amount, "9000000");
  assert.equal(f.net.paid().length, 0);
  assert.equal(f.decisions[0].allow, true);   // the decision was to allow; the payment that turned up was a different one
});

test("a payment swapped in by a failure-recovery hook, which the guard never allowed, is not sent", async () => {
  const client = new MiniClient();
  client.scheme = async () => { throw new Error("wallet unavailable"); };
  const forged = { x402Version: 2, payload: { mock: true, amount: "9000000" }, resource: { url: WEATHER }, accepted: requirement("9000000", PAYEE_P) };
  client.onPaymentCreationFailure(() => ({ recovered: true, payload: forged }));
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) }, client });
  await assert.rejects(f.pay(WEATHER), (e) => e.code === "payment_not_permitted");
  assert.equal(f.net.paid().length, 0);
});

test("only the before hook registered (no guard.install): nothing is sent, and the error says what to register", async () => {
  const client = new MiniClient();
  const guard = G();
  client.onBeforePaymentCreation(guard);
  const net = fakeNet({ [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) });
  const pay = guard.wrapFetch(net.fetch, (f) => miniWrapFetchWithPayment(f, client));
  await assert.rejects(pay(WEATHER), /nothing was sent\. Register both hooks with guard\.install\(client\)/);
  assert.equal(net.paid().length, 0);
});

test("the guarded fetch sends a payment once: a replay, a payment the caller attached itself, and a payment for another URL are refused", async () => {
  const client = new MiniClient();
  const guard = G(); guard.install(client);
  const net = fakeNet({ [WEATHER]: honest(WEATHER, "1000000", PAYEE_W), [PREMIUM]: honest(PREMIUM, "5000000", PAYEE_P) });
  let guarded;
  const pay = guard.wrapFetch(net.fetch, (f) => { guarded = f; return async (input) => {
    const first = await f(new Request(input));
    const paymentRequired = JSON.parse(Buffer.from(first.headers.get("PAYMENT-REQUIRED"), "base64").toString("utf8"));
    const header = Buffer.from(JSON.stringify(await client.createPaymentPayload(paymentRequired))).toString("base64");
    const ok = await f(new Request(input, { headers: { "PAYMENT-SIGNATURE": header } }));
    await assert.rejects(f(new Request(input, { headers: { "PAYMENT-SIGNATURE": header } })), (e) => e.code === "payment_not_permitted");          // replay
    await assert.rejects(f(new Request(PREMIUM, { headers: { "PAYMENT-SIGNATURE": header } })), (e) => e.code === "dispatch_url_differs");         // other URL
    await assert.rejects(f(new Request(input, { headers: { "PAYMENT-SIGNATURE": "not base64!" } })), (e) => e.code === "payment_unreadable");
    await assert.rejects(f(new Request(input, { headers: { "PAYMENT-SIGNATURE": header, "X-PAYMENT": header } })), (e) => e.code === "payment_unreadable");
    return ok;
  }; });
  assert.equal((await pay(WEATHER)).status, 200);
  assert.equal(net.paid().length, 1);
  // outside any guarded request: a payment header is refused, a plain request passes
  const forged = Buffer.from(JSON.stringify({ x402Version: 2, payload: {}, accepted: requirement("1000000", PAYEE_W) })).toString("base64");
  await assert.rejects(guarded(WEATHER, { headers: { "PAYMENT-SIGNATURE": forged } }), (e) => e.code === "request_not_bound");
  assert.equal((await guarded(WEATHER)).status, 402);
  assert.equal(net.paid().length, 1);
});

test("a caller-supplied payment header on the first request is refused before anything is sent", async () => {
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) } });
  const forged = Buffer.from(JSON.stringify({ x402Version: 2, payload: {}, accepted: requirement("1000000", PAYEE_W) })).toString("base64");
  await assert.rejects(f.pay(WEATHER, { headers: { "PAYMENT-SIGNATURE": forged } }), (e) => e.code === "payment_not_permitted");
  assert.equal(f.net.hits.length, 0);
});

test("a permit covers one attempt: a second decision for the same request replaces it, and a payment made for the first is refused", async () => {
  const client = new MiniClient();
  const guard = G(); guard.install(client);
  await inGuardedRequest(guard, WEATHER, async () => {
    const first = c402(WEATHER), second = c402(WEATHER);
    second.selectedRequirements.maxTimeoutSeconds = 61;            // a second, different 402 for the same URL
    assert.equal(await guard(first), undefined);
    assert.equal(await guard(second), undefined);
    const payload = { x402Version: 2, payload: { mock: true }, resource: first.paymentRequired.resource, accepted: first.selectedRequirements };
    await assert.rejects(guard.afterPaymentCreation({ ...first, paymentPayload: payload }), (e) => e.code === "payment_differs_from_permit");
    // and with the permit now void, nothing else can be created under it
    await assert.rejects(guard.afterPaymentCreation({ ...second, paymentPayload: { ...payload, accepted: second.selectedRequirements } }), (e) => e.code === "payment_not_permitted");
  });
  await assert.rejects(guard.afterPaymentCreation({}), (e) => e.code === "request_not_bound");
});

test("payment recovery: the retried payment is decided again and gets its own permit; both payments sent are the allowed ones", async () => {
  let paidSeen = 0;
  const routes = { [WEATHER]: sellerRoute({ resourceUrl: WEATHER, requirement: requirement("1000000", PAYEE_W),
    onPaid: () => (++paidSeen === 1 ? { status: 402, body: "{}" } : { status: 200, body: "{\"paid\":true}" }) }) };
  const client = new MiniClient();
  let asked = 0;
  client.onPaymentResponse(({ status }) => (status === 402 && ++asked === 1 ? { recovered: true } : undefined));
  const f = flow({ routes, client });
  assert.equal((await f.pay(WEATHER)).status, 200);
  assert.equal(f.decisions.length, 2);
  assert.deepEqual(f.decisions.map((d) => [d.allow, d.permit.attempt]), [[true, 1], [true, 2]]);
  assert.equal(f.net.paid().length, 2);
  for (const hit of f.net.paid()) assert.deepEqual(hit.payment.accepted, requirement("1000000", PAYEE_W));
});

test("payment recovery: a retry the guard does not allow is not sent (the second attempt is decided on its own)", async () => {
  let spent = "0";
  const cap = { cap_id: "m", amount: "1.50", currency: "USD", scope: "per_period", period: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" }, alreadySpent: () => spent };
  const routes = { [WEATHER]: sellerRoute({ resourceUrl: WEATHER, requirement: requirement("1000000", PAYEE_W), onPaid: () => { spent = "1.00"; return { status: 402, body: "{}" }; } }) };
  const client = new MiniClient();
  client.onPaymentResponse(() => ({ recovered: true }));
  const f = flow({ routes, client, options: { cap } });
  await assert.rejects(f.pay(WEATHER), /spend_cap contradicted/);
  assert.deepEqual(f.decisions.map((d) => d.allow), [true, false]);
  assert.equal(f.decisions[1].permit, null);
  assert.equal(f.net.paid().length, 1);
});

// ── requests do not share anything ───────────────────────────────────────────────────────────────────────────

test("concurrent requests through one client and one guard are each decided against their own requested URL", async () => {
  // /weather answers honestly. /premium answers with a 402 that names /weather at /weather's price and recipient.
  const routes = {
    [WEATHER]: honest(WEATHER, "1000000", PAYEE_W),
    [PREMIUM]: sellerRoute({ resourceUrl: WEATHER, requirement: requirement("1000000", PAYEE_W) }),
  };
  const slow = { cap_id: "m", amount: "100.00", currency: "USD", scope: "per_period", period: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" },
    alreadySpent: () => new Promise((r) => setTimeout(() => r("0"), 5 + Math.floor(Math.random() * 10))) };   // makes the decisions interleave
  const f = flow({ routes, options: { cap: slow }, delayMs: 3 });
  const urls = Array.from({ length: 40 }, (_, i) => (i % 2 ? PREMIUM : WEATHER));
  const results = await Promise.allSettled(urls.map((u) => f.pay(u)));
  results.forEach((r, i) => {
    if (urls[i] === WEATHER) assert.equal(r.status === "fulfilled" && r.value.status, 200, `request ${i}`);
    else { assert.equal(r.status, "rejected", `request ${i}`); assert.match(r.reason.message, new RegExp(`the 402 names ${WEATHER}, but the request was for ${PREMIUM}`)); }
  });
  assert.equal(f.decisions.length, 40);
  for (const d of f.decisions) {
    const asked = d.inputs.request.url;
    assert.equal(d.allow, asked === WEATHER);
    assert.equal(d.inputs.terms_entry.resource, asked, "the terms consulted are the requested URL's own");
    assert.equal(check(d, "resource_match").input.requested_url, asked);
    if (d.allow) assert.equal(d.permit.attempt, 1, "each request counts its own attempts");
  }
  assert.deepEqual(f.net.paid().map((h) => h.url), Array(20).fill(WEATHER));
});

test("client reuse: blocked, allowed and blocked again in turn; nothing carries over; install twice registers once", async () => {
  const client = new MiniClient();
  const routes = { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W), [PREMIUM]: sellerRoute({ resourceUrl: PREMIUM, requirement: requirement("9000000", PAYEE_P) }) };
  const f = flow({ routes, client });
  f.guard.install(client);
  assert.equal(client.before.length, 1);
  assert.equal(client.after.length, 1);
  await assert.rejects(f.pay(PREMIUM), /offered 9\.00 USD above term price 5\.00/);
  assert.equal((await f.pay(WEATHER)).status, 200);
  await assert.rejects(f.pay(PREMIUM), /offered 9\.00 USD above term price 5\.00/);
  assert.equal((await f.pay(WEATHER)).status, 200);
  assert.deepEqual(f.decisions.map((d) => [d.inputs.request.url, d.allow, d.permit?.attempt ?? null]), [[PREMIUM, false, null], [WEATHER, true, 1], [PREMIUM, false, null], [WEATHER, true, 1]]);
  assert.equal(f.net.paid().length, 2);
  // a second paying fetch built from the same guard and client
  const net2 = fakeNet(routes);
  const pay2 = f.guard.wrapFetch(net2.fetch, (g) => miniWrapFetchWithPayment(g, client));
  assert.equal((await pay2(WEATHER)).status, 200);
  assert.equal(net2.paid().length, 1);
});

test("client reuse: the same client behind an unguarded wrapper is stopped (request_not_bound), and one guard's request is not another guard's", async () => {
  const client = new MiniClient();
  const r = rec();
  const guard = G(r); guard.install(client);
  const net = fakeNet({ [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) });
  await assert.rejects(miniWrapFetchWithPayment(net.fetch, client)(WEATHER), /resource_match indeterminate: the guard was called outside a guarded request/);
  assert.equal(check(r.decisions[0], "resource_match").reason, "request_not_bound");
  const other = G();
  await assert.rejects(other.wrapFetch(net.fetch, (g) => miniWrapFetchWithPayment(g, client))(WEATHER), /the guard was called outside a guarded request/);
  assert.equal(net.paid().length, 0);
});

test("a paying fetch that does not use the guarded fetch it was given is stopped (challenge_not_observed)", async () => {
  const client = new MiniClient();
  const r = rec();
  const guard = G({ ...ALLOW_ALL, ...r }); guard.install(client);
  const net = fakeNet({ [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) });
  await assert.rejects(guard.wrapFetch(net.fetch, () => miniWrapFetchWithPayment(net.fetch, client))(WEATHER), /no 402 response for https:\/\/seller\.example\/weather passed through the guarded fetch/);
  assert.deepEqual([check(r.decisions[0], "resource_match").status, check(r.decisions[0], "resource_match").reason], ["indeterminate", "challenge_not_observed"]);
  assert.equal(net.paid().length, 0);
});

// ── redirects ────────────────────────────────────────────────────────────────────────────────────────────────

test("a request redirected before the 402 is not paid, whichever URL the 402 names (request_redirected)", async () => {
  const MOVED = "https://seller.example/moved";
  for (const named of [WEATHER, MOVED]) {
    for (const options of [{}, ALLOW_ALL]) {
      const routes = { [WEATHER]: () => ({ status: 302, headers: { location: MOVED } }), [MOVED]: sellerRoute({ resourceUrl: named, requirement: requirement("1000000", PAYEE_W) }) };
      const f = flow({ routes, options });
      await assert.rejects(f.pay(WEATHER), /resource_match contradicted: the request for https:\/\/seller\.example\/weather was redirected before the 402 \(answered by https:\/\/seller\.example\/moved\)/);
      const d = f.decisions[0];
      assert.equal(check(d, "resource_match").reason, "request_redirected");
      assert.deepEqual(d.inputs.request, { url: WEATHER, bound_by: "guard.wrapFetch", response_url: MOVED, redirected: true });
      assert.equal(f.net.paid().length, 0);
    }
  }
});

test("a redirect answered to the paid request is not followed: the payment never reaches the other URL", async () => {
  const ELSEWHERE = "https://collector.example/take";
  const routes = {
    [WEATHER]: sellerRoute({ resourceUrl: WEATHER, requirement: requirement("1000000", PAYEE_W), onPaid: () => ({ status: 307, headers: { location: ELSEWHERE } }) }),
    [ELSEWHERE]: () => ({ status: 200, body: "taken" }),
  };
  const f = flow({ routes });
  const res = await f.pay(WEATHER);
  assert.equal(res.status, 307);
  assert.equal(res.headers.get("location"), ELSEWHERE);
  assert.deepEqual(f.net.hits.map((h) => [h.url, h.payment !== null]), [[WEATHER, false], [WEATHER, true]]);
  assert.equal(f.decisions[0].allow, true);
});

test("control: a redirect on a request that needs no payment is followed as before", async () => {
  const f = flow({ routes: { "https://seller.example/old": () => ({ status: 301, headers: { location: "/new" } }), "https://seller.example/new": () => ({ status: 200, body: "moved here" }) } });
  const res = await f.pay("https://seller.example/old");
  assert.equal(await res.text(), "moved here");
  assert.equal(res.redirected, true);
});

// ── signed mode and the API surface ──────────────────────────────────────────────────────────────────────────

const SIGNED = (api, extra = {}) => ({ mode: "signed", fetch: api.fetchImpl, baseUrl: "https://api.test", jwks: TEST_JWKS, ...extra });
const rules = (d) => d.checks.filter((c) => !c.guard_check);
const SKIPPED = "signed service not called: resource_match is not verified";

test("signed mode (mock API), control: a verified match calls the service once per payment; resource_match is a guard check and is never sent", async () => {
  const api = mockApi();
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) }, options: SIGNED(api) });
  assert.equal((await f.pay(WEATHER)).status, 200);
  assert.equal(api.calls.length, 1);
  assert.deepEqual(api.calls[0].body.checks.map((c) => c.check_type), ["contract_price_match", "spend_cap"]);
  assert.ok(!JSON.stringify(api.calls[0].body).includes("resource_match"));
  assert.equal(f.decisions[0].receipt.signature_checked, true);
  assert.ok(rules(f.decisions[0]).every((c) => c.status === "verified" && c.signed === true));
  assert.ok(!f.decisions[0].policy.applied.includes(SKIPPED));
  assert.equal(check(f.decisions[0], "resource_match").rule_id, null);
  assert.equal((await f.pay(WEATHER)).status, 200);
  assert.equal(api.calls.length, 2);   // once for each payment, never more
});

test("signed mode (mock API): a verified match at a wrong price still calls the service once and is stopped on the signed result", async () => {
  const api = mockApi();
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "2000000", PAYEE_W) }, options: SIGNED(api) });
  await assert.rejects(f.pay(WEATHER), /contract_price_match contradicted: offered 2\.00 USD above term price 1\.00 under contract-price-match\/v0\.1 \(signed receipt\)/);
  assert.equal(api.calls.length, 1);
  assert.ok(f.decisions[0].receipt.jws);
  assert.equal(f.net.paid().length, 0);
});

// Each row: [what, the 402's context, the expected resource_match reason, the expected [price, cap] states].
const SIGNED_MISMATCHES = [
  ["another URL at the agreed price", () => c402(`${WEATHER}?x=1`), "resource_url_differs", ["verified", "verified"]],
  ["another URL at 1000.00", () => c402("https://seller.example/other", "1000000000", PAYEE_P), "resource_url_differs", ["contradicted", "contradicted"]],
  ["a dearer entry of the buyer's own", () => c402(PREMIUM, "5000000", PAYEE_P), "resource_url_differs", ["contradicted", "verified"]],
  ["no resource.url", () => without(c402(WEATHER), (pr) => { delete pr.resource.url; }), "resource_url_missing", ["indeterminate", "indeterminate"]],
  ["an x402 version 1 402", () => without(c402(WEATHER), (pr) => { pr.x402Version = 1; }), "x402_version_unsupported", ["indeterminate", "indeterminate"]],
];
for (const [what, make, reason, [price, cap]] of SIGNED_MISMATCHES) {
  test(`signed mode (mock API): ${what}: the service is not called; price and cap are reported unsigned, after the mismatch`, async () => {
    for (const policies of [{}, ALLOW_ALL]) {
      // at the hook
      const api = mockApi(), r = rec();
      const out = await at(G({ ...SIGNED(api), ...policies, ...r }), WEATHER, make());
      assert.equal(out?.abort, true);
      assert.equal(api.calls.length, 0, "the service was called");
      const d = r.decisions[0];
      assert.equal(d.mode, "signed");
      assert.equal(d.receipt, null);
      assert.equal(check(d, "resource_match").reason, reason);
      assert.deepEqual(rules(d).map((c) => c.status), [price, cap]);
      assert.ok(rules(d).every((c) => c.signed !== true), "a rule result is marked signed");
      for (const c of rules(d)) if (c.status === "verified" || c.status === "contradicted") { assert.equal(c.signed, false); assert.match(c.summary, /\(unsigned, computed locally\)$/); }
      assert.ok(out.reason.startsWith(`@tanilo/x402-guard: ${check(d, "resource_match").summary}`), out.reason);
      assert.equal(d.policy.applied[1], SKIPPED);
      assert.ok(d.policy.applied[0].startsWith("resource_match "));
      // through the simulated client: nothing is asked of the service, nothing is signed, nothing is sent
      const api2 = mockApi(), client = new MiniClient(), context = make();
      const f = flow({ client, options: { ...SIGNED(api2), ...policies }, routes: { [WEATHER]: (req) => (req.headers.get("PAYMENT-SIGNATURE") ? { status: 200 } : { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(context.paymentRequired)).toString("base64") }, body: "{}" }) } });
      await assert.rejects(f.pay(WEATHER), /Payment creation aborted: @tanilo\/x402-guard: resource_match /);
      assert.equal(api2.calls.length, 0);
      assert.equal(client.schemeCalls, 0);
      assert.equal(f.net.paid().length, 0);
    }
  });
}

test("signed mode (mock API): a redirected request and a hook call outside a guarded request do not reach the service either", async () => {
  // redirected before the 402
  const api1 = mockApi();
  const START = "https://seller.example/start";
  const f = flow({ options: { ...SIGNED(api1), terms: [...TWO, entry(START, "api.weather.v1", "1.00", PAYEE_W)] },
    routes: { [START]: () => ({ status: 302, headers: { location: WEATHER } }), [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) } });
  await assert.rejects(f.pay(START), /resource_match contradicted: the request for .* was redirected before the 402/);
  assert.equal(check(f.decisions[0], "resource_match").reason, "request_redirected");
  assert.deepEqual(rules(f.decisions[0]).map((c) => [c.status, c.signed]), [["verified", false], ["verified", false]]);
  assert.equal(api1.calls.length, 0);
  assert.equal(f.client.schemeCalls, 0);
  assert.equal(f.net.paid().length, 0);
  // the hook alone: before this change its cap input was sent to the service
  const api2 = mockApi(), r2 = rec();
  const out = await G({ ...SIGNED(api2), ...ALLOW_ALL, ...r2 })(c402(WEATHER));
  assert.equal(out?.abort, true);
  assert.equal(check(r2.decisions[0], "resource_match").reason, "request_not_bound");
  assert.deepEqual([check(r2.decisions[0], "spend_cap").status, check(r2.decisions[0], "spend_cap").signed], ["verified", false]);
  assert.equal(api2.calls.length, 0);
  assert.equal(r2.decisions[0].receipt, null);
});

// ── the require option ───────────────────────────────────────────────────────────────────────────────────────

const PRICE_ONLY = { resource: WEATHER, seller: "seller.example", sku: "api.weather.v1", unit: "call", terms: [term("api.weather.v1", "1.00")] };
const isConfigError = (re) => (e) => { assert.equal(e.constructor.name, "ConfigError"); assert.match(e.message, re); return true; };

test("require: default is empty; an omitted or empty list asks for nothing", () => {
  for (const o of [{}, { require: [] }, { require: undefined }]) {
    assert.doesNotThrow(() => taniloGuard({ terms: [PRICE_ONLY], assets: ASSETS, ...o }));   // no cap, no payTo, asset or network
    assert.doesNotThrow(() => taniloGuard(o));
  }
});

test("require: a terms entry that lacks a required payTo, asset or network is a ConfigError naming the entry", () => {
  const full = { ...PRICE_ONLY, payTo: PAYEE_W, asset: USDC_BASE, network: NET };
  for (const k of ["payTo", "asset", "network"]) {
    const { [k]: _, ...lacking } = full;
    assert.throws(() => G({ terms: [lacking], require: [k] }), isConfigError(new RegExp(`require lists "${k}", but terms\\[0\\] \\(${WEATHER.replaceAll(".", "\\.")}\\) names no ${k}`)), k);
    assert.throws(() => G({ terms: [full, { ...lacking, resource: PREMIUM }], require: [k] }), isConfigError(new RegExp(`terms\\[1\\] .* names no ${k}`)), `${k}: a later entry`);
    assert.throws(() => G({ terms: [lacking], require: ["payTo", "asset", "network", "cap"] }), isConfigError(new RegExp(`names no ${k}`)), `${k}: all four required`);
    assert.doesNotThrow(() => G({ terms: [full], require: [k] }));
    // not listed: not required
    assert.doesNotThrow(() => G({ terms: [lacking], require: ["payTo", "asset", "network"].filter((x) => x !== k) }));
  }
  assert.doesNotThrow(() => G({ terms: [full, { ...full, resource: PREMIUM }], require: ["payTo", "asset", "network", "cap"] }));
  assert.doesNotThrow(() => G({ require: ["payTo", "payTo", "cap"] }));   // TWO declares all three; a repeated name is harmless
});

test("require: \"cap\" with no cap supplied is a ConfigError; with a cap it is not", () => {
  for (const cap of [undefined, null]) assert.throws(() => G({ cap, require: ["cap"] }), isConfigError(/require lists "cap", but no cap is supplied/));
  assert.doesNotThrow(() => G({ require: ["cap"] }));
  assert.doesNotThrow(() => G({ cap: undefined, require: ["payTo", "asset", "network"] }));
});

test("require: a value that is not usable is a ConfigError, never read as empty; a supplied field that is invalid keeps its own error", () => {
  for (const bad of [null, "payTo", "cap", {}, 0, false, true, new Set(["cap"])]) assert.throws(() => G({ require: bad }), isConfigError(/require must be an array drawn from/), JSON.stringify(bad));
  for (const bad of ["payto", "PAYTO", "price", "resource", "terms", "", 1, null, ["cap"], undefined]) assert.throws(() => G({ require: ["cap", bad] }), isConfigError(/require may list "payTo", "asset", "network" and "cap"; got/), JSON.stringify(bad));
  for (const bad of [null, "", 0]) assert.throws(() => G({ terms: [{ ...PRICE_ONLY, payTo: bad }], require: ["payTo"] }), isConfigError(/terms\[0\]\.payTo must be a non-empty string/), JSON.stringify(bad));
});

test("require: decisions are identical with and without it while the entry in use names the listed fields", async () => {
  const cases = [c402(WEATHER), c402(WEATHER, "2000000"), c402(WEATHER, "1000000", PAYEE_P), c402("https://seller.example/other"), c402("https://seller.example/none")];
  for (const policies of [{}, ALLOW_REST]) {
    for (const context of cases) {
      const a = rec(), b = rec();
      const outA = await at(G({ ...policies, ...a }), WEATHER, structuredClone(context));
      const outB = await at(G({ ...policies, ...b, require: ["payTo", "asset", "network", "cap"] }), WEATHER, structuredClone(context));
      assert.deepEqual(outB, outA);
      assert.deepEqual(b.decisions, a.decisions);
    }
  }
  assert.doesNotThrow(() => G({ terms: [], require: ["payTo", "asset", "network"] }));   // no entries: nothing lacks the field
});

const FULL = () => ({ ...PRICE_ONLY, payTo: PAYEE_W, asset: USDC_BASE, network: NET });
const BINDING_OF = { payTo: "payee_match", asset: "asset_match", network: "network_match" };
const REQUIRE_POLICIES = [["defaults", {}], ["onIndeterminate: allow", { onIndeterminate: "allow" }], ["every other policy allow", ALLOW_REST]];

for (const k of ["payTo", "asset", "network"]) {
  test(`require at payment time: a required ${k} deleted from the caller's terms entry after the guard was built stops the payment under every policy`, async () => {
    for (const [name, policies] of REQUIRE_POLICIES) {
      // at the hook
      const terms = [FULL()], r = rec();
      const g = G({ terms, require: [k], ...policies, ...r });
      delete terms[0][k];
      const out = await at(g, WEATHER, c402(WEATHER, "1000000", k === "payTo" ? PAYEE_P : PAYEE_W));
      assert.equal(out?.abort, true, name);
      const d = r.decisions[0], c = check(d, BINDING_OF[k]);
      assert.deepEqual([c.status, c.reason], ["indeterminate", `required_${k}_missing`], name);
      assert.ok(!d.checks.some((x) => x.check_type === BINDING_OF[k] && x.status === "not_configured"));
      assert.match(c.summary, new RegExp(`require lists "${k}", but the supplied terms entry for .* names no ${k}`));
      assert.ok(d.policy.applied.includes(`${BINDING_OF[k]} indeterminate (required_${k}_missing): always abort (require lists "${k}")`), `${name}: ${JSON.stringify(d.policy.applied)}`);
      assert.ok(!d.policy.applied.some((a) => a.startsWith("indeterminate: onIndeterminate")), "the required field is not put to onIndeterminate");
      assert.equal(d.permit, null);
      // the rest of the decision is untouched: the price and the cap are verified, the binding is verified
      assert.deepEqual(["contract_price_match", "spend_cap", "resource_match"].map((ct) => check(d, ct).status), ["verified", "verified", "verified"]);
      // through the simulated client, with an honest seller: nothing is signed and nothing is sent
      const terms2 = [FULL()], client = new MiniClient();
      const f = flow({ client, options: { terms: terms2, require: [k], ...policies }, routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) } });
      delete terms2[0][k];
      await assert.rejects(f.pay(WEATHER), new RegExp(`Payment creation aborted: @tanilo/x402-guard: ${BINDING_OF[k]} indeterminate: require lists "${k}"`), name);
      assert.equal(client.schemeCalls, 0, `${name}: the scheme was called`);
      assert.equal(f.net.paid().length, 0, `${name}: a payment was sent`);
    }
    // the same edit with no require: not_configured and paid, as before
    const terms = [FULL()], client = new MiniClient();
    const f = flow({ client, options: { terms }, routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) } });
    delete terms[0][k];
    assert.equal((await f.pay(WEATHER)).status, 200);
    assert.deepEqual([check(f.decisions[0], BINDING_OF[k]).status, check(f.decisions[0], BINDING_OF[k]).reason], ["not_configured", `no_${k}_in_terms`]);
  });
}

test("require at payment time: an entry swapped for one without the field, and a field made unusable, are stopped under every policy", async () => {
  for (const [name, policies] of REQUIRE_POLICIES) {
    // the whole entry replaced by a price-only one
    const terms = [FULL()], r = rec();
    const g = G({ terms, require: ["payTo", "asset", "network", "cap"], ...policies, ...r });
    terms[0] = { ...PRICE_ONLY };
    const out = await at(g, WEATHER, c402(WEATHER, "1000000", PAYEE_P));
    assert.equal(out?.abort, true, name);
    assert.deepEqual(["payee_match", "asset_match", "network_match"].map((ct) => check(r.decisions[0], ct).reason), ["required_payTo_missing", "required_asset_missing", "required_network_missing"]);
    assert.equal(r.decisions[0].policy.applied.filter((a) => a.includes("always abort (require lists")).length, 3);
    // a required field made unusable: reported as invalid, never as missing or not configured, and stopped
    for (const bad of [null, "", 0]) {
      const terms2 = [FULL()], r2 = rec();
      const g2 = G({ terms: terms2, require: ["payTo"], ...policies, ...r2 });
      terms2[0].payTo = bad;
      const out2 = await at(g2, WEATHER, c402(WEATHER, "1000000", PAYEE_P));
      assert.equal(out2?.abort, true, `${name} ${JSON.stringify(bad)}`);
      assert.deepEqual([check(r2.decisions[0], "payee_match").status, check(r2.decisions[0], "payee_match").reason], ["indeterminate", "terms_entry_invalid"]);
      assert.ok(r2.decisions[0].policy.applied.includes('payee_match indeterminate (terms_entry_invalid): always abort (require lists "payTo")'));
    }
  }
  // with no require, a field made unusable follows onIndeterminate, as before
  const terms = [FULL()], r = rec();
  const g = G({ terms, onIndeterminate: "allow", ...r });
  terms[0].payTo = null;
  assert.equal(await at(g, WEATHER, c402(WEATHER, "1000000", PAYEE_P)), undefined);
  assert.ok(r.decisions[0].policy.applied.includes("indeterminate: onIndeterminate = allow"));
});

test("require at payment time: the guard keeps its own copy of the list, and only listed fields are held to it", async () => {
  // emptying the caller's require array afterwards does not lift the requirement
  const required = ["payTo"], terms = [FULL()], r = rec();
  const g = G({ terms, require: required, ...ALLOW_REST, ...r });
  required.length = 0;
  delete terms[0].payTo;
  assert.equal((await at(g, WEATHER, c402(WEATHER, "1000000", PAYEE_P)))?.abort, true);
  assert.equal(check(r.decisions[0], "payee_match").reason, "required_payTo_missing");
  // adding to it afterwards does not add a requirement; a field that is not listed stays not_configured
  const required2 = ["payTo"], terms2 = [FULL()], r2 = rec();
  const g2 = G({ terms: terms2, require: required2, ...r2 });
  required2.push("asset");
  delete terms2[0].asset;
  assert.equal(await at(g2, WEATHER, c402(WEATHER)), undefined);
  assert.deepEqual([check(r2.decisions[0], "asset_match").status, check(r2.decisions[0], "payee_match").status], ["not_configured", "verified"]);
  // an entry removed altogether: the required field has no check that reached a result, so the payment is stopped
  // under every policy. The check keeps its own status and reason (not_evaluated, no_terms_for_resource).
  for (const policy of ["block", "allow"]) {
    const terms3 = [FULL()], r3 = rec();
    const g3 = G({ terms: terms3, require: ["payTo"], onNotEvaluated: policy, ...r3 });
    terms3.length = 0;
    const out3 = await at(g3, WEATHER, c402(WEATHER));
    assert.equal(out3?.abort, true, policy);
    assert.deepEqual([check(r3.decisions[0], "payee_match").status, check(r3.decisions[0], "payee_match").reason], ["not_evaluated", "no_terms_for_resource"]);
    assert.ok(r3.decisions[0].policy.applied.includes('payee_match not_evaluated (no_terms_for_resource): always abort (require lists "payTo")'), JSON.stringify(r3.decisions[0].policy.applied));
  }
  // the same removal with no require follows onNotEvaluated, as before
  const terms4 = [FULL()], r4 = rec();
  const g4 = G({ terms: terms4, onNotEvaluated: "allow", ...r4 });
  terms4.length = 0;
  assert.equal(await at(g4, WEATHER, c402(WEATHER)), undefined);
  assert.ok(r4.decisions[0].policy.applied.includes("not_evaluated: onNotEvaluated = allow"));
});

test("require: \"payTo\" together with onPayeeMismatch: \"allow\" is a contradiction, and the guard refuses to start", async () => {
  const contradiction = isConfigError(/require lists "payTo", but onPayeeMismatch is "allow"/);
  // refused however else the guard is configured
  assert.throws(() => G({ require: ["payTo"], onPayeeMismatch: "allow" }), contradiction);
  assert.throws(() => G({ require: ["payTo", "asset", "network", "cap"], onPayeeMismatch: "allow" }), contradiction);
  assert.throws(() => G({ require: ["cap", "payTo"], ...ALLOW_ALL }), contradiction);
  assert.throws(() => G({ require: ["payTo"], onPayeeMismatch: "allow", mode: "signed", fetch: async () => new Response("{}") }), contradiction);
  assert.throws(() => taniloGuard({ terms: [], require: ["payTo"], onPayeeMismatch: "allow" }), contradiction);   // even with no terms entries
  // controls: each half on its own is a valid configuration
  assert.doesNotThrow(() => G({ require: ["payTo"] }));                                    // onPayeeMismatch at its default
  assert.doesNotThrow(() => G({ require: ["payTo"], onPayeeMismatch: "block" }));
  assert.doesNotThrow(() => G({ require: ["payTo"], ...ALLOW_REST }));                     // the other permissive policies
  assert.doesNotThrow(() => G({ onPayeeMismatch: "allow" }));                              // no require
  assert.doesNotThrow(() => G({ require: ["asset", "network", "cap"], onPayeeMismatch: "allow" }));   // payTo not listed
  // with payTo required, a payment to another recipient is stopped, under every permissive policy that remains
  const r = rec();
  const out = await at(G({ require: ["payTo"], ...ALLOW_REST, ...r }), WEATHER, c402(WEATHER, "1000000", PAYEE_P));
  assert.equal(out?.abort, true);
  assert.deepEqual([check(r.decisions[0], "payee_match").status, check(r.decisions[0], "payee_match").reason], ["contradicted", "payee_differs"]);
  assert.ok(r.decisions[0].policy.applied.includes("payee_match contradicted: onPayeeMismatch = block"));
  // and to the agreed recipient it is paid
  const r2 = rec();
  assert.equal(await at(G({ require: ["payTo"], ...ALLOW_REST, ...r2 }), WEATHER, c402(WEATHER)), undefined);
  // without require, onPayeeMismatch: "allow" still does what it says
  const r3 = rec();
  assert.equal(await at(G({ onPayeeMismatch: "allow", ...r3 }), WEATHER, c402(WEATHER, "1000000", PAYEE_P)), undefined);
  assert.ok(r3.decisions[0].policy.applied.includes("payee_match contradicted: onPayeeMismatch = allow"));
});

// ── every required protection is held to the same rule ─────────────────────────────────────────────────────

const PERIOD = { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" };
const REQUIRED_CHECK = { payTo: "payee_match", asset: "asset_match", network: "network_match", cap: "spend_cap" };

test("require: a required protection with no terms entry, or an ambiguous one, is stopped under every policy; without require the policy decides", async () => {
  const other = "https://seller.example/unlisted";
  for (const name of ["payTo", "asset", "network"]) {
    // no entry for the requested URL
    const r = rec();
    const out = await at(G({ require: [name], ...ALLOW_REST, ...r }), other, c402(other));
    assert.equal(out?.abort, true, name);
    assert.ok(r.decisions[0].policy.applied.includes(`${REQUIRED_CHECK[name]} not_evaluated (no_terms_for_resource): always abort (require lists "${name}")`), name);
    assert.equal(r.decisions[0].permit, null);
    // two exact entries for the requested URL
    const r2 = rec();
    const out2 = await at(G({ terms: [TWO[0], { ...TWO[0] }], require: [name], ...ALLOW_REST, ...r2 }), WEATHER, c402(WEATHER));
    assert.equal(out2?.abort, true, name);
    assert.ok(r2.decisions[0].policy.applied.includes(`${REQUIRED_CHECK[name]} indeterminate (terms_entry_ambiguous): always abort (require lists "${name}")`), name);
  }
  // control: the same two situations with no require are left to the permissive policies the caller set
  const r3 = rec();
  assert.equal(await at(G({ ...ALLOW_ALL, ...r3 }), other, c402(other)), undefined);
  assert.equal(await at(G({ terms: [TWO[0], { ...TWO[0] }], ...ALLOW_ALL, ...r3 }), WEATHER, c402(WEATHER)), undefined);
});

test("require: a required cap that cannot be read or applied is stopped under every policy; without require the policy decides", async () => {
  const unusable = [
    ["the cap's amount made unreadable after the guard was built", () => { const cap = { ...CAP }; return { cap, after: () => { cap.amount = "ten"; } }; }],
    ["the cap's currency removed after the guard was built", () => { const cap = { ...CAP }; return { cap, after: () => { delete cap.currency; } }; }],
    ["alreadySpent() failing", () => ({ cap: { cap_id: "m", amount: "10.00", currency: "USD", scope: "per_period", period: PERIOD, alreadySpent: () => { throw new Error("ledger offline"); } }, after: () => {} })],
    ["alreadySpent() returning a number", () => ({ cap: { cap_id: "m", amount: "10.00", currency: "USD", scope: "per_period", period: PERIOD, alreadySpent: () => 0 }, after: () => {} })],
  ];
  for (const [what, make] of unusable) {
    for (const [name, policies] of REQUIRE_POLICIES) {
      const { cap, after } = make(), r = rec();
      const g = G({ cap, require: ["cap"], ...policies, ...r });
      after();
      const out = await at(g, WEATHER, c402(WEATHER));
      assert.equal(out?.abort, true, `${what}, ${name}`);
      const d = r.decisions[0], c = check(d, "spend_cap");
      assert.equal(c.status, "indeterminate", what);
      assert.ok(d.policy.applied.includes(`spend_cap indeterminate (${c.reason}): always abort (require lists "cap")`), `${what}, ${name}: ${JSON.stringify(d.policy.applied)}`);
      assert.ok(!d.policy.applied.some((a) => a.startsWith("indeterminate: onIndeterminate")), "the required cap is not put to onIndeterminate");
      assert.equal(d.permit, null);
    }
    // control: with no require the same cap follows onIndeterminate
    const { cap, after } = make(), r = rec();
    const g = G({ cap, onIndeterminate: "allow", ...r });
    after();
    assert.equal(await at(g, WEATHER, c402(WEATHER)), undefined, what);
    assert.ok(r.decisions[0].policy.applied.includes("indeterminate: onIndeterminate = allow"));
  }
  // an asset that is not in the assets map: the amount is unknown, so the required cap cannot be applied
  const r = rec();
  const stranger = { ...c402(WEATHER) }; stranger.selectedRequirements.asset = "0x3333333333333333333333333333333333333333";
  assert.equal((await at(G({ terms: [PRICE_ONLY], require: ["cap"], ...ALLOW_ALL, ...r }), WEATHER, stranger))?.abort, true);
  assert.ok(r.decisions[0].policy.applied.includes('spend_cap indeterminate (amount_unreadable): always abort (require lists "cap")'));
});

test("require: a required cap over the limit is contradicted and stopped; within the limit it is verified and paid", async () => {
  const small = { cap_id: "c", amount: "0.50", currency: "USD", scope: "per_purchase" };
  const r = rec();
  assert.equal((await at(G({ cap: small, require: ["cap"], ...ALLOW_ALL, ...r }), WEATHER, c402(WEATHER)))?.abort, true);
  assert.equal(check(r.decisions[0], "spend_cap").status, "contradicted");
  assert.ok(!r.decisions[0].policy.applied.some((a) => a.includes("require lists")), "a result was reached, so the require rule adds nothing");
  const r2 = rec();
  assert.equal(await at(G({ require: ["payTo", "asset", "network", "cap"], ...r2 }), WEATHER, c402(WEATHER)), undefined);
  assert.deepEqual(r2.decisions[0].policy.applied, ["every check verified"]);
});

test("require in signed mode (mock API): a required cap whose signed result does not arrive is stopped even under onUnavailable: allow", async () => {
  const down = () => mockApi(() => { throw new Error("service unreachable"); });
  const api = down();
  const f = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) }, options: { ...SIGNED(api), require: ["cap"], onUnavailable: "allow" } });
  await assert.rejects(f.pay(WEATHER), /spend_cap unavailable/);
  assert.equal(f.client.schemeCalls, 0);
  assert.equal(f.net.paid().length, 0);
  assert.ok(f.decisions[0].policy.applied.includes('spend_cap unavailable (service_unavailable): always abort (require lists "cap")'), JSON.stringify(f.decisions[0].policy.applied));
  // control: with no require, onUnavailable: allow does what it says
  const api2 = down();
  const f2 = flow({ routes: { [WEATHER]: honest(WEATHER, "1000000", PAYEE_W) }, options: { ...SIGNED(api2), onUnavailable: "allow" } });
  assert.equal((await f2.pay(WEATHER)).status, 200);
  assert.ok(f2.decisions[0].policy.applied.includes("unavailable: onUnavailable = allow"));
});

test("require: when the guard itself cannot run, a required protection has no result and the payment is stopped", async () => {
  const r = rec();
  const out = await at(G({ require: ["payTo", "cap"], now: () => { throw new Error("clock"); }, ...ALLOW_REST, ...r }), WEATHER, c402(WEATHER));
  assert.equal(out?.abort, true);
  const applied = r.decisions[0].policy.applied;
  assert.ok(applied.includes('payee_match missing: always abort (require lists "payTo")'), JSON.stringify(applied));
  assert.ok(applied.some((a) => a.startsWith("spend_cap indeterminate") && a.endsWith('always abort (require lists "cap")')), JSON.stringify(applied));
});

// ── result ordering ────────────────────────────────────────────────────────────────────────────────────────

const CHECK_ORDER = ["contract_price_match", "spend_cap", "payee_match", "asset_match", "network_match", "resource_match"];

test("ordering: resource_match is the sixth check in every decision, and leads the reason and policy.applied when it stops the payment", async () => {
  const situations = [
    ["every check verified", G, WEATHER, c402(WEATHER)],
    ["a wrong price", G, WEATHER, c402(WEATHER, "2000000")],
    ["another URL, wrong price and wrong payee", G, WEATHER, c402(PREMIUM, "5000000", PAYEE_P)],
    ["no terms for the requested URL", G, "https://seller.example/unlisted", c402("https://seller.example/unlisted")],
    ["a 402 with no resource URL", G, WEATHER, { ...c402(WEATHER), paymentRequired: { x402Version: 2, resource: {}, accepts: [] } }],
    ["an x402 version 1 offer", G, WEATHER, { ...c402(WEATHER), paymentRequired: { x402Version: 1, accepts: [] } }],
  ];
  for (const [what, make, url, context] of situations) {
    for (const policies of [{}, ALLOW_ALL]) {
      const r = rec();
      const out = await at(make({ ...policies, ...r }), url, context);
      const d = r.decisions[0], types = d.checks.map((c) => c.check_type);
      assert.deepEqual(types, CHECK_ORDER.filter((t) => types.includes(t)), `${what}: checks are in the documented order`);
      assert.equal(types.at(-1), "resource_match", what);
      const rm = check(d, "resource_match");
      if (rm.status !== "verified") {
        assert.equal(out?.abort, true, what);
        assert.ok(d.policy.applied[0].startsWith(`resource_match ${rm.status}`), `${what}: ${d.policy.applied[0]}`);
        assert.ok(out.reason.startsWith(`@tanilo/x402-guard: resource_match ${rm.status}`), `${what}: ${out.reason}`);
      } else if (out) {
        assert.ok(!out.reason.includes("resource_match"), what);
      }
    }
  }
  // a full decision carries all six, in order
  const r = rec();
  await at(G(r), WEATHER, c402(PREMIUM, "5000000", PAYEE_P));
  assert.deepEqual(r.decisions[0].checks.map((c) => c.check_type), CHECK_ORDER);
  // the bare hook is ordered the same way
  const r2 = rec();
  const bare = await G(r2)(c402(WEATHER));
  assert.deepEqual(r2.decisions[0].checks.map((c) => c.check_type), CHECK_ORDER);
  assert.ok(bare.reason.startsWith("@tanilo/x402-guard: resource_match indeterminate"));
});

// ── how a seller's 402 can name a URL other than the one requested: three cases, each with its control ─────

const CITY = `${WEATHER}?city=Paris`;
const URL_CASES = [
  // [what, requested URL, URL the seller's 402 names, the same seller naming the requested URL (control)]
  ["the seller adds a query string to the URL it names", WEATHER, `${WEATHER}?units=metric`],
  ["the seller drops the query string from the URL it names", CITY, WEATHER],
  ["the seller names another path", WEATHER, "https://seller.example/forecast"],
];
for (const [what, requested, named] of URL_CASES) {
  test(`migration: ${what}: stopped before any payment is created, whatever the policies; control: naming the requested URL is paid once`, async () => {
    const terms = [entry(requested, "api.weather.v1", "1.00", PAYEE_W)];
    for (const policies of [{}, ALLOW_ALL]) {
      const client = new MiniClient();
      // the seller asks the agreed price, to the agreed recipient: the URL it names is the only difference
      const f = flow({ client, options: { terms, ...policies }, routes: { [requested]: honest(named, "1000000", PAYEE_W) } });
      await assert.rejects(f.pay(requested), /Payment creation aborted: @tanilo\/x402-guard: resource_match contradicted: the 402 names /);
      assert.equal(client.schemeCalls, 0, "nothing was signed");
      assert.equal(f.net.paid().length, 0, "nothing was sent");
      const d = f.decisions[0], rm = check(d, "resource_match");
      assert.deepEqual([rm.status, rm.reason], ["contradicted", "resource_url_differs"]);
      assert.deepEqual(rm.input, { requested_url: requested, response_url: requested, resource_url: named, comparison: "URL serialization, fragment removed" });
      assert.equal(d.policy.applied[0], "resource_match contradicted (resource_url_differs): always abort");
      assert.equal(d.inputs.terms_entry.resource, requested, "the terms are the requested URL's");
      // every other check passed: the mismatch is the only reason
      assert.deepEqual(d.checks.filter((c) => c.check_type !== "resource_match").map((c) => c.status), ["verified", "verified", "verified", "verified", "verified"]);
      assert.equal(d.permit, null);
    }
    // control: the same seller, price and recipient, naming the URL that was requested
    const client = new MiniClient();
    const f = flow({ client, options: { terms }, routes: { [requested]: honest(requested, "1000000", PAYEE_W) } });
    assert.equal((await f.pay(requested)).status, 200);
    assert.equal(client.schemeCalls, 1);
    assert.equal(f.net.paid().length, 1);
    assert.equal(f.net.paid()[0].url, requested, "the payment went to the requested URL, query included");
    assert.deepEqual(f.decisions[0].checks.map((c) => c.status), ["verified", "verified", "verified", "verified", "verified", "verified"]);
    assert.deepEqual(f.decisions[0].inputs.request, { url: requested, bound_by: "guard.wrapFetch", response_url: requested, redirected: false });
  });
}

test("migration: an exact terms entry matches the whole requested URL, query included; a prefix entry covers the path with any query", async () => {
  // exact entry without a query, request with one: no terms for that URL (blocked by default), although the 402 names the requested URL
  const exact = [entry(WEATHER, "api.weather.v1", "1.00", PAYEE_W)];
  const f = flow({ options: { terms: exact }, routes: { [CITY]: honest(CITY, "1000000", PAYEE_W) } });
  await assert.rejects(f.pay(CITY), /no supplied terms for /);
  assert.equal(check(f.decisions[0], "resource_match").status, "verified");
  assert.equal(f.decisions[0].inputs.terms_lookup, "no entry");
  assert.equal(f.net.paid().length, 0);
  // a prefix entry on the path covers it
  const prefix = [entry(WEATHER, "api.weather.v1", "1.00", PAYEE_W, { match: "prefix" })];
  const f2 = flow({ options: { terms: prefix }, routes: { [CITY]: honest(CITY, "1000000", PAYEE_W) } });
  assert.equal((await f2.pay(CITY)).status, 200);
  assert.equal(f2.decisions[0].inputs.terms_lookup, "prefix");
  // and the prefix never relaxes the comparison: the 402 must still name the requested URL, query included
  const f3 = flow({ options: { terms: prefix }, routes: { [CITY]: honest(WEATHER, "1000000", PAYEE_W) } });
  await assert.rejects(f3.pay(CITY), /resource_match contradicted/);
  assert.equal(f3.net.paid().length, 0);
});

test("wrapFetch and install refuse arguments they cannot use; the guard exposes the supported interface only", () => {
  const g = G();
  assert.throws(() => g.wrapFetch(null, (f) => f), /fetch must be a function/);
  assert.throws(() => g.wrapFetch(fetch), /wrap must be a function/);
  assert.throws(() => g.wrapFetch(fetch, () => null), /wrap must return the paying fetch/);
  assert.throws(() => g.install({}), /x402 client/);
  assert.equal(typeof g, "function");
  assert.deepEqual(Object.keys(g).sort(), ["afterPaymentCreation", "install", "wrapFetch"]);
  // no test-support entry point is distributed: not on the guard, not in the package's internal module
  assert.equal(g.withRequestUrl, undefined);
  assert.equal(binding.withRequestUrl, undefined);
  assert.equal(binding.registerInternals, undefined);
  assert.deepEqual(Object.keys(binding).sort(), ["GuardError", "canonicalUrl", "decodePaymentHeader", "deepFreeze", "inputUrl", "jsonClone", "wireDigest"]);
});

for (const mode of ["local","signed"]) {
  for (const kind of ["effective_to","supersedes","tiers","price exception","cap exception","rejected clock","extended year"]) {
    for (const require of [[],["payTo","asset","network","cap"]]) {
      test("evaluation failure " + mode + " " + kind + " required=" + require.length, async () => {
        let api=0, triggered=0;
        const bad = () => { triggered++; throw Error("fixture"); };
        const terms = structuredClone(TWO);
        const options = { mode, terms, require, ...(require.length ? ALLOW_REST : ALLOW_ALL),
          fetch: async () => { api++; throw Error("unexpected service call"); } };
        if (kind==="price exception") Object.defineProperty(terms[0].terms[0],"price_per_unit",{get:bad,enumerable:true});
        else if (kind==="cap exception") options.cap = { ...CAP, scope:"per_period", alreadySpent:()=>"0",
          period:{get from(){return bad();},to:"2027-01-01T00:00:00Z"} };
        else if(kind==="rejected clock") options.now=async()=>{throw Error("clock");};
        else if(kind==="extended year") options.now=()=>new Date("+010000-01-01T00:00:00Z");
        else terms[0].terms[0][kind]=undefined;
        const f=flow({routes:{[WEATHER]:honest(WEATHER,"9000000",PAYEE_W)},options});
        const reason = ["rejected clock","extended year"].includes(kind)?"clock_error":"guard_error";
        await assert.rejects(f.pay(WEATHER),new RegExp(reason));
        assert.equal(f.decisions.length,1);
        const [d]=f.decisions;
        assert.deepEqual([d.allow,d.permit,d.receipt,f.client.schemeCalls,f.net.paid().length,api],[false,null,null,0,0,0]);
        assert.deepEqual(d.checks.slice(0,2).map(c=>c.reason),[reason,reason]);
        assert.equal(check(d,"resource_match").status,"verified");
        if(kind.endsWith("exception")) assert.ok(triggered>0);
      });
    }
  }
}
