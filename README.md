# @tanilo/x402-guard

A before-payment guard for x402 clients. Before a payment is created, it checks that the seller's 402 names the URL you requested, and compares the selected payment option with the terms and budget you supply for that URL. A 402 that names another URL always stops the payment. Contradicted price, spend-cap, asset and network checks stop it. A recipient mismatch stops it by default, but onPayeeMismatch: "allow" overrides that decision. Internal evaluation and clock failures always stop payment. See Results and default policies for other outcomes.

```bash
npm install @tanilo/x402-guard@0.3.0 @x402/core @x402/fetch
```

You also need the x402 payment scheme package for your network, for example `@x402/evm`.

Version 0.3.0 is a breaking change from 0.2.x: see [Upgrading from 0.2.x](#upgrading-from-02x). The rules are contract-price-match/v0.1 and spend-cap/v0.1.

It works with fetch-based x402 clients (`@x402/fetch`) and supports x402 v2 only. Tested on Node.js 18, 20, 22 and 24. Node 22 or 24 is recommended. Node 18 and 20 are end-of-life. The guard itself runs on Node 18, but the tested `@x402/evm` payment scheme requires `--experimental-global-webcrypto` there, with or without the guard. The peer dependency range is `@x402/core >=2.19.0 <3`; the versions each release was actually run against are listed in [CHANGELOG.md](CHANGELOG.md). The contract-price and spend-cap checks run Tanilo's published rules unchanged. The request, recipient, asset
and network comparisons are additional local guard checks, described below; they are not part of those published
rules. The rules, [contract price](https://tanilo.io/docs/contract-price-check) and
[spend cap](https://tanilo.io/docs/spend-cap-check), and their CC0 test vectors are
published in [tanilo-receipt-spec](https://github.com/TKCollective/tanilo-receipt-spec):
[`checks/contract-price-match/`](https://github.com/TKCollective/tanilo-receipt-spec/tree/4d8ca9f498a3ff00f650db83b13dbb8f2b2448f7/checks/contract-price-match)
(`contract-price.js`, `contract-price.vectors.json`) and
[`checks/spend-cap/`](https://github.com/TKCollective/tanilo-receipt-spec/tree/4d8ca9f498a3ff00f650db83b13dbb8f2b2448f7/checks/spend-cap)
(`spend-cap.js`, `spend-cap.vectors.json`), at the commit this package copies (`4d8ca9f`). More at
[tanilo.io](https://tanilo.io).

This is an integration fragment: yourScheme is the x402 payment scheme client for your network, built with its scheme package and your signer. For a complete runnable version with a mock seller and mock scheme, see examples/fetch-local.mjs.

```js
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { taniloGuard } from "@tanilo/x402-guard";

const NET = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const client = new x402Client();
client.register(NET, yourScheme);                             // your x402 payment scheme client

const guard = taniloGuard({
  mode: "local",
  assets: { [NET]: { [USDC]: { currency: "USD", decimals: 6 } } },   // your choice: this maps USDC on Base to USD
  terms: [{
    resource: "https://seller.example/weather",                // the URL you request
    payTo: "0x1111111111111111111111111111111111111111", asset: USDC, network: NET,   // who you agreed to pay, in what, where
    seller: "seller.example", sku: "api.weather.v1", unit: "call",
    terms: [{ agreement_id: "MSA-2026-014", version: "1", seller: "seller.example",
              product_scope: { skus: ["api.weather.v1"] }, currency: "USD", unit: "call",
              price_per_unit: "1.00", effective_from: "2026-01-01T00:00:00Z" }],
  }],
  cap: { cap_id: "per-call", amount: "5.00", currency: "USD", scope: "per_purchase" },
  require: ["payTo", "asset", "network", "cap"],               // no payment without these four protections
  onDecision: (d) => console.log(d.allow, d.reason),
});

guard.install(client);                                         // 1. register the guard's hooks, after your other hooks
const fetchWithPay = guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client));   // 2. build the paying fetch through the guard
```

`x402Client` is defined in `@x402/core` (`@x402/core/client`); `@x402/fetch` re-exports the same class, so the
import above and the one in `examples/fetch-local.mjs` are the same. The example runs with a mock seller and a
mock scheme: `cd examples && npm install && node fetch-local.mjs`.

A stopped payment makes the x402 client throw `Payment creation aborted: <reason>`. Through `@x402/fetch` the
message starts `Failed to create payment payload:`. A payment the guard refuses to send makes the paying fetch reject with an error named `TaniloGuardError`, with a `code`.

The guard sees the one payment option the client has already chosen. In 2.28.0 (not in 2.19.0; versions in between not checked), the x402 client applies its own
spend controls first (by default a $1 cap per payment on the assets it recognizes); a payment they reject never
reaches the guard.

## Registering the guard

Both calls are needed. This is the only supported way to register the guard.

1. **`guard.install(client)`** registers the guard's two hooks on the x402 client (before and after payment creation) and returns the client. Call it once per client, after any other hooks you register: a hook that runs later and changes the payment requirements has its write refused or ignored, and a payment that differs from what the guard allowed is not sent.
2. **`guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client))`** returns the paying fetch. The guard takes the requested URL from each call you make through it, and gives the x402 wrapper a fetch that refuses to send a payment the guard did not allow for that call.

The x402 hook does not carry the URL you requested, so the guard cannot work from the hook alone. Passing `taniloGuard(options)` straight to `client.onBeforePaymentCreation`, as in 0.2.x, stops every payment, with a message that names the two calls above. One client and one guard can serve overlapping calls; each call is checked against its own URL.

What the guarded fetch does:

- A request with no payment attached passes through unchanged, and so does its response.
- The first request follows redirects as fetch normally does. If the 402 arrives after a redirect, the guard stops payment with `request_redirected`. A direct 402 naming a different URL instead gives `resource_url_differs`.
- An allowed payment is sent once, only to the URL you requested, with redirects off. If the seller answers the paid request with a redirect, that response is returned to you unfollowed, so the payment header does not reach another URL.
- A payment header you attach yourself, a payment that was changed after the guard allowed it, a replayed payment and a replacement payment supplied by a failure-recovery hook are not sent.
- When the x402 client asks for a fresh payment during response recovery, the guard decides again, with a fresh read of `alreadySpent()`, and the new attempt gets its own permit (`decision.permit`).

## What it checks

A full decision lists six checks in the order below. A short decision lists only `contract_price_match`,
`spend_cap` and `resource_match`. Price and cap are then `indeterminate`. Resource binding is still checked
and takes precedence in the decision reason.

- **Internal evaluation failure** (`guard_error`) or **unusable clock** (`clock_error`, including a thrown
  exception, invalid Date or non-Date from `now()`): the guard always stops before signing, with no permit.
  No policy setting overrides either failure. A thrown price or cap rule exception is a Guard failure.
  Omit unused optional terms fields. An explicit `effective_to: undefined`, for example, can cause the
  price rule to throw and stop payment with `guard_error`. A returned invalid-input result still follows policy.
  Supply a synchronous clock returning a valid Date with a four-digit UTC year (0000 through 9999).
- **Spend history unavailable**: if `alreadySpent()` throws or rejects, `onIndeterminate` applies unless
  `require` includes `cap`, in which case the Guard stops payment. Other checks can still block.

- **Unreadable offer** (`requirement_unreadable`): the default is to stop. With `onIndeterminate: "allow"`,
  an empty `require` and a verified resource, a missing amount can still permit a payment. A version 1 offer,
  missing resource URL or mismatched URL fails resource binding and always stops. Listing any protection in
  `require` also stops a three-check decision.

| Check | What it compares | Configured by | If you do not configure it |
| --- | --- | --- | --- |
| `contract_price_match` | the price the seller asks against the price in your terms for the requested URL | a `terms` entry for that URL | `not_evaluated`: stopped by default (`onNotEvaluated`) |
| `spend_cap` | the payment against the cap you supplied | `cap` | `not_configured`: the amount is not checked against a cap |
| `payee_match` | the payment's recipient against the entry's `payTo` | `payTo` in the terms entry | `not_configured`: the recipient is not checked |
| `asset_match` | the payment's asset against the entry's `asset` | `asset` in the terms entry | `not_configured`: the asset is not checked |
| `network_match` | the payment's network against the entry's `network` | `network` in the terms entry | `not_configured`: the network is not checked |
| `resource_match` | the URL the seller's 402 names against the URL you requested | nothing: always on | cannot be turned off |

- **Requested URL** (`resource_match`): your request decides which terms apply. The seller's 402 must name that same URL, even if you hold valid terms for the URL it names instead. Both URLs are compared in the serialization fetch uses, with any fragment removed, so host letter case, a default port and dot segments are not differences. A different scheme, host, port, path, trailing slash, percent-encoding or query string is. A missing or unusable URL in the 402, a request that was redirected before the 402, an x402 version 1 offer, and a hook call made outside a guarded request all stop the payment. No policy setting changes this. The other checks are still run and reported, and the mismatch comes first in the reason.
- **Contract price** (`contract-price-match/v0.1`): whether the price the seller asks for matches the price in
  the terms you supplied for the requested URL. The unit price is the payment's amount divided by the quantity you
  set for that resource (default 1).
- **Spend cap** (`spend-cap/v0.1`): whether the payment fits within the cap you supplied. For a cap per period,
  you supply `alreadySpent()`, which is called for every payment. See the limits below.
- **Payment address, asset and network** (`payee_match`, `asset_match`, `network_match`): your terms entry may
  declare the `payTo`, `asset` and `network` you agreed to. Each declared field is compared with the payment's
  before the payment is created (EVM addresses without regard to letter case, other addresses and the network
  exactly). A mismatch is contradicted, with both values named, and stops the payment; for the address only,
  `onPayeeMismatch: "allow"` lets it through (that setting cannot be combined with `require: ["payTo"]`). An undeclared field is reported `not_configured`: nothing is compared, nothing is stopped, and that field has no protection. A price match alone does not
  establish who is paid or in what: a seller can keep the amount and change the recipient. Declare all three, and list them in `require`, when you need them.

`resource_match`, `payee_match`, `asset_match` and `network_match` are local guard checks, not published Tanilo rules: they are never sent to the Tanilo API and are not included as findings in the signed receipt (signed mode). They appear only in `decision.checks`.

Each result names what it compared, for example "the offered price matches the supplied term under
contract-price-match/v0.1". Results computed in local mode are labeled unsigned.

The offer time is the time the hook runs, from the system clock, or from your `now()` option if you give one.
The rules read no clock, so the guard supplies it. The time used, and where it came from, are in
`decision.inputs`.

## Required and optional configuration

Nothing is required to build a guard: `taniloGuard({})` is valid, and with the defaults it stops every payment, because no terms are supplied for any URL.

Each protection other than the requested-URL check is optional, and one you leave out is reported as `not_configured` or `not_evaluated` rather than assumed. To make a protection mandatory, list it in `require`:

```js
taniloGuard({ ..., require: ["payTo", "asset", "network", "cap"] })
```

- **When the guard is built**, `taniloGuard` throws if any terms entry names no `payTo`, `asset` or `network` that you listed, or if you listed `"cap"` and supplied no cap. It also throws if you list `"payTo"` and set `onPayeeMismatch: "allow"`: a required recipient and a policy that lets another recipient through contradict each other.
- **At each payment**, the check behind every listed name must reach a result (verified or contradicted). If it does not, the payment is stopped whatever `onIndeterminate`, `onNotEvaluated` and `onUnavailable` say. That includes a requested URL with no terms entry, two entries that match equally well, an entry whose listed field was removed or made unusable after the guard was built, a cap that cannot be read or applied, a failing `alreadySpent()`, and in signed mode a cap result that did not arrive.

Two consequences are worth stating plainly, because a permissive policy does not do what you might expect once `require` is set:

- **A URL with no terms entry is stopped even under `onNotEvaluated: "allow"`.** If `require` lists `payTo`, `asset` or `network`, a request to a URL you supplied no terms entry for is stopped, although `onNotEvaluated: "allow"` would otherwise let it through. With no entry there is nothing to compare the recipient, asset or network with, so the required check cannot reach a result. If you want unlisted URLs to be payable, do not list those fields in `require`; `"cap"` on its own does not have this effect, because the cap does not depend on a terms entry.
- **In signed mode, a Tanilo API outage stops payments even under `onUnavailable: "allow"`.** If `require` lists `cap` and the guard runs in signed mode, a payment is stopped whenever the API gives no readable signed answer, although `onUnavailable: "allow"` would otherwise let it through. The cap result comes from the signed answer, so without one the required check has no result. If payments must continue through an outage, either do not list `"cap"` in `require` or use local mode, where the cap is computed in your process.

A value you supply that is not usable is never read as "not supplied": it is a configuration error when the guard is built, or an indeterminate result if it appears later.

Your `terms` array and your `cap` object are read at each payment, not copied. A price you change, or an entry you add or remove after the guard is built, takes effect on the next payment. The `require` list is copied when the guard is built.

## What it does not check

- Whether your terms or your cap are authentic, complete or current. You supply them.
- Who the seller is. `payee_match` only compares two addresses; it does not establish who controls either.
  `asset_match` and `network_match` likewise compare identifiers you supplied; they do not establish what the
  asset is worth or that the network is the one you think.
- Whether anything will be delivered, or whether paying is a good idea.
- **Spending across simultaneous requests.** The guard does not reserve funds or keep track of spending. A cap per purchase applies to each payment on its own. For a cap per period, your system supplies `alreadySpent()`; two payments checked at the same time can both read the same remaining budget, both pass, and together exceed the cap. To enforce a shared budget, serialize authorization through your own accounting or reserve the amount atomically before the payment is signed, keep unresolved earlier payments reserved, and reconcile after settlement.
- What the payment scheme signs. The guard checks the option given to the scheme and the payment that is sent; it does not decode the scheme's signed bytes, so it relies on the registered scheme to sign the option it was given, and on the x402 client to pass the hook the 402 it decoded from the response.

## Amounts

The payment's atomic amount is converted with exact decimal arithmetic, using the decimals in your `assets` map.
Nothing is assumed: an asset that is not in your map gives an indeterminate result, and a stablecoin counts as
USD only if your map says so. Amounts the published rules cannot hold exactly (more than 8 digits after the
point) are indeterminate, never rounded.

## Results and default policies

| Check state | Meaning | Default |
| --- | --- | --- |
| verified | the check matched: the requested URL, the price term, the cap, or the payment address, asset or network | doesn't allow the payment by itself; the other checks and policies still apply |
| contradicted | the check ran and the payment disagrees | always stops, except `payee_match`, which follows `onPayeeMismatch` (default block) |
| indeterminate | internal and clock failures always stop. Otherwise the check could not compare (for example no term in effect, an unmapped asset, two entries that match equally) | `onIndeterminate: "block"` |
| not_evaluated | you supplied no terms entry for the requested URL | `onNotEvaluated: "block"` |
| not_configured | you supplied no cap, or your terms entry names no `payTo`, `asset` or `network` | never stops the payment; no policy applies; that field has no protection |

unavailable is a guard outcome in signed mode, not a check state: the Tanilo API gave no readable signed answer.
Default `onUnavailable: "block"`.

Internal evaluation and clock failures always stop payment. Three other protections also apply. `resource_match` stops the payment unless it is verified. A protection listed in `require` stops the payment unless its check is verified (see Required and optional configuration). And a payment that differs from the one the guard allowed is not sent.

Why: a payment that could not be compared is stopped, because the guard cannot tell a harmless gap from a
wrong price. A URL you gave no terms for is stopped by default for the same reason; set `onNotEvaluated: "allow"` only if you intend unlisted purchases to go ahead with no price check. Every result is passed to `onDecision`, whatever
the policy. `onDecision` receives a frozen copy of the decision; nothing it does changes the outcome. `decision.policy.applied` lists what decided the outcome, in the order it was applied.

## Finding your terms for a payment

Each `terms` entry has a `resource` URL: the URL you request. The entry is found by the URL of your request, never by the URL the seller's 402 names. By default the entry's URL must equal the requested URL as a whole, query string included. With `match: "prefix"`, the entry also covers URLs below it, but only on the same origin
(scheme, host and port) and only at a path-segment boundary: `https://seller.example/api/a` covers
`/api/a` and `/api/a/x`, never `/api/ab`. Prefix matching ignores the requested URL's query string, and a prefix you configure may not contain a query string or fragment. An exact entry beats a prefix entry, and the longest prefix wins. Two
entries that match equally well give an indeterminate result. A request with no matching entry is
not_evaluated for the contract price.

A prefix applies only to finding your terms. It never relaxes the comparison of the 402 with the requested URL.

## Sellers behind a proxy, gateway or relay

The guard compares the URL the 402 names with the URL your code requested (the comparison rules are under
[What it checks](#what-it-checks)), and it finds your terms by the requested URL. Two things follow when something
sits between you and the seller.

- **The 402 must name the address you asked.** A gateway, proxy or relay that answers on one address and hands on a
  402 that names another (for example the address of the service behind it) makes the guard stop the payment:
  `resource_match` is `contradicted`, reason `resource_url_differs`. The guard cannot tell this from a seller that
  names another URL to be judged against other terms, so no policy setting, `require` entry or terms entry lets it
  through, and this release has no override. The remedy is the operator's: the 402 has to name the public URL that
  buyers request.
- **Your terms go under the address you ask.** Write each terms entry for the URL you hand to the paying fetch, which
  you know from a source you trust independently of the 402: your agreement, the seller's documentation, your own
  configuration. Where that address changes, as with a local relay or a test harness that listens on a new port on
  every run, build the entry from the address you were given for that run. An entry written for the address behind
  the relay is not found: `decision.inputs.terms_lookup` is `no entry` and the price is `not_evaluated`.

Do not copy a URL out of a 402 into your terms or your request to make a payment go through. The 402 is the seller's
statement; the guard checks it against what you already know.

## Upgrading from 0.2.x

0.3.0 is a breaking change. In 0.2.x the terms entry was found by the URL the seller's 402 named. A seller that named a URL other than the one requested could therefore have the payment checked against no terms at all, or against the terms of another of your entries. 0.3.0 finds the entry by the URL you requested and stops any payment whose 402 names a different one.

**1. Change how the guard is registered.**

```diff
-client.onBeforePaymentCreation(taniloGuard(options));
-const fetchWithPay = wrapFetchWithPayment(fetch, client);
+const guard = taniloGuard(options);
+guard.install(client);
+const fetchWithPay = guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client));
```

Your options, client, scheme registration and SDK settings stay as they are. Until you make this change every payment is stopped, with a message that names the two calls.

**2. Check your sellers' 402 responses against the URLs you request.** The 402 must name the URL you requested. Three cases to look for in an existing integration, each of which 0.2.x allowed and 0.3.0 stops:

- the seller adds a query string to the URL it names (you request `/weather`, the 402 names `/weather?units=metric`);
- the seller drops the query string (you request `/weather?city=Paris`, the 402 names `/weather`);
- the seller names another path (you request `/weather`, the 402 names `/forecast`).

In each case the fix is on the seller's side, or in the URL you request: the guard has no setting that accepts a different URL. A trailing slash and a different percent-encoding count as differences too. Host letter case, a default port and a fragment do not.

**3. Check your terms entries.** An exact entry matches the whole requested URL, query string included. If the same terms apply across queries or paths, use `match: "prefix"`.

**4. Review the changed defaults and states.**

| | 0.2.x | 0.3.0 |
| --- | --- | --- |
| `onNotEvaluated` default | `"allow"` | `"block"`: a requested URL with no terms entry is stopped |
| No cap supplied; entry names no `payTo`, `asset` or `network` | `not_evaluated`, under `onNotEvaluated` | `not_configured`: never stops the payment, no policy applies |
| Making a field mandatory | `onNotEvaluated: "block"` | list it in `require` |
| x402 version 1 offer | indeterminate, under `onIndeterminate` | always stopped |
| `onDecision` argument | the live decision object | a frozen copy |
| `decision.checks` | normally five checks | six, `resource_match` last; three when the offer cannot be read or the guard cannot evaluate it (see [What it checks](#what-it-checks)) |
| New decision fields | | `inputs.request`, `permit` |
| Return value of `taniloGuard()` | the hook function | the hook function with `install`, `wrapFetch` and `afterPaymentCreation` |

If you relied on `onNotEvaluated: "block"` to stop a payment whose entry declared no `payTo`, `asset` or `network`, it no longer does that: add `require: ["payTo", "asset", "network"]`.

In 0.2.x a callback that edited the decision it received could change the outcome. It cannot in 0.3.0.

Code that counts or iterates `decision.checks` should filter on `check_type` or `guard_check`, and should expect the `not_configured` status.

For the 0.1.x to 0.2.0 changes, see [CHANGELOG.md](CHANGELOG.md).

## Supported runtime and limits

- **Node.js.** Tested on Node.js 18, 20, 22 and 24. Node 22 or 24 is recommended. Node 18 and 20 are end-of-life. The guard itself runs on Node 18, but the tested `@x402/evm` payment scheme requires `--experimental-global-webcrypto` there, with or without the guard. The guard uses `node:async_hooks` (`AsyncLocalStorage`) to keep each request separate, `node:crypto`, and the global `fetch`, `Request` and `Response`. It does not run in browsers or in runtimes without these.
- **Fetch-based clients only.** The requested URL is taken from the fetch call. A client that does not send its requests through the fetch returned by `guard.wrapFetch`, for example one built on another HTTP library, has every payment stopped.
- **Request context.** If the request context is lost between your call and the hook (for example by code that runs the x402 client outside the call that started it), the payment is stopped.
- **x402 v2 only.** A version 1 offer is stopped.
- **One guard per client.** `guard.install` registers once per client. A client used through an unguarded wrapper has its payments stopped.

## Modes

- **`mode: "local"`** (default): the rules run inside your process. The guard makes no network requests and sends nothing to Tanilo. Results are unsigned.
- **`mode: "signed"`**: for a payment whose 402 names the requested URL, the guard sends the payment's terms and the inputs you supplied (the offer, your terms,
  your cap and what `alreadySpent()` returned) to the Tanilo API, `POST https://api.tanilo.io/v1/verify-facts`,
  and can receive a signed receipt when signing succeeds. No key is needed during the beta; requests
  are rate-limited. The guard also runs the rules locally, sends only input they can read, and reads each
  result from the signed payload. If the API does not answer in `timeoutMs` (default 3000), answers anything
  but 200, or gives no readable signed receipt, the result is unavailable; no result is assumed. If you pass `jwks`, use a copy of Tanilo's key set you have obtained over HTTPS from tanilo.io and trust; the receipt's signature is checked against it before its result is used. Without it, signed
  mode uses the API's result after cross-checking it against the local rule (a different result is treated as
  unavailable), and the receipt can be verified offline later.

Receipts disclose commercial information. Contract-price receipts include the offer, input digests and evaluation steps. When the rule selects a term and price for comparison, the receipt includes the selected term’s metadata and price. It does not embed every supplied term in full. Spend-cap receipts include the supplied offer and cap. Retain the complete original inputs separately to replay the checks. Anyone you share a receipt with can read its contents. What the Tanilo API keeps is described in Tanilo's [privacy notice](https://tanilo.io/privacy).

The API requires `subject.claim_hash`. The guard sets it to `sha256-` followed by the SHA-256 hex digest of the
RFC 8785 canonical JSON of the one check's `input` object when it sends one check (the same value tanilo-mcp
computes), and of the whole `checks` array when it sends two.

A payment that is already stopped by the requested-URL check is not sent to the API: its price and cap results are computed locally and reported unsigned, and `decision.receipt` is null.

The hook can only allow or stop a payment, so receipts come out through `onDecision(decision)`:
`decision.receipt` holds `jws`, `canonical_sha256` and `kid`.

## Checking a receipt offline

In signed mode, receipts come out through `onDecision`. For a one-receipt demo, use this callback (import fs at the top of your module). It overwrites receipt.json each time; in real use, store each receipt separately.

```js
import fs from "node:fs";

// in taniloGuard({ ..., onDecision })
onDecision: (decision) => {
  if (decision.receipt) fs.writeFileSync("receipt.json", JSON.stringify(decision.receipt, null, 2));
},
```

Get Tanilo's key set over HTTPS from tanilo.io and keep that copy for offline checks. If a later receipt was signed with a newer key, fetch the key set again.

```bash
curl -sS -o jwks.json https://tanilo.io/.well-known/jwks.json
```

Then check the receipt with [tanilo-receipt-verify](https://pypi.org/project/tanilo-receipt-verify/)
(`pip install tanilo-receipt-verify`). The verify step itself makes no network call:

```python
import json
from tanilo_receipt_verify import verify

with open("receipt.json") as f:
    receipt = json.load(f)
with open("jwks.json") as f:
    keys = json.load(f)

result = verify(receipt, jwks_by_issuer={"https://tanilo.io/.well-known/jwks.json": keys})
print(result.status, result.errors)
```

Only `status == "valid"` means the receipt verified. An empty error list on its own does not. A valid signature establishes that the signed bytes verify under the authenticated Tanilo key and have not been altered. The payload records Tanilo's reported check result; signature verification alone does not independently establish execution or correctness. It does not show your terms were genuine, who the seller is, or that the payment should be made.

## Options

`mode`, `terms`, `cap`, `require`, `assets`, `onIndeterminate`, `onNotEvaluated`, `onUnavailable`, `onPayeeMismatch`,
`timeoutMs`, `baseUrl`, `jwks`, `agentId`, `fetch`, `now`, `onDecision`. Types are in `src/index.d.ts`. `terms`
is a list of entries, each with `resource` (the URL you request), optional `match` (`"exact"` or `"prefix"`), the offer fields a
payment does not carry (`seller`, `sku`, `unit`, optional `quantity`), optional `payTo`, `asset` and `network`,
and `terms` in the contract-price-match input shape. `require` is a list drawn from `"payTo"`, `"asset"`, `"network"` and `"cap"`.

The `fetch` option is the fetch used to call the Tanilo API in signed mode. It is separate from the fetch you pass to `guard.wrapFetch`.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

Apache-2.0. The copied rules are Apache-2.0; the test vectors are CC0-1.0.

### Client testing

We tested with x402-conformance 2.1.0 and recommend version 2.2.1 or later for client testing. Our use of this tool does not imply that its author endorses the Guard. Check the Guard decision and signer calls separately. In our C2 test with version 2.1.0 and SDK 2.28.0, the client rejected a malformed amount before the Guard ran, and C2 reported a failure. That failure was a fault of the check in versions 1.7.1 to 2.2.0, corrected in 2.2.1.
