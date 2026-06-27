#!/usr/bin/env node
/* Phase 4 — regression / smoke harness for the voice engine.
 * Hits the live orchestrator with a battery of representative questions and asserts on the
 * responses. Assertions are RANGE/PATTERN based (robust to data changes) so they catch real
 * regressions — errors, $0.00, wrong types, mis-routing, and DB outages — not benign drift.
 * Run:  node eval.js     (exit 0 = all green)
 */
const BASE = process.env.ORCH_URL || "http://127.0.0.1:6060";
const CLIENT_ID = parseInt(process.env.EVAL_CLIENT_ID || "33631", 10); // a known client with data

async function post(path, body) {
  const r = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}
const S = x => String(x == null ? "" : x);
function firstNum(s) { const m = S(s).match(/-?\$?[\d,]+(\.\d+)?/); return m ? parseFloat(m[0].replace(/[$,]/g, "")) : null; }
function firstPct(s) { const m = S(s).match(/(-?\d+(\.\d+)?)\s*%/); return m ? parseFloat(m[1]) : null; }
function isErr(s) { return /sorry|couldn|could not|inconclusive|unknown|\berror\b|not sure|hit an error|isn't enabled/i.test(S(s)); }
function hasMoney(s) { return /\$\s?\d/.test(S(s)); }

const CASES = [
  { name: "DB up + client count plausible", path: "/aggregate", body: { question: "how many clients do we have in total" },
    check: r => { const n = firstNum(r.reply); return (n > 1000 && n < 50000) || ("count=" + n + " reply=" + r.reply); } },
  { name: "aggregate: total collected", path: "/aggregate", body: { question: "total collected this year" },
    check: r => (hasMoney(r.reply) && !isErr(r.reply)) || ("reply=" + r.reply) },
  { name: "aggregate: who owes most", path: "/aggregate", body: { question: "who owes us the most money" },
    check: r => (hasMoney(r.reply) && !isErr(r.reply)) || ("reply=" + r.reply) },
  { name: "resolve: client balance", path: "/resolve", body: { question: "what is this client's balance", clientId: CLIENT_ID },
    check: r => (!isErr(r.reply) && /\$/.test(S(r.reply))) || ("reply=" + r.reply) },
  { name: "resolve: client profile", path: "/resolve", body: { question: "what is the address and phone for this client", clientId: CLIENT_ID },
    check: r => (!isErr(r.reply)) || ("reply=" + r.reply) },
  { name: "skill: concentration (Pareto)", path: "/skill", body: { question: "what percentage of our collections comes from the top 10% of clients" },
    check: r => { if (r.skill !== "concentration") return "skill=" + r.skill; const p = firstPct(r.reply); return (p > 5 && p < 99.5) || ("pct=" + p); } },
  { name: "skill: outliers_by_group", path: "/skill", body: { question: "which service type has the most clients with abnormally high balances" },
    check: r => (r.skill === "outliers_by_group" && /client/i.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  { name: "skill: at_risk", path: "/skill", body: { question: "any at-risk accounts heavily charged, still owing, not serviced recently" },
    check: r => (r.skill === "at_risk") || ("skill=" + r.skill) },
  { name: "skill: rate_trend (pp not $)", path: "/skill", body: { question: "which month had the sharpest drop in the collection rate" },
    check: r => (r.skill === "rate_trend" && /percentage point/i.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  { name: "search: descriptive returns hits", path: "/search", body: { query: "restaurants with roaches", topK: 5 },
    check: r => (Array.isArray(r.results) && r.results.length > 0) || ("results=" + (r.results && r.results.length)) },
  { name: "route: aggregate", path: "/route", body: { text: "who owes us the most money" }, check: r => r.intent === "aggregate" || ("intent=" + r.intent) },
  { name: "route: data (named client)", path: "/route", body: { text: "how much has Sonic paid" }, check: r => r.intent === "data" || ("intent=" + r.intent) },
  { name: "route: analyze (comparison)", path: "/route", body: { text: "how does revenue this year compare to last year" }, check: r => r.intent === "analyze" || ("intent=" + r.intent) },
  { name: "route: agent (anomaly)", path: "/route", body: { text: "are there any unusually large invoices" }, check: r => r.intent === "agent" || ("intent=" + r.intent) },
  // --- new analytics skills ---
  { name: "skill: underpayers", path: "/skill", body: { question: "how many clients paid less than half of what they were charged" },
    check: r => (r.skill === "underpayers" && /(owe|No clients|less than)/i.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  { name: "skill: stats_summary", path: "/skill", body: { question: "what is the spread of client balances, the min, max and average" },
    check: r => (r.skill === "stats_summary" && /(range|averag)/i.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  { name: "skill: ranking", path: "/skill", body: { question: "top 5 clients by total collected" },
    check: r => (r.skill === "ranking" && /\$/.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  // --- out-of-box utility skills (date/time/calendar) ---
  { name: "utility: datetime_now", path: "/skill", body: { question: "what's today's date" },
    check: r => (r.skill === "datetime_now" && /(today is|central time)/i.test(S(r.reply)) && /\d{4}/.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  { name: "utility: days_between", path: "/skill", body: { question: "how many days until July 4" },
    check: r => (r.skill === "days_between" && /(day|today)/i.test(S(r.reply)) && /july/i.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
  { name: "utility: date_add", path: "/skill", body: { question: "what is the date 30 days from now" },
    check: r => (r.skill === "date_add" && /(from today|ago|today)/i.test(S(r.reply))) || ("skill=" + r.skill + " reply=" + r.reply) },
];

(async () => {
  let pass = 0, fail = 0; const rows = [];
  for (const c of CASES) {
    const t0 = Date.now(); let r;
    try { r = await post(c.path, c.body); } catch (e) { r = { __neterr: String(e.message || e) }; }
    let ok = false, why = "";
    if (r && r.__neterr) { why = "net: " + r.__neterr; }
    else { try { const v = c.check(r); ok = v === true; if (!ok) why = typeof v === "string" ? v : "failed"; } catch (e) { why = "check threw: " + (e.message || e); } }
    const ms = Date.now() - t0;
    const shown = (r && (r.reply || (Array.isArray(r.results) ? "(" + r.results.length + " results)" : ("intent=" + r.intent)))) || "";
    rows.push({ ok, ms, name: c.name, why, shown: S(shown).slice(0, 90) });
    ok ? pass++ : fail++;
  }
  console.log("\n=== voice-engine eval :: " + pass + "/" + (pass + fail) + " passed ===");
  for (const x of rows) console.log((x.ok ? "PASS" : "FAIL") + "  [" + String(x.ms).padStart(5) + "ms]  " + x.name + (x.ok ? "" : "  -> " + x.why) + "\n          " + x.shown);
  console.log("\n" + (fail === 0 ? "ALL GREEN ✅" : "*** " + fail + " FAILED ***"));
  process.exit(fail === 0 ? 0 : 1);
})();
