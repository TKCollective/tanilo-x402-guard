// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 TK Collective LLC
//
// @tanilo/x402-guard: a before-payment guard for x402 clients. It checks the payment the client is about to
// make against the customer's own supplied terms and cap, using Tanilo's published rules, binds the payment's
// recipient, asset and network to what the terms entry declares, and returns what x402's onBeforePaymentCreation
// hook accepts: nothing (go ahead) or { abort: true, reason }.
//
// The terms are chosen by the URL the buyer requested, never by the URL the seller writes in its 402. The x402
// hook does not carry the requested URL, so the guard takes it from the fetch call it wraps (guard.wrapFetch) and
// keeps it, per request, in an AsyncLocalStorage. A hook call with no requested URL is always stopped. Each
// allowed payment attempt gets its own permit, checked again when the payment is created and when it is sent.
//
// It does not establish that the terms or the cap are authentic or current, who the seller is, or that
// anything will be delivered. It does not reserve funds or keep track of spending.

import { evaluateContractPrice, CONTRACT_PRICE_RULE_ID, CONTRACT_PRICE_REASONS } from "./rules/contract-price.js";
import { evaluateSpendCap, SPEND_CAP_RULE_ID, SPEND_CAP_REASONS } from "./rules/spend-cap.js";
import { atomicToDecimal, divideExact, display } from "./amount.js";
import { callService } from "./signed.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { GuardError, canonicalUrl, inputUrl, jsonClone, wireDigest, decodePaymentHeader, deepFreeze } from "./binding.js";

export const DEFAULT_BASE_URL = "https://api.tanilo.io";
const MODES = ["local", "signed"];
const POLICIES = ["block", "allow"];
const REQUIRABLE = ["payTo", "asset", "network", "cap"];
const RULE_ID = { contract_price_match: CONTRACT_PRICE_RULE_ID, spend_cap: SPEND_CAP_RULE_ID };
const REASON_TEXT = { contract_price_match: CONTRACT_PRICE_REASONS, spend_cap: SPEND_CAP_REASONS };

class ConfigError extends Error {}

/**
 * The published rules, run in process. Same answer as the published vectors: { state, reason, evidence } or
 * { invalid: true, path, message }.
 */
export function evaluateLocal(check_type, input) {
  if (check_type === "contract_price_match") return evaluateContractPrice(input);
  if (check_type === "spend_cap") return evaluateSpendCap(input);
  throw new Error(`unknown check_type ${check_type}`);
}

