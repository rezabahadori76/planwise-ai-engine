/* ============================================================================
   Plan Wise — Semantic Index Builder (RBK clients + service history)
   ----------------------------------------------------------------------------
   Batch job (runs on .101, read-only). Turns each client + each service record
   that has searchable text into a compact "card", embeds it with bge-m3 on the
   GPU, tags it with Client_ID, and writes a single index file the search
   endpoint loads. Re-run any time (nightly timer or on demand) to refresh.

   HARD EXCLUSIONS (never embedded): passwords, SSNs, tokens, signatures,
   check numbers, card-on-file, raw payment details. Only descriptive,
   searchable fields are indexed. Read-only connection; never writes the DB.

   Env: OLLAMA_URL, EMBED_MODEL(bge-m3), OLLAMA_TOKEN(optional),
        DB_CONN_FILE (the app's appsettings.env, same as the executor),
        INDEX_FILE (default /opt/pw-ai/index/cards.json)
   ============================================================================ */
const fs = require("fs");
const path = require("path");
const sql = require("mssql");

const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const EMB = process.env.EMBED_MODEL || "bge-m3";
const OLLAMA_TOKEN = process.env.OLLAMA_TOKEN || "";
const OUT = process.env.INDEX_FILE || "/opt/pw-ai/index/cards.json";

