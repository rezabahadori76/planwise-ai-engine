# PlanWise AI Engine

On‑prem natural‑language analytics + voice/chat assistant for the **PlanWise pest‑control CRM**.
Ask questions about clients, balances, collections, service history, and reports in plain English —
answered from the live database, fully on‑prem (PHI / financial data never leaves the network).

> Deploying to a new pest‑control client? Read **[`voice-engine/DEPLOYMENT.md`](voice-engine/DEPLOYMENT.md)**.

## What's here
```
voice-engine/        the on-prem AI backend
  orchestrator.js      router + deterministic skills + agentic loop + schema catalog + self-eval
  executor/            read-only, whitelisted SQL executor (the only thing that touches the DB)
  sandbox/             Docker-isolated JS runner for multi-step analysis
  indexer/             schema/vector index builder
  eval/eval.js         regression harness (must stay green)
  seed/                reusable PlanWise-schema facts to seed a new deployment
  .env.example         per-deployment config template
  DEPLOYMENT.md        new-client deployment guide
crm-widget/
  pw-voice-assistant.js  the chat UI embedded in the CRM (calls /ai/*)
```

## How it works (and why it's reliable)
The same code serves every client; only the **database + a few env values** change. It's built to be
**self‑extending and self‑checking** so it gets more accurate per client over time:

- **Deterministic skills** — common questions (totals, rates, rankings, counts…) run fixed, verified SQL — instant and exact.
- **Agentic loop** — novel questions are solved step‑by‑step against the live schema, then verified.
- **Skill induction** — a solved novel question is distilled into a candidate skill → **human‑approved** → reused deterministically.
- **Schema catalog** — join keys / dead columns / conversions are curated facts (seeded + learned via null‑profiling), injected into the agent.
- **Answer assurance** — every skill answer is checked for metric/grouping match; ungrounded or off‑topic answers are refused, not fabricated.
- **Continuous self‑evaluation** — a nightly audit runs a regression set + auto‑generated questions through an oracle (differential testing + invariants + groundedness + paraphrase‑consistency) and logs any holes for one‑click repair.

Every promotion (new skill, new fact, new regression case) is **human‑gated** — reliability is the point.

## Quick start
See `voice-engine/.env.example` and `voice-engine/DEPLOYMENT.md`. In short: stand up Ollama (on‑prem
models only), the executor (read‑only DB login), the sandbox (separate host), then the orchestrator;
seed `schema_facts.seed.json`; profile the client's data; smoke‑test; wire the CRM's `/ai/*` calls.
