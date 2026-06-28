# PlanWise AI Engine — Step‑by‑Step Implementation (new client)

A complete runbook to stand the engine up for a new pest‑control client running the PlanWise CRM.
Same code as every client; only the **hosts, domain, and database** change. **On‑prem throughout.**

## 0. Topology (reference: the RBK install)
Two hosts (you can collapse to one if it has a GPU):

| Host | Runs | Ports |
|---|---|---|
| **APP host** | nginx, the CRM (PWP), `pw-orchestrator`, `pw-executor` | 6060 (orch), 6061 (exec) |
| **GPU host** | Ollama (LLM + embeddings), the JS sandbox | 11434 (ollama), 6062 (sandbox) |

Data lives only on the client's SQL Server, read through a **read‑only** login.

## 1. Prerequisites
- APP host: Linux, Node 18+ (`/usr/local/bin/node`), nginx, the PlanWise CRM already deployed.
- GPU host: ~16 GB GPU, Docker, Ollama. Keep any TTS CPU‑only so it never competes for the GPU.
- SQL Server reachable from the APP host.
- DNS/TLS for the client's CRM domain (e.g. `https://CLIENT.example.com`).

## 2. GPU host — models + sandbox
```bash
# Ollama (on-prem; NO :cloud, NO abliterated models for PHI/financial data)
curl -fsSL https://ollama.com/install.sh | sh
ollama pull qwen2.5-coder:14b      # LLM (router/skills/agent)
ollama pull bge-m3                 # embeddings
# expose Ollama on the LAN to the APP host only (firewall to APP host IP)
sudo systemctl edit ollama   # add: Environment=OLLAMA_HOST=0.0.0.0:11434

# Sandbox (Docker-isolated JS runner)
cd planwise-ai-engine/voice-engine/sandbox
sudo bash deploy-on-102.sh         # builds + runs the sandbox on :6062 (no network, no FS)
# note the PW_SANDBOX_TOKEN it sets — you'll need it on the APP host
```

## 3. APP host — read‑only DB login
On SQL Server, create a least‑privilege login scoped to the CRM database (NEVER `sa`):
```sql
CREATE LOGIN pw_readonly WITH PASSWORD = '<strong-secret>';
CREATE USER pw_readonly FOR LOGIN pw_readonly;
ALTER ROLE db_datareader ADD MEMBER pw_readonly;   -- SELECT only
```
Put the connection string in an env file readable only by the service user:
```bash
sudo mkdir -p /etc/CLIENT
echo 'ConnectionStrings__ReadOnlyConnection=Server=DBHOST;Database=CLIENTDB;User Id=pw_readonly;Password=<secret>;TrustServerCertificate=True' \
  | sudo tee /etc/CLIENT/appsettings.env
sudo chmod 600 /etc/CLIENT/appsettings.env
```

## 4. APP host — lay down the code
```bash
sudo mkdir -p /opt/pw-ai/{orch,executor,skills} /etc/pw-ai
git clone https://github.com/optimumaddins-debug/planwise-ai-engine.git /tmp/pwai
sudo cp /tmp/pwai/voice-engine/orchestrator.js  /opt/pw-ai/orch/
sudo cp -r /tmp/pwai/voice-engine/executor/*    /opt/pw-ai/executor/
cd /opt/pw-ai/executor && sudo npm install --omit=dev   # mssql driver etc.
# seed the REUSABLE schema facts (NOT regression — that's learned per client)
sudo cp /tmp/pwai/voice-engine/seed/schema_facts.seed.json /opt/pw-ai/skills/schema_facts.json
# sandbox token for the orchestrator
echo 'PW_SANDBOX_TOKEN=<token-from-step-2>' | sudo tee /etc/pw-ai/sandbox.env
```

## 5. APP host — systemd services
`/etc/systemd/system/pw-executor.service`:
```ini
[Unit]
Description=PlanWise AI executor (read-only SQL)
After=network.target
[Service]
WorkingDirectory=/opt/pw-ai/executor
ExecStart=/usr/local/bin/node server.js
Environment=PORT=6061
Environment=DB_CONN_FILE=/etc/CLIENT/appsettings.env
Environment=TABLE_WHITELIST=webClients,Billing_History,webInvoices
Restart=always
[Install]
WantedBy=multi-user.target
```
`/etc/systemd/system/pw-orchestrator.service`:
```ini
[Unit]
Description=PlanWise AI orchestrator
After=network.target pw-executor.service
[Service]
WorkingDirectory=/opt/pw-ai/orch
ExecStart=/usr/local/bin/node orchestrator.js
Environment=PORT=6060
Environment=EXECUTOR_URL=http://127.0.0.1:6061
Environment=OLLAMA_URL=http://GPUHOST:11434
Environment=LLM_MODEL=qwen2.5-coder:14b
Environment=EMBED_MODEL=bge-m3
Environment=PW_SANDBOX_URL=http://GPUHOST:6062
Environment=ALLOW_ORIGIN=https://CLIENT.example.com
Environment=SKILLS_DIR=/opt/pw-ai/skills
Environment=AUDIT_INTERVAL_MS=86400000
EnvironmentFile=/etc/pw-ai/sandbox.env
Restart=always
[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pw-executor pw-orchestrator
curl -s http://127.0.0.1:6060/health    # expect ok:true, schemaFacts:6
```