export function taniloGuard(options = {}) {
  const cfg = readOptions(options);
  // One store per guarded request: { url, challenge, permits, attempts }. Per guard, so that another
  // guard's request is never taken for this one's.
  const requests = new AsyncLocalStorage();
  const installed = new WeakSet();

  async function taniloGuardHook(context) {
    const store = requests.getStore() ?? null;
    // Everything below reads this copy, taken once. The live objects are compared with it again before a permit is issued.
    const snap = snapshot(context);
    let decision;
    try {
      decision = await decide(cfg, snap, store);
    } catch {
      // An evaluation failure always stops payment. Do not inspect an arbitrary thrown value.
      decision = fallbackDecision(cfg, "guard_error", "the guard could not run", store, snap);
    }
    // One permit per payment attempt: an earlier permit of this request that was not sent is no longer usable.
    if (store) for (const a of store.permits) if (a.state === "issued" || a.state === "created") a.state = "superseded";
    decision.permit = null;
    if (decision.allow) {
      const problem = issuePermit(store, snap, context, decision);
      if (problem) {
        decision.allow = false;
        decision.reason = `@tanilo/x402-guard: ${problem}`;
        decision.policy.applied.push(`${problem}: always abort`);
      }
    }
    // The outcome is fixed before the caller's callback runs, and the callback gets its own frozen copy.
    const outcome = decision.allow ? undefined : { abort: true, reason: decision.reason };
    if (cfg.onDecision) {
      try { await cfg.onDecision(isolated(decision)); } catch { /* the caller's callback must not change the outcome */ }
    }
    return outcome;
  }

  // x402 onAfterPaymentCreation: the payment that was created must be the one the guard allowed. Throwing here
  // makes the client's createPaymentPayload fail, so the payment is not sent.
  async function afterPaymentCreation(context) {
    const store = requests.getStore() ?? null;
    if (!store) throw new GuardError("request_not_bound", "a payment was created outside a guarded request, so it has no permit");
    const permit = store.permits.findLast((a) => a.state === "issued");
    if (!permit) throw new GuardError("payment_not_permitted", "a payment was created with no permit for this attempt");
    try {
      const payload = isObj(context) ? context.paymentPayload : undefined;
      if (!isObj(payload)) throw new Error("the context carries no paymentPayload");
      // x402 v2 payloads carry the requirements they answer ("accepted"); that copy is what the seller reads.
      const accepted = payload.x402Version === 1 ? context.selectedRequirements : payload.accepted;
      if (wireDigest(accepted) !== permit.requirementsDigest) throw new Error("its requirements differ from the requirements the guard allowed");
      permit.payloadDigest = wireDigest(payload);
      permit.state = "created";
      deepFreeze(payload);
    } catch (e) {
      permit.state = "void";
      throw new GuardError("payment_differs_from_permit", `the created payment is not the one the guard allowed: ${e?.message || String(e)}`);
    }
  }

  // The fetch handed to the x402 wrapper. A request with no payment attached passes through; the 402 it gets is
  // noted for the request it belongs to. A request with a payment attached is sent only if that exact payment
  // holds a permit of this request and has not been sent before, and its redirect is not followed.
  async function dispatch(baseFetch, input, init) {
    const store = requests.getStore() ?? null;
    const req = input instanceof Request && init === undefined ? input : new Request(input, init);
    const headers = ["PAYMENT-SIGNATURE", "X-PAYMENT"].map((h) => req.headers.get(h)).filter((v) => v !== null);
    if (headers.length === 0) {
      const res = await baseFetch(req);
      if (store && res.status === 402 && canonicalUrl(req.url) === store.url) {
        const from = canonicalUrl(res.url || req.url);
        store.challenge = { url: from, redirected: res.redirected === true || from !== store.url };
      }
      return res;
    }
    if (!store) throw new GuardError("request_not_bound", "a request carrying a payment was sent outside a guarded request; nothing was sent");
    if (headers.length > 1) throw new GuardError("payment_unreadable", "the request carries more than one payment header; nothing was sent");
    if (canonicalUrl(req.url) !== store.url) throw new GuardError("dispatch_url_differs", `a payment allowed for ${store.url} was about to be sent to ${req.url}; nothing was sent`);
    let digest;
    try { digest = wireDigest(decodePaymentHeader(headers[0])); } catch { throw new GuardError("payment_unreadable", "the payment header could not be read; nothing was sent"); }
    const permit = store.permits.find((a) => a.state === "created" && a.payloadDigest === digest);
    if (!permit) {
      throw new GuardError("payment_not_permitted", "the payment about to be sent holds no permit for this attempt (never allowed, changed after it was allowed, or already sent); nothing was sent. Register both hooks with guard.install(client)");
    }
    permit.state = "dispatched";
    return baseFetch(new Request(req, { redirect: "manual" }));
  }

  function wrapFetch(baseFetch, wrap) {
    if (typeof baseFetch !== "function") throw new ConfigError("guard.wrapFetch(fetch, wrap): fetch must be a function");
    if (typeof wrap !== "function") throw new ConfigError("guard.wrapFetch(fetch, wrap): wrap must be a function, for example (f) => wrapFetchWithPayment(f, client)");
    const paying = wrap((input, init) => dispatch(baseFetch, input, init));
    if (typeof paying !== "function") throw new ConfigError("guard.wrapFetch(fetch, wrap): wrap must return the paying fetch");
    return (input, init) => requests.run({ url: inputUrl(input), challenge: null, permits: [], attempts: 0 }, () => paying(input, init));
  }

  function install(client) {
    if (!client || typeof client.onBeforePaymentCreation !== "function" || typeof client.onAfterPaymentCreation !== "function") {
      throw new ConfigError("guard.install(client): client must be an x402 client with onBeforePaymentCreation and onAfterPaymentCreation");
    }
    if (!installed.has(client)) {
      installed.add(client);
      client.onBeforePaymentCreation(taniloGuardHook);
      client.onAfterPaymentCreation(afterPaymentCreation);
    }
    return client;
  }

  return Object.assign(taniloGuardHook, { afterPaymentCreation, install, wrapFetch });
}

// A frozen copy of what the hook was given, as the JSON it serializes to. The decision is made on this copy.
function snapshot(context) {
  if (!isObj(context)) return context;
  try {
    return deepFreeze({ paymentRequired: jsonClone(context.paymentRequired), selectedRequirements: jsonClone(context.selectedRequirements) });
  } catch {
    return { paymentRequired: undefined, selectedRequirements: undefined, notJson: true };
  }
}

// Issues the permit of one allowed attempt. Returns a problem (the payment is then stopped) or null.
function issuePermit(store, snap, context, decision) {
  if (!store) return "the payment has no guarded request to belong to";
  let requirementsDigest;
  try {
    if (!isObj(snap.selectedRequirements)) return "the context carries no payment requirements to record";
    requirementsDigest = wireDigest(snap.selectedRequirements);
    if (wireDigest(context.selectedRequirements) !== requirementsDigest) return "the payment requirements changed while they were being checked";
  } catch {
    return "the payment requirements could not be recorded";
  }
  // An early stop for later hooks: a write to these objects now fails or is ignored. Not relied on.
  deepFreeze(context.selectedRequirements);
  deepFreeze(context.paymentRequired);
  const permit = { attempt: ++store.attempts, state: "issued", requirementsDigest, payloadDigest: null };
  store.permits.push(permit);
  decision.permit = { attempt: permit.attempt, requirements_sha256: requirementsDigest };
  return null;
}

// What the caller's onDecision receives: a deep, frozen copy. Changing it changes nothing in the guard.
function isolated(decision) {
  let copy;
  try { copy = structuredClone(decision); } catch { copy = jsonClone(decision); }
  return deepFreeze(copy);
}

// ── options ──────────────────────────────────────────────────────────────────────────────────────────────

