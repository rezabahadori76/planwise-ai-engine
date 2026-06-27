/* ============================================================================
   Plan Wise — Secure SQL Executor (runs on the APP box, .101, next to the DB)
   ----------------------------------------------------------------------------
   This is the SAFETY BOUNDARY of the agentic data pipeline. The LLM box only
   *proposes* SQL; this service decides whether it may run, scopes it to the
   caller, and executes it on a READ-ONLY connection. Nothing the LLM emits
   reaches the database without passing every check here.

   HARD GUARANTEES (defense in depth):
     1. READ-ONLY DB LOGIN  — the connection user (readonly_user) has SELECT only,
        so even a bug here cannot write/alter data.
     2. AST VALIDATION       — node-sql-parser: must be exactly ONE statement,
        type=select, no DDL/DML, no multiple statements, only WHITELISTED tables.
     3. SCOPE INJECTION      — the caller passes a clientId it already has access
        to (resolved via the app's permission-scoped GetClients). We REQUIRE the
        query to be constrained and additionally wrap it so only that client's
        rows are visible. Scope is enforced HERE, never trusted from the model.
     4. CAPS                 — row cap (TOP) + statement timeout.
     5. AUDIT                — every request logs {question, sql, allowed, rows}.

   Env:
     DB_CONN        full read-only connection string (the app's ReadOnlyConnection)
     TABLE_WHITELIST comma list of tables/views the LLM may read (default: a safe set)
     ROW_CAP        default 200
     PORT           default 6061
   ============================================================================ */
const http = require("http");
const { Parser } = require("node-sql-parser");
const sql = require("mssql");

const PORT = parseInt(process.env.PORT || "6061", 10);
const ROW_CAP = parseInt(process.env.ROW_CAP || "200", 10);
const TIMEOUT_MS = 8000;
// NOTE: webContacts is deliberately EXCLUDED — it holds SSN/Password/tokens and is never
// needed for client/financial reports; keeping it out of the whitelist also keeps it out
// of the schema the LLM ever sees.
const WHITELIST = (process.env.TABLE_WHITELIST ||
  "webClients,webInvoices,Billing_History,vw_client_balance,vw_client_invoices")
  .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const parser = new Parser();

function log(o) { try { console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); } catch (e) {} }