## 6. APP host — nginx proxy (CRM → orchestrator)
In the CRM site's nginx server block, add a **transparent** proxy (extra JSON fields must pass through):
```nginx
location /ai/ {
    proxy_pass http://127.0.0.1:6060/;     # trailing slash: /ai/agent -> /agent
    proxy_set_header X-Requested-With $http_x_requested_with;
}
```
`sudo nginx -t && sudo systemctl reload nginx`

## 7. Embed the chat widget in the CRM
The widget is one self‑contained IIFE that calls `/ai/*`. Either:
- **Reference it:** copy `crm-widget/pw-voice-assistant.js` into the CRM's `wwwroot/js/` and add
  `<script src="~/js/pw-voice-assistant.js" asp-append-version="true"></script>` to the layout, **or**
- **Append it** to an existing bundle (the RBK install appends it to `globalFunctions.js`).

It bumps `window.__pwVoiceVersion` so re‑appending a newer build supersedes the old. `asp-append-version`
busts cache on content change; if you replace the file in place, **restart the CRM app** so the hash refreshes.

## 8. Adapt to THIS client's data (the important part)
The schema is the same PlanWise schema, but each client's data differs — let the engine learn it:
```bash
curl -s -X POST http://127.0.0.1:6060/schema/refresh      # null-profiles the live DB, proposes facts
curl -s http://127.0.0.1:6060/schema                      # review proposed candidates (e.g. this client's dead columns)
curl -s -X POST http://127.0.0.1:6060/schema/facts/approve -d '{"id":"<id>"}'   # approve good ones
```

## 9. Smoke test + seed the regression set
Ask a handful of questions; confirm figures against the client's books, then lock them in:
```bash
curl -s -X POST http://127.0.0.1:6060/agent -d '{"question":"How much have we collected this year?"}'
curl -s -X POST http://127.0.0.1:6060/agent -d '{"question":"What is our overall collection rate?"}'
# once verified correct for THIS client, add as regression guards (values are client-specific):
curl -s -X POST http://127.0.0.1:6060/regression/add -d '{"question":"What is our overall collection rate?","contains":"<that client%>"}'
```
Run the eval harness too: `node /opt/pw-ai/eval/eval.js` should be all‑green.

## 10. Turn on continuous self‑evaluation
`AUDIT_INTERVAL_MS` (set in step 5) runs a nightly audit automatically (regression + auto‑generated
discovery + paraphrase‑consistency). Inspect anytime:
```bash
curl -s -X POST http://127.0.0.1:6060/audit     # run now
curl -s http://127.0.0.1:6060/audit             # last report
curl -s http://127.0.0.1:6060/gaps              # holes caught (queue for the human-approve repair loop)
```

## 11. Security checklist (before go‑live)
- [ ] DB login is **read‑only**; `TABLE_WHITELIST` set; executor rejects writes/DDL.
- [ ] `ALLOW_ORIGIN` is the client's domain only.
- [ ] Ollama/sandbox firewalled to the APP host; `PW_SANDBOX_TOKEN` set; **no `:cloud`/`abliterated` models**.
- [ ] `appsettings.env` is `chmod 600`; no secrets in git; `SKILLS_DIR` is per‑client (never copied between clients).
- [ ] Sandbox is network‑isolated on a separate host (it runs model‑written JS).

## 12. Update / rollback
- **Update orchestrator:** `cp` the new `orchestrator.js` to `/opt/pw-ai/orch/`, `node --check` it, `systemctl restart pw-orchestrator`; confirm `eval.js` green.
- **Update widget:** replace the JS (or re‑append, bumping `__pwVoiceVersion`); **restart the CRM app** to refresh the cache hash. Keep a `.bak` for instant rollback.
- The per‑client learned data (`registry.json`, `schema_facts.json`, `regression.json`) survives code updates — it lives in `SKILLS_DIR`, untouched by deploys.