function readOptions(o) {
  if (!o || typeof o !== "object") throw new ConfigError("taniloGuard(options): options must be an object");
  const mode = o.mode ?? "local";
  if (!MODES.includes(mode)) throw new ConfigError(`taniloGuard: mode must be "local" or "signed"; got ${JSON.stringify(mode)}`);
  const policy = (name, dflt) => {
    const v = o[name] ?? dflt;
    if (!POLICIES.includes(v)) throw new ConfigError(`taniloGuard: ${name} must be "block" or "allow"; got ${JSON.stringify(v)}`);
    return v;
  };
  // require: what the caller's own configuration must declare. Checked here for every entry, and again at each
  // payment for the entry that is used, because the caller's terms array is read live.
  const required = o.require === undefined ? [] : o.require;
  if (!Array.isArray(required)) throw new ConfigError('taniloGuard: require must be an array drawn from "payTo", "asset", "network", "cap"');
  for (const k of required) {
    if (!REQUIRABLE.includes(k)) throw new ConfigError(`taniloGuard: require may list "payTo", "asset", "network" and "cap"; got ${JSON.stringify(k)}`);
  }
  const terms = o.terms ?? [];
  if (!Array.isArray(terms)) throw new ConfigError("taniloGuard: terms must be an array of entries (see README)");
  terms.forEach((t, i) => {
    if (!t || typeof t !== "object") throw new ConfigError(`taniloGuard: terms[${i}] must be an object`);
    if (typeof t.resource !== "string" || t.resource.length === 0) throw new ConfigError(`taniloGuard: terms[${i}].resource must be the resource URL`);
    if (t.resourcePrefix !== undefined) throw new ConfigError(`taniloGuard: terms[${i}].resourcePrefix is not an option; set resource and match: "prefix"`);
    const match = t.match ?? "exact";
    if (match !== "exact" && match !== "prefix") throw new ConfigError(`taniloGuard: terms[${i}].match must be "exact" or "prefix"; got ${JSON.stringify(t.match)}`);
    if (match === "prefix" && parsePrefix(t.resource) === null) throw new ConfigError(`taniloGuard: terms[${i}].resource must be an absolute http(s) URL with no query or fragment to be used as a prefix`);
    for (const k of ["payTo", "asset", "network"]) {
      if (t[k] !== undefined && (typeof t[k] !== "string" || t[k].length === 0)) throw new ConfigError(`taniloGuard: terms[${i}].${k} must be a non-empty string`);
    }
    for (const k of ["payTo", "asset", "network"]) {
      if (required.includes(k) && t[k] === undefined) throw new ConfigError(`taniloGuard: require lists "${k}", but terms[${i}] (${t.resource}) names no ${k}`);
    }
    if (!Array.isArray(t.terms)) throw new ConfigError(`taniloGuard: terms[${i}].terms must be an array of contract terms in the contract-price-match input shape`);
  });
  const cap = o.cap ?? null;
  if (cap !== null) {
    if (typeof cap !== "object") throw new ConfigError("taniloGuard: cap must be an object in the spend-cap input shape");
    if (cap.scope === "per_period" && typeof cap.alreadySpent !== "function") {
      throw new ConfigError("taniloGuard: a per_period cap needs alreadySpent(), a callback that returns what has already been spent in the period; the guard does not track spending");
    }
    if (cap.already_spent !== undefined) throw new ConfigError("taniloGuard: give already_spent through cap.alreadySpent(), which is called for every payment");
  }
  if (required.includes("cap") && cap === null) throw new ConfigError('taniloGuard: require lists "cap", but no cap is supplied');
  // A required recipient and a policy that lets a recipient mismatch through contradict each other.
  const onPayeeMismatch = policy("onPayeeMismatch", "block");
  if (required.includes("payTo") && onPayeeMismatch === "allow") {
    throw new ConfigError('taniloGuard: require lists "payTo", but onPayeeMismatch is "allow", which would let a payment to another recipient through; remove "payTo" from require or leave onPayeeMismatch at "block"');
  }
  const assets = o.assets ?? {};
  if (typeof assets !== "object" || Array.isArray(assets)) throw new ConfigError("taniloGuard: assets must be an object keyed by network, then by asset address");
  const timeoutMs = o.timeoutMs ?? 3000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new ConfigError("taniloGuard: timeoutMs must be a positive integer");
  if (o.onDecision !== undefined && typeof o.onDecision !== "function") throw new ConfigError("taniloGuard: onDecision must be a function");
  if (mode === "signed" && !(o.fetch ?? globalThis.fetch)) throw new ConfigError("taniloGuard: signed mode needs fetch (Node 18+, or pass options.fetch)");
  return {
    mode,
    terms,
    require: [...new Set(required)],   // a copy: changing the caller's array later changes nothing
    cap,
    assets,
    onIndeterminate: policy("onIndeterminate", "block"),
    onNotEvaluated: policy("onNotEvaluated", "block"),
    onUnavailable: policy("onUnavailable", "block"),
    onPayeeMismatch,
    nowSource: typeof o.now === "function" ? "now() option" : "system clock",
    timeoutMs,
    baseUrl: o.baseUrl ?? DEFAULT_BASE_URL,
    fetchImpl: o.fetch ?? globalThis.fetch,
    jwks: o.jwks ?? null,
    agentId: o.agentId ?? null,
    onDecision: o.onDecision ?? null,
    now: typeof o.now === "function" ? o.now : () => new Date(),
  };
}