/* --- same safe connection reader the executor uses (never hardcodes creds) --- */
function parseDotNet(cs) {
  const m = {}; cs.split(";").forEach(p => { const i = p.indexOf("="); if (i > 0) m[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim(); });
  let server = m["data source"] || m["server"] || "localhost"; if (server === ".") server = "localhost";
  let port = 1433; const im = server.match(/^(.*)[\\,](.+)$/); if (im) { server = im[1]; if (/^\d+$/.test(im[2])) port = parseInt(im[2], 10); }
  return { server, port, database: m["initial catalog"] || m["database"], user: m["user id"] || m["uid"] || m["user"], password: m["password"] || m["pwd"],
    options: { encrypt: /^(true|yes)$/i.test(m["encrypt"] || "false"), trustServerCertificate: /^(true|yes)$/i.test(m["trust server certificate"] || "true"), requestTimeout: 120000 },
    pool: { max: 2, min: 0, idleTimeoutMillis: 30000 } };
}
function readConn() {
  if (process.env.DB_CONN) return parseDotNet(process.env.DB_CONN);
  const f = process.env.DB_CONN_FILE; if (!f) throw new Error("no DB_CONN_FILE");
  const raw = fs.readFileSync(f, "utf8");
  const line = raw.split(/\r?\n/).find(l => /ConnectionStrings__ReadOnlyConnection\s*=/.test(l));
  if (line) return parseDotNet(line.slice(line.indexOf("=") + 1).trim());
  const j = JSON.parse(raw); return parseDotNet(j.ConnectionStrings.ReadOnlyConnection || j.ConnectionStrings.DbConnection);
}

const BATCH = parseInt(process.env.EMBED_BATCH || "48", 10);
async function embedBatch(texts) {
  const headers = { "Content-Type": "application/json" };
  if (OLLAMA_TOKEN) headers["Authorization"] = "Bearer " + OLLAMA_TOKEN;
  const r = await fetch(OLLAMA + "/api/embed", { method: "POST", headers, body: JSON.stringify({ model: EMB, input: texts }) });
  const d = await r.json();
  return d.embeddings || []; // one round-trip embeds the whole batch
}
function clean(v) { return (v == null ? "" : String(v)).replace(/\s+/g, " ").trim(); }

const PESTS = ["American_Roaches", "German_Roaches", "Oriental_Roaches", "Silverfish", "Carpenter_Ants", "Fire_Ants", "Ants_other", "Fleas", "Mice", "Rats", "Crickets", "Earwigs", "Spiders", "Other"];

async function main() {
  const pool = await new sql.ConnectionPool(readConn()).connect();
  const cards = [];

  // ---- CLIENT cards (descriptive attributes only) ----
  const c = await pool.request().query(
    `SELECT ID, Name, Client_identifier, Client_Type, Type_of_Business, Status,
            Client_Address_1, Client_City, Client_State, Client_Zip, Subdivision,
            Service_Frequency, Service_Type, Main_Contact_Name, Main_Contact_Email,
            Service_By, Sales_By, Special_Instructions
       FROM webClients`);
  const names = {};
  for (const r of c.recordset) {
    names[r.ID] = clean(r.Name);
    const txt =
      `CLIENT: ${clean(r.Name)}${r.Client_identifier ? " [" + clean(r.Client_identifier) + "]" : ""}. ` +
      `Type: ${clean(r.Client_Type)} ${clean(r.Type_of_Business)}. Status: ${clean(r.Status)}. ` +
      `Address: ${clean(r.Client_Address_1)}, ${clean(r.Client_City)} ${clean(r.Client_State)} ${clean(r.Client_Zip)}${r.Subdivision ? " (" + clean(r.Subdivision) + ")" : ""}. ` +
      `Service: ${clean(r.Service_Frequency)} ${clean(r.Service_Type)} by ${clean(r.Service_By)}. ` +
      `Contact: ${clean(r.Main_Contact_Name)} ${clean(r.Main_Contact_Email)}. ` +
      (r.Special_Instructions ? "Notes: " + clean(r.Special_Instructions) : "");
    cards.push({ id: "client-" + r.ID, clientId: r.ID, clientName: clean(r.Name), kind: "client", text: txt.replace(/\s+/g, " ").trim() });
  }

  // ---- SERVICE cards (only rows that actually have searchable text) ----
  const b = await pool.request().query(
    `SELECT ID, Client_ID, Service_Date, Bill_Service_Type, Service_Notes, Activity_report, Notes, Service_Status, ${PESTS.join(", ")}
       FROM Billing_History
      WHERE (Service_Notes IS NOT NULL AND LEN(Service_Notes) > 0)
         OR (Activity_report IS NOT NULL AND LEN(Activity_report) > 0)
         OR (Notes IS NOT NULL AND LEN(Notes) > 0)`);
  for (const r of b.recordset) {
    const pests = PESTS.filter(p => r[p]).map(p => p.replace(/_/g, " ").toLowerCase());
    const when = r.Service_Date ? new Date(r.Service_Date).toISOString().slice(0, 10) : "";
    const txt =
      `SERVICE for ${names[r.Client_ID] || ("client " + r.Client_ID)}${when ? " on " + when : ""}: ${clean(r.Bill_Service_Type)}. ` +
      (pests.length ? "Pests found: " + pests.join(", ") + ". " : "") +
      (r.Service_Notes ? "Notes: " + clean(r.Service_Notes) + ". " : "") +
      (r.Activity_report ? "Activity: " + clean(r.Activity_report) + ". " : "") +
      (r.Notes ? clean(r.Notes) + ". " : "") +
      (r.Service_Status ? "Status: " + clean(r.Service_Status) : "");
    cards.push({ id: "svc-" + r.ID, clientId: r.Client_ID, clientName: names[r.Client_ID] || "", kind: "service", text: txt.replace(/\s+/g, " ").trim() });
  }

  console.log("cards to embed: " + cards.length + " (clients " + c.recordset.length + ", services " + b.recordset.length + "), batch " + BATCH);
  let done = 0;
  for (let i = 0; i < cards.length; i += BATCH) {
    const slice = cards.slice(i, i + BATCH);
    let vecs = [];
    try { vecs = await embedBatch(slice.map(x => x.text)); } catch (e) { vecs = []; }
    slice.forEach((x, j) => { x.vector = vecs[j] || []; });
    done += slice.length;
    if (done % (BATCH * 10) === 0 || done >= cards.length) console.log("embedded " + done + "/" + cards.length);
  }
  const good = cards.filter(x => x.vector && x.vector.length);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ dim: good[0] ? good[0].vector.length : 0, count: good.length, cards: good }));
  console.log("WROTE " + good.length + " cards -> " + OUT);
  await pool.close();
}
main().catch(e => { console.error("INDEXER ERROR " + e.message); process.exit(1); });
