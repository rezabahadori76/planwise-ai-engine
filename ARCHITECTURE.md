# PlanWise AI Engine — Architecture & Build Phases

A technical map of how the system was built, phase by phase. Each phase solved a specific
reliability problem; together they form a **self‑extending, self‑checking** NL analytics engine.

## Runtime topology
```
Browser (chat widget)  ──/ai/*──►  nginx (reverse proxy)  ──►  orchestrator :6060
                                                                  ├─ executor :6061  (read-only, whitelisted SQL → SQL Server)
                                                                  ├─ Ollama :11434   (on-prem LLM + embeddings)
                                                                  └─ sandbox :7000   (Docker-isolated JS, separate host)
SKILLS_DIR (per client): registry.json · candidates.json · schema_facts.json · regression.json · gaps.jsonl · selftest/audit reports
```
`/ai/*` is a transparent nginx proxy, so any JSON field the orchestrator adds reaches the browser unchanged.

---

## Phase A — Sandboxed analyst path
**Problem:** some questions need real computation (ratios, multi-step math), not a single SQL row.
**Mechanism:** `analyze()` → LLM emits `QUERIES` (read-only SQL) + `CODE` (a JS body); SQL runs in the
executor, JS runs in a **Docker-isolated sandbox** on a separate host (no network, no FS). `/analyze`.
**Why isolated:** the model writes code; it must never touch the host or the DB directly.

## Phase B — Agentic loop
**Problem:** novel questions need investigation, not a fixed template.
**Mechanism:** `agent()` — a planner takes ONE action/turn (`SQL` | `JS` | `FINAL`), reads the
OBSERVATION, loops (≤ `AGENT_MAX_STEPS`), then answers. `verifyAnswer()` rejects a premature FINAL.
Schema is retrieved per question (embeddings) so the planner sees relevant tables. `/agent`.

## Phase 3 — Deterministic skills library
**Problem:** the LLM is slow and variable for common questions.
**Mechanism:** `skillSql()` + `skillPhrase()` — fixed, verified SQL + phrasing for the frequent asks
(totals, collection_rate, ranking, concentration, underpayers, stats_summary, count_owe, rate_trend,
outliers_by_group, at_risk + date utilities). An LLM **classifier** (`trySkill`, temp 0) routes a
question to a skill or `none`. Skills are instant and exact. `/skill`.

## Phase 4 — Eval / regression harness
**Problem:** changes silently break working answers.
**Mechanism:** `eval/eval.js` — ~20 fixed cases (Q → expected) that must stay green after every change.
The non-negotiable gate before any deploy.

## Phase 5 — Skill induction (self-extending #1)
**Problem:** skills only cover what we hand-wrote.
**Mechanism:** when `agent()` solves a NOVEL question with clean SQL, `distillCandidate()` generalizes
it into a candidate skill (one consolidated SELECT + phrasing). Candidates are **human-approved**
(`/skills/candidates`, `/skills/approve`) before going live in `registry.json`. Loop:
**gap → agent solves → distill → approve → deterministic reuse.** Never auto-deploys.

## Phase 6 — Dynamic schema catalog (self-extending #2)
**Problem:** schema is live (form-builder adds columns); hardcoded hints rot.
**Mechanism:** (1) **structural** layer = executor's live `/schema`, TTL-refreshed. (2) **semantic**
layer = curated facts (join keys, dead/NULL columns, money conversions) in `schema_facts.json`,
injected into the SQL prompts. Facts are **proposed** by an LLM from live structure + null-profiling
(`/schema/refresh`), then **human-approved** (`/schema/facts/approve`). Fixed the agent's false
"cannot be determined" on cross-table joins.

## Phase 7 — Answer assurance
**Problem:** a wrong-but-confident answer is worse than none (esp. on financial data).
**Mechanism:** `verifySkillAnswer()` checks every skill answer matches the question's **metric + grouping**
(judged against the skill *name*, since phrasing can be hallucinated); on mismatch it logs a gap and
**falls through to the agent**. An **inline grounding guard** replaces any answer that ran no SQL and
isn't an honest hedge with a scope-refusal (kills off-topic + fabrication). Net: every answer is a
verified skill answer or an agent answer — never a confident wrong one.

## Phase 8 — Continuous self-evaluation (self-checking)
**Problem:** finding holes was manual.
**Mechanism:** an oracle with **no human in the loop** — (1) **differential** testing (a skill answer must
share a number with the forced-agent path), (2) **invariants** (percentages ∈ [0,100]), (3) **groundedness**
(assertion with no SQL = fabricated), (4) **paraphrase-consistency** (reword the question, flag if the
answer changes). `genTestQuestions()` auto-generates adversarial questions; `selfTest()` runs the oracle;
a **regression golden set** + an internal **nightly scheduler** (`scheduledAudit`, `AUDIT_INTERVAL_MS`)
re-check fixed answers and hunt new holes, logging to `gaps.jsonl`. Endpoints: `/selftest`, `/audit`,
`/regression`, `/gaps`.

---

## The chat widget (`crm-widget/pw-voice-assistant.js`)
Embedded in the CRM, calls `/ai/*`. Evolution: voice assistant → **chat** (bubbles, history) →
**tables + inline bar charts** (no chart library; renders from `rows[]` the orchestrator attaches to
tabular answers) → **auto-growing panel** when data appears → **scrollable thread** → **24h
localStorage memory** (restores conversation incl. tables/charts, auto-expires) → **dynamic
recommended questions** (LLM-generated via `/ideas` + `/suggest`, no static list).

## The through-line
Every layer either makes answers **faster/cheaper** (skills), **more capable** (agent, schema catalog),
or **more trustworthy** (eval, answer assurance, self-evaluation) — and every self-extension
(skill, fact, regression case) is **human-gated**, because reliability on PHI/financial data is the point.