// ── one payment ──────────────────────────────────────────────────────────────────────────────────────────

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function readRequirement(context) {
  if (!isObj(context)) return { ok: false, why: "the hook received no context object" };
  const pr = context.paymentRequired, req = context.selectedRequirements;
  if (context.notJson) return { ok: false, why: "the payment requirements are not plain JSON data" };
  if (!isObj(req)) return { ok: false, why: "the context carries no selectedRequirements" };
  if (!isObj(pr)) return { ok: false, why: "the context carries no paymentRequired" };
  if (pr.x402Version === 1) return { ok: false, why: "x402 version 1 requirements are not read by this guard" };
  if (!isObj(pr.resource) || typeof pr.resource.url !== "string" || pr.resource.url.length === 0) {
    return { ok: false, why: "paymentRequired.resource.url is missing or not a string, so the supplied terms cannot be looked up" };
  }
  const url = pr.resource.url;
  for (const k of ["network", "asset", "amount", "payTo"]) {
    if (typeof req[k] !== "string" || req[k].length === 0) return { ok: false, why: `selectedRequirements.${k} is missing or not a string` };
  }
  return { ok: true, url, scheme: typeof req.scheme === "string" ? req.scheme : null, network: req.network, asset: req.asset, amount: req.amount, payTo: req.payTo };
}

function findAsset(assets, network, asset) {
  const byNet = isObj(assets[network]) ? assets[network] : null;
  if (!byNet) return null;
  if (isObj(byNet[asset])) return byNet[asset];
  // EVM addresses are case-insensitive hex; other address formats (Solana base58) are matched exactly.
  if (/^0x[0-9a-fA-F]+$/.test(asset)) {
    const hit = Object.keys(byNet).find((k) => /^0x[0-9a-fA-F]+$/.test(k) && k.toLowerCase() === asset.toLowerCase());
    if (hit) return byNet[hit];
  }
  return null;
}

// A prefix entry: origin (scheme, host, port) plus a path. Query and fragment are not allowed in a prefix.
function parsePrefix(s) {
  let u;
  try { u = new URL(s); } catch { return null; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.search || u.hash || s.includes("?") || s.includes("#")) return null;
  const path = u.pathname.replace(/\/+$/, "");          // "/api/a/" and "/api/a" are the same prefix; "/" becomes ""
  return { origin: u.origin, path };
}

// Does the resource URL fall under the prefix, on the same origin, at a path-segment boundary?
// "/api/a" covers "/api/a" and "/api/a/x", never "/api/ab". The query string of the resource is not compared.
function underPrefix(prefix, url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.origin !== prefix.origin) return false;
  return u.pathname === prefix.path || u.pathname.startsWith(prefix.path + "/");
}

