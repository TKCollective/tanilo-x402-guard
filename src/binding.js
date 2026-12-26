// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 TK Collective LLC
//
// What ties a guard decision to one request and one payment: the URL the buyer asked for, a content digest of
// what the guard allowed, and the checks made again when the payment is created and when it is sent.
//
// Nothing here trusts object identity or Object.freeze to show that contents are unchanged. Freezing is applied
// as an early stop (a later write fails before anything is signed), and every comparison that matters is made
// on a digest of the JSON the value serializes to, which is what goes on the wire.

import crypto from "node:crypto";

export class GuardError extends Error {
  constructor(code, message) {
    super(`@tanilo/x402-guard: ${message}`);
    this.name = "TaniloGuardError";
    this.code = code;
  }
}

/** Absolute http(s) URL in WHATWG serialization, without the fragment (as Request.url gives it). Else null. */
export function canonicalUrl(s) {
  if (typeof s !== "string" || s.length === 0) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  return u.href;
}

/** The URL a fetch(input) call asks for, without constructing a Request (which would take over a body). */
export function inputUrl(input) {
  if (typeof input === "string") return canonicalUrl(input);
  if (typeof URL !== "undefined" && input instanceof URL) return canonicalUrl(input.href);
  if (input !== null && typeof input === "object" && typeof input.url === "string") return canonicalUrl(input.url);
  return null;
}

// Canonical text of a JSON value: object members sorted, nothing else changed.
function canon(v) {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not a JSON number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (typeof v === "object") {
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  }
  throw new Error(`not a JSON value (${typeof v})`);
}

/** A copy made of the JSON the value serializes to. undefined stays undefined. Throws when there is no JSON form. */
export function jsonClone(v) {
  if (v === undefined) return undefined;
  const text = JSON.stringify(v);
  if (typeof text !== "string") throw new Error("the value has no JSON form");
  return JSON.parse(text);
}

/** "sha256-<hex>" over the canonical JSON the value serializes to. Two values with the same digest go on the wire as the same JSON data. */
export function wireDigest(v) {
  const copy = jsonClone(v);
  if (copy === undefined) throw new Error("the value has no JSON form");
  return `sha256-${crypto.createHash("sha256").update(canon(copy), "utf8").digest("hex")}`;
}

/** The JSON a PAYMENT-SIGNATURE or X-PAYMENT header carries (base64 of UTF-8 JSON). Throws when unreadable. */
export function decodePaymentHeader(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("not base64");
  const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
  return parsed;
}

/**
 * Freezes plain objects and arrays, in depth. Best effort and never relied on: an object that cannot be frozen is
 * left as it is, and the digest comparisons decide. Returns its argument.
 */
export function deepFreeze(v, seen = new WeakSet()) {
  if (v === null || typeof v !== "object" || seen.has(v) || ArrayBuffer.isView(v)) return v;
  seen.add(v);
  try {
    for (const k of Reflect.ownKeys(v)) {
      const d = Reflect.getOwnPropertyDescriptor(v, k);
      if (d && "value" in d) deepFreeze(d.value, seen);
    }
    Object.freeze(v);
  } catch { /* not freezable: the digests still decide */ }
  return v;
}
