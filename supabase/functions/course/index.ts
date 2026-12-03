// Supabase Edge Function: course
// ------------------------------------------------------------------
// Course lookup: "find me Bonville's scorecard". Claude searches the web
// (club websites, Golf Australia, scorecards) and returns par and stroke
// index for every hole, plus rating and slope for each set of tees, with
// the sources it used. The app shows the result for a person to check
// before saving. Results are cached for 180 days, so a course is only
// paid for once.
//
// POST { name, tee? }  (signed in, on the approved list)
//   -> { name, tees: [{ tee, gender, holes, par[], si[], rating, slope }], sources: [url], cached }
//   -> 404 { code: "not_found" } when nothing reliable turns up

import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { compOf, markComp, tripOf } from "../_shared/claude.ts";
import { adminClient, CORS, reply } from "../_shared/server.ts";

// Lookups focus on par and stroke index; ratings are checked by hand with "Find ratings".
const MODEL = Deno.env.get("CLAUDE_COURSE_MODEL") || "claude-opus-5-5";
const PRICES: Record<string, { in: number; out: number }> = {
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};
const PRICE = PRICES[MODEL] || PRICES["claude-opus-5-5"]; // unknown model: count it at Opus prices to be safe
const SEARCH_USD = 0.01; // per web search
const CAP = Number(Deno.env.get("CLAUDE_MONTHLY_CAP_USD") || "5");
const RESERVE_USD = 0.6; // worst case for one lookup, held against the cap until it finishes
const CACHE_DAYS = 180;
const MAX_CONTINUES = 3;
// Supabase's free plan stops a function after about 150 seconds. Finish well before that,
// so the app gets a clear answer and the cost is always recorded.
const TIME_BUDGET_MS = 115_000;
const MIN_FOR_ANOTHER_ROUND_MS = 35_000;

type Tee = { tee: string; gender: string | null; holes: number; par: number[]; si: number[] | null; rating: number | null; slope: number | null };

