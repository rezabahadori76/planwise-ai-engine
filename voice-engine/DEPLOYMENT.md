# PlanWise Voice AI — Deployment Guide (new pest‑control client)

An on‑prem natural‑language analytics + voice assistant for the PlanWise CRM. A new
company runs the **same code**; only the **database and a few env values** change.
Everything stays on‑prem (PHI / financial data never leaves the client's network).

## Architecture (3 services)
```
CRM (PWP, /ai/* calls)  →  orchestrator :6060  →  executor :6061 (read‑only SQL)  →  SQL Server
                                     │            └─ validates + scopes every query (TABLE_WHITELIST)
                                     ├─ Ollama :11434 (on‑prem LLM + embeddings)
                                     └─ sandbox :7000 (isolated JS, separate host)
```
- **orchestrator.js** — router, deterministic skills, agentic loop, schema catalog, self‑evaluation.
- **executor/server.js** — the ONLY thing that touches SQL; read‑only, whitelisted tables, no writes.
- **sandbox/** — Docker‑isolated JS runner for multi‑step analysis (deploy on a separate host).
- The voice/chat UI ships inside the CRM (`wwwroot/js/…`); it just calls `/ai/*`.

## Prerequisites (per client)
1. **SQL Server read‑only login** scoped to the CRM database (e.g. `pw_readonly`). Never use `sa`.
2. **Ollama** with the models in `.env.example` pulled. On‑prem only — **no `:cloud` models, no `abliterated` models** (unfit for PHI/financial data).
3. Node 18+ on the orchestrator/executor host; Docker on the sandbox host.
4. ~16 GB GPU for the LLM; keep any TTS CPU‑only so it never competes for the GPU.

## Steps
1. `cp .env.example .env` and fill in the **per‑client** values: `ALLOW_ORIGIN` (the client's CRM
   domain), `DB_CONN_FILE` (path to that CRM's `appsettings.json`, read‑only login), service URLs/tokens.
2. Create the per‑client `SKILLS_DIR` (e.g. `/opt/pw-ai/skills`) and **seed the reusable schema facts**:
   ```
   cp seed/schema_facts.seed.json  $SKILLS_DIR/schema_facts.json
   # leave regression.json / registry.json / candidates.json absent — they are learned per client
   ```
3. Start executor → sandbox → orchestrator (systemd units; orchestrator must reach all three).
4. **Profile this client's data:** `POST /schema/refresh` — null‑profiles the live DB and proposes
   client‑specific facts (e.g. which columns are empty here). Review `GET /schema`, approve good ones
   via `POST /schema/facts/approve`. (Dead‑column facts are data‑specific, so they're NOT in the seed.)
5. **Smoke test:** ask a few questions (`POST /agent {"question":"..."}`); confirm totals/rates look right
   against the client's books. Add the verified ones to the regression set via `POST /regression/add`.
6. Wire the CRM: the chat widget calls `/ai/agent`, `/ai/analyze`, `/ai/aggregate`, `/ai/skill`,
   `/ai/route`, `/ai/search`, `/ai/resolve`. Ensure the CRM proxies these to the orchestrator.

## What's reusable vs per‑client
| Reusable (same for every PlanWise client) | Per‑client (do NOT copy between clients) |
|---|---|
| All code (orchestrator/executor/sandbox) | `DB_CONN_FILE` / connection string, `ALLOW_ORIGIN` |
| Hardcoded skills (totals, ranking, rate…) | `SKILLS_DIR` contents: `registry.json` (learned skills), |
| `seed/schema_facts.seed.json` (join keys, money, Client_Type, name lookup) | `regression.json` (this client's verified numbers), `gaps.jsonl`, dead‑column facts |
| The self‑learning loop (it adapts to each DB) | The data itself |

The system is **self‑extending**: skills, schema facts, and regression cases grow per client as it's
used and audited — so a new deployment starts thin and learns its client's data over time.

## Branding
The chat UI is white‑label (header "Assistant", a generic welcome — no company name). To rebrand,
change the header/welcome strings in the voice module and the FAB icon; colors follow the CRM theme
(`--pw-accent`, etc.) automatically.

## Security checklist (run before go‑live)
- [ ] DB login is **read‑only**; `TABLE_WHITELIST` limits exposure; executor rejects writes/DDL.
- [ ] `ALLOW_ORIGIN` is the client's domain only (no wildcard).
- [ ] LLM is on‑prem; **no `:cloud`, no `abliterated`** models; TTS stays on‑prem (answers contain client names + balances).
- [ ] Sandbox is network‑isolated on a separate host; `PW_SANDBOX_TOKEN` set.
- [ ] Prompt‑injection surface: the agent reads live DB rows into prompts — keep the executor read‑only so a malicious field value can't cause writes.
- [ ] No secrets in git: `.env`, `appsettings.json`, and `SKILLS_DIR` are deployment‑local, never committed.

## Self‑evaluation (continuous)
The orchestrator runs a nightly audit (`AUDIT_INTERVAL_MS`): regression check + auto‑generated
discovery + paraphrase‑consistency, logging any holes to `gaps.jsonl`. Inspect via `GET /audit`,
`GET /selftest`, `GET /gaps`. Promote fixes with the `*/approve` endpoints.
