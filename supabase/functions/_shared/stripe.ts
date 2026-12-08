// Stripe helpers for the Clubhouse (no imports, so the tests can load this file directly).
// The Stripe secret key and webhook secret live only in Supabase's Edge Function secrets.

export const BILL_FROM = Date.parse("2026-12-05T00:00:00+11:00"); // same as the app

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

// The trip pass price, worked out the same way as the app: per golfer, capped per trip.
export function planOf(key: string, bill: Obj | null | undefined, comp: Obj | null | undefined): string {
  const d = bill || {};
  if (d.plan === "paid" || d.plan === "free") return d.plan;
  if (key === "main") return "free";
  return (Number(comp?.createdTs) || 0) >= BILL_FROM ? "paid" : "free";
}

const num = (v: unknown) => (v === "" || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));

export function passAmount(bill: Obj | null | undefined, golfers: number): number {
  const d = bill || {};
  const pp = num(d.pp) ?? 5, cap = num(d.cap) ?? 60;
  return Math.round(Math.min(cap > 0 ? cap : Infinity, pp * golfers) * 100) / 100;
}

// Turn nested params into Stripe's form encoding: a[b][c]=v.
export function formEncode(obj: Obj, base = ""): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = base ? `${base}[${k}]` : k;
    if (typeof v === "object") out.push(formEncode(v, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.filter(Boolean).join("&");
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
}

// Check the Stripe-Signature header ("t=...,v1=...") against the raw body. Five minutes' leeway.
export async function verifyStripe(header: string, body: string, secret: string, now = Date.now()): Promise<boolean> {
  if (!header || !secret) return false;
  let t = "";
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => (s || "").trim());
    if (k === "t") t = v;
    else if (k === "v1" && v) v1.push(v);
  }
  if (!/^\d+$/.test(t) || !v1.length) return false;
  if (Math.abs(now / 1000 - Number(t)) > 300) return false;
  const want = await sign(secret, `${t}.${body}`);
  return v1.some((s) => same(s, want));
}
