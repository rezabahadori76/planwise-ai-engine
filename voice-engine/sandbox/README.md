# pw-sandbox — Docker-isolated JS compute (Phase A)

A second LLM "coder" tool for the voice orchestration. The orchestrator (on .101)
fetches raw rows through the **existing validated SQL executor**, then ships those
rows + LLM-written JavaScript here. This service runs the JS in a **single-use,
locked-down Docker container on .102** and returns the computed result.

This unlocks what one `SELECT` can't: period-vs-period comparisons, trends,
ratios/cohorts, and negation/post-filtering.

## Why .102 and why pure-compute
- Code execution stays OFF the DB host (.101). A full container escape lands on the
  GPU box, which holds **no DB credentials and no tenant databases**.
- Phase A passes data IN and gets a result OUT — the container has **`--network none`**,
  so it cannot reach the database or the internet. (Callback/agent-loop is Phase B.)

## Isolation (per call, fresh container)
`--network none --read-only --cap-drop ALL --security-opt no-new-privileges`,
non-root user, `--memory 256m --cpus 0.5 --pids-limit 64`, tmpfs scratch,
ulimits, and an outer wall-clock kill. `require` is also out of scope inside the
harness, so user code can't import fs/net/child_process even before the limits.

## Files
- `Dockerfile` + `runner.js` — the sandbox image and its stdin/stdout harness.
- `server.py` — host service (python3 + docker only); token-auth; wraps `docker run`.
- `deploy-on-102.sh` — build image, install systemd unit, firewall to .101, print token.
- `security-test.sh` — proves network/fs/loop/mem attacks fail and legit compute works.

## Deploy (on .102)
```bash
bash deploy-on-102.sh          # prints the bearer token
bash security-test.sh          # verify isolation BEFORE wiring the orchestrator
```
Then set on .101 (orchestrator): `PW_SANDBOX_URL=http://71.251.218.102:6062`
and `PW_SANDBOX_TOKEN=<printed token>`.

## Contract
POST `/run`  `{ "code": "<js function body; returns the answer; `data` = input>",
              "input": { ...datasets the orchestrator pre-fetched... } }`
→ `{ "ok": true, "result": <json> }` | `{ "ok": false, "error": "<msg>" }`
