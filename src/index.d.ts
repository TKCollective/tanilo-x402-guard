// Types for @tanilo/x402-guard. The hook has the shape of @x402/core's BeforePaymentCreationHook:
// (context: { paymentRequired, selectedRequirements }) => Promise<void | { abort: true; reason: string }>.
// The hook is stopped unless it runs inside a guarded request: see Guard.wrapFetch and Guard.install.

export type Policy = "block" | "allow";
/**
 * not_configured (new in 0.3.0): you supplied no cap, or the terms entry names no payTo, asset or network. It never
 * blocks and no policy applies to it; that field has no protection. not_evaluated: no terms entry matches the
 * requested URL; follows onNotEvaluated. A protection listed in GuardOptions.require is the exception to both:
 * unless its check is verified or contradicted, the payment is stopped under every policy.
 */
export type CheckStatus = "verified" | "contradicted" | "indeterminate" | "not_evaluated" | "not_configured" | "unavailable";

/** One entry per resource: the offer fields the payment does not carry, and the customer's terms for it. */
export interface TermsEntry {
  /** The URL you request (match "exact"), or a URL prefix (match "prefix"). Compared with the requested URL, never with the URL the seller's 402 names. */
  resource: string;
  /**
   * "exact" (default): the whole URL string must be equal.
   * "prefix": same origin (scheme, host, port) and a path-segment boundary: /api/a covers /api/a and /api/a/x,
   * never /api/ab. Exact entries beat prefix entries; the longest prefix wins; equal-length ties are indeterminate.
   */
  match?: "exact" | "prefix";
  /** If given, the guard check payee_match compares it with the payment's payTo (EVM addresses case-insensitively). */
  payTo?: string;
  /** If given, the guard check asset_match compares it with the payment's asset (EVM addresses case-insensitively). */
  asset?: string;
  /** If given, the guard check network_match compares it with the payment's network (exact string, e.g. "eip155:8453"). */
  network?: string;
  seller: string;
  sku: string;
  unit: string;
  /** Quantity bought by one payment. Default "1". The unit price is the payment's amount divided by it, exactly. */
  quantity?: string;
  /** Contract terms in the contract-price-match/v0.1 input shape. */
  terms: unknown[];
}

export interface SpendCap {
  cap_id?: string;
  amount: string;
  currency: string;
  scope: "per_purchase" | "per_period";
  period?: { from: string; to: string };
  /** Required for per_period. Returns what has already been spent in the period, as a decimal string. */
  alreadySpent?: (info: { cap_id: string | null; currency: string; offered_at: string; requirement: Requirement }) => string | Promise<string>;
}

/** network -> asset address -> { currency, decimals }. Nothing is assumed for an asset that is not listed. */
export type AssetsMap = Record<string, Record<string, { currency: string; decimals: number }>>;

export interface Requirement {
  resource: string | null;
  scheme: string | null;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
}

export interface CheckResult {
  check_type: "contract_price_match" | "spend_cap" | "payee_match" | "asset_match" | "network_match" | "resource_match";
  /** null for payee_match, asset_match, network_match and resource_match: guard checks, not published Tanilo rules. */
  rule_id: string | null;
  /** true for payee_match, asset_match, network_match and resource_match. Never sent to the API, never in a receipt. */
  guard_check?: boolean;
  status: CheckStatus;
  /** guard_error and clock_error always stop payment, even when status is indeterminate. */
  reason: string | null;
  summary: string;
  input?: unknown;
  evidence?: unknown;
  /**
   * false: computed locally, unsigned. true: read from a signed receipt. In signed mode the service is called only
   * when resource_match is verified; for any other payment these are false and decision.receipt is null.
   */
  signed?: boolean;
}

export interface Decision {
  allow: boolean;
  reason: string | null;
  mode: "local" | "signed";
  at: string | null;
  /** The offer time used and where it came from, the request the payment belongs to, and which terms entry was used. */
  inputs: { offered_at: string | null; offer_time_source: "now() option" | "system clock";
    /** null when the hook ran outside a guarded request (always stopped). response_url: the URL that answered 402. */
    request: { url: string; bound_by: "guard.wrapFetch"; response_url: string | null; redirected: boolean | null } | null;
    terms_entry?: { resource: string; match: "exact" | "prefix"; payTo: string | null; asset: string | null; network: string | null } | null; terms_lookup?: string };
  requirement: Requirement | null;
  amount: { value: string; currency: string; decimals: number; atomic: string } | null;
  checks: CheckResult[];
  /**
   * applied: what decided the outcome, in the order it was applied. Unless resource_match is verified the payment
   * aborts under every policy, and that entry comes first. checks is always in the same order: contract_price_match,
   * spend_cap, payee_match, asset_match, network_match, resource_match. Unreadable offers and evaluation failures include only
   * contract_price_match, spend_cap and resource_match.
   */
  policy: { onIndeterminate: Policy; onNotEvaluated: Policy; onUnavailable: Policy; onPayeeMismatch: Policy; applied: string[] };
  receipt: { jws: { payload: string; signatures: { protected: string; signature: string }[] }; canonical_sha256: string; kid: string; signature_checked: boolean } | null;
  /**
   * Set when allow is true: this attempt's permit. attempt counts the allowed attempts of one request, from 1.
   * requirements_sha256 is the digest of the requirements the decision was made on; the created payment and the
   * payment that is sent are compared with it.
   */
  permit: { attempt: number; requirements_sha256: string } | null;
}