// Exact entries (match "exact", the default) compare the whole URL, both sides in the same serialization (the one
// fetch gives a request URL). Exact beats prefix; among prefix entries the longest path wins; two exact entries,
// or two prefixes of equal length, are ambiguous. `url` is the URL the buyer requested.
function findTerms(entries, url) {
  const r = { url };
  const exact = entries.filter((e) => (e.match ?? "exact") === "exact" && (canonicalUrl(e.resource) ?? e.resource) === r.url);
  if (exact.length) return { entries: exact, how: "exact" };
  const hits = entries
    .filter((e) => e.match === "prefix")
    .map((e) => ({ e, p: parsePrefix(e.resource) }))
    .filter(({ p }) => p !== null && underPrefix(p, r.url));
  if (!hits.length) return { entries: [], how: null };
  const longest = Math.max(...hits.map(({ p }) => p.path.length));
  return { entries: hits.filter(({ p }) => p.path.length === longest).map(({ e }) => e), how: "prefix" };
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const isEvm = (a, b) => EVM_ADDRESS.test(a) && EVM_ADDRESS.test(b);
const sameAddress = (a, b) => (isEvm(a, b) ? a.toLowerCase() === b.toLowerCase() : a === b);
const GUARD_CHECK_LABEL = "a guard check, not a published Tanilo rule";

// The payment fields a terms entry may bind, beyond the amount. Guard checks, not published Tanilo rules.
// The check that stands behind each name the `require` option accepts.
const REQUIRED_CHECK = { payTo: "payee_match", asset: "asset_match", network: "network_match", cap: "spend_cap" };
const BINDINGS = [
  { check_type: "payee_match", field: "payTo", key: "pay_to", differs: "payee_differs", same: sameAddress, the: (v) => `goes to ${v}`, noun: "address" },
  { check_type: "asset_match", field: "asset", key: "asset", differs: "asset_differs", same: sameAddress, the: (v) => `is in ${v}`, noun: "asset" },
  { check_type: "network_match", field: "network", key: "network", differs: "network_differs", same: (a, b) => a === b, the: (v) => `is on ${v}`, noun: "network" },
];

// resource_match: the request this payment belongs to, and whether the seller's 402 names the URL that was
// requested. A guard check. `store` is the guarded request, or null when the hook was called outside one.
const UNBOUND = ["request_not_bound", "challenge_not_observed"];
function resourceMatch(store, resourceUrl, unsupported = false) {
  const base = { check_type: "resource_match", rule_id: null, guard_check: true };
  if (!store || store.url === null) {
    return { ...base, status: "indeterminate", reason: "request_not_bound", summary: `resource_match indeterminate: the guard was called outside a guarded request, so the requested URL is unknown; register the guard with guard.install(client) and build the paying fetch with guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client)) (${GUARD_CHECK_LABEL})` };
  }
  if (!store.challenge) {
    return { ...base, status: "indeterminate", reason: "challenge_not_observed", summary: `resource_match indeterminate: no 402 response for ${store.url} passed through the guarded fetch (${GUARD_CHECK_LABEL})` };
  }
  if (unsupported) {
    return { ...base, status: "indeterminate", reason: "x402_version_unsupported", summary: `resource_match indeterminate: the 402 is not an x402 version this guard reads, so it is not compared with the requested URL ${store.url} (${GUARD_CHECK_LABEL})` };
  }
  if (typeof resourceUrl !== "string" || resourceUrl.length === 0) {
    return { ...base, status: "indeterminate", reason: "resource_url_missing", summary: `resource_match indeterminate: the 402 carries no usable resource URL to compare with the requested URL ${store.url} (${GUARD_CHECK_LABEL})` };
  }
  const input = { requested_url: store.url, response_url: store.challenge.url, resource_url: resourceUrl, comparison: "URL serialization, fragment removed" };
  if (store.challenge.redirected) {
    return { ...base, status: "contradicted", reason: "request_redirected", input, summary: `resource_match contradicted: the request for ${store.url} was redirected before the 402 (answered by ${store.challenge.url}) (${GUARD_CHECK_LABEL})` };
  }
  if (canonicalUrl(resourceUrl) !== store.url) {
    return { ...base, status: "contradicted", reason: "resource_url_differs", input, summary: `resource_match contradicted: the 402 names ${resourceUrl}, but the request was for ${store.url} (${GUARD_CHECK_LABEL})` };
  }
  return { ...base, status: "verified", reason: null, input, summary: `resource_match verified: the 402 names the requested URL ${store.url} (${GUARD_CHECK_LABEL})` };
}
// The URL the 402 names, read on its own so that it is compared even when nothing else in the 402 can be read.
const unsupportedVersion = (context) => isObj(context) && isObj(context.paymentRequired) && context.paymentRequired.x402Version === 1;
const namedResourceUrl = (context) => (isObj(context) && isObj(context.paymentRequired) && isObj(context.paymentRequired.resource) ? context.paymentRequired.resource.url : undefined);
const requestInfo = (store) => (store && store.url !== null
  ? { url: store.url, bound_by: "guard.wrapFetch", response_url: store.challenge ? store.challenge.url : null, redirected: store.challenge ? store.challenge.redirected : null }
  : null);

async function decide(cfg, context, store) {
  // The offer time: the rules read no clock, so the guard supplies one (the now() option, else the system clock).
  let offered_at;
  try {
    // Use the Date intrinsic so a non-Date or invalid date cannot supply an apparent timestamp.
    const at = cfg.now();
    // The clock is synchronous. Observe rejection of an accidental async callback without awaiting it.
    if (at instanceof Promise) Promise.prototype.then.call(at, undefined, () => {});
    offered_at = Date.prototype.toISOString.call(at);
    if (offered_at.length !== 24) throw new RangeError("offer time needs a four-digit year");
  } catch {
    return fallbackDecision(cfg, "clock_error", "the offer time is unknown: now() failed or returned an invalid Date", store, context);
  }
  const inputs = { offered_at, offer_time_source: cfg.nowSource, request: requestInfo(store) };
  const r = readRequirement(context);
  const requirement = r.ok ? { resource: r.url, scheme: r.scheme, network: r.network, asset: r.asset, amount: r.amount, payTo: r.payTo } : null;
  const checks = [];
  const add = (check_type, status, reason, extra = {}) => checks.push({ check_type, rule_id: RULE_ID[check_type], status, reason, ...extra });

  if (!r.ok) {
    for (const ct of ["contract_price_match", "spend_cap"]) {
      add(ct, "indeterminate", "requirement_unreadable", { summary: `${ct} indeterminate: ${r.why}` });
    }
    checks.push(resourceMatch(store, namedResourceUrl(context), unsupportedVersion(context)));
    return finish(cfg, { inputs, requirement, amount: null, checks, receipt: null });
  }

  // Amount, in the currency the customer's asset map names. Never guessed.
  const assetInfo = findAsset(cfg.assets, r.network, r.asset);
  let amount = null, amountProblem = null;
  if (!assetInfo) amountProblem = `asset ${r.asset} on ${r.network} is not in the supplied assets map, so its currency and decimals are unknown`;
  else if (typeof assetInfo.currency !== "string" || !/^[A-Z]{3}$/.test(assetInfo.currency)) amountProblem = `the assets map entry for ${r.asset} on ${r.network} has no three-letter currency`;
  else {
    const c = atomicToDecimal(r.amount, assetInfo.decimals);
    if (!c.ok) amountProblem = c.why;
    else amount = { value: c.value, currency: assetInfo.currency, decimals: assetInfo.decimals, atomic: r.amount };
  }

  // Which request this is, and which supplied terms apply to the URL that was requested. The URL the seller
  // writes in its 402 (r.url) is compared with the requested URL; it never selects the terms.
  const rm = resourceMatch(store, r.url);
  checks.push(rm);
  const bound = !UNBOUND.includes(rm.reason);
  const url = bound ? store.url : null;
  const t = bound ? findTerms(cfg.terms, url) : { entries: [], how: null };
  const entry = t.entries.length === 1 ? t.entries[0] : null;
  const toEvaluate = [];   // [{ check_type, input }]
  inputs.terms_entry = entry ? { resource: entry.resource, match: entry.match ?? "exact", payTo: entry.payTo ?? null, asset: entry.asset ?? null, network: entry.network ?? null } : null;
  inputs.terms_lookup = !bound ? "not looked up (the requested URL is unknown)" : t.entries.length === 0 ? "no entry" : t.entries.length > 1 ? `ambiguous (${t.entries.length} ${t.how} entries)` : t.how;
  const noTerms = bound
    ? { reason: "no_terms_for_resource", text: `no supplied terms for ${url}` }
    : { reason: "request_not_bound", text: "the requested URL is unknown, so no supplied terms were looked up" };

  // payee_match, asset_match, network_match: the matched entry's payTo, asset and network against the payment's.
  // Guard checks, not published Tanilo rules: never sent to the API and never part of a receipt. An expectation the
  // entry does not declare is not_configured: reported, never blocking, and no protection for that field. With no
  // terms entry at all the three are not_evaluated and follow onNotEvaluated.
  for (const b of BINDINGS) {
    const base = { check_type: b.check_type, rule_id: null, guard_check: true };
    const have = r[b.field], want = entry ? entry[b.field] : undefined;
    if (t.entries.length === 0) {
      checks.push({ ...base, status: "not_evaluated", reason: noTerms.reason, summary: `${b.check_type} not evaluated: ${noTerms.text} (${GUARD_CHECK_LABEL})` });
    } else if (t.entries.length > 1) {
      checks.push({ ...base, status: "indeterminate", reason: "terms_entry_ambiguous", summary: `${b.check_type} indeterminate: ${t.entries.length} supplied terms entries match ${url} equally (${GUARD_CHECK_LABEL})` });
    } else if (want === undefined && cfg.require.includes(b.field)) {
      // The entry named this field when the guard was built and no longer does. Never not_configured: see finish().
      checks.push({ ...base, status: "indeterminate", reason: `required_${b.field}_missing`, summary: `${b.check_type} indeterminate: require lists "${b.field}", but the supplied terms entry for ${url} names no ${b.field} (it was changed after the guard was built) (${GUARD_CHECK_LABEL})` });
    } else if (want === undefined) {
      checks.push({ ...base, status: "not_configured", reason: `no_${b.field}_in_terms`, summary: `${b.check_type} not configured: the supplied terms name no ${b.field}, so the payment's ${b.field} is not checked (${GUARD_CHECK_LABEL})` });
    } else if (typeof want !== "string" || want.length === 0) {
      // A value that is present but unusable is never read as "not declared".
      checks.push({ ...base, status: "indeterminate", reason: "terms_entry_invalid", summary: `${b.check_type} indeterminate: the supplied terms name a ${b.field} that is not a non-empty string (${GUARD_CHECK_LABEL})` });
    } else {
      const same = b.same(have, want);
      const comparison = b.field === "network" ? "exact string" : isEvm(have, want) ? "EVM address, case-insensitive" : "exact string";
      checks.push({
        ...base, status: same ? "verified" : "contradicted", reason: same ? null : b.differs,
        input: { [`payment_${b.key}`]: have, [`terms_${b.key}`]: want, comparison },
        summary: same
          ? `${b.check_type} verified: the payment ${b.the(have)}, the ${b.noun} named with the supplied terms (${GUARD_CHECK_LABEL})`
          : `${b.check_type} contradicted: the payment ${b.the(have)}, but the supplied terms name ${want} (${GUARD_CHECK_LABEL})`,
      });
    }
  }

  // contract_price_match
  if (t.entries.length === 0) {
    add("contract_price_match", "not_evaluated", noTerms.reason, {
      summary: `contract_price_match not evaluated: ${noTerms.text}`,
    });
  } else if (t.entries.length > 1) {
    add("contract_price_match", "indeterminate", "terms_entry_ambiguous", { summary: `contract_price_match indeterminate: ${t.entries.length} supplied terms entries match ${url} equally (${t.how})` });
  } else if (amountProblem) {
    add("contract_price_match", "indeterminate", "amount_unreadable", { summary: `contract_price_match indeterminate: ${amountProblem}` });
  } else {
    const quantity = entry.quantity ?? "1";
    const unit_price = divideExact(amount.value, quantity);
    if (unit_price === null) {
      add("contract_price_match", "indeterminate", "unit_price_not_exact", { summary: `contract_price_match indeterminate: ${amount.value} ${amount.currency} divided by quantity ${quantity} is not exact to 8 places` });
    } else {
      const input = { offer: { unit_price, currency: amount.currency, unit: entry.unit, quantity, seller: entry.seller, sku: entry.sku, offered_at }, terms: entry.terms };
      toEvaluate.push({ check_type: "contract_price_match", input });
    }
  }

  // spend_cap
  if (!cfg.cap) {
    add("spend_cap", "not_configured", "no_cap_supplied", { summary: "spend_cap not configured: no cap supplied, so the amount is not checked against a cap" });
  } else if (amountProblem) {
    add("spend_cap", "indeterminate", "amount_unreadable", { summary: `spend_cap indeterminate: ${amountProblem}` });
  } else {
    const { alreadySpent, ...capFields } = cfg.cap;
    let cap = capFields, spentProblem = null;
    if (cap.scope === "per_period") {
      try {
        const spent = await alreadySpent(deepFreeze({ cap_id: cap.cap_id ?? null, currency: cap.currency, offered_at, requirement: { ...requirement } }));
        if (typeof spent !== "string") spentProblem = `alreadySpent() must return a decimal string such as "12.50"; got ${typeof spent}`;
        else cap = { ...capFields, already_spent: spent };
      } catch (e) {
        spentProblem = `alreadySpent() failed: ${e?.message || String(e)}`;
      }
    }
    if (spentProblem) {
      add("spend_cap", "indeterminate", "already_spent_unavailable", { summary: `spend_cap indeterminate: ${spentProblem}` });
    } else {
      const offer = { unit_price: amount.value, currency: amount.currency, quantity: "1", offered_at };
      if (entry) { if (entry.seller) offer.seller = entry.seller; if (entry.sku) offer.sku = entry.sku; }
      toEvaluate.push({ check_type: "spend_cap", input: { offer, cap } });
    }
  }

  // The published rules, in process. Signed mode runs them too, first: input the rule cannot read is never sent.
  const local = toEvaluate.map((c) => {
    // Only a returned invalid result is input_invalid. A throw must reach the hook.
    const res = evaluateLocal(c.check_type, c.input);
    return { ...c, res };
  });
  const runnable = [];
  for (const c of local) {
    if (c.res.invalid) {
      add(c.check_type, "indeterminate", "input_invalid", { input: c.input, summary: `${c.check_type} indeterminate: the supplied ${c.check_type === "spend_cap" ? "cap" : "terms"} could not be read by ${RULE_ID[c.check_type]} (${c.res.message})` });
    } else runnable.push(c);
  }

  // Signed mode asks the service only about a payment whose request binding is verified. Any other payment is
  // already stopped, so nothing about it is sent: the rules run here are reported as they are, unsigned.
  let receipt = null;
  const serviceSkipped = cfg.mode === "signed" && rm.status !== "verified";
  if (cfg.mode === "local" || serviceSkipped) {
    for (const c of runnable) add(c.check_type, c.res.state, c.res.reason, { input: c.input, evidence: c.res.evidence, signed: false, summary: summarize(c.check_type, c.res.state, c.res.reason, c.res.evidence, false) });
  } else if (runnable.length > 0) {
    const ans = await callService({ baseUrl: cfg.baseUrl, timeoutMs: cfg.timeoutMs, fetchImpl: cfg.fetchImpl, jwks: cfg.jwks, agentId: cfg.agentId, checks: runnable.map((c) => ({ check_type: c.check_type, input: c.input })) });
    if (!ans.ok) {
      for (const c of runnable) add(c.check_type, "unavailable", "service_unavailable", { input: c.input, summary: `${c.check_type} unavailable: ${ans.why}; no result is assumed` });
    } else {
      // The service applies the same published rule. If its signed state differs from the rule run here, neither
      // is used: that is reported as unavailable rather than picking one.
      const differs = runnable.some((c, i) => ans.states[i].state !== c.res.state || (ans.states[i].reason ?? null) !== (c.res.reason ?? null));
      if (differs) {
        for (const c of runnable) add(c.check_type, "unavailable", "service_differs_from_rule", { input: c.input, summary: `${c.check_type} unavailable: the signed result differs from the published rule run on the same input; neither is used` });
      } else {
        receipt = { ...ans.receipt, signature_checked: ans.signature_checked };
        runnable.forEach((c, i) => {
          const s = ans.states[i];
          add(c.check_type, s.state, s.reason, { input: c.input, evidence: s.evidence, signed: true, summary: summarize(c.check_type, s.state, s.reason, s.evidence, true) });
        });
      }
    }
  }
  return finish(cfg, { inputs, requirement, amount, checks, receipt });
}

// ── wording ──────────────────────────────────────────────────────────────────────────────────────────────

function summarize(ct, state, reason, ev, signed) {
  const label = signed ? "signed receipt" : "unsigned, computed locally";
  const rule = RULE_ID[ct];
  if (ct === "contract_price_match") {
    if (state === "verified") return `contract_price_match verified: the offered price matches the supplied term under ${rule} (${label})`;
    if (state === "contradicted") {
      const o = ev?.offered, x = ev?.expected;
      const dir = ev?.offer_is === "below_term_price" ? "below" : "above";
      return `contract_price_match contradicted: offered ${display(o?.unit_price)} ${o?.currency} ${dir} term price ${display(x?.price_per_unit)} under ${rule} (${label})`;
    }
  } else {
    if (state === "verified") return `spend_cap verified: the offered total fits within the remaining supplied cap under ${rule} (${label})`;
    if (state === "contradicted") {
      return `spend_cap contradicted: offered total ${display(ev?.offer_total)} ${ev?.offer?.currency} exceeds the remaining supplied cap ${display(ev?.remaining)} by ${display(ev?.excess)} under ${rule} (${label})`;
    }
  }
  const text = REASON_TEXT[ct][reason];
  return `${ct} indeterminate: ${reason}${text ? ` (${text})` : ""} under ${rule} (${label})`;
}

// ── policy ───────────────────────────────────────────────────────────────────────────────────────────────

const ORDER = ["contract_price_match", "spend_cap", "payee_match", "asset_match", "network_match", "resource_match"];

function finish(cfg, { inputs, requirement, amount, checks: unordered, receipt, failure = null }) {
  const checks = [...unordered].sort((a, b) => ORDER.indexOf(a.check_type) - ORDER.indexOf(b.check_type));
  const rules = checks.filter((c) => !c.guard_check);
  const of = (s) => rules.filter((c) => c.status === s);
  const policy = { onIndeterminate: cfg.onIndeterminate, onNotEvaluated: cfg.onNotEvaluated, onUnavailable: cfg.onUnavailable, onPayeeMismatch: cfg.onPayeeMismatch, applied: [] };
  const blockers = [];
  // The request binding, first, so that it leads the reason: unless resource_match is verified, the payment
  // aborts. That covers a 402 that names another URL or none, a redirected request, a hook call with no guarded
  // request, an unsupported 402 and an absent binding. No policy applies to it, so no policy can turn any
  // of these into a payment.
  const rm = checks.find((c) => c.check_type === "resource_match") ?? null;
  if (!rm || rm.status !== "verified") {
    policy.applied.push(rm ? `resource_match ${rm.status} (${rm.reason}): always abort` : "resource_match missing: always abort");
    if (rm) blockers.push(rm);
    if (cfg.mode === "signed") policy.applied.push("signed service not called: resource_match is not verified");
  }
  if (of("contradicted").length) { policy.applied.push("contradicted: always abort"); blockers.push(...of("contradicted")); }
  // Bindings: a contradicted payee follows onPayeeMismatch (as before); a contradicted asset or network always aborts.
  const payee = checks.find((c) => c.check_type === "payee_match" && c.status === "contradicted");
  if (payee) { policy.applied.push(`payee_match contradicted: onPayeeMismatch = ${cfg.onPayeeMismatch}`); if (cfg.onPayeeMismatch === "block") blockers.push(payee); }
  for (const ct of ["asset_match", "network_match"]) {
    const hit = checks.find((c) => c.check_type === ct && c.status === "contradicted");
    if (hit) { policy.applied.push(`${ct} contradicted: always abort`); blockers.push(hit); }
  }
  // Evaluation failures are diagnostic, never ordinary policy-controlled uncertainty.
  if (failure) {
    policy.applied.push(`${failure.reason}: always abort`);
    blockers.push(failure);
  }
  // require: every protection the caller listed there must reach a result (verified or contradicted) for this
  // payment. One that did not (no terms entry or an ambiguous one, a field the entry no longer usably names, a cap
  // that could not be read or applied, a signed result that did not arrive) aborts under every policy: a permissive
  // onIndeterminate, onNotEvaluated or onUnavailable does not apply to it. A contradicted result is handled above.
  const unmet = [];
  let requiredMissing = false;
  for (const name of cfg.require) {
    const ct = REQUIRED_CHECK[name];
    const c = checks.find((k) => k.check_type === ct) ?? null;
    if (c && (c.status === "verified" || c.status === "contradicted")) continue;
    policy.applied.push(c ? `${ct} ${c.status} (${c.reason}): always abort (require lists "${name}")` : `${ct} missing: always abort (require lists "${name}")`);
    if (c) { unmet.push(c); blockers.push(c); } else requiredMissing = true;
  }
  // Other states: the published rules and the guard checks follow the same three policies.
  for (const [status, key] of [["unavailable", "onUnavailable"], ["indeterminate", "onIndeterminate"], ["not_evaluated", "onNotEvaluated"]]) {
    if (failure) break;
    const hit = checks.filter((c) => c.status === status && c !== rm && !unmet.includes(c));
    if (!hit.length) continue;
    policy.applied.push(`${status}: ${key} = ${cfg[key]}`);
    if (cfg[key] === "block") blockers.push(...hit);
  }
  // not_configured: the caller supplied no cap, or the terms entry names no payTo, asset or network. Nothing was
  // asked for, so nothing is stopped and no policy applies. That field has no protection, and the decision says so.
  if (checks.some((c) => c.status === "not_configured")) policy.applied.push("not_configured: not blocked (no protection for that field)");
  if (!policy.applied.length) policy.applied.push("every check verified");
  const allow = blockers.length === 0 && !requiredMissing && rm !== null && rm.status === "verified";
  return {
    allow,
    reason: allow ? null : `@tanilo/x402-guard: ${blockers.length ? blockers.map((c) => c.summary).join("; ") : rm === null ? "resource_match was not evaluated" : "a protection that require lists was not evaluated"}`,
    mode: cfg.mode,
    at: inputs.offered_at,
    inputs,
    requirement,
    amount,
    checks,
    policy,
    receipt,
  };
}

function fallbackDecision(cfg, reason, why, store, context) {
  const checks = ["contract_price_match", "spend_cap"].map((ct) => ({ check_type: ct, rule_id: RULE_ID[ct], status: "indeterminate", reason, summary: `${ct} indeterminate: ${reason}: ${why}` }));
  checks.push(resourceMatch(store, namedResourceUrl(context), unsupportedVersion(context)));
  return finish(cfg, { inputs: { offered_at: null, offer_time_source: cfg.nowSource, request: requestInfo(store) }, requirement: null, amount: null, checks, receipt: null, failure: checks[0] });
}
