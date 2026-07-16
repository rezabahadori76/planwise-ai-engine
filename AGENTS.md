# AGENTS.md — working guide for AI coding agents

You are working on the **PlanWise AI Engine** — an on-prem natural-language analytics brain for a
pest-control CRM. It answers questions from a live SQL Server database and is built around one idea:
**never fabricate — verify, or refuse with a reason.** Most of this file is invariants; each one encodes
a bug we already fixed once. Human overview: `README.md`. Topology/runbooks: `ARCHITECTURE.md`,
`IMPLEMENTATION.md`, `voice-engine/DEPLOYMENT.md`.

## Topology (two hosts)

```
HOST-A (app+DB)                       HOST-B (compute)
 ├─ CRM web app  ── /ai/ proxy ─┐      ├─ Ollama :11434 (qwen2.5-coder:14b + bge-m3)
 ├─ orchestrator.js :6060 ◄─────┘      └─ sandbox :6062 (Docker-isolated JS runner)
 └─ executor :6061 (READ-ONLY SQL — the ONLY thing that touches the DB)
```

Front-end is the chat widget (own repo: `planwise-chat-widget`); its endpoint shapes are pinned in that
repo's `docs/BACKEND_CONTRACT.md`.

## Ground rules

1. **`node --check voice-engine/orchestrator.js` before anything ships.** Deploy = copy to
   `/opt/pw-ai/orch/orchestrator.js`, `systemctl restart pw-orchestrator`, then `GET /health`.
2. **The executor stays read-only.** One `SELECT` per query; no semicolons, no `UNION`, no DDL/DML,
   no `SELECT INTO`; the only bound parameter is `@clientId` (per-client path). Never widen this.