export interface GuardOptions {
  mode?: "local" | "signed";
  terms?: TermsEntry[];
  cap?: SpendCap;
  /**
   * The protections every payment must have. Default []. "payTo", "asset" and "network" stand for payee_match,
   * asset_match and network_match; "cap" stands for spend_cap.
   *
   * When the guard is built: taniloGuard throws if a terms entry names no payTo, asset or network that is listed
   * here, if "cap" is listed and no cap is supplied, or if "payTo" is listed together with onPayeeMismatch: "allow"
   * (the two contradict each other).
   *
   * At each payment: the check behind every listed name must reach a result, verified or contradicted. If it does
   * not, the payment is stopped under every policy; onIndeterminate, onNotEvaluated and onUnavailable do not apply
   * to it. That covers a requested URL with no terms entry or an ambiguous one, an entry that no longer usably
   * names the field (reason required_payTo_missing, required_asset_missing, required_network_missing or
   * terms_entry_invalid; your terms array is read at each payment), a cap that cannot be read or applied (an
   * unreadable cap or amount, alreadySpent() failing), and in signed mode a cap result that did not arrive.
   * policy.applied names it: "<check> <status> (<reason>): always abort (require lists "<name>")".
   *
   * A contradicted result always stops the payment for a listed protection: spend_cap, asset_match and
   * network_match always stop, and payee_match stops because onPayeeMismatch must be "block" when "payTo" is
   * listed. A protection that is not listed and not configured is not_configured.
   */
  require?: Array<"payTo" | "asset" | "network" | "cap">;
  assets?: AssetsMap;
  /** Ordinary uncertainty only. Cannot override guard_error or clock_error. */
  onIndeterminate?: Policy;
  /** Default "block" since 0.3.0 (was "allow"). Applies when no terms entry matches the requested URL. It does not apply to not_configured. */
  onNotEvaluated?: Policy;
  onUnavailable?: Policy;
  /** payee_match contradicted (the payment's payTo differs from the terms entry's payTo). Default "block". "allow" cannot be combined with require: ["payTo"]. */
  onPayeeMismatch?: Policy;
  /** Signed mode. Default 3000. */
  timeoutMs?: number;
  /** Signed mode. Default https://api.tanilo.io */
  baseUrl?: string;
  /** Signed mode. If given, the receipt's signature is checked against this key set before its result is used. */
  jwks?: { keys: unknown[] };
  /** Signed mode: agent_id sent with the request. */
  agentId?: string;
  fetch?: typeof globalThis.fetch;
  /** Receives a frozen copy of the decision. Nothing it does changes the outcome. */
  onDecision?: (decision: Decision) => void | Promise<void>;
  /** Synchronously returns a valid Date with a four-digit UTC year. Default: the system clock. Recorded in decision.inputs. A throw or invalid return stops payment (clock_error). */
  now?: () => Date;
}

type FetchLike = (input: any, init?: any) => Promise<Response>;

/** Minimal shape of an x402 client: what guard.install needs. */
export interface HookableClient {
  onBeforePaymentCreation(hook: (context: any) => Promise<any>): unknown;
  onAfterPaymentCreation(hook: (context: any) => Promise<any>): unknown;
}

/** Thrown by the guarded fetch and by afterPaymentCreation. name is "TaniloGuardError". */
export interface GuardError extends Error {
  code: "request_not_bound" | "payment_not_permitted" | "payment_differs_from_permit" | "payment_unreadable" | "dispatch_url_differs";
}

export interface Guard {
  /** x402 onBeforePaymentCreation hook. Stops the payment unless it runs inside a guarded request. */
  (context: { paymentRequired: unknown; selectedRequirements: unknown }): Promise<void | { abort: true; reason: string }>;
  /** x402 onAfterPaymentCreation hook: throws when the created payment is not the one the guard allowed. */
  afterPaymentCreation(context: { paymentPayload: unknown; selectedRequirements?: unknown }): Promise<void>;
  /** Registers both hooks on the client, once. Returns the client. Register the guard after your other hooks. */
  install<C extends HookableClient>(client: C): C;
  /**
   * Builds the paying fetch: guard.wrapFetch(fetch, (f) => wrapFetchWithPayment(f, client)). The guard takes the
   * requested URL from each call, and refuses to send a payment it did not allow for that call.
   */
  wrapFetch(fetch: FetchLike, wrap: (guardedFetch: FetchLike) => FetchLike): FetchLike;
}

export declare function taniloGuard(options?: GuardOptions): Guard;

export declare function evaluateLocal(checkType: "contract_price_match" | "spend_cap", input: unknown): unknown;
export declare const DEFAULT_BASE_URL: string;
