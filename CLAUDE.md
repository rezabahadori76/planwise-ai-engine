# CLAUDE.md

**Read `AGENTS.md` first** — it is the authoritative working guide (topology, request lifecycle,
verification invariants, router rules, data facts, testing recipes, ops gotchas).

Quick facts:

- Core is `voice-engine/orchestrator.js` (Node, no framework). Verify every change with
  `node --check voice-engine/orchestrator.js` before considering it done.
- The executor is **read-only SQL** and must stay that way. Local Ollama models only —
  never `:cloud`, never "abliterated" variants.
- All agent answers pass the `finalizeReply` exit gate (grounding → partial-answer → column-alignment →
  number-grounding). Never bypass it; on reject, `logGap` + fall through.
- Client identity = 5-digit `webClients.ID` (join `Billing_History.Client_ID`) — never Name alone.
- Behavior changes ⇒ re-run the regression (`POST /audit`, background, ~10+ min) and report the pass count.
- Human docs: `README.md`, `ARCHITECTURE.md`, `IMPLEMENTATION.md`, `voice-engine/DEPLOYMENT.md`.
  Front-end widget lives in its own repo: `planwise-chat-widget` (endpoint shapes in its
  `docs/BACKEND_CONTRACT.md`).