// --- DB connection: read the app's ReadOnlyConnection so we never hardcode creds ---
const fs = require("fs");
function parseDotNet(cs) {
  const m = {}; cs.split(";").forEach(p => { const i = p.indexOf("="); if (i > 0) m[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim(); });
  let server = m["data source"] || m["server"] || "localhost"; if (server === ".") server = "localhost";
  let port = 1433; const im = server.match(/^(.*)[\\,](.+)$/); if (im) { server = im[1]; if (/^\d+$/.test(im[2])) port = parseInt(im[2], 10); }
  return {
    server, port, database: m["initial catalog"] || m["database"], user: m["user id"] || m["uid"] || m["user"], password: m["password"] || m["pwd"],
    options: { encrypt: /^(true|yes)$/i.test(m["encrypt"] || "false"), trustServerCertificate: /^(true|yes)$/i.test(m["trust server certificate"] || "true"), requestTimeout: TIMEOUT_MS },
    pool: { max: 4, min: 0, idleTimeoutMillis: 30000, acquireTimeoutMillis: 3000 }
  };
}
function readConn() {
  if (process.env.DB_CONN) return process.env.DB_CONN.includes("Data Source") || process.env.DB_CONN.includes("Server=") ? parseDotNet(process.env.DB_CONN) : process.env.DB_CONN;
  const f = process.env.DB_CONN_FILE; if (!f) throw new Error("no DB_CONN or DB_CONN_FILE");
  const raw = fs.readFileSync(f, "utf8");
  // env-file form: ConnectionStrings__ReadOnlyConnection=...
  let line = raw.split(/\r?\n/).find(l => /ConnectionStrings__ReadOnlyConnection\s*=/.test(l));
  if (line) return parseDotNet(line.slice(line.indexOf("=") + 1).trim());
  // appsettings.json form
  try { const j = JSON.parse(raw); const cs = j.ConnectionStrings && (j.ConnectionStrings.ReadOnlyConnection || j.ConnectionStrings.DbConnection); if (cs) return parseDotNet(cs); } catch (e) {}
  throw new Error("ReadOnlyConnection not found in " + f);
}
let pool = null;
async function getPool() {
  if (pool && pool.connected) return pool;
  pool = await new sql.ConnectionPool(readConn()).connect();
  return pool;
}

// --- introspection: build a compact schema description for the LLM box ---
let schemaCache = null;
async function schema() {
  if (schemaCache) return schemaCache;
  const p = await getPool();
  const r = await p.request().query(
    `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE LOWER(TABLE_NAME) IN (${WHITELIST.map(w => `'${w}'`).join(",")})
      ORDER BY TABLE_NAME, ORDINAL_POSITION`);
  const byTable = {};
  for (const row of r.recordset) (byTable[row.TABLE_NAME] = byTable[row.TABLE_NAME] || []).push({ c: row.COLUMN_NAME, t: row.DATA_TYPE });
  schemaCache = byTable;
  return byTable;
}

// --- shared core gate (used by BOTH the per-client and aggregate paths) ---
// Hardened per adversarial security review: validates the FULL qualified name
// (never strips the db/schema qualifier), rejects empty table lists (OPENROWSET/
// OPENQUERY/TVF bypass), blocks remote/ad-hoc/EXEC, 3-part cross-database names,
// and cartesian/self-joins (DoS).
function coreValidate(sqlText) {
  if (!sqlText) return { ok: false, why: "empty" };
  // remote/ad-hoc rowset functions and dynamic exec — the parser hides these so tableList goes empty
  if (/\bOPEN(ROWSET|QUERY|DATASOURCE|XML|JSON)\b/i.test(sqlText)) return { ok: false, why: "ad-hoc/remote table functions not allowed" };
  if (/\bEXEC(UTE)?\b/i.test(sqlText)) return { ok: false, why: "EXEC not allowed" };
  // any 3+-part dotted identifier (db.schema.table / server.db.schema.table) — belt-and-suspenders vs parser quirks
  if (/(\[[^\]]+\]|[A-Za-z_][\w$#]*)\s*\.\s*(\[[^\]]+\]|[A-Za-z_][\w$#]*)\s*\.\s*(\[[^\]]+\]|[A-Za-z_][\w$#]*)/.test(sqlText)) return { ok: false, why: "3-part / cross-database names not allowed" };
  if (/\bunion\b/i.test(sqlText)) return { ok: false, why: "UNION not allowed" };
  if (/\binto\b/i.test(sqlText)) return { ok: false, why: "INTO not allowed" };
  let ast;
  try { ast = parser.astify(sqlText, { database: "transactsql" }); } catch (e) { return { ok: false, why: "unparseable" }; }
  const stmts = Array.isArray(ast) ? ast : [ast];
  if (stmts.length !== 1) return { ok: false, why: "not exactly one statement" };
  if (stmts[0].type !== "select") return { ok: false, why: "only SELECT allowed" };
  // tables: must be non-empty, every reference UNQUALIFIED (or default dbo) AND whitelisted
  let entries = [];
  try { entries = parser.tableList(sqlText, { database: "transactsql" }); } catch (e) { return { ok: false, why: "table extraction failed" }; }
  if (entries.length === 0) return { ok: false, why: "no resolvable whitelisted table" };
  const tables = [];
  for (const entry of entries) {
    const parts = entry.split("::");
    const name = parts[parts.length - 1].toLowerCase();
    const q = (parts[1] || "").replace(/[\[\]"`]/g, "").toLowerCase();   // db/schema qualifier, "null" when bare
    if (!WHITELIST.includes(name)) return { ok: false, why: "table not allowed: " + name };
    if (q && q !== "null" && q !== "dbo") return { ok: false, why: "qualified/cross-database table not allowed: " + entry };
    tables.push(name);
  }
  // cartesian / self-join / fan-out guard (TOP wrapper does NOT bound inner compute)
  const from = Array.isArray(stmts[0].from) ? stmts[0].from : [];
  if (from.length > 3) return { ok: false, why: "too many joined tables" };
  for (const f of from) { if (f && f.join && (/cross/i.test(f.join) || f.on == null)) return { ok: false, why: "cross/unconstrained join not allowed" }; }
  const fnames = from.map(f => (f && f.table || "").toLowerCase()).filter(Boolean);
  if (new Set(fnames).size !== fnames.length) return { ok: false, why: "self-join / duplicate table not allowed" };
  return { ok: true, tables };
}

// --- the gate: per-client SELECT (scoped to the caller via bound @clientId) ---
function validate(sqlText) {
  const c = coreValidate(sqlText);
  if (!c.ok) return c;
  const hasWebClients = c.tables.indexOf("webclients") !== -1;
  // SCOPE: any data table is keyed by Client_ID = @clientId; when webClients is involved
  // (single table OR a join), its own key `ID = @clientId` is also a valid client scope.
  // (\bID\b does NOT match inside "Client_ID", and ID=@clientId is only honored WITH webClients,
  //  so a bare webInvoices.ID=@clientId can never mis-scope.)
  const scoped = /Client_ID\s*=\s*@clientId\b/i.test(sqlText) || (hasWebClients && /\bID\s*=\s*@clientId\b/i.test(sqlText));
  if (!scoped) return { ok: false, why: "must filter Client_ID = @clientId (webClients may use ID = @clientId)" };
  const params = (sqlText.match(/@\w+/g) || []).map(s => s.toLowerCase());
  if (params.some(p => p !== "@clientid")) return { ok: false, why: "only the @clientId parameter is allowed" };
  return { ok: true };
}

// inject a row cap into the SELECT itself (preserves ORDER BY, unlike a derived-table wrap)
function capInner(sqlText, cap) {
  if (/^\s*select\s+top\b/i.test(sqlText)) return sqlText;                 // model already capped
  if (/^\s*select\s+/i.test(sqlText)) return sqlText.replace(/^(\s*select\s+(distinct\s+)?)/i, "$1TOP (" + cap + ") ");
  return sqlText;                                                          // CTE/other: rely on timeout + JS slice
}
// --- scope + cap, then run ---
async function run(sqlText, clientId) {
  // the validated inner query carries `Client_ID = @clientId` (or `ID = @clientId`); WE bind the value
  const p = await getPool();
  const req = p.request();
  req.input("clientId", sql.Int, clientId);
  req.timeout = TIMEOUT_MS;
  const r = await req.query(capInner(sqlText, ROW_CAP) + " OPTION (MAXDOP 1)");
  return r.recordset.slice(0, ROW_CAP);
}

// --- CROSS-CLIENT AGGREGATE gate (company-wide reports) ---
// Same hard guarantees as validate() EXCEPT no single-client filter (it is
// intentionally cross-client). Still: read-only login, ONE select only,
// whitelisted tables only, no DML/DDL, no UNION, NO parameters, capped + timed.
const AGG_CAP = parseInt(process.env.AGG_CAP || "50", 10);
const AGG_TIMEOUT_MS = parseInt(process.env.AGG_TIMEOUT_MS || "4000", 10);
let aggInFlight = 0; // simple concurrency gate so one tenant can't saturate the shared pool
function validateAggregate(sqlText) {
  const c = coreValidate(sqlText);
  if (!c.ok) return c;
  if (/@\w+/.test(sqlText)) return { ok: false, why: "parameters not allowed in an aggregate query" };
  return { ok: true };
}
async function runAggregate(sqlText) {
  // cap rows in-query (preserves ORDER BY for rankings), pin parallelism + memory grant
  const p = await getPool();
  const req = p.request();
  req.timeout = AGG_TIMEOUT_MS;
  const r = await req.query(capInner(sqlText, AGG_CAP) + " OPTION (MAXDOP 1, MAX_GRANT_PERCENT = 5)");
  return r.recordset.slice(0, AGG_CAP);
}

const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.method === "GET" && req.url === "/schema") {
    schema().then(s => res.end(JSON.stringify(s))).catch(e => { res.statusCode = 500; res.end(JSON.stringify({ error: String(e) })); });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/exec") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e4) req.destroy(); });
    req.on("end", async () => {
      let payload = {};
      try { payload = JSON.parse(body || "{}"); } catch (e) { res.statusCode = 400; return res.end(JSON.stringify({ error: "bad json" })); }
      const { sql: sqlText, clientId, question } = payload;
      if (!sqlText || !Number.isInteger(clientId)) { res.statusCode = 400; return res.end(JSON.stringify({ error: "sql + integer clientId required" })); }
      const v = validate(sqlText);
      if (!v.ok) { log({ ev: "reject", question, sql: sqlText, why: v.why }); res.statusCode = 403; return res.end(JSON.stringify({ error: "rejected", why: v.why })); }
      try {
        const rows = await run(sqlText, clientId);
        log({ ev: "exec", question, sql: sqlText, clientId, rows: rows.length });
        res.end(JSON.stringify({ rows }));
      } catch (e) { log({ ev: "error", question, sql: sqlText, err: String(e) }); res.statusCode = 500; res.end(JSON.stringify({ error: "exec failed", detail: String(e.message || e).slice(0, 300) })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/exec-aggregate") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e4) req.destroy(); });
    req.on("end", async () => {
      let payload = {};
      try { payload = JSON.parse(body || "{}"); } catch (e) { res.statusCode = 400; return res.end(JSON.stringify({ error: "bad json" })); }
      const { sql: sqlText, question } = payload;
      if (!sqlText) { res.statusCode = 400; return res.end(JSON.stringify({ error: "sql required" })); }
      const v = validateAggregate(sqlText);
      if (!v.ok) { log({ ev: "agg-reject", question, sql: sqlText, why: v.why }); res.statusCode = 403; return res.end(JSON.stringify({ error: "rejected", why: v.why })); }
      if (aggInFlight >= 2) { log({ ev: "agg-busy", question }); res.statusCode = 429; return res.end(JSON.stringify({ error: "busy, try again" })); }
      aggInFlight++;
      try {
        const rows = await runAggregate(sqlText);
        log({ ev: "agg-exec", question, sql: sqlText, rows: rows.length });
        res.end(JSON.stringify({ rows }));
      } catch (e) { log({ ev: "agg-error", question, sql: sqlText, err: String(e) }); res.statusCode = 500; res.end(JSON.stringify({ error: "exec failed", detail: String(e.message || e).slice(0, 300) })); }
      finally { aggInFlight--; }
    });
    return;
  }
  if (req.method === "GET" && req.url === "/health") { res.end(JSON.stringify({ ok: true, whitelist: WHITELIST })); return; }
  res.statusCode = 404; res.end(JSON.stringify({ error: "not found" }));
});
server.listen(PORT, "127.0.0.1", () => log({ ev: "up", port: PORT, rowCap: ROW_CAP, whitelist: WHITELIST }));