const norm = (s: string) => s.toLowerCase().replace(/golf|club|country|gc|cc|the|course|links|resort|[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

// Keep only data that looks like a real scorecard.
// deno-lint-ignore no-explicit-any
function cleanTee(t: any): Tee | null {
  const ints = (a: unknown) => Array.isArray(a) ? a.map((x) => Number(x)) : [];
  const par = ints(t?.par);
  if (!(par.length === 18 || par.length === 9) || !par.every((p) => Number.isInteger(p) && p >= 3 && p <= 6)) return null;
  let si: number[] | null = ints(t?.si);
  const n = par.length;
  const siOk = si.length === n && si.every((x) => Number.isInteger(x) && x >= 1 && x <= 18) && new Set(si).size === n;
  if (!siOk) si = null;
  const total = par.reduce((a, b) => a + b, 0);
  let rating: number | null = Number(t?.rating);
  if (!Number.isFinite(rating) || rating < total - 12 || rating > total + 12) rating = null;
  let slope: number | null = Number(t?.slope);
  if (!Number.isInteger(slope) || slope < 55 || slope > 155) slope = null;
  const g = String(t?.gender || "").toLowerCase();
  return {
    tee: String(t?.tee || "Main").slice(0, 40),
    gender: /wom|lad|fem/.test(g) ? "women" : /men|male|gent/.test(g) ? "men" : null,
    holes: n, par, si, rating, slope,
  };
}

const PROMPT = (name: string, tee: string) => `Find the official scorecard for the golf course "${name}"${tee ? ` (they play the ${tee} tees)` : ""}. It's most likely in Australia.

Always search the web first: don't answer from memory. Work quickly: at most 3 searches and 2 page fetches.
Find the scorecard: the club's own website first, then reputable golf sites. Par and stroke index for every hole matter most. Include ratings only if they're on the pages you read; don't go hunting for them.

For each set of tees you can find (men's and women's separately if they differ), give:
- par for every hole (holes 1 to 18, or 1 to 9 for a 9-hole course)
- stroke index (handicap index) for every hole, using the matching men's or women's row
- course rating (scratch rating, usually with one decimal place, e.g. 74.8) and slope rating (a whole number, e.g. 132) for those tees, if published

Copy numbers exactly as published, keeping the decimal place on ratings. If sources disagree, prefer the one that shows the decimal, then the most official. Never guess or fill in a number you didn't see: use null instead.

Finish with a JSON object in a \`\`\`json code block and nothing after it:
{"name": "official course name", "tees": [{"tee": "Blue", "gender": "men", "par": [18 integers], "si": [18 integers], "rating": 72.4, "slope": 131}], "sources": ["urls you took numbers from"]}
If you can't find a reliable scorecard, return {"name": null, "tees": [], "sources": []}.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const started = Date.now();
  const left = () => TIME_BUDGET_MS - (Date.now() - started);
  const admin = adminClient();

  // Signed in and approved?
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  const email = u?.user?.email?.toLowerCase();
  if (!email) return reply(401, { code: "unauthenticated", message: "Please sign in" });
  const { data: allowed } = await admin.from("allowed_users").select("email").eq("email", email).maybeSingle();
  if (!allowed) return reply(403, { code: "forbidden", message: "Not on the list" });

  let body: { name?: string; tee?: string; fresh?: boolean; comp?: string; trip?: string } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const name = String(body.name || "").trim().slice(0, 100);
  const tee = String(body.tee || "").trim().slice(0, 40);
  if (name.length < 3) return reply(400, { code: "bad_request", message: "Add the course name" });

  // Cached?
  const key = norm(name);
  if (!body.fresh) {
    const { data: hit } = await admin.from("course_cache").select("result,created_at").eq("key", key).maybeSingle();
    if (hit && Date.now() - Date.parse(hit.created_at) < CACHE_DAYS * 864e5) return reply(200, { ...hit.result, cached: true });
  }

  // Budget and per-person limits (shared with every other Claude feature)
  const { data: gate, error: gateErr } = await admin.rpc("claude_begin", {
    p_email: email, p_reserve: RESERVE_USD, p_cap: CAP, p_per_hour: 10, p_per_day: 30,
  });
  if (gateErr || !gate) return reply(500, { code: "unavailable", message: "Course lookup isn't available right now" });
  if (!gate.ok) {
    if (gate.reason === "cap") return reply(402, { code: "quota_exceeded", message: "The roast bot is resting until next month, and so is course lookup." });
    return reply(429, { code: "rate_limited", message: "That's a lot of lookups. Try again later." });
  }
  await markComp(admin, gate.id, compOf(body.comp), tripOf(body.trip));

  const client = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY")!, maxRetries: 1 });
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: PROMPT(name, tee) }];
  let inTok = 0, outTok = 0, searches = 0, text = "", timedOut = false, apiError = "";
  try {
    for (let i = 0; i <= MAX_CONTINUES; i++) {
      if (i > 0 && left() < MIN_FOR_ANOTHER_ROUND_MS) { timedOut = true; break; }
      const msg = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 6000,
        system: "You look up golf course scorecards accurately and quickly. Use Australian English. Never use em dashes.",
        output_config: { effort: "medium" },
        tools: [
          { type: "web_search_20260209", name: "web_search", max_uses: 3, user_location: { type: "approximate", country: "AU" } },
          { type: "web_fetch_20260209", name: "web_fetch", max_uses: 2, max_content_tokens: 8000 },
        ],
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages,
      } as Anthropic.Beta.MessageCreateParamsNonStreaming, { timeout: Math.max(5_000, left()) });
      inTok += (msg.usage.input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0);
      outTok += msg.usage.output_tokens || 0;
      // deno-lint-ignore no-explicit-any
      searches += (msg.usage as any).server_tool_use?.web_search_requests || 0;
      if (msg.stop_reason === "pause_turn") {
        // The server-side search loop paused: send its work back and it carries on.
        messages.push({ role: "assistant", content: msg.content });
        continue;
      }
      if (msg.stop_reason === "refusal") break;
      text = msg.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
      break;
    }
  } catch (e) {
    if (e instanceof Anthropic.APIConnectionTimeoutError) timedOut = true;
    else if (e instanceof Anthropic.APIError && /credit balance/i.test(e.message)) apiError = "no_credit";
    else apiError = e instanceof Anthropic.APIError ? `${e.status ?? "network"}` : "unexpected";
    console.error("course lookup", e instanceof Anthropic.APIError ? `${e.status} ${e.message}` : e);
  } finally {
    // A request we gave up on is still billed by Anthropic, so count the worst case for it.
    const cost = (inTok * PRICE.in + outTok * PRICE.out) / 1_000_000 + searches * SEARCH_USD + (timedOut && !text ? RESERVE_USD / 2 : 0);
    await admin.rpc("claude_finish", { p_id: gate.id, p_in: inTok, p_out: outTok, p_cost: cost });
  }

  console.log("course lookup", JSON.stringify({ name, searches, inTok, outTok, seconds: Math.round((Date.now() - started) / 1000), timedOut, apiError, answered: !!text }));

  // Pull out the JSON answer and keep only what checks out.
  // deno-lint-ignore no-explicit-any
  let found: any = null;
  const m = text.match(/```json\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})\s*$/);
  try { found = JSON.parse(m ? m[1] : text); } catch { /* no JSON */ }
  const tees = (Array.isArray(found?.tees) ? found.tees : []).map(cleanTee).filter(Boolean) as Tee[];
  if (!tees.length && apiError === "no_credit") return reply(402, { code: "no_credit", message: "Claude's credit has run out. The app owner can top it up in the Anthropic Console." });
  if (!tees.length && apiError) return reply(502, { code: "api_error", message: `Course lookup hit a problem talking to Claude (${apiError}). Try again in a minute, or scan the scorecard.` });
  if (!tees.length && timedOut) return reply(504, { code: "slow", message: `That took too long to find. Try again with the full club name and town, or scan the scorecard.` });
  if (!tees.length) return reply(404, { code: "not_found", message: `Couldn't find a reliable scorecard for ${name}. Try the full club name, or scan the card instead.` });

  const result = {
    name: String(found.name || name).slice(0, 100),
    tees: tees.slice(0, 12),
    sources: (Array.isArray(found.sources) ? found.sources : []).filter((s: unknown) => typeof s === "string" && /^https:\/\//.test(s)).slice(0, 5),
  };
  await admin.from("course_cache").upsert({ key, result, created_at: new Date().toISOString() });
  return reply(200, { ...result, cached: false });
});
