# Changelog

## 0.3.0

- Exceptions thrown by local rules now stop payment in both modes. A rule that returns invalid input still follows policy.
- Reject extended-year and asynchronous clocks. Handle rejected native clock promises without an unhandled rejection.

- Internal evaluation failures (`guard_error`) and unusable offer times (`clock_error`) always block payment before signing, including under permissive policies. Previously, a clock failure was classified as `requirement_unreadable`. Actual unreadable offers keep their existing policy.
- Documented three-check decisions, redirect handling and URL comparisons behind a relay.

### Changes since 0.2.x

Breaking change. Read "Upgrading from 0.2.x" in the README before you upgrade.

**Security fix.** In 0.2.x and earlier the guard found your terms entry by the resource URL the seller wrote in
its own 402 response. A seller that named a URL other than the one you requested could have its payment checked
against no terms at all (reported `not_evaluated`, which the default `onNotEvaluated: "allow"` let through), or
against the terms of another of your entries, including that entry's price and recipient. Setting
`onNotEvaluated: "block"` closed the first path and not the second. 0.3.0 finds the terms by the URL you
requested and stops any payment whose 402 names a different URL.

Reported by [Ryan Gillespie, Optitransfer](https://github.com/atsp-protocol/x402-conformance). Thank you.

- **New registration.** `taniloGuard(options)` now returns a guard with `install(client)` and
  `wrapFetch(fetch, wrap)`. Register it with `guard.install(client)` and build the paying fetch with
  `guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client))`. The x402 hook does not carry the requested
  URL, so the guard takes it from the fetch call. The 0.2.x registration (the hook passed straight to
  `client.onBeforePaymentCreation`) stops every payment, with a message that names the two calls.
- **New check `resource_match`**, the last in `decision.checks` (the sixth when all checks are listed; a decision lists
  three when the selected offer cannot be read or the guard cannot evaluate it): the 402 must name the requested URL.
  Both URLs are compared in the serialization fetch uses, fragment removed. A different scheme, host, port, path,
  trailing slash, percent-encoding or query string, a missing URL, a request redirected before the 402, and an
  x402 version 1 offer all stop the payment under every policy. When it stops a payment it comes first in the
  reason and in `policy.applied`. It is a local guard check: never sent to the API, never in a receipt.
- **Terms are found by the requested URL.** An exact entry matches the whole requested URL, query string
  included. A prefix entry covers its path with any query string; it never relaxes `resource_match`.
- **Default changed: `onNotEvaluated` is now `"block"`** (was `"allow"`). A requested URL with no terms entry is
  stopped unless you set `onNotEvaluated: "allow"`.
- **New status `not_configured`.** No cap supplied, or a terms entry that names no `payTo`, `asset` or `network`,
  is now `not_configured` (was `not_evaluated`): reported, never blocking, no policy applies. A supplied value
  that is not usable is never read as not supplied.
- **New option `require`**, a list drawn from `"payTo"`, `"asset"`, `"network"` and `"cap"`. The guard refuses to
  start if a listed protection is not configured, or if `"payTo"` is listed together with
  `onPayeeMismatch: "allow"`. At each payment, a listed protection whose check does not reach a result (verified
  or contradicted) stops the payment under every policy. Two consequences: with `payTo`, `asset` or `network`
  listed, a requested URL with no terms entry is stopped even under `onNotEvaluated: "allow"`; and in signed mode
  with `cap` listed, an API outage stops payments even under `onUnavailable: "allow"`. Behavior change: in 0.2.0,
  `onNotEvaluated: "block"` also stopped a payment whose entry left `payTo`, `asset` or `network` undeclared. It
  no longer does; list those fields in `require`.
- **Each allowed payment attempt gets a permit** (`decision.permit`). The payment that is created, and the
  payment that is sent, must match what the guard allowed, by content digest. A payment is sent once, only to the
  requested URL, with redirects off. A changed, replayed, caller-supplied or substituted payment is not sent.
- **Redirects.** A 402 that arrives after a redirect stops the payment. A redirect answered to the paid request
  is returned to the caller unfollowed.
- **Fixed: `onDecision` could change the outcome.** In 0.2.x the callback received the live decision object, and
  a callback that edited it changed whether the payment went ahead. It now receives a deeply frozen copy, after
  the outcome is fixed.
- **Signed mode** calls the service only for a payment whose `resource_match` is verified. A payment already
  stopped for the requested URL is not sent to the API; its price and cap results are computed locally and
  reported unsigned.
- **x402 version 1 offers** are stopped under every policy (in 0.2.x they followed `onIndeterminate`).
- New decision fields `inputs.request` and `permit`. New error `TaniloGuardError` (with a `code`) from the guarded
  fetch and from the after-creation hook.
- Runtime: fetch-based x402 clients only. The guard uses `node:async_hooks`. Tested on Node.js 18, 20, 22 and 24;
  Node 22 or 24 is recommended, and Node 18 and 20 are end-of-life. The guard itself runs on Node 18, but the tested
  `@x402/evm` payment scheme requires `--experimental-global-webcrypto` there, with or without the guard. The
  `engines` declaration is unchanged (`>=18`).
- Unchanged: the published rules, their copied code and the vectors; the four policy options; `evaluateLocal`
  and `DEFAULT_BASE_URL`.
- Caveat, unchanged: the guard does not reserve funds. Two payments checked at the same time against the same
  per-period budget can both pass. See "What it does not check" in the README.
- Tested with SDK versions 2.19.0, 2.28.0 and 2.34.0.
  Signed-mode unit and compatibility tests use local test doubles.

## 0.2.0 (2026-10-24)

- A terms entry may now name the `asset` and `network` you agreed to, alongside `payTo`. New guard checks
  `asset_match` and `network_match` compare them with the payment's; a mismatch is contradicted and always stops
  the payment, before it is created. Before this change a payment whose amount matched the supplied term but
  whose asset or network differed (among the assets in your map) was allowed; so was a changed recipient when the
  entry named no `payTo`.
- Behavior change: `payee_match`, `asset_match` and `network_match` are now reported as `not_evaluated` when the
  entry does not name the field (previously `payee_match` was simply absent), and follow `onNotEvaluated`. With the
  default onNotEvaluated: "allow", an undeclared recipient, asset or network does not itself block payment creation;
  other checks may still block it. Existing users configured with onNotEvaluated: "block" must now supply all three
  binding fields for an applicable terms entry to pass these checks.
- `decision.inputs.terms_entry` carries `asset` and `network` next to `payTo`.
- Caveat: an undeclared binding is `not_evaluated` and follows `onNotEvaluated`. To require all three bindings,
  declare payTo, asset and network in every applicable terms entry, set onNotEvaluated: "block", and keep
  onPayeeMismatch: "block" (the default). Missing declarations then block payment creation rather than supplying an
  inferred expectation. onNotEvaluated: "block" also applies to other checks reported as not_evaluated, including
  missing price terms or a missing spend cap. We recommend that setting for production. The binding checks are local
  guard checks, not sent to the API and not in the signed receipt.
- Why: a price match alone does not establish who is paid, in what, or where. Found while replaying x402 issue
  #3866 (an inflated 402 amount) against the guard: in 0.1.x a payment at the agreed price but to another
  recipient (entry without `payTo`), in another mapped asset, or on another mapped network was allowed.
- Tests: 79 (12 new in `test/terms-binding.test.mjs`, 11 of which failed on 0.1.1; among them, at the agreed
  price: a changed recipient, a changed asset, and a changed network together with that network's mapped
  asset), plus the compatibility runs inside @x402/core 2.19.0 and 2.28.0. The published rules, their copied code and the vectors are unchanged.
  Signed mode was exercised with a mocked API in the local suite, including assertions that binding checks are
  excluded from API requests and receipt findings. Signed mode was not re-tested against the live API for this
  release.

## 0.1.1 (2026-10-15)

- Package metadata only: npm keywords. No behavior change: the code, the types and the copied published rules are
  the same as in 0.1.0.
- Signed mode was smoke-tested against the live Tanilo API (https://api.tanilo.io) on 2026-10-15, with 0.1.0
  installed from npm: a matching and a contradicted contract price, and a spend cap within and over the cap. Each
  signed result equaled local mode on the same inputs, and each receipt verified offline with
  tanilo-receipt-verify 0.2.1.

## 0.1.0 (2026-10-14)

- First release.