3. **Models: the current setup is qwen on on-prem Ollama, configured ONLY via `.env`**
   (`OLLAMA_URL`, `LLM_MODEL`, `PLANNER_MODEL`, `ANALYST_MODEL`, `EMBED_MODEL`) — never hardcode a model
   or URL. Default policy for PHI/financial deployments: on-prem only — **never** `:cloud` tags, never
   "abliterated" variants. Classification calls run at temperature 0. ALL provider traffic goes through
   exactly two choke points — `generate()` and `embed()` — and a deployment that explicitly opts into a
   hosted provider (e.g. OpenAI) swaps ONLY those two bodies (recipe: README → "Switching the LLM
   provider"); never scatter provider-specific calls anywhere else, and re-run `POST /audit` after any
   provider/model change.
4. **Every promotion is human-gated**: candidate skills (`/skills/approve`), schema facts
   (`/schema/facts/approve`), regression cases (`/regression/add`). Agents propose; humans approve.
5. **The regression set must stay green.** Golden Q→expected cases live at `SKILLS_DIR/regression.json`;
   `POST /audit` runs regression + discovery (takes ~10+ min of model time — run it in the background).
   Any behavior change to routing/verification/skills ⇒ re-run and report the pass count.
6. **Long calls are normal.** `/agent` and `/analyze` take 30–90+ s on CPU. In scripts use
   `nohup … &` then poll the output file; never block an interactive shell on them.

## Request lifecycle (orchestrator.js — grep these names)

| Stage | Functions |
|---|---|
| Intent routing | `route()` — intents: `data` (one named/current client, incl. ALL profile fields) / `aggregate` / `analyze` / `agent` / `search` (list-of-clients ONLY) / `open` (explicit verb only) / `nav` / `none` |
| Deterministic skills | `trySkill` → `skillSql`/`skillPhrase` registry + learned skills; answer checked by `verifySkillAnswer` (judges the skill **NAME**'s metric+grouping vs the question; unsure ⇒ accept; verifier failure ⇒ never block) |
| Per-client Q&A | `resolve(question, clientId)` — writes ONE SELECT scoped by `@clientId`; prompt includes the **full live `webClients` schema** (`clientCols()`, 10-min cache) + a synonym map, so ANY General/Additional-Information field is answerable |
| Company-wide fact | `resolveAggregate` (one SELECT, cross-client) |
| Computed analysis | `analyze` (QUERIES/CODE plan → sandbox JS) |
| Investigative loop | `agent()` — ACTION: SQL / JS / FINAL steps, `verifyAnswer` on FINAL, `AGENT_MAX_STEPS` cap |
| Answer exit gate | `finalizeReply` — ALL agent replies pass through: grounding guard (claim with no SQL ⇒ refuse) → `partialAnswer` rescue (bailed but data exists ⇒ report what WAS found + one clarifying question) → `verifyColumnAlignment` (queried columns must match the asked metric, e.g. age needs `DATEDIFF`, not a raw date) → `verifyNumbersInResults` (spoken numbers must trace to SQL/JS results). Reject ⇒ `logGap` + partial/refusal — **never bypass this gate** |
| Name→record | `/resolve-client` — token-AND SQL over `webClients.Name`: tokens lowercased `[a-z0-9]`, len ≥ 2, stop-words dropped (`client`, `open`, `find`…), ALL tokens must `LIKE`-match, `TOP 80 ORDER BY LEN(Name)` |
| Self-extension | `distillCandidate` (agent solutions → candidate skills), `proposeSchemaFacts` + `profileNulls` (dead columns), `suggest`/`ideas` |
| Self-evaluation | `selfTest` (differential skill-vs-agent, invariant %∈[0,100], groundedness, `paraphraseConsistency`), `runRegression`, `scheduledAudit` (`AUDIT_INTERVAL_MS`) |

## Domain grounding (the `DOMAIN` constant — injected into every SQL-generating prompt)

- Pest-control company: office **admins** (billing/collections, company-wide) and field **technicians**
  (per-location service forms). The data describes **clients** (homes/businesses receiving service).
- **Client identity = `webClients.ID`** — a unique 5-digit key (~28000–34000), FK `Billing_History.Client_ID`.
  The same business name recurs across many locations (chains). **Never identify/join/group by Name alone**;
  a name mapping to several IDs must be broken out per location or disambiguated, citing the 5-digit ID.
- "this client / current client / them / here" = the record open in the CRM (`clientId` on the request).

## Data facts that keep answers correct (don't relearn these)

- `collected = SUM(Billing_History.Amount_Received)`; `charged = SUM(Billing_History.Service_Amount)`;
  `Bill_Amount` is NULL — never use it. `webInvoices` is EMPTY — never query it (invoices live in `Billing_History`).
- `Latest_Balance` / `TOTAL_DUE` are **varchar money** (`"$1,234.56"`) ⇒ always
  `TRY_CONVERT(money, REPLACE(REPLACE(x,'$',''),',',''))` in WHERE *and* aggregates.
- Result sets are **capped (~50 rows)** ⇒ compute population stats (AVG/STDEV/COUNT/MEDIAN via
  `PERCENTILE_CONT`) **in SQL**, never by pulling rows into JS.
- Null semantics in answers: missing **text/contact** field ⇒ "not on file"; null **attribute**
  (bedrooms, sq-ft, hours…) ⇒ "not recorded" — never 0 or $0.00; only a genuine `COUNT(*) = 0` is "0".
  A rate is a **percentage** (report changes in percentage points, not dollars).

## Router rules (fixed misroutes — keep them fixed)

- `search` finds a **list of clients by description** and nothing else. "who did / who serviced / which
  technician…" is an **operational fact ⇒ `agent`**, never search.
- `open` requires an explicit open/go-to verb. A client name + a field word ("number of client X") is `data`.
- Every profile/additional-info field word routes to `data` (phone, email, address, EIN, account/restaurant
  number, hours, footage, bedrooms, technician, frequency, annual billing, bait stations, …).

## Testing recipes

```bash
curl -s localhost:6060/health
curl -s -X POST localhost:6060/resolve-client -H 'Content-Type: application/json' -d '{"q":"Burger King Rest 2494"}'
curl -s -X POST localhost:6060/resolve -H 'Content-Type: application/json' -d '{"question":"phone number of this client","clientId":30701}'
nohup curl -s -m 170 -X POST localhost:6060/agent -H 'Content-Type: application/json' -d '{"question":"who did the last service"}' > /tmp/a.json &   # then poll
curl -s -X POST localhost:6060/audit    # full self-eval, background, ~10+ min
```
Reference client for field tests: **30701** ("Burger King 056 ( rest # 2494)") — phone 281-446-2544,
Annual_Billing 660, Restaurant_Number 2494; email/EIN/hours are null (must answer "not on file").

## Ops gotchas

- Files under `SKILLS_DIR` (`/opt/pw-ai/skills`) are owned by the service user — root/sudo shell writes can
  EACCES; write via the service or fix ownership.
- HTTP handlers are not async — no top-level `await` in the request switch; use promise chains or inner async fns.
- LLM output is extracted defensively (`extractJson`/`extractJsonArr` regex) — keep "Output ONLY JSON" phrasing
  in prompts and never trust raw parses.
- Logs are JSONL events via `log({ev:…})` — grep by `ev` value. Gaps land in `SKILLS_DIR/gaps.jsonl`;
  audits in `audit_report.json` / `selftest_report.json`.
- `.env` (real) is never committed; `.env.example` is the template. No credentials belong in this repo, ever.
