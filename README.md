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
AGENTS.md            working guide for AI coding agents (invariants, lifecycle, testing)
CLAUDE.md            Claude Code entry point (points at AGENTS.md)
```

> The chat widget also ships as its own portable repo —
> [`planwise-chat-widget`](https://github.com/optimumaddins-debug/planwise-chat-widget) — with a host-app
> config seam (`window.PW_ASSISTANT_CONFIG`) and the full endpoint contract (`docs/BACKEND_CONTRACT.md`)
> for embedding this engine's assistant in **any** application.

## How it works (and why it's reliable)
The same code serves every client; only the **database + a few env values** change. It's built to be
**self‑extending and self‑checking** so it gets more accurate per client over time:

- **Deterministic skills** — common questions (totals, rates, rankings, counts…) run fixed, verified SQL — instant and exact.
- **Agentic loop** — novel questions are solved step‑by‑step against the live schema, then verified.
- **Skill induction** — a solved novel question is distilled into a candidate skill → **human‑approved** → reused deterministically.
- **Schema catalog** — join keys / dead columns / conversions are curated facts (seeded + learned via null‑profiling), injected into the agent.
- **Answer assurance** — every skill answer is checked for metric/grouping match; ungrounded or off‑topic answers are refused, not fabricated.
- **Continuous self‑evaluation** — a nightly audit runs a regression set + auto‑generated questions through an oracle (differential testing + invariants + groundedness + paraphrase‑consistency) and logs any holes for one‑click repair.
- **Domain grounding** — every prompt carries the business context (admins vs field technicians) and the
  **5‑digit client identifier** rules: chains like Burger King exist as many locations with different IDs, so
  the engine identifies/joins/groups by `webClients.ID`, never by name, and disambiguates multi‑location names.
- **Execution‑path verification** — beyond skill checks, the final answer gate verifies the **actual SQL that ran**:
  queried columns must match the asked metric (no `Client_Since` masquerading as "age") and every spoken number
  must trace back to a query result — otherwise the engine reports what it *did* find and asks to clarify.
- **Universal client‑profile answers** — the per‑client resolver sees the entire live client schema (~98 columns)
  plus a synonym map, so any General/Additional‑Information field is fetchable in plain English ("phone of
  Burger King 2494", "annual billing", "bait stations") with honest "not on file" for blanks.
- **Token‑AND record lookup** — `/resolve-client` finds the exact location from partial names
  ("Burger King Rest 2494" → the one store whose name contains all tokens), independent of UI search.

Every promotion (new skill, new fact, new regression case) is **human‑gated** — reliability is the point.

## Quick start
See `voice-engine/.env.example` and `voice-engine/DEPLOYMENT.md`. In short: stand up Ollama (on‑prem
models only), the executor (read‑only DB login), the sandbox (separate host), then the orchestrator;
seed `schema_facts.seed.json`; profile the client's data; smoke‑test; wire the CRM's `/ai/*` calls.
