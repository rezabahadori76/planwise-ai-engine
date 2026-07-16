/* ============================================================================
   Plan Wise — Agentic Read-Engine ORCHESTRATOR (runs on the GPU box, .102)
   ----------------------------------------------------------------------------
   The multi-agent brain. It NEVER touches the database — it only proposes SQL
   and hands it to the secure executor (.101), which validates + runs it
   read-only and scoped to the caller's client. Loop:

     question + clientId
        -> RAG: embed question (bge-m3) + retrieve the relevant tables/columns
        -> WRITER agent (Qwen2.5-Coder): write ONE read-only SELECT
        -> EXECUTOR (.101): validate + scope + run read-only
        -> if rejected/error: SELF-REPAIR (feed the reason back, rewrite) x N
        -> ANSWER agent: turn rows into a short spoken sentence
     -> { reply, sql, rowCount }

   Env: OLLAMA_URL, LLM_MODEL(qwen2.5-coder:14b), EMBED_MODEL(bge-m3),
        EXECUTOR_URL(http://10.x.x.x:6061), ALLOW_ORIGIN, PORT(6060)
   ============================================================================ */
const http = require("http");

const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const LLM = process.env.LLM_MODEL || "qwen2.5-coder:14b";
const EMB = process.env.EMBED_MODEL || "bge-m3";
const EXECUTOR = process.env.EXECUTOR_URL || "http://127.0.0.1:6061";
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || "https://rbk.plan-wise.us";
const PORT = parseInt(process.env.PORT || "6060", 10);
const INDEX_FILE = process.env.INDEX_FILE || "/opt/pw-ai/index/cards.json";
const MAX_REPAIR = 3, TOPK = 6;
const SANDBOX_URL = process.env.PW_SANDBOX_URL || "";       // e.g. http://71.251.218.102:6062 (Docker-isolated JS compute on .102)
const SANDBOX_TOKEN = process.env.PW_SANDBOX_TOKEN || "";
const ANALYST_MODEL = process.env.ANALYST_MODEL || LLM;     // model that writes the SQL+JS analysis plan (override to upgrade later)
const PLANNER_MODEL = process.env.PLANNER_MODEL || LLM;     // model that drives the Phase B agentic loop
const AGENT_MAX_STEPS = parseInt(process.env.AGENT_MAX_STEPS || "6", 10);

const OLLAMA_TOKEN = process.env.OLLAMA_TOKEN || "";
const log = o => { try { console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); } catch (e) {} };
async function jpost(url, body) {
  const headers = { "Content-Type": "application/json" };
  if (OLLAMA_TOKEN && url.indexOf(OLLAMA) === 0) headers["Authorization"] = "Bearer " + OLLAMA_TOKEN; // token-gate on the GPU box
  const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) }); return r.json();
}
async function generate(prompt, opts, model) { const d = await jpost(OLLAMA + "/api/generate", { model: model || LLM, stream: false, options: Object.assign({ temperature: 0, num_predict: 256 }, opts || {}), prompt }); return (d.response || "").trim(); }
// Models sometimes emit a full `function(data){...}` / `data => {...}` instead of a bare body.
// Normalize either form to a body the sandbox harness can run.
function normalizeJs(code) {
  const c = String(code || "").trim();
  if (/^(async\s+)?function[\s(]/.test(c)) return "return (" + c + ")(data);";
  if (/^\(?[\w\s,$]*\)?\s*=>/.test(c)) return "return (" + c + ")(data);";
  return c;
}
async function callSandbox(code, input) {
  if (!SANDBOX_URL) return { ok: false, error: "sandbox not configured" };
  try {
    const r = await fetch(SANDBOX_URL + "/run", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + SANDBOX_TOKEN }, body: JSON.stringify({ code: normalizeJs(code), input }) });
    return await r.json();
  } catch (e) { return { ok: false, error: "sandbox unreachable: " + (e && e.message || e) }; }
}
function extractJson(text) {
  if (!text) return null;
  let t = String(text).replace(/```json/gi, "```").trim();
  const f = t.indexOf("```"); if (f >= 0) { const e = t.indexOf("```", f + 3); t = e > f ? t.slice(f + 3, e) : t.slice(f + 3); }
  const a = t.indexOf("{"), b = t.lastIndexOf("}"); if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
}
// Robust plan parser: QUERIES <json array> then CODE <raw js>. Avoids JSON-escaping the JS body.
function parsePlan(text) {
  if (!text) return null;
  const t = String(text);
  const m = t.match(/(^|\n)[ \t]*CODE\b[ \t]*:?[ \t]*\r?\n?/i); // whole marker line, incl trailing newline
  if (!m) return null;
  const head = t.slice(0, m.index);
  let code = t.slice(m.index + m[0].length).replace(/```[a-z]*\n?/gi, "").replace(/```/g, "").trim();
  const a = head.indexOf("["), b = head.lastIndexOf("]");
  if (a < 0 || b <= a || !code) return null;
  let queries; try { queries = JSON.parse(head.slice(a, b + 1)); } catch (e) { return null; }
  if (!Array.isArray(queries) || !queries.length) return null;
  return { queries, code };
}
async function embed(text) { const d = await jpost(OLLAMA + "/api/embeddings", { model: EMB, prompt: text }); return d.embedding || []; }
function cosine(a, b) { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / (Math.sqrt(na) * Math.sqrt(nb) || 1); }

// --- schema index (from the executor's live /schema), embedded + refreshed on a TTL so
//     form-builder columns appear without a restart. bustSchema() forces a rebuild (Phase 6). ---
const SCHEMA_TTL_MS = Number(process.env.SCHEMA_TTL_MS || 6 * 3600 * 1000);
let schemaVecs = null, _schemaAt = 0;
function bustSchema() { schemaVecs = null; _schemaAt = 0; }
async function loadSchema() {
  if (schemaVecs && (Date.now() - _schemaAt) < SCHEMA_TTL_MS) return schemaVecs;
  const s = await (await fetch(EXECUTOR + "/schema")).json();
  const out = [];
  for (const table of Object.keys(s)) {
    const cols = s[table].map(c => c.c + " " + c.t).join(", ");
    const doc = `Table ${table}(${cols})`;
    try { out.push({ table, doc, vec: await embed(doc) }); } catch (e) {}
  }
  schemaVecs = out; _schemaAt = Date.now();
  log({ ev: "schema_indexed", tables: out.length });
  return out;
}
async function retrieve(question) {
  const idx = await loadSchema();
  const q = await embed(question);
  return idx.map(x => ({ doc: x.doc, s: cosine(q, x.vec) })).sort((a, b) => b.s - a.s).slice(0, TOPK).map(x => x.doc);
}

function extractSql(text) {
  const m = text.match(/```sql\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/i);
  let sql = (m ? m[1] : text).trim();
  sql = sql.replace(/;+\s*$/, "");
  return sql;
}

let _clientCols = null, _clientColsTs = 0;
async function clientCols() { // ALL webClients columns (the client's "General Information"), cached 10 min
  if (_clientCols && (Date.now() - _clientColsTs) < 600000) return _clientCols;
  try { const s = await (await fetch(EXECUTOR + "/schema")).json(); _clientCols = (s.webClients || []).map(c => c.c); _clientColsTs = Date.now(); } catch (e) { _clientCols = _clientCols || []; }
  return _clientCols;
}
async function resolve(question, clientId) {
  const ctx = await retrieve(question);
  const cols = await clientCols();
  const profileBlock = cols.length
    ? ("- CLIENT PROFILE / GENERAL INFORMATION: every client attribute lives in webClients (filter ID=@clientId). For ANY field asked, SELECT the single best-matching column(s) below — NEVER claim a field is unavailable without selecting it. ALL webClients columns: " + cols.join(", ") + ".\n" +
       "  Term -> column: phone -> Client_Phone (also Client_Cell, Main_Contact_Phone); cell/mobile -> Client_Cell (also Main_Contact_Cell); fax -> Main_Contact_Fax; email -> Main_Contact_Email (also Billing_Email, Location_Contact_Email); contact/contact name -> Main_Contact_Name; company -> Main_Contact_Company; billing contact -> Billing_Contact; address -> Client_Address_1 (+ Client_Address_2, Client_City, Client_State, Client_Zip); city/state/zip -> Client_City / Client_State / Client_Zip; EIN / tax id -> Client_EIN; tax rate -> Tax_Rate; tax exempt -> Tax_Exempt; account number / client number -> Client_Account (also Pal_ClientNumber, Client_identifier, oldClientNumber); restaurant / store number -> Restaurant_Number; client since -> Client_Since; first service -> First_Service_Date; service type -> Service_Type; frequency / how often / how frequently -> Service_Frequency (the SCHEDULE like 'Monthly' — NOT a count of visits); technician -> Service_By; sales rep -> Sales_By; status -> Status; business type -> Type_of_Business; hours -> Hours_of_Operation; square footage -> Commercial_Square_Footage (residential: Residential_Square_Footage); bedrooms -> Number_of_Bedrooms; bathrooms -> Number_of_Bathrooms; garage -> Garage; medical -> Medical_Conditions; special instructions -> Special_Instructions; renewal -> Renewal_Amount; plan -> Plan_Level. ADDITIONAL INFO: annual billing -> Annual_Billing; initial service / setup fee -> Initial_Service; first-year billing -> First_Year_Billing; payment status -> Payment_Status; fiscal year -> Fiscal_Year; bait stations -> Bait_Stations_N; bug lights -> Bug_Lights_N; misters / purge misters -> Purge_Misters_N; additional services -> Additional_Services; credit card on file -> CC_On_File; fee history -> Fee_History_1/Fee_History_2/Fee_History_3; other plans -> Other_Plans; plan year end -> Plan_Year_End; subdivision -> Subdivision; medical conditions -> Medical_Conditions.\n" +
       "  BROAD/AMBIGUOUS requests -> SELECT SEVERAL candidate columns together so a null primary never loses a real value: a bare 'number' -> SELECT Client_Phone, Restaurant_Number, Client_Account, Pal_ClientNumber, Client_identifier, ID. 'how do I reach them' / 'contact info' / 'how to contact' -> SELECT Client_Phone, Client_Cell, Main_Contact_Phone, Main_Contact_Email, Billing_Email, Client_Address_1, Client_City, Client_State, Client_Zip. The answer reports whichever are non-null. When unsure which column, return a few likely ones rather than one.\n")
    : "";
  const base =
    "You write a SINGLE Microsoft SQL Server SELECT to answer the question, using ONLY these tables/columns:\n" +
    ctx.join("\n") + "\n" +
    "Rules: exactly one SELECT; no INSERT/UPDATE/DELETE/DDL; no semicolons; no UNION. Scope to the current client with the bound parameter @clientId (never a literal id, never another parameter): for the webClients table filter `ID = @clientId`; for EVERY other table filter `Client_ID = @clientId`. " +
    "FIELD MAP for this database (use EXACTLY these — the data has gaps):\n" +
    "- balance / owed / outstanding: webClients.Latest_Balance -> `SELECT Latest_Balance FROM webClients WHERE ID = @clientId`.\n" +
    "- collected / paid / payments: SUM(Billing_History.Amount_Received). last payment date = MAX(Payment_Date).\n" +
    "- charged / billed / invoiced amount: SUM(Billing_History.Service_Amount). (Billing_History.Bill_Amount is NULL — NEVER use it.) largest bill = MAX(Service_Amount).\n" +
    "- last / most recent service: SELECT TOP 1 ... FROM Billing_History WHERE Client_ID=@clientId ORDER BY Service_Date DESC. service date = Service_Date; status = Service_Status; technician = Service_By; how many visits = COUNT(*).\n" +
    "- pests found: Billing_History bit columns = 1 (German_Roaches, American_Roaches, Oriental_Roaches, Mice, Rats, Spiders, Fleas, Ants_other, Fire_Ants, Carpenter_Ants, Silverfish, Crickets, Earwigs, Other). 'how many times rats' = COUNT(*) WHERE Rats=1.\n" +
    "- a specific invoice: Billing_History.Invoice_Number, TOTAL_DUE (varchar), Invoice_Status, Invoice_Date.\n" +
    profileBlock +
    "If a question needs BOTH webClients and Billing_History, JOIN ON wc.ID = bh.Client_ID and filter bh.Client_ID = @clientId. If mixing an aggregate (SUM/MAX) with a plain column, GROUP BY the plain column or use TOP 1 ... ORDER BY. Return ONLY the SQL.\n" +
    "Question: " + question;

  let prompt = base, sql = "", lastErr = "", rows = null;
  for (let attempt = 1; attempt <= MAX_REPAIR; attempt++) {
    sql = extractSql(await generate(prompt, { num_predict: 220 }));
    const r = await jpost(EXECUTOR + "/exec", { sql, clientId, question });
    if (r && r.rows) { rows = r.rows; break; }
    lastErr = (r && (r.detail || r.why || r.error)) || "unknown error";
    log({ ev: "repair", attempt, sql, lastErr });
    prompt = base + "\n\nYour previous SQL was rejected: \"" + lastErr + "\". Previous SQL:\n" + sql + "\nFix it and return ONLY corrected SQL.";
  }

  if (!rows) return { reply: "I couldn't work out a safe query for that.", sql, error: lastErr };

  // ANSWER agent — speak only from the returned rows
  const sample = JSON.stringify(rows.slice(0, 25));
  const ans = await generate(
    "Answer the user's question in ONE short spoken sentence, using only this data. Format MONEY (amounts, balances, charges, payments) as $ with 2 decimals; format COUNTS as plain integers (NOT as money); dates/text (phone, email, address, names, hours, etc.) as-is. Do not invent values. If a MONEY amount is null/empty say $0.00 (no charges or payments recorded); if a requested TEXT/contact field (phone, email, name, address, EIN, etc.) is null/empty say it is NOT on file (e.g. 'no phone number is on file for this client'), NOT $0.00; a NULL ATTRIBUTE column (bedrooms, bathrooms, square footage, hours, frequency, etc.) means NOT RECORDED — say it's not on file, NOT 0; only a genuine COUNT(*) over rows returning 0 is reported as 0; when several columns are returned, report whichever are NON-null; never say 'unknown'.\n" +
    "Question: " + question + "\nData(JSON rows): " + sample + "\nAnswer:", { num_predict: 80 });
  return { reply: ans.replace(/^answer:\s*/i, "").trim() || "Here's what I found.", sql, rowCount: rows.length, rows: rows.slice(0, 40) };
}

// CROSS-CLIENT AGGREGATE: company-wide reports (totals, rankings, who-owes-most)
async function resolveAggregate(question) {
  const ctx = await retrieve(question);
  const base =
    "You write ONE read-only Microsoft SQL Server SELECT answering a COMPANY-WIDE question across ALL clients, using ONLY these tables/columns:\n" +
    ctx.join("\n") + "\n" +
    "Rules: exactly one SELECT; no INSERT/UPDATE/DELETE/DDL; no semicolons; no UNION; no SELECT INTO; NO parameters and NO single-client filter (this is intentionally cross-client). Use SUM/COUNT/AVG with GROUP BY / ORDER BY / TOP N as needed. " +
    "For client balances use webClients.Name and webClients.Latest_Balance — Latest_Balance is varchar money like '$1,234.56', so wrap it as TRY_CONVERT(money, REPLACE(REPLACE(Latest_Balance,'$',''),',','')) for sorting/summing. " +
    "For 'who owes the most' or 'top N clients by balance': query webClients ALONE (no JOIN, no date filter) and write `SELECT TOP N Name, TRY_CONVERT(money, REPLACE(REPLACE(Latest_Balance,'$',''),',','')) AS Balance FROM webClients ORDER BY Balance DESC`. " +
    "FIELD MAP (cross-client; data has gaps):\n" +
    "- totals: SUM(Billing_History.Amount_Received) collected; SUM(Billing_History.Service_Amount) charged. (Bill_Amount is NULL — NEVER use it.)\n" +
    "- counts: COUNT(*) FROM webClients for clients; 'how many clients with <pest>' = COUNT(DISTINCT Client_ID) FROM Billing_History WHERE <bit>=1; 'how many owe over X' = COUNT(*) FROM webClients WHERE TRY_CONVERT(money, REPLACE(REPLACE(Latest_Balance,'$',''),',','')) > X.\n" +
    "- averages: AVG over TRY_CONVERT(money, REPLACE(REPLACE(Latest_Balance,'$',''),',','')) for balances; AVG(Service_Amount) for charges.\n" +
    "- rankings (top/bottom N): SELECT TOP N Name, <metric> FROM webClients [JOIN Billing_History bh ON webClients.ID=bh.Client_ID] ... ORDER BY <metric> DESC|ASC. who owes most = ORDER BY converted Latest_Balance DESC, webClients alone.\n" +
    "- group by: webClients.Service_Type (JOIN Billing_History), webClients.Status, webClients.Client_State, webClients.Client_City. (Billing_History.Bill_Service_Type is NULL — never group by it.)\n" +
    "- a specific invoice by number: `SELECT TOTAL_DUE, Invoice_Status, Invoice_Date FROM Billing_History WHERE Invoice_Number = <number>` (integer, no quotes, no GROUP BY); 'total due' = TOTAL_DUE.\n" +
    "- current month: WHERE Service_Date >= DATEFROMPARTS(YEAR(GETDATE()),MONTH(GETDATE()),1); last month: >= DATEADD(month,-1,...) AND < this month start.\n" +
    "Always include TOP N for rankings. Return ONLY the SQL.\n" +
    "Question: " + question;
  let prompt = base, sql = "", lastErr = "", rows = null;
  for (let attempt = 1; attempt <= MAX_REPAIR; attempt++) {
    sql = extractSql(await generate(prompt, { num_predict: 240 }));
    const r = await jpost(EXECUTOR + "/exec-aggregate", { sql, question });
    if (r && r.rows) { rows = r.rows; break; }
    lastErr = (r && (r.detail || r.why || r.error)) || "unknown error";
    log({ ev: "agg-repair", attempt, sql, lastErr });
    prompt = base + "\n\nYour previous SQL was rejected: \"" + lastErr + "\". Previous SQL:\n" + sql + "\nFix it and return ONLY corrected SQL.";
  }
  if (!rows) return { reply: "I couldn't work out that report.", sql, error: lastErr };
  const sample = JSON.stringify(rows.slice(0, 25));
  const ans = await generate(
    "Answer this company-wide question in one or two short spoken sentences using only this data. Format MONEY (amounts, balances, revenue, charges) as $ with 2 decimals; format COUNTS/quantities as plain integers like '121 clients' (NOT as money). For a ranking, read the top few by name with their figures. Do not invent values. If a money total is null/empty say $0.00; if a count is 0 say 0; never say 'unknown'.\n" +
    "Question: " + question + "\nData(JSON rows): " + sample + "\nAnswer:", { num_predict: 140 });
  return { reply: ans.replace(/^answer:\s*/i, "").trim() || "Here's what I found.", sql, rowCount: rows.length, rows: rows.slice(0, 40) };
}

/* ---------- PHASE 3: deterministic analytic SKILLS. The model ONLY classifies the question into a
   skill + params; the SQL is a FIXED, verified template (run via the validated executor) and all
   math/phrasing is done in Node. No invented multi-step SQL -> reliable & instant. Falls back to the
   LLM analyst/agent path when no skill matches or the query fails. ---------- */
const SK_BAL = "TRY_CONVERT(money, REPLACE(REPLACE(Latest_Balance,'$',''),',',''))";
const SK_MONTHS = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function fmtMoney(n) { n = Number(n) || 0; return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

function skillSql(skill, p) {
  if (skill === "concentration") {
    const pct = Math.min(90, Math.max(1, parseInt(p.topPercent, 10) || 10));
    if (p.metric === "balance")
      return "SELECT (SELECT SUM(b) FROM (SELECT TOP " + pct + " PERCENT " + SK_BAL + " AS b FROM webClients WHERE Latest_Balance IS NOT NULL ORDER BY b DESC) a) AS top_sum, (SELECT SUM(" + SK_BAL + ") FROM webClients) AS total_sum FROM (SELECT 1 AS one) d";
    const col = p.metric === "charged" ? "Service_Amount" : "Amount_Received";
    return "SELECT (SELECT SUM(t) FROM (SELECT TOP " + pct + " PERCENT SUM(" + col + ") AS t FROM Billing_History GROUP BY Client_ID ORDER BY SUM(" + col + ") DESC) a) AS top_sum, (SELECT SUM(" + col + ") FROM Billing_History) AS total_sum FROM (SELECT 1 AS one) d";
  }
  if (skill === "outliers_by_group") {
    const sigma = Math.min(4, Math.max(1, parseFloat(p.sigma) || 2));
    const grp = ({ service_type: "Service_Type", status: "Status", state: "Client_State", city: "Client_City" })[p.group] || "Service_Type";
    if (p.metric === "collected" || p.metric === "charged") {
      const col = p.metric === "charged" ? "Service_Amount" : "Amount_Received";
      return "SELECT TOP 5 wc." + grp + " AS grp, COUNT(*) AS outliers FROM webClients wc JOIN (SELECT Client_ID, SUM(" + col + ") AS m FROM Billing_History GROUP BY Client_ID) t ON wc.ID = t.Client_ID WHERE t.m > (SELECT AVG(m) + " + sigma + "*STDEV(m) FROM (SELECT SUM(" + col + ") AS m FROM Billing_History GROUP BY Client_ID) z) GROUP BY wc." + grp + " ORDER BY outliers DESC";
    }
    return "SELECT TOP 5 " + grp + " AS grp, COUNT(*) AS outliers FROM webClients WHERE " + SK_BAL + " > (SELECT AVG(" + SK_BAL + ") + " + sigma + "*STDEV(" + SK_BAL + ") FROM webClients) GROUP BY " + grp + " ORDER BY outliers DESC";
  }
  if (skill === "at_risk") {
    const minBal = Math.max(0, parseFloat(p.minBalance) || 100);
    const stale = Math.min(3650, Math.max(1, parseInt(p.staleDays, 10) || 90));
    return "SELECT TOP 15 wc.Name AS name, " + SK_BAL + " AS balance, t.total_charged AS charged, t.last_service FROM webClients wc JOIN (SELECT Client_ID, SUM(Service_Amount) AS total_charged, MAX(Service_Date) AS last_service FROM Billing_History GROUP BY Client_ID) t ON wc.ID = t.Client_ID WHERE " + SK_BAL + " > " + minBal + " AND t.last_service < DATEADD(day, -" + stale + ", GETDATE()) AND t.total_charged > (SELECT AVG(tc) FROM (SELECT SUM(Service_Amount) AS tc FROM Billing_History GROUP BY Client_ID) z) ORDER BY balance DESC";
  }
  if (skill === "rate_trend") {
    const num = p.numerator === "charged" ? "Service_Amount" : "Amount_Received";
    const den = p.denominator === "collected" ? "Amount_Received" : "Service_Amount";
    return "SELECT YEAR(Service_Date) AS yr, MONTH(Service_Date) AS mo, SUM(" + num + ") AS num, SUM(" + den + ") AS den FROM Billing_History WHERE Service_Date IS NOT NULL GROUP BY YEAR(Service_Date), MONTH(Service_Date) ORDER BY yr, mo";
  }
  if (skill === "underpayers") {
    const maxPct = Math.min(100, Math.max(1, parseFloat(p.maxPct) || 50));
    return "SELECT COUNT(*) AS cnt, SUM(bal) AS total_owed FROM (SELECT " + SK_BAL + " AS bal FROM webClients wc JOIN (SELECT Client_ID, SUM(Service_Amount) AS charged, SUM(Amount_Received) AS paid FROM Billing_History GROUP BY Client_ID) t ON wc.ID = t.Client_ID WHERE t.charged > 0 AND t.paid < (" + (maxPct / 100) + ") * t.charged) z";
  }
  if (skill === "stats_summary") {
    if (p.metric === "collected" || p.metric === "charged") {
      const col = p.metric === "charged" ? "Service_Amount" : "Amount_Received";
      return "SELECT COUNT(*) AS n, MIN(m) AS mn, MAX(m) AS mx, AVG(m) AS av, STDEV(m) AS sd FROM (SELECT SUM(" + col + ") AS m FROM Billing_History GROUP BY Client_ID) z";
    }
    return "SELECT COUNT(*) AS n, MIN(bal) AS mn, MAX(bal) AS mx, AVG(bal) AS av, STDEV(bal) AS sd FROM (SELECT " + SK_BAL + " AS bal FROM webClients WHERE Latest_Balance IS NOT NULL) z";
  }
  if (skill === "ranking") {
    const n = Math.min(20, Math.max(1, parseInt(p.n, 10) || 5));
    const dir = p.dir === "bottom" ? "ASC" : "DESC";
    if (p.metric === "balance")
      return "SELECT TOP " + n + " Name AS name, " + SK_BAL + " AS val FROM webClients WHERE Latest_Balance IS NOT NULL ORDER BY val " + dir;
    const col = p.metric === "charged" ? "Service_Amount" : "Amount_Received";
    return "SELECT TOP " + n + " wc.Name AS name, t.val AS val FROM webClients wc JOIN (SELECT Client_ID, SUM(" + col + ") AS val FROM Billing_History GROUP BY Client_ID) t ON wc.ID = t.Client_ID ORDER BY t.val " + dir;
  }
  if (skill === "total") {
    const col = p.metric === "charged" ? "Service_Amount" : "Amount_Received";
    const ytd = String(p.period) === "ytd";
    return "SELECT SUM(" + col + ") AS v FROM Billing_History" + (ytd ? " WHERE YEAR(Service_Date) = YEAR(GETDATE())" : "");
  }
  if (skill === "collection_rate") {
    return "SELECT SUM(Amount_Received) AS collected, SUM(Service_Amount) AS charged FROM Billing_History";
  }
  if (skill === "count_owe") {
    const amt = parseFloat(p.amount); if (isNaN(amt)) return null;
    const op = [">", "<", ">=", "<="].includes(p.op) ? p.op : ">";
    return "SELECT COUNT(*) AS n FROM webClients WHERE " + SK_BAL + " " + op + " " + amt;
  }
  return null;
}

function skillPhrase(skill, p, rows) {
  if (!rows) return null;
  if (skill === "concentration") {
    const r = rows[0] || {}, top = Number(r.top_sum) || 0, tot = Number(r.total_sum) || 0;
    if (tot <= 0) return "There isn't enough data to compute that share.";
    const lbl = p.metric === "balance" ? "outstanding balance" : (p.metric === "charged" ? "amount charged" : "collections");
    const pct = Math.min(90, Math.max(1, parseInt(p.topPercent, 10) || 10));
    return "The top " + pct + "% of clients account for " + (100 * top / tot).toFixed(1) + "% of total " + lbl + " (" + fmtMoney(top) + " of " + fmtMoney(tot) + ").";
  }
  if (skill === "outliers_by_group") {
    if (!rows.length) return "No groups have clients with abnormally high values by that measure.";
    const lbl = p.metric === "collected" ? "collections" : (p.metric === "charged" ? "charges" : "outstanding balance");
    const dim = ({ service_type: "service type", status: "status", state: "state", city: "city" })[p.group] || "service type";
    const t = rows[0];
    let s = "The " + dim + " \"" + (t.grp == null ? "(blank)" : t.grp) + "\" has the most clients with an abnormally high " + lbl + ": " + t.outliers + " clients.";
    if (rows[1]) s += " Next is \"" + (rows[1].grp == null ? "(blank)" : rows[1].grp) + "\" with " + rows[1].outliers + ".";
    return s;
  }
  if (skill === "at_risk") {
    if (!rows.length) return "No accounts match that at-risk profile — heavily charged, still owing, and not serviced recently.";
    const list = rows.slice(0, 5).map(r => (r.name || "a client") + " owes " + fmtMoney(r.balance) + " (last serviced " + String(r.last_service || "").slice(0, 10) + ")").join("; ");
    return rows.length + " possible at-risk account" + (rows.length === 1 ? "" : "s") + ": " + list + ".";
  }
  if (skill === "rate_trend") {
    const ms = rows.map(r => ({ mo: +r.mo, rate: Number(r.den) > 0 ? 100 * Number(r.num) / Number(r.den) : 0 })).filter(m => m.mo >= 1 && m.mo <= 12);
    if (ms.length < 2) return "There isn't enough monthly data to compute a rate trend.";
    let w = null;
    for (let i = 1; i < ms.length; i++) { const d = ms[i].rate - ms[i - 1].rate; if (w === null || d < w.d) w = { d: d, a: ms[i - 1], b: ms[i] }; }
    return "The rate fell most from " + SK_MONTHS[w.a.mo] + " to " + SK_MONTHS[w.b.mo] + ", down " + Math.abs(w.d).toFixed(1) + " percentage points (from " + w.a.rate.toFixed(1) + "% to " + w.b.rate.toFixed(1) + "%).";
  }
  if (skill === "underpayers") {
    const r = rows[0] || {}, cnt = Number(r.cnt) || 0, owed = Number(r.total_owed) || 0;
    const mp = Math.min(100, Math.max(1, parseFloat(p.maxPct) || 50));
    if (!cnt) return "No clients paid less than " + mp + "% of what they were charged.";
    return cnt + " client" + (cnt === 1 ? "" : "s") + " paid less than " + mp + "% of what they were charged; together they still owe " + fmtMoney(owed) + ".";
  }
  if (skill === "stats_summary") {
    const r = rows[0] || {}; if (!Number(r.n)) return "There isn't enough data for that summary.";
    const lbl = p.metric === "collected" ? "collections per client" : (p.metric === "charged" ? "charges per client" : "client balances");
    return "Across " + Number(r.n) + " clients, " + lbl + " range from " + fmtMoney(r.mn) + " to " + fmtMoney(r.mx) + ", averaging " + fmtMoney(r.av) + " (standard deviation " + fmtMoney(r.sd) + ").";
  }
  if (skill === "ranking") {
    if (!rows.length) return "No clients to rank by that measure.";
    const dir = p.dir === "bottom" ? "lowest" : "top";
    const lbl = p.metric === "balance" ? "balance" : (p.metric === "charged" ? "amount charged" : "collected");
    const list = rows.map(r => (r.name || "a client") + " (" + fmtMoney(r.val) + ")").join(", ");
    return "The " + dir + " " + rows.length + " clients by " + lbl + ": " + list + ".";
  }
  if (skill === "total") {
    const v = Number((rows[0] || {}).v) || 0;
    const lbl = p.metric === "charged" ? "charged" : "collected";
    return "We have " + lbl + " " + fmtMoney(v) + (String(p.period) === "ytd" ? " so far this year" : " in total") + ".";
  }
  if (skill === "collection_rate") {
    const r = rows[0] || {}, c = Number(r.collected) || 0, ch = Number(r.charged) || 0;
    if (ch <= 0) return "There isn't enough billing data to compute the collection rate.";
    return "Our overall collection rate is " + (100 * c / ch).toFixed(1) + "% — " + fmtMoney(c) + " collected of " + fmtMoney(ch) + " charged.";
  }
  if (skill === "count_owe") {
    const n = Number((rows[0] || {}).n) || 0, amt = parseFloat(p.amount) || 0;
    const opw = ({ ">": "more than", "<": "less than", ">=": "at least", "<=": "at most" })[p.op] || "more than";
    return n.toLocaleString("en-US") + " client" + (n === 1 ? "" : "s") + " owe " + opw + " " + fmtMoney(amt) + ".";
  }
  return null;
}

/* Utility (out-of-box) skills: date/time/calendar — pure Node, no DB. Business TZ = US Central (Houston). */
const UTILITY_SKILLS = { datetime_now: 1, days_between: 1, date_add: 1 };
function chicagoToday() { return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }); } // YYYY-MM-DD
function fmtDateUTC(iso) { return new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", year: "numeric", month: "long", day: "numeric" }); }
function runUtilitySkill(j) {
  if (j.skill === "datetime_now") {
    const now = new Date(), tz = "America/Chicago";
    const dateStr = now.toLocaleDateString("en-US", { timeZone: tz, weekday: "long", year: "numeric", month: "long", day: "numeric" });
    const dayStr = now.toLocaleDateString("en-US", { timeZone: tz, weekday: "long" });
    const timeStr = now.toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
    const what = j.what || "datetime";
    const reply = what === "time" ? "It's " + timeStr + " Central Time." : what === "day" ? "Today is " + dayStr + "." : what === "date" ? "Today is " + dateStr + "." : "It's " + dateStr + ", " + timeStr + " Central Time.";
    return { reply: reply, skill: "datetime_now", deterministic: true };
  }
  if (j.skill === "days_between") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(j.targetDate || ""))) return null;
    const a = Date.parse(chicagoToday() + "T00:00:00Z"), b = Date.parse(j.targetDate + "T00:00:00Z");
    if (isNaN(b)) return null;
    const days = Math.round((b - a) / 86400000), d = fmtDateUTC(j.targetDate);
    const reply = days === 0 ? d + " is today." : days > 0 ? "There " + (days === 1 ? "is 1 day" : "are " + days + " days") + " until " + d + "." : "It's been " + (-days) + (days === -1 ? " day" : " days") + " since " + d + ".";
    return { reply: reply, skill: "days_between", deterministic: true };
  }
  if (j.skill === "date_add") {
    const off = parseInt(j.offsetDays, 10);
    if (isNaN(off)) return null;
    const out = new Date(Date.parse(chicagoToday() + "T00:00:00Z") + off * 86400000).toISOString().slice(0, 10), d = fmtDateUTC(out);
    const reply = off === 0 ? "That's today, " + d + "." : off > 0 ? off + " day" + (off === 1 ? "" : "s") + " from today is " + d + "." : (-off) + " day" + (off === -1 ? "" : "s") + " ago was " + d + ".";
    return { reply: reply, skill: "date_add", deterministic: true };
  }
  return null;
}

async function runSkill(j, question) {
  const sql = skillSql(j.skill, j);
  if (!sql) return null;
  const r = await jpost(EXECUTOR + "/exec-aggregate", { sql: sql, question: question });
  if (!r || !r.rows) { log({ ev: "skill-fail", skill: j.skill, detail: (r && (r.detail || r.why || r.error)) || "no rows" }); return null; }
  const reply = skillPhrase(j.skill, j, r.rows);
  if (!reply) return null;
  log({ ev: "skill", skill: j.skill, params: j, rows: r.rows.length });
  return { reply: reply, skill: j.skill, sqls: [sql], rowCount: r.rows.length, rows: r.rows.slice(0, 40), deterministic: true };
}
/* ---------- PHASE 5: SKILL INDUCTION. Learned skills (validated SQL + phrasing) live in a JSON
   registry the orchestrator loads. When the agent solves a NOVEL question with a single clean SQL,
   it auto-drafts a CANDIDATE skill; candidates are human-approved before promotion to the live
   registry (the reliability gate). All SQL still runs through the validated read-only executor. ---------- */
const SKILLS_DIR = process.env.SKILLS_DIR || "/opt/pw-ai/skills";
const REGISTRY_FILE = SKILLS_DIR + "/registry.json";
const CANDIDATES_FILE = SKILLS_DIR + "/candidates.json";
let _reg = null, _regMtime = -1;
function readJsonArr(file) { try { const a = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
function writeJsonArr(file, arr) { try { fs.mkdirSync(SKILLS_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify(arr, null, 2)); return true; } catch (e) { log({ ev: "skills-write-fail", error: String(e.message || e) }); return false; } }
function loadSkills() {
  try { const st = fs.statSync(REGISTRY_FILE); if (!_reg || st.mtimeMs !== _regMtime) { _reg = readJsonArr(REGISTRY_FILE); _regMtime = st.mtimeMs; log({ ev: "skills_loaded", count: _reg.length }); } }
  catch (e) { _reg = _reg || []; }
  return _reg;
}
async function runDynamicSkill(skill, question) {
  const sql = extractSql(String(skill.sql || ""));
  const r = await jpost(EXECUTOR + "/exec-aggregate", { sql: sql, question: question });
  if (!r || !r.rows) { log({ ev: "dynskill-fail", name: skill.name, detail: (r && (r.detail || r.why || r.error)) || "no rows" }); return null; }
  const ans = await generate(
    "Report what THIS DATA shows in one or two short spoken sentences. " + (skill.phrase_hint || "Format money as $ with 2 decimals and counts as integers.") + " " +
    "Use the EXACT category names that appear in the data — do NOT rename them or map them onto terms the user used if those terms are not literally present (e.g. if the data is grouped by service type, say the service-type names; never relabel them as 'residential' or 'commercial'). Do not invent values or categories.\n" +
    "User question: " + question + "\nData(JSON rows): " + JSON.stringify(r.rows).slice(0, 1800) + "\nReport:", { num_predict: 170 });
  log({ ev: "dynskill", name: skill.name });
  return { reply: ans.replace(/^answer:\s*/i, "").trim() || "Here's what I found.", skill: skill.name, sqls: [sql], rows: r.rows.slice(0, 40), dynamic: true, deterministic: true };
}
async function distillCandidate(question, workingSqls) {
  const sqls = (Array.isArray(workingSqls) ? workingSqls : [workingSqls]).filter(Boolean);
  if (!sqls.length) return null;
  if (readJsonArr(CANDIDATES_FILE).some(c => c.question === question)) return null; // dedupe
  if (loadSkills().some(s => s.question === question)) return null;
  const raw = await generate(
    "Turn a just-solved analytics question into a REUSABLE skill backed by ONE query. Output ONLY JSON {\"name\",\"description\",\"sql\",\"phrase_hint\"}. " +
    "name = short snake_case id. description = the CLASS of question this answers + trigger words (so a classifier can route to it). " +
    "sql = ONE read-only T-SQL SELECT that fully answers the question BY ITSELF — CONSOLIDATE the working quer" + (sqls.length > 1 ? "ies" : "y") + " below into a single SELECT (e.g. one GROUP BY returning all the needed aggregates). Cross-client, NO parameters, only webClients/Billing_History tables. phrase_hint = how to read the result aloud.\n" +
    "Question: " + question + "\nWorking quer" + (sqls.length > 1 ? "ies" : "y") + " that answered it:\n" + sqls.join("\n---\n") + "\nJSON:", { num_predict: 340 });
  const j = extractJson(raw);
  if (!j || !j.name || !j.sql) return null;
  const sql = extractSql(String(j.sql));
  const r = await jpost(EXECUTOR + "/exec-aggregate", { sql: sql, question: question }); // validate it actually runs
  if (!r || !r.rows) { log({ ev: "induce-validate-fail", name: j.name }); return null; }
  const cand = { id: "sk_" + Date.now().toString(36), name: String(j.name).replace(/[^a-z0-9_]/gi, "_").slice(0, 40), description: String(j.description || "").slice(0, 300), sql: sql, phrase_hint: String(j.phrase_hint || "").slice(0, 200), question: question, sample_rows: r.rows.length, created: new Date().toISOString(), status: "candidate" };
  const list = readJsonArr(CANDIDATES_FILE); list.unshift(cand); writeJsonArr(CANDIDATES_FILE, list.slice(0, 50));
  log({ ev: "induce-candidate", name: cand.name, id: cand.id });
  return cand;
}

/* ---------- PHASE 6: SCHEMA CATALOG. Schema knowledge is a SECOND self-extending registry,
   parallel to skills. STRUCTURAL layer = the executor's live /schema (auto; reflects form-created
   columns; TTL-refreshed). SEMANTIC layer = curated FACTS (join keys, dead NULL columns, money
   conversions, policies) proposed by an LLM from the live structure + null-profiling, then
   HUMAN-APPROVED before they reach the agent — the same propose->validate->approve->promote gate
   as skills. Approved facts are injected into the SQL-writing prompts at query time. ---------- */
const SCHEMA_FACTS_FILE = SKILLS_DIR + "/schema_facts.json";
const SCHEMA_FACTS_CAND = SKILLS_DIR + "/schema_facts_candidates.json";
let _sf = null, _sfMtime = -1;
function loadSchemaFacts() {
  try { const st = fs.statSync(SCHEMA_FACTS_FILE); if (!_sf || st.mtimeMs !== _sfMtime) { _sf = readJsonArr(SCHEMA_FACTS_FILE); _sfMtime = st.mtimeMs; log({ ev: "schema_facts_loaded", count: _sf.length }); } }
  catch (e) { _sf = _sf || []; }
  return _sf;
}
// DOMAIN GROUNDING — prepended to every analysis prompt so the model understands the business, who is
// asking, what "this client / here" means, and (critically) the 5-digit client identifier that ties the
// many same-name chain locations together. Authored to be tight: rules the SQL layer must obey, not prose.
const DOMAIN =
  "BUSINESS CONTEXT — this is the CRM of a PEST-CONTROL company. It is used by office ADMINS (billing, collections, scheduling, every client) and by field TECHNICIANS who fill service forms on site (area/site, method, equipment, chemical + EPA #, quantity, unit, pests found, signatures). The DATA describes the company's CLIENTS — the homes and businesses that RECEIVE pest service.\n" +
  "CLIENT IDENTIFIER (critical) — every client LOCATION is one webClients row keyed by a unique 5-DIGIT ID (about 28000-34000), shown in the app as \"33824 - Name\". The SAME business name (e.g. many \"Burger King\" or \"Sonic\" stores) exists as MANY rows with DIFFERENT IDs; the Name often embeds the street address to tell them apart, but the ID is the authoritative key (Billing_History.Client_ID = webClients.ID; an account number may also live in Pal_ClientNumber / Client_Account). RULES: (1) identify, join, group and filter clients by webClients.ID, NEVER by Name alone; (2) if a client name maps to MORE THAN ONE ID, do NOT silently pick one — break the answer out per location or ask which one, citing the 5-digit ID; (3) when you name a specific location in an answer, include its 5-digit ID so an admin or technician knows exactly which one.\n" +
  "WHO / WHAT IS MEANT — \"this client\", \"them\", \"their\", \"here\", \"this location\" mean the client currently open in the CRM (the CURRENT CLIENT block, identified by ID) — resolve them to that ID, not the business name. A bare client name with no current-client context spans ALL of that client's locations unless one is chosen. Admin-style questions are company-wide (billing, collections, rankings, all clients); technician-style questions are usually about one location or one visit.\n";
function schemaFactsBlock() {
  const f = loadSchemaFacts();
  if (!f.length) return "";
  return "KNOWN SCHEMA FACTS (curated + authoritative — follow these exactly; do NOT claim a question is unanswerable if a fact shows how):\n" + f.map(x => "- " + x.fact).join("\n") + "\n";
}
function extractJsonArr(text) { const m = String(text).match(/\[[\s\S]*\]/); if (!m) return null; try { return JSON.parse(m[0]); } catch (e) { return null; } }
async function profileNulls(table) {
  // best-effort: per-column non-null COUNT -> null rate, batched. Reveals dead/empty columns (live data reality).
  let cols = [];
  try { const s = await (await fetch(EXECUTOR + "/schema")).json(); cols = (s[table] || []).map(c => c.c); } catch (e) { return []; }
  const out = [];
  for (let i = 0; i < cols.length; i += 30) {
    const batch = cols.slice(i, i + 30);
    const sel = "SELECT COUNT(*) AS _n, " + batch.map((c, j) => "COUNT([" + c + "]) AS c" + j).join(", ") + " FROM " + table;
    const r = await jpost(EXECUTOR + "/exec-aggregate", { sql: sel, question: "profile " + table });
    if (!r || !r.rows || !r.rows[0]) continue;
    const row = r.rows[0], n = Number(row._n) || 0;
    batch.forEach((c, j) => { const cc = Number(row["c" + j]) || 0; out.push({ table, col: c, nullRate: n ? +(1 - cc / n).toFixed(4) : null, n }); });
  }
  return out;
}
async function proposeSchemaFacts() {
  // gather live structure + dead-column evidence, ask the LLM for semantic facts, save as candidates (human-gated)
  let s = {}; try { s = await (await fetch(EXECUTOR + "/schema")).json(); } catch (e) {}
  const tables = Object.keys(s);
  let dead = [];
  for (const t of tables) { try { const p = await profileNulls(t); dead = dead.concat(p.filter(x => x.nullRate !== null && x.nullRate >= 0.999).map(x => t + "." + x.col)); } catch (e) {} }
  const struct = tables.map(t => "Table " + t + "(" + (s[t] || []).map(c => c.c).join(", ") + ")").join("\n");
  const known = loadSchemaFacts().map(x => x.fact);
  const raw = await generate(
    "You maintain a SCHEMA CATALOG for a pest-control CRM SQL database. From the live structure + the EMPTY (100% NULL) columns, propose SEMANTIC FACTS an analyst agent needs: join keys between tables, which columns are dead (never use), and money/format conversions. Output ONLY a JSON array of {\"scope\",\"fact\"} (scope = a table name, or \"join\", or \"format\"). One concise fact per entry. Do NOT repeat already-known facts.\n" +
    "LIVE STRUCTURE:\n" + struct.slice(0, 3000) + "\n" +
    "EMPTY COLUMNS (100% NULL, never use): " + (dead.join(", ").slice(0, 900) || "none detected") + "\n" +
    "ALREADY KNOWN (do not repeat): " + (known.join(" | ").slice(0, 1200) || "none") + "\nJSON array:", { num_predict: 520 });
  const arr = extractJsonArr(raw) || [];
  const cand = readJsonArr(SCHEMA_FACTS_CAND), fresh = [];
  for (const x of arr) {
    if (!x || !x.fact) continue;
    const fact = String(x.fact).slice(0, 240);
    if (cand.some(c => c.fact === fact) || known.includes(fact)) continue;
    fresh.push({ id: "sf_" + Date.now().toString(36) + "_" + fresh.length, scope: String(x.scope || "").slice(0, 30), fact, evidence: dead.length ? (dead.length + " empty cols detected") : "", created: new Date().toISOString(), status: "candidate" });
  }
  if (fresh.length) writeJsonArr(SCHEMA_FACTS_CAND, fresh.concat(cand).slice(0, 80));
  log({ ev: "schema-propose", proposed: fresh.length, dead: dead.length });
  return { proposed: fresh.length, dead: dead.length, candidates: fresh };
}

/* ---------- PHASE 7: ANSWER ASSURANCE. A skill answer is only trusted if it actually addresses
   the question (catches WRONG-skill routing — the silent-failure case induction can't see). On a
   mismatch we log a gap and fall through to the agent, which self-verifies and auto-drafts a
   corrective skill. Net: every question ends at a VERIFIED skill answer or an agent answer. ---------- */
async function verifySkillAnswer(question, reply, skillName) {
  if (!reply) return { ok: false, why: "empty" };
  try {
    const v = await generate(
      "A fixed skill named \"" + (skillName || "?") + "\" answered a user's question. The skill's NAME tells you what it actually computes (its metric + grouping); the answer wording may have been forced to look matching, so judge against the NAME, not just the words. Decide whether it addresses what was ASKED. Reject (ok:false) if ANY of these hold:\n" +
      "(z) the skill NAME implies a different metric or grouping than the question (e.g. name says 'by_service_type' but the question asks by state / residential vs commercial / by month);\n" +
      "(a) WRONG METRIC — e.g. a monthly TREND or a per-client spread when a single TOTAL or overall RATE was asked;\n" +
      "(b) WRONG GROUPING DIMENSION — the question splits by one thing (by state, by residential vs commercial, by month, by client type) but the answer is grouped by a DIFFERENT thing (e.g. answer is 'by service type' when the question said residential vs commercial, or vice versa);\n" +
      "(c) it ranks INDIVIDUAL CLIENTS when a category/group breakdown was asked;\n" +
      "(d) it says the data is unavailable / cannot be determined.\n" +
      "Otherwise ACCEPT. When genuinely unsure, ACCEPT.\n" +
      "Question: " + question + "\nAnswer: " + reply + "\nOutput ONLY JSON {\"ok\":true|false,\"why\":\"<short>\"}:", { num_predict: 60 });
    const j = extractJson(v);
    if (j && j.ok === false) return { ok: false, why: String(j.why || "metric/grouping mismatch").slice(0, 120) };
    return { ok: true };
  } catch (e) { return { ok: true }; } // never block answers on a verifier failure
}
function logGap(question, skill, why) {
  try { fs.appendFileSync(SKILLS_DIR + "/gaps.jsonl", JSON.stringify({ question: String(question).slice(0, 200), skill, why, ts: new Date().toISOString() }) + "\n"); } catch (e) {}
}
// Turn an unhelpful "the result is null / no data" into a useful PARTIAL answer:
// report what WAS found, name the specific missing/ambiguous part, and ask the user to clarify.
async function partialAnswer(question, finalReply, dataForJs) {
  const got = ((dataForJs && dataForJs.sql) || []).filter(s => s.rows && s.rows.length)
    .map(s => JSON.stringify(s.rows.slice(0, 12))).join(" || ").slice(0, 1500);
  if (!got) return finalReply; // genuinely nothing retrieved -> keep the honest refusal
  try {
    const r = await generate(
      "You investigated a question and DID retrieve some data but couldn't fully answer it. Never say there is 'no data' — there is. In 2-4 short spoken sentences: (1) report the concrete figures you DID find; (2) name the SPECIFIC part you could not complete and why (a needed value wasn't available, or the request is ambiguous); (3) ask ONE short clarifying question so the user can rephrase. Money as $ with 2 decimals.\n" +
      "Question: " + question + "\nData retrieved (JSON): " + got + "\nResponse:", { num_predict: 230 });
    return r.replace(/^response:\s*/i, "").trim() || finalReply;
  } catch (e) { return finalReply; }
}
// Single exit-gate for the agent's spoken answer: grounding guard + partial-answer rescue.
async function finalizeReply(question, reply, dataForJs, trace) {
  var r = String(reply || "").trim();
  var hadSql = ranSql(trace);
  if (makesClaim(r) && !isRefusal(r) && !hadSql) {          // assertion with no data behind it -> scope refusal
    logGap(question, "agent", "grounding-guard: ungrounded answer replaced (no SQL behind an assertion)");
    return "I can only answer questions about your clients and billing data, and I don't have the information to answer that.";
  }
  if (hadSql && /\b(null|no data|no result|couldn'?t|cannot|can'?t|inconclusive|not (?:available|enough|able)|unable|don'?t have|isn'?t enough)\b/i.test(r)) {
    return await partialAnswer(question, r, dataForJs); // it bailed but we DO have data -> show it + clarify
  }
  // EXECUTION-PATH guards: the queried columns must match the metric, and the spoken numbers must be grounded.
  if (hadSql && !isRefusal(r)) {
    const col = verifyColumnAlignment(question, dataForJs);
    if (!col.ok) { logGap(question, "agent", "column-alignment: " + col.why); return await partialAnswer(question, r, dataForJs); }
    const num = verifyNumbersInResults(r, dataForJs);
    if (!num.ok) { logGap(question, "agent", "groundedness(numbers): " + num.why); return await partialAnswer(question, r, dataForJs); }
  }
  return r;
}

/* ---------- PHASE 8: CONTINUOUS SELF-EVALUATION. Finds holes with NO human oracle, via three
   deterministic-ish checks: (1) DIFFERENTIAL — a fast skill answer must share a number with the
   slow agent path on the same question (catches wrong-routing AND wrong computation); (2) INVARIANT
   — any percentage must be in [0,100]; (3) GROUNDEDNESS — an assertive answer that ran no successful
   SQL and isn't an honest "we don't have that" is fabricated (catches off-topic + hallucination).
   Flagged holes go to gaps.jsonl + selftest_report.json for the same human-approve repair loop. ---------- */
function extractNums(text) {
  const out = []; const re = /-?\$?\s?\d[\d,]*(?:\.\d+)?/g; let m;
  while ((m = re.exec(String(text)))) { const v = parseFloat(m[0].replace(/[$,\s]/g, "")); if (!isNaN(v)) out.push(v); }
  return out;
}
function numsAgree(a, b) {
  const A = extractNums(a), B = extractNums(b);
  if (!A.length || !B.length) return true; // nothing numeric to compare -> don't flag from here
  for (const x of A) for (const y of B) { const tol = Math.max(0.02 * Math.max(Math.abs(x), Math.abs(y)), 0.5); if (Math.abs(x - y) <= tol) return true; }
  return false;
}
function invariantBad(reply) {
  const re = /(-?\d[\d,]*(?:\.\d+)?)\s*(?:%|percent|percentage points?)/gi; let m;
  while ((m = re.exec(reply))) { const p = parseFloat(m[1].replace(/,/g, "")); if (p < -0.01 || p > 100.01) return "percentage " + p + " outside [0,100]"; }
  return null;
}
function ranSql(trace) { return (trace || []).some(t => t.action === "SQL" && !t.error && Number(t.rows) > 0); }
function isRefusal(r) { return /don'?t have|do not have|cannot|can'?t|not available|no .{0,20}data|unable|isn'?t tracked|not tracked|inconclusive|not found|don'?t track|do not track/i.test(r); }
function makesClaim(r) { return /\d/.test(r) || /\b(is|are|was|were)\b/i.test(r); }

// ---- EXECUTION-PATH verification: judge the answer against the SQL/JS that ACTUALLY ran (trace + result
// rows), not a skill name. Two guards: (1) numbers in the reply must trace to a result value; (2) the queried
// columns must match the asked metric. On a clear violation the caller falls through (logGap + partial/refuse).
function allResultNums(dataForJs) {
  const nums = [];
  try {
    ((dataForJs && dataForJs.sql) || []).forEach(s => (s.rows || []).forEach(row => Object.keys(row || {}).forEach(k => {
      const v = row[k], n = (typeof v === "number") ? v : parseFloat(String(v).replace(/[$,\s%]/g, ""));
      if (!isNaN(n)) nums.push(n);
    })));
    ((dataForJs && dataForJs.js) || []).forEach(r => String(JSON.stringify(r || {})).replace(/-?\d[\d,]*(?:\.\d+)?/g, m => { const n = parseFloat(m.replace(/,/g, "")); if (!isNaN(n)) nums.push(n); return m; }));
  } catch (e) {}
  return nums;
}
function verifyNumbersInResults(reply, dataForJs) {
  // significant numbers only (ignore tiny values + year-like tokens); a % / delta computed in JS still shows in data.js
  const R = extractNums(reply).filter(n => Math.abs(n) >= 1 && !(n >= 1900 && n <= 2100));
  if (!R.length) return { ok: true };
  const pool = allResultNums(dataForJs);
  if (!pool.length) return { ok: true }; // nothing to compare against -> the grounding-guard already handled "no SQL"
  const grounded = R.some(x => pool.some(y => { const tol = Math.max(0.02 * Math.max(Math.abs(x), Math.abs(y)), 0.5); return Math.abs(x - y) <= tol; }));
  return grounded ? { ok: true } : { ok: false, why: "answer numbers are not grounded in any SQL/JS result" };
}
function verifyColumnAlignment(question, dataForJs) {
  const q = String(question).toLowerCase();
  const sqls = ((dataForJs && dataForJs.sql) || []).map(s => String(s.sql || "").toLowerCase()).join("  ");
  if (!sqls) return { ok: true };
  // AGE / TENURE asked but the query returns a raw date column rather than a computed span (the Client_Since-for-age trap)
  if (/\b(age|how old|tenure|how long.*(been|client|with us)|years?\b.*\bclient)\b/.test(q)) {
    const usesDate = /client_since|first_service_date/.test(sqls);
    const computesSpan = /datediff|getdate|year\s*\(\s*getdate|sysdatetime|current_timestamp/.test(sqls);
    if (usesDate && !computesSpan) return { ok: false, why: "age/tenure asked, but the query returns a raw date column, not a computed span (needs DATEDIFF from GETDATE())" };
  }
  return { ok: true };
}

async function genTestQuestions(n) {
  const raw = await generate(
    "Generate " + n + " DIVERSE test questions to stress-test a pest-control CRM analytics assistant (data: clients, balances, billing/collections, service visits, technicians, states, service types). Mix: easy totals, group-bys (by state/status/service type/technician/frequency), stats (median, percentile, ratio per group), temporal, edge cases (absurd thresholds), genuinely UNANSWERABLE ones (no such column, e.g. age/email-open-rate), and odd phrasings (typos, sarcasm, hypotheticals). Output ONLY a JSON array of question strings.\nJSON array:", { num_predict: 520 });
  return (extractJsonArr(raw) || []).filter(x => typeof x === "string" && x.length > 5).slice(0, n);
}
async function paraphraseConsistency(q, reply) {
  // The systematic catch for PHRASING SENSITIVITY: reword the question, re-ask, flag if the answer changes.
  let para = "";
  try { para = (await generate("Reword this analytics question to mean EXACTLY the same thing but phrased differently (you may use $ signs, numeric ranges, or synonyms). Output ONLY the reworded question.\nQuestion: " + q + "\nReworded:", { num_predict: 50 })).trim().replace(/^reworded:\s*/i, "").split("\n")[0]; } catch (e) { return null; }
  if (!para || para.length < 6 || para.toLowerCase() === String(q).toLowerCase()) return null;
  let R2; try { R2 = await agent(para); } catch (e) { return null; }
  if (!numsAgree(reply, R2.reply || "")) return "phrasing-sensitivity: paraphrase [" + para.slice(0, 45) + "] answered differently — [" + reply.slice(0, 38) + "] vs [" + (R2.reply || "").slice(0, 38) + "]";
  return null;
}
async function selfTest(questions, opts) {
  opts = opts || {};
  const report = [];
  for (const q of questions) {
    let R; try { R = await agent(q); } catch (e) { report.push({ q, error: String(e && e.message || e), flags: ["error"] }); continue; }
    const reply = R.reply || "", flags = [];
    const inv = invariantBad(reply); if (inv) flags.push("invariant: " + inv);
    if (R.steps === 0 && R.skill) {
      try { const A = await agent(q, null, { skipSkill: true }); if (!numsAgree(reply, A.reply || "")) flags.push("differential: skill '" + R.skill + "' [" + reply.slice(0, 55) + "] disagrees with agent [" + (A.reply || "").slice(0, 55) + "]"); } catch (e) {}
    } else if (makesClaim(reply) && !isRefusal(reply) && !ranSql(R.trace)) {
      flags.push("groundedness: asserted an answer with no successful SQL behind it");
    }
    if (opts.paraphrase && extractNums(reply).length && !isRefusal(reply)) {
      const pf = await paraphraseConsistency(q, reply); if (pf) flags.push(pf);
    }
    if (flags.length) logGap(q, R.skill || "agent", "selftest: " + flags.join(" | "));
    report.push({ q, skill: R.skill || null, steps: R.steps, reply: reply.slice(0, 170), flags });
  }
  try { fs.writeFileSync(SKILLS_DIR + "/selftest_report.json", JSON.stringify({ at: new Date().toISOString(), total: report.length, holes: report.filter(r => r.flags && r.flags.length).length, report }, null, 2)); } catch (e) {}
  return report;
}

/* The SYSTEMATIC, CONTINUOUS mechanism: a growing REGRESSION golden set (confirmed-correct Q+expected)
   + an internal scheduler that auto-runs an AUDIT on an interval = (a) regression check (fixed holes
   must stay fixed) and (b) fresh auto-generated discovery. Failures/holes flow to gaps.jsonl for the
   human-approve repair loop. Fully on-prem, no external cron. POST /audit runs it on demand. */
const REGRESSION_FILE = SKILLS_DIR + "/regression.json";
const AUDIT_INTERVAL_MS = Number(process.env.AUDIT_INTERVAL_MS || 24 * 3600 * 1000); // 0 disables the scheduler
let _regset = null, _regsetMtime = -1;
function loadRegression() {
  try { const st = fs.statSync(REGRESSION_FILE); if (!_regset || st.mtimeMs !== _regsetMtime) { _regset = readJsonArr(REGRESSION_FILE); _regsetMtime = st.mtimeMs; } } catch (e) { _regset = _regset || []; }
  return _regset;
}
async function runRegression() {
  const set = loadRegression(), out = [];
  for (const c of set) {
    if (!c || !c.q) continue;
    let reply = ""; try { reply = (await agent(c.q)).reply || ""; } catch (e) { reply = "ERROR"; }
    const needles = Array.isArray(c.any) ? c.any : (c.contains ? [c.contains] : []);
    const pass = !needles.length ? true : (Array.isArray(c.any) ? needles.some(n => reply.includes(n)) : needles.every(n => reply.includes(n)));
    out.push({ q: c.q, expect: needles.join(Array.isArray(c.any) ? " | " : " & ") || "(any)", pass, reply: reply.slice(0, 90) });
  }
  return out;
}
async function scheduledAudit() {
  log({ ev: "audit-start" });
  const reg = await runRegression();
  reg.filter(r => !r.pass).forEach(r => logGap(r.q, "regression", "REGRESSION: expected [" + r.expect + "] got [" + r.reply.slice(0, 60) + "]"));
  let gen = []; try { gen = await genTestQuestions(8); } catch (e) {}
  const disc = gen.length ? await selfTest(gen, { paraphrase: true }) : [];
  const summary = { at: new Date().toISOString(), regression: { total: reg.length, failed: reg.filter(r => !r.pass).length }, discovery: { total: disc.length, holes: disc.filter(x => x.flags && x.flags.length).length } };
  try { fs.writeFileSync(SKILLS_DIR + "/audit_report.json", JSON.stringify(Object.assign({}, summary, { regressionDetail: reg, discoveryDetail: disc }), null, 2)); } catch (e) {}
  log({ ev: "audit-done", regFailed: summary.regression.failed, newHoles: summary.discovery.holes });
  return summary;
}

async function trySkill(question) {
  const q = String(question);
  // Deterministic keyword fast-paths — robust to classifier phrasing-flakiness (caught by the eval harness).
  if (/\bat[\s-]?risk\b/i.test(q)) return runSkill({ skill: "at_risk" }, question);
  if (/\b(today'?s date|what(?:'s| is)?(?: the)? (?:date|day)(?: today)?|what day is it|day of (?:the )?week|what time is it|current (?:date|time))\b/i.test(q)
      && !/\b(\d+\s*(?:day|week|month|year)s?|from now|from today|ago|until|till|since|between)\b/i.test(q)) { // not date-math -> pure "now"
    const what = /\btime\b/i.test(q) ? "time" : (/\bday\b/i.test(q) && !/\bdate\b/i.test(q) ? "day" : "date");
    return runUtilitySkill({ skill: "datetime_now", what: what });
  }
  const today = chicagoToday();
  const learned = loadSkills();
  const learnedTxt = learned.length ? "LEARNED skills — pick one ONLY if the question matches BOTH its METRIC and its GROUPING dimension. A skill grouped 'by service type' does NOT answer a question grouped 'by state' or 'residential vs commercial' or 'by month'; a skill returning average BALANCE does NOT answer collection RATE. If the metric OR the grouping differ, choose none and let the agent handle it:\n" + learned.map(s => "- " + s.name + ": " + s.description + (s.phrase_hint ? " (returns: " + s.phrase_hint + ")" : "") + " {\"skill\":\"" + s.name + "\"}").join("\n") + "\n" : "";
  const prompt =
    "Today is " + today + " (YYYY-MM-DD, US Central time). Map the question to ONE skill + params, else \"none\". Output ONLY a JSON object.\n" +
    "DB ANALYTICS:\n" +
    "- concentration: share of a metric held by the TOP N% of clients. {\"skill\":\"concentration\",\"metric\":\"collected|charged|balance\",\"topPercent\":<n>}\n" +
    "- outliers_by_group: count of clients with an abnormally high metric, per group. {\"skill\":\"outliers_by_group\",\"metric\":\"balance|collected|charged\",\"group\":\"service_type|status|state|city\",\"sigma\":<n>}\n" +
    "- at_risk: heavily charged, still owing, not serviced recently. {\"skill\":\"at_risk\",\"minBalance\":<n>,\"staleDays\":<n>}\n" +
    "- rate_trend: how a RATE (collected/charged) CHANGED across months over time — a trend/which-month-dropped question, NOT the single overall rate (that is collection_rate). {\"skill\":\"rate_trend\",\"numerator\":\"collected|charged\",\"denominator\":\"charged|collected\",\"period\":\"month\"}\n" +
    "- underpayers: clients who paid LESS THAN X% of what they were charged. {\"skill\":\"underpayers\",\"maxPct\":<n>}\n" +
    "- stats_summary: spread (min/max/avg) of a metric. {\"skill\":\"stats_summary\",\"metric\":\"balance|collected|charged\"}\n" +
    "- ranking: top/bottom N individual CLIENTS by a metric (NOT categories — 'which service type / group / state has the most or highest X' is NOT ranking, use none). {\"skill\":\"ranking\",\"metric\":\"collected|charged|balance\",\"n\":<n>,\"dir\":\"top|bottom\"}\n" +
    "- total: the TOTAL amount collected or charged across the whole business; period 'ytd' = so far this year, 'all' = all-time. {\"skill\":\"total\",\"metric\":\"collected|charged\",\"period\":\"ytd|all\"}\n" +
    "- collection_rate: the single OVERALL collection rate (total collected / total charged, as a %) for the whole business. {\"skill\":\"collection_rate\"}\n" +
    "- count_owe: HOW MANY clients owe / have a balance over|under|at least a dollar amount X (handles '$100' or '100 dollars' identically). {\"skill\":\"count_owe\",\"amount\":<n>,\"op\":\">|<|>=|<=\"}\n" +
    "UTILITY (date/time/calendar — resolve relative dates using today's date above):\n" +
    "- datetime_now: current date/time/day. {\"skill\":\"datetime_now\",\"what\":\"date|time|day|datetime\"}\n" +
    "- days_between: days until/since a date. {\"skill\":\"days_between\",\"targetDate\":\"YYYY-MM-DD\"}\n" +
    "- date_add: the date N days from today (negative = ago). {\"skill\":\"date_add\",\"offsetDays\":<n>}\n" +
    learnedTxt +
    "- none: anything not CLEARLY one of the above — INCLUDING any 'by service type / by state / by month / per group' breakdown not explicitly handled by a skill above, and single-client lookups. When in doubt, choose none.\n" +
    "Examples:\n" +
    "what percentage of collections from the top 10% of clients => {\"skill\":\"concentration\",\"metric\":\"collected\",\"topPercent\":10}\n" +
    "how many clients paid less than half of what they were charged => {\"skill\":\"underpayers\",\"maxPct\":50}\n" +
    "what is the spread of client balances => {\"skill\":\"stats_summary\",\"metric\":\"balance\"}\n" +
    "top 5 clients by collected => {\"skill\":\"ranking\",\"metric\":\"collected\",\"n\":5,\"dir\":\"top\"}\n" +
    "which service type has the most clients with abnormally high balances => {\"skill\":\"outliers_by_group\",\"metric\":\"balance\",\"group\":\"service_type\",\"sigma\":2}\n" +
    "which month had the sharpest drop in the collection rate => {\"skill\":\"rate_trend\",\"numerator\":\"collected\",\"denominator\":\"charged\",\"period\":\"month\"}\n" +
    "what's today's date => {\"skill\":\"datetime_now\",\"what\":\"date\"}\n" +
    "how many days until July 4 => {\"skill\":\"days_between\",\"targetDate\":\"" + today.slice(0, 4) + "-07-04\"}\n" +
    "what's the date 30 days from now => {\"skill\":\"date_add\",\"offsetDays\":30}\n" +
    "two weeks ago => {\"skill\":\"date_add\",\"offsetDays\":-14}\n" +
    "how much have we collected this year => {\"skill\":\"total\",\"metric\":\"collected\",\"period\":\"ytd\"}\n" +
    "how much money have we collected overall => {\"skill\":\"total\",\"metric\":\"collected\",\"period\":\"all\"}\n" +
    "how much have we charged in total => {\"skill\":\"total\",\"metric\":\"charged\",\"period\":\"all\"}\n" +
    "how many clients owe more than $100 => {\"skill\":\"count_owe\",\"amount\":100,\"op\":\">\"}\n" +
    "how many clients have a balance over 250 dollars => {\"skill\":\"count_owe\",\"amount\":250,\"op\":\">\"}\n" +
    "if everyone paid off their balance how much would that be => {\"skill\":\"none\"}\n" +
    "what is our overall collection rate => {\"skill\":\"collection_rate\"}\n" +
    "which service type has collected the most => {\"skill\":\"none\"}\n" +
    "average billing amount for pest control services => {\"skill\":\"none\"}\n" +
    "collection rate for residential versus commercial clients => {\"skill\":\"none\"}\n" +
    "average balance by client state => {\"skill\":\"none\"}\n" +
    "who owes us the most money => {\"skill\":\"none\"}\n" +
    "how much has Sonic paid => {\"skill\":\"none\"}\n" +
    "Question: " + q.replace(/[\r\n]/g, " ") + "\nJSON:";
  let j; try { j = extractJson(await generate(prompt, { num_predict: 90 })); } catch (e) { return null; }
  if (!j || !j.skill || j.skill === "none") return null;
  if (UTILITY_SKILLS[j.skill]) return runUtilitySkill(j);
  const dyn = learned.find(s => s.name === j.skill);
  if (dyn) return runDynamicSkill(dyn, question);
  return runSkill(j, question);
}

/* ---------- ANALYST: cross-client questions that need COMPUTATION (comparisons, trends,
   ratios, multi-step math). The model writes SQL (run by the validated read-only executor)
   PLUS JavaScript (run in the Docker-isolated sandbox on .102). SQL and code stay gated. ---------- */
async function analyze(question, modelOverride, client) {
  const sk = await trySkill(question);
  if (sk) { const v = await verifySkillAnswer(question, sk.reply, sk.skill); if (v.ok) return sk; logGap(question, sk.skill, v.why); }
  if (!SANDBOX_URL) return { reply: "Advanced analysis isn't enabled right now.", error: "no sandbox configured" };
  const am = modelOverride || ANALYST_MODEL;
  const ctx = await retrieve(question);
  const clientCtx = client ? ("CURRENT CLIENT: the user has \"" + client.name + "\" (ID " + client.id + ") open. If the question is about 'this client' / 'them' / 'their' / names no one, filter to webClients.ID = " + client.id + " or Billing_History.Client_ID = " + client.id + "; otherwise query across all clients.\n") : "";
  const base =
    "You are a data analyst. Answer a COMPANY-WIDE question that needs computation (comparisons, trends, ratios, multi-step math). Output EXACTLY this two-part format and NOTHING else:\n" +
    DOMAIN +
    "QUERIES\n" +
    "<a JSON array of 1-4 objects {\"name\":\"<short_key>\",\"sql\":\"<ONE read-only T-SQL SELECT, on a SINGLE line>\"} fetching the RAW rows you need>\n" +
    "CODE\n" +
    "<a JavaScript function BODY (no function header, no code fences) that receives `data` and RETURNS a small result object; `data.datasets[name]` is the rows array from each query; `data.question` is the question>\n" +
    "Use ONLY these tables/columns:\n" + ctx.join("\n") + "\n" +
    schemaFactsBlock() + clientCtx +
    "SQL rules: each query is exactly one SELECT; no INSERT/UPDATE/DELETE/DDL; no semicolons; no UNION; no SELECT INTO; NO parameters (use a literal client ID if scoping to the current client). " +
    "Latest_Balance is varchar like '$1,234.56' -> TRY_CONVERT(money, REPLACE(REPLACE(Latest_Balance,'$',''),',','')). collected=SUM(Amount_Received); charged=SUM(Service_Amount) (Bill_Amount is NULL). Month/year buckets: MONTH(Service_Date), YEAR(Service_Date). " +
    "INVOICES live in Billing_History: Invoice_Number, TOTAL_DUE (varchar money -> wrap TRY_CONVERT(money, REPLACE(REPLACE(TOTAL_DUE,'$',''),',',''))), Service_Amount, Service_Date, Invoice_Status, Client_ID. The webInvoices table is EMPTY -> NEVER query it. IMPORTANT: each query result is CAPPED to ~50 rows, so for POPULATION statistics (AVG, STDEV, COUNT, MIN, MAX) compute them IN SQL (one row, uncapped) — do NOT pull the whole table and average in JS. For outliers/anomalies, return ONLY the rows past a threshold via WHERE (e.g. WHERE TRY_CONVERT(...) > (SELECT AVG(x)+2*STDEV(x) FROM ...)); compute z-scores/ratios in JS only on already-small result sets. A RATE (collection rate = collected/charged) is a PERCENTAGE, never dollars — for a rate over time return per-period SUM(Amount_Received) AND SUM(Service_Amount), compute the ratio per period in JS, and report the change in PERCENTAGE POINTS. " +
    "Prefer returning grouped rows (e.g. one row per month) and doing the comparison in JS. " +
    "JS rules: pure computation only — NO require, NO I/O, NO network (none exists). `data.datasets` has EXACTLY the keys you set as each query's \"name\" — read those exact keys, and ALWAYS guard for an empty/missing array (a query may return zero rows): e.g. `const rows = (data.datasets.invoices || []); if (!rows.length) return { note: 'no rows' };`. Coerce varchar money/number strings with Number() before math. Numbers must be JSON-serializable. Return the smallest object containing the figures the spoken answer needs.\n" +
    "Output ONLY the QUERIES/CODE block.\nQuestion: " + question;
  let prompt = base, plan = null, lastErr = "", datasets = {}, sqls = [];
  for (let attempt = 1; attempt <= MAX_REPAIR; attempt++) {
    plan = parsePlan(await generate(prompt, { num_predict: 700 }, am));
    if (!plan || !Array.isArray(plan.queries) || typeof plan.code !== "string") {
      lastErr = "analyst did not return a valid QUERIES/CODE block";
      prompt = base + "\n\nYour last output was invalid (" + lastErr + "). Output ONLY the QUERIES line + JSON array, then the CODE line + raw JavaScript."; continue;
    }
    if (plan.queries.length > 4) plan.queries = plan.queries.slice(0, 4);
    datasets = {}; sqls = []; let qerr = "";
    for (let i = 0; i < plan.queries.length; i++) {
      const q = plan.queries[i], sql = extractSql(String(q.sql || "")); sqls.push(sql);
      const r = await jpost(EXECUTOR + "/exec-aggregate", { sql, question });
      if (r && r.rows) datasets[q.name || ("q" + (i + 1))] = r.rows;
      else { qerr = (r && (r.detail || r.why || r.error)) || "query rejected"; break; }
    }
    if (qerr) { lastErr = qerr; log({ ev: "analyze-repair", attempt, lastErr, sqls }); prompt = base + "\n\nOne of your queries was rejected: \"" + qerr + "\". Fix the queries/code and return ONLY the QUERIES/CODE block."; continue; }
    break;
  }
  if (!plan || Object.keys(datasets).length === 0) return { reply: "I couldn't work out that analysis.", error: lastErr, sqls };
  const sb = await callSandbox(plan.code, { datasets, question });
  if (!sb || !sb.ok) { log({ ev: "analyze-sandbox-fail", error: sb && sb.error }); return { reply: "I fetched the data but couldn't finish the calculation.", error: (sb && sb.error) || "sandbox error", sqls }; }
  const ans = await generate(
    "Answer this question in one or two short spoken sentences using ONLY this computed result. Format money as $ with 2 decimals and counts as plain integers; state the comparison/trend clearly (up or down, by how much / what percent). Do not invent values.\n" +
    "Question: " + question + "\nResult(JSON): " + (JSON.stringify(sb.result) || "null").slice(0, 2000) + "\nAnswer:", { num_predict: 150 });
  var aRows = Object.values(datasets).sort(function (a, b) { return (b ? b.length : 0) - (a ? a.length : 0); })[0];
  return { reply: ans.replace(/^answer:\s*/i, "").trim() || "Here's what I found.", result: sb.result, sqls, model: am, rows: aRows ? aRows.slice(0, 40) : undefined };
}

/* ---------- PHASE B: AGENTIC LOOP. A planner takes ONE action per turn (query_sql via the
   validated executor, run_js via the Docker sandbox, or final), reads each result, and iterates
   until confident; a verifier checks the final answer for contradictions and can send it back.
   Reuses the SAME gated tools as Phase A — no new privileged surface. ---------- */
async function toolSql(sql) {
  const cleaned = extractSql(String(sql || ""));
  const r = await jpost(EXECUTOR + "/exec-aggregate", { sql: cleaned, question: "agent" });
  if (r && r.rows) return { ok: true, sql: cleaned, rows: r.rows };
  return { ok: false, sql: cleaned, error: (r && (r.detail || r.why || r.error)) || "query rejected" };
}
function parseAction(text) {
  if (!text) return null;
  const t = String(text);
  const m = t.match(/(^|\n)\s*ACTION\s*:\s*(SQL|JS|FINAL)\b[ \t]*:?[ \t]*\r?\n?/i);
  if (!m) return null;
  let payload = t.slice(m.index + m[0].length).split(/\n\s*ACTION\s*:/i)[0];
  payload = payload.replace(/```[a-z]*\n?/gi, "").replace(/```/g, "").trim();
  return { type: m[2].toUpperCase(), payload };
}
async function verifyAnswer(question, answer, data) {
  const v = await generate(
    "You are a strict reviewer. Given the question, a proposed answer, and the evidence gathered, decide whether the answer is CONSISTENT with the evidence and actually answers the question (watch for contradictions like 'no outliers' when a max value is far above the mean). " +
    "Reply ONLY with JSON: {\"ok\":true} if fine, or {\"ok\":false,\"issue\":\"<what is wrong / what to check next>\"}.\n" +
    "Question: " + question + "\nProposed answer: " + answer + "\nEvidence(JSON): " + JSON.stringify(data).slice(0, 1600) + "\nVerdict:", { num_predict: 120 }, PLANNER_MODEL);
  const j = extractJson(v);
  return (j && typeof j.ok === "boolean") ? j : { ok: true }; // fail-open if unparseable
}
async function agent(question, modelOverride, opts) {
  opts = opts || {};
  if (!opts.skipSkill) {
    const sk = await trySkill(question);
    if (sk) {
      const v = await verifySkillAnswer(question, sk.reply, sk.skill);
      if (v.ok) return Object.assign({ trace: [], steps: 0 }, sk);
      log({ ev: "skill-rejected", skill: sk.skill, why: v.why }); logGap(question, sk.skill, v.why); // wrong route → let the agent answer
    }
  }
  if (!SANDBOX_URL) return { reply: "The agent isn't enabled right now.", error: "no sandbox" };
  const pm = modelOverride || PLANNER_MODEL;
  const ctx = await retrieve(question);
  const sys =
    "You are a data-analyst AGENT for a pest-control CRM. Investigate the question by taking ONE action per turn and reading its OBSERVATION, looping until you are confident, then answer.\n" +
    DOMAIN +
    "Tables/columns you may use:\n" + ctx.join("\n") + "\n" +
    schemaFactsBlock() +
    (opts.client ? ("CURRENT CLIENT: the user has \"" + opts.client.name + "\" (ID " + opts.client.id + ") open in the CRM. If the question is about 'this client', 'them', 'their', 'here', or names no specific client, SCOPE to this client — filter webClients.ID = " + opts.client.id + " or Billing_History.Client_ID = " + opts.client.id + ". For an explicitly company-wide question (all clients, totals, rankings, averages across everyone), query across all clients and ignore this.\n") : "") +
    "Output EXACTLY one action per turn, in one of these forms:\n" +
    "ACTION: SQL\n<ONE read-only T-SQL SELECT; cross-client; no params, no UNION, no DDL, no semicolons. Each result is CAPPED to ~50 rows, so compute AVG/STDEV/COUNT/MIN/MAX IN SQL and return ONLY the rows you need (e.g. outliers via WHERE x > (SELECT AVG(x)+2*STDEV(x) ...)).>\n" +
    "ACTION: JS\n<a JavaScript function BODY (no header, no fences). It receives `data`: data.sql is an array of prior SQL results as {sql, rows}; data.js is prior JS results; data.question is the question. RETURN a small object. No require/network.>\n" +
    "ACTION: FINAL\n<one or two short SPOKEN sentences answering the question; money as $ with 2 decimals, counts as plain integers>\n" +
    "Field hints: collected=SUM(Amount_Received); charged=SUM(Service_Amount) (Bill_Amount is NULL); balance=webClients.Latest_Balance (varchar money -> TRY_CONVERT(money,REPLACE(REPLACE(Latest_Balance,'$',''),',',''))); INVOICES in Billing_History (Invoice_Number, TOTAL_DUE varchar money, Service_Amount, Service_Date) — webInvoices is EMPTY.\n" +
    "RECIPES — finish in 1-3 actions, do NOT repeat a query: (1) outliers / 'unusual' / 'abnormal' X -> ONE query returning ONLY the flagged rows: SELECT <id>, <expr> AS v FROM <t> WHERE <expr> > (SELECT AVG(<expr>) + 2*STDEV(<expr>) FROM <t>) ORDER BY v DESC. Outliers are the EXTREME few — if your result is a large share of all rows, the threshold is wrong (raise it, e.g. 3*STDEV). When grouping (e.g. by service type), threshold against the WHOLE population, then COUNT the flagged rows per group. (2) comparison/trend of an AMOUNT -> ONE query of grouped rows (per period/group), then ONE JS step for the delta. (3) a RATE (e.g. collection rate = collected/charged) is a PERCENTAGE, NEVER dollars: to track a rate over time, return per-period SUM(Amount_Received) AND SUM(Service_Amount), then in JS compute rate = received/charged for each period and report the change in that RATE in PERCENTAGE POINTS — not the dollar change. (4) SHARE of a total from the TOP N% of clients (concentration / Pareto): total = SELECT SUM(<metric>) FROM <t>; topgroup = SELECT SUM(t) FROM (SELECT TOP N PERCENT SUM(<metric>) AS t FROM <t> GROUP BY Client_ID ORDER BY t DESC) x; then share% = topgroup / total * 100. (T-SQL supports `TOP 10 PERCENT` directly.) ALWAYS wrap varchar money (Latest_Balance, TOTAL_DUE) in TRY_CONVERT(money, REPLACE(REPLACE(x,'$',''),',','')) inside BOTH the WHERE and the aggregates. (5) MEDIAN or any PERCENTILE of a column -> compute IN SQL (results are capped to ~50 rows, so NEVER pull rows to compute it in JS): SELECT DISTINCT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY <expr>) OVER () AS median FROM <table> WHERE <expr> IS NOT NULL. (6) DISTRIBUTION into bands/buckets (e.g. 'bucket clients by balance: zero, <$50, $50-200, >$200' — '$' and ranges mean the SAME as words) -> ONE SELECT that COUNTS per band: SELECT CASE WHEN <expr>=0 THEN 'zero' WHEN <expr><50 THEN 'under 50' WHEN <expr><=200 THEN '50-200' ELSE 'over 200' END AS band, COUNT(*) AS n FROM <table> GROUP BY (the SAME CASE) — the counts MUST sum to the table total; NEVER pull rows and bucket a capped 50-row sample. Before FINAL, sanity-check: a 'rate' must be a %, 'outliers' must be a small minority, and you must NOT conclude data is missing just because a capped sample looked empty — aggregate in SQL instead.\n";
  let transcript = "Question: " + question + "\n", forced = false;
  const trace = [], dataForJs = { sql: [], js: [], question }, seenSql = new Set();
  for (let step = 1; step <= AGENT_MAX_STEPS; step++) {
    const out = await generate(sys + "\n" + transcript + "\nYour next action:\n", { num_predict: 600 }, pm);
    const act = parseAction(out);
    if (!act) { transcript += "\n(No valid ACTION found. Output exactly one ACTION: SQL | JS | FINAL.)\n"; trace.push({ step, action: "noop" }); continue; }
    if (act.type === "FINAL") {
      const verdict = step >= AGENT_MAX_STEPS ? { ok: true } : await verifyAnswer(question, act.payload, dataForJs);
      if (verdict.ok) {
        trace.push({ step, action: "FINAL" });
        const uniq = [...new Set(trace.filter(t => t.action === "SQL" && !t.error && t.sql).map(t => t.sql))];
        let finalReply = await finalizeReply(question, act.payload, dataForJs, trace); // grounding guard + partial-answer rescue
        if (!opts.skipSkill && uniq.length) distillCandidate(question, uniq).catch(() => {}); // auto-capture the gap as a candidate skill
        var lastRows = (dataForJs.sql.filter(s => s.rows && s.rows.length).pop() || {}).rows;
        return { reply: finalReply, trace, steps: trace.length, model: pm, rows: lastRows ? lastRows.slice(0, 40) : undefined, candidateDraft: (!opts.skipSkill && uniq.length > 0) };
      }
      transcript += "\nACTION: FINAL\n" + act.payload + "\nVERIFIER: " + verdict.issue + " — investigate further, then give a corrected FINAL.\n";
      trace.push({ step, action: "FINAL-rejected", issue: verdict.issue }); continue;
    }
    if (act.type === "SQL") {
      const r = await toolSql(act.payload);
      dataForJs.sql.push({ sql: r.sql, rows: r.ok ? r.rows : [], error: r.error });
      const dup = seenSql.has(r.sql); seenSql.add(r.sql);
      transcript += "\nACTION: SQL\n" + r.sql + "\nOBSERVATION: " + (r.ok ? ("rows(" + r.rows.length + "): " + JSON.stringify(r.rows).slice(0, 1100)) : ("ERROR: " + r.error)) + (dup ? " (NOTE: identical to an earlier query — use that result or try something DIFFERENT, or answer FINAL.)" : "") + "\n";
      trace.push({ step, action: "SQL", sql: r.sql, rows: r.ok ? r.rows.length : 0, error: r.error, dup }); continue;
    }
    if (act.type === "JS") {
      const r = await callSandbox(act.payload, dataForJs);
      dataForJs.js.push(r && r.ok ? r.result : { error: r && r.error });
      transcript += "\nACTION: JS\nOBSERVATION: " + (r && r.ok ? ("result: " + (JSON.stringify(r.result) || "null").slice(0, 1100)) : ("ERROR: " + (r && r.error))) + "\n";
      trace.push({ step, action: "JS", ok: !!(r && r.ok), error: r && r.error }); continue;
    }
  }
  forced = true;
  const fin = await generate("Based on this investigation, answer in one or two short spoken sentences; if inconclusive, say so plainly.\nQuestion: " + question + "\nEvidence(JSON): " + JSON.stringify(dataForJs).slice(0, 1600) + "\nAnswer:", { num_predict: 150 }, pm);
  var lastRowsF = (dataForJs.sql.filter(s => s.rows && s.rows.length).pop() || {}).rows;
  const finF = await finalizeReply(question, fin.replace(/^answer:\s*/i, "").trim() || "I couldn't reach a confident answer.", dataForJs, trace);
  return { reply: finF, trace, steps: trace.length, forced, model: pm, rows: lastRowsF ? lastRowsF.slice(0, 40) : undefined };
}

/* ---------- semantic search over the embedded index (clients + service history) ---------- */
const fs = require("fs");
let searchIndex = null, indexMtime = 0;
function loadIndex() {
  try {
    const st = fs.statSync(INDEX_FILE);
    if (!searchIndex || st.mtimeMs !== indexMtime) { searchIndex = (JSON.parse(fs.readFileSync(INDEX_FILE, "utf8")).cards) || []; indexMtime = st.mtimeMs; log({ ev: "index_loaded", count: searchIndex.length }); }
  } catch (e) { searchIndex = searchIndex || []; }
  return searchIndex;
}
// contextual question suggestions for an open client, from its indexed activity
function suggest(clientId) {
  const idx = loadIndex();
  const cards = idx.filter(c => c.clientId === clientId);
  const name = cards.length ? (cards[0].clientName || "").split(/\s+--?\s+|\s-\s/)[0].trim() : "this client";
  const svc = cards.filter(c => c.kind === "service");
  const hasPest = svc.some(c => /Pests found:/i.test(c.text));
  const out = ["What's " + name + "'s outstanding balance?", "How much have we billed " + name + " in total?"];
  if (hasPest) out.push("What pests were found on " + name + "'s last visit?");
  out.push("When was " + name + "'s last service?");
  out.push("How much has " + name + " paid this year?");
  return { clientId: clientId, clientName: name, found: cards.length, suggestions: out.slice(0, 4) };
}
// LLM intent router: understands any phrasing, returns {intent, client, question}
async function route(text) {
  const prompt =
    "You are the intent router for a pest-control CRM voice assistant. Output ONLY one JSON object.\n" +
    "intent is one of: data (a question that ASKS FOR a value/field about ONE specific NAMED client — billing: balance, paid, billed, owed, last service, pests found, dates, counts; OR any PROFILE/General-Information field: phone, cell, email, address, city, state, zip, contact name, EIN, tax rate, tax exempt, account number, client number, restaurant/store number, service type, frequency, technician, sales rep, status, hours, square footage, bedrooms, plan, renewal, 'their number', 'how do I reach them', etc.), aggregate (a simple company-wide fact across MANY/ALL clients: who owes the most, total/overall revenue, top N clients, a count, an average, a ranking, an invoice lookup by number), analyze (a company-wide question that needs COMPUTATION across periods or groups and names NO single client: compare one period vs another, month-over-month or year-over-year trend, overall collection rate, a percentage/ratio, average X by group), agent (an INVESTIGATIVE/ANOMALY question OR a company-wide SERVICE/OPERATIONAL fact needing a lookup across all clients: unusually large/small or abnormal invoices or balances, outliers, 'find clients/invoices that ...', 'anything unusual', why something happened; AND 'who did/performed the last service', 'who serviced us last', 'which technician did the most services', 'the most recent service date across all clients', 'how many services did <technician> do'), search (find a LIST of CLIENTS by description with NO specific client named, e.g. 'restaurants with roaches', 'clients in Dallas' — this is ONLY for locating clients; a 'who did / who performed / who serviced / which technician' question is NOT search, it is agent), open (ONLY when the user EXPLICITLY says open / go to / pull up / show me a named client's page and asks for NO field or value — a bare client name with a field word like 'number of X' or 'phone of X' is data, NOT open), nav (go to an app area like invoices or dashboard), none.\n" +
    "Fields: intent; client (the specific client name if exactly one is named, else \"\"); question (for data, the question rephrased to say 'this client'; else \"\").\n" +
    "Examples:\n" +
    "how much has Sonic paid => {\"intent\":\"data\",\"client\":\"Sonic\",\"question\":\"how much has this client paid in total\"}\n" +
    "what pests did Sonic have last visit => {\"intent\":\"data\",\"client\":\"Sonic\",\"question\":\"what pests were found on this client's most recent service\"}\n" +
    "compare what we billed Sonic to what they paid => {\"intent\":\"data\",\"client\":\"Sonic\",\"question\":\"this client's total billed amount and total amount paid\"}\n" +
    "what is Sonic's collection rate, paid versus billed => {\"intent\":\"data\",\"client\":\"Sonic\",\"question\":\"this client's total amount paid divided by total amount billed\"}\n" +
    "when did we last service Bijan => {\"intent\":\"data\",\"client\":\"Bijan\",\"question\":\"when was this client's most recent service date\"}\n" +
    "what is Sonic's phone number => {\"intent\":\"data\",\"client\":\"Sonic\",\"question\":\"this client's phone number\"}\n" +
    "number of client Acme => {\"intent\":\"data\",\"client\":\"Acme\",\"question\":\"this client's number\"}\n" +
    "what city is Burger King 056 in => {\"intent\":\"data\",\"client\":\"Burger King 056\",\"question\":\"this client's city and state\"}\n" +
    "open Acme => {\"intent\":\"open\",\"client\":\"Acme\",\"question\":\"\"}\n" +
    "who owes us the most money => {\"intent\":\"aggregate\",\"client\":\"\",\"question\":\"\"}\n" +
    "what is our total revenue this month => {\"intent\":\"aggregate\",\"client\":\"\",\"question\":\"\"}\n" +
    "list the top 5 clients by balance => {\"intent\":\"aggregate\",\"client\":\"\",\"question\":\"\"}\n" +
    "what is the total due of invoice 1101284 => {\"intent\":\"aggregate\",\"client\":\"\",\"question\":\"\"}\n" +
    "how does our revenue this year compare to last year => {\"intent\":\"analyze\",\"client\":\"\",\"question\":\"\"}\n" +
    "what is the month over month trend of collections => {\"intent\":\"analyze\",\"client\":\"\",\"question\":\"\"}\n" +
    "what is our overall collection rate, collected versus charged => {\"intent\":\"analyze\",\"client\":\"\",\"question\":\"\"}\n" +
    "are there any unusually large invoices => {\"intent\":\"agent\",\"client\":\"\",\"question\":\"\"}\n" +
    "which clients have an abnormal or unusual balance => {\"intent\":\"agent\",\"client\":\"\",\"question\":\"\"}\n" +
    "find anything unusual in our billing => {\"intent\":\"agent\",\"client\":\"\",\"question\":\"\"}\n" +
    "who did the last service => {\"intent\":\"agent\",\"client\":\"\",\"question\":\"\"}\n" +
    "who serviced us last => {\"intent\":\"agent\",\"client\":\"\",\"question\":\"\"}\n" +
    "which technician did the most services => {\"intent\":\"agent\",\"client\":\"\",\"question\":\"\"}\n" +
    "restaurants with a roach problem => {\"intent\":\"search\",\"client\":\"\",\"question\":\"\"}\n" +
    "open client Acme => {\"intent\":\"open\",\"client\":\"Acme\",\"question\":\"\"}\n" +
    "go to invoices => {\"intent\":\"nav\",\"client\":\"\",\"question\":\"\"}\n" +
    "Request: " + String(text).replace(/[\r\n"]/g, " ") + "\nJSON:";
  const raw = await generate(prompt, { num_predict: 110 });
  let j = {};
  try { const m = raw.match(/\{[\s\S]*\}/); j = JSON.parse(m ? m[0] : raw); } catch (e) {}
  return { intent: j.intent || "none", client: j.client || "", question: j.question || "" };
}
// LLM-GENERATED example requests, grounded in the live schema / a client's data
function parseIdeas(raw) {
  try { const m = raw.match(/\[[\s\S]*\]/); const a = JSON.parse(m ? m[0] : raw); return Array.isArray(a) ? a.filter(x => typeof x === "string" && x.length > 4 && x.length < 90).slice(0, 6) : []; } catch (e) { return []; }
}
let ideasCache = null;
async function ideas(clientId) {
  if (Number.isInteger(clientId)) {
    const idx = loadIndex();
    const mine = idx.filter(c => c.clientId === clientId);
    const nm = ((mine[0] || {}).clientName || ("client " + clientId)).split(/\s+--?\s+|\s-\s/)[0].trim();
    const ctx = mine.slice(0, 4).map(c => c.text).join(" | ") || ("Client " + nm);
    const prompt =
      "A pest-control CRM voice assistant answers about a client's: balance; amount charged; amount paid; last service date; pests found last visit; number of visits; address / phone / main contact; status; customer since. Given this client's data:\n" + ctx + "\n" +
      "Suggest 5 short, natural, DIFFERENT questions a manager would ask about " + nm + " (use the name " + nm + "), MIXING money (balance/charged/paid), service (last visit/pests/visit count), and profile (address/contact/status). Output ONLY a JSON array of strings.";
    return parseIdeas(await generate(prompt, { num_predict: 170 }));
  }
  // general — ground suggestions in REAL client names from the data (no placeholders like "Acme")
  const idx2 = loadIndex();
  const active = new Set();
  for (const c of idx2) if (c.kind === "service" && c.clientId != null) active.add(c.clientId); // clients with billing/service activity
  const allNames = [], seenN = new Set();
  for (const c of idx2) { if (c.kind === "client" && c.clientName && !seenN.has(c.clientId) && (active.size === 0 || active.has(c.clientId))) { seenN.add(c.clientId); allNames.push(c.clientName.split(/\s+--?\s+|\s-\s/)[0].trim()); } }
  const sample = [];
  for (let k = 0; k < 4 && allNames.length; k++) sample.push(allNames[Math.floor(Math.random() * allNames.length)]); // random real names each call -> fresh, actionable
  const ctx = await retrieve("client balance revenue collected charged service type pests ranking");
  const prompt =
    "A pest-control CRM voice assistant can now answer SOPHISTICATED questions, not just lookups. Categories:\n" +
    "- ANALYTICAL (computed across periods or groups): month-over-month collection trend; overall collection rate (collected vs charged) as a %; what share of revenue comes from the top clients; average balance by state or by service type; the spread/distribution of balances.\n" +
    "- INVESTIGATIVE / ANOMALY (multi-step digging): unusually large or abnormal invoices; clients whose balance is a statistical outlier; clients who paid far less than they were charged; anything unusual in the billing.\n" +
    "- COMPANY-WIDE reports: totals, counts, rankings, breakdowns by status / state / service type; how many clients with a given pest.\n" +
    "- ONE NAMED client (use a real name below): a sharper question like charged-vs-paid, collection rate, or pests on the last visit.\n" +
    "Using ONLY these tables/columns:\n" + ctx.join("\n") + "\n" +
    "Money collected = Amount_Received; charged = Service_Amount; balance = Latest_Balance; service type = webClients.Service_Type. Only the CURRENT year has data, so prefer month-to-month / by-group / top-vs-rest comparisons over year-over-year. " +
    "Real client names in the data: " + sample.join("; ") + ". When a suggestion names a client, use one of THESE exact names — NEVER 'Acme' or 'Client X'. " +
    "Suggest 6 CREATIVE, genuinely CHALLENGING requests a sharp owner or analyst would say out loud — interesting and specific, NOT generic. REQUIRE at least 2 INVESTIGATIVE/anomaly questions and at least 2 ANALYTICAL (trend / ratio / share / distribution) ones; at most 1 plain lookup; at most 1 naming a real client. Each a natural spoken sentence under 14 words. Output ONLY a JSON array of strings.";
  return parseIdeas(await generate(prompt, { num_predict: 340 }));
}
async function search(query, topK) {
  const idx = loadIndex();
  if (!idx.length) return [];
  const q = await embed(query);
  const scored = idx.map(c => ({ c: c, s: cosine(q, c.vector) })).sort((a, b) => b.s - a.s);
  const seen = new Set(), out = [];
  for (let i = 0; i < scored.length && out.length < (topK || 5); i++) {
    const c = scored[i].c; if (seen.has(c.clientId)) continue; seen.add(c.clientId);
    out.push({ clientId: c.clientId, clientName: c.clientName, kind: c.kind, snippet: (c.text || "").slice(0, 220), score: Number(scored[i].s.toFixed(3)) });
  }
  return out;
}

const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", ALLOW_ORIGIN);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (req.method === "GET" && req.url === "/health") { return res.end(JSON.stringify({ ok: true, model: LLM, embed: EMB, executor: EXECUTOR, sandbox: SANDBOX_URL ? "configured" : "off", analystModel: ANALYST_MODEL, plannerModel: PLANNER_MODEL, agentMaxSteps: AGENT_MAX_STEPS, learnedSkills: loadSkills().length, schemaFacts: loadSchemaFacts().length, indexed: loadIndex().length })); }
  if (req.method === "GET" && req.url.indexOf("/ideas") === 0) {
    (async () => {
      try {
        const cid = parseInt((req.url.split("clientId=")[1] || "").split("&")[0], 10);
        const list = await ideas(Number.isInteger(cid) ? cid : undefined);
        log({ ev: "ideas", clientId: Number.isInteger(cid) ? cid : null, n: list.length });
        res.end(JSON.stringify({ ideas: list }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ideas: [] })); }
    })();
    return;
  }
  if (req.method === "GET" && req.url.indexOf("/suggest") === 0) {
    try {
      const cid = parseInt((req.url.split("clientId=")[1] || "").split("&")[0], 10);
      if (!Number.isInteger(cid)) { res.statusCode = 400; return res.end(JSON.stringify({ error: "integer clientId required" })); }
      return res.end(JSON.stringify(suggest(cid)));
    } catch (e) { res.statusCode = 500; return res.end(JSON.stringify({ error: "suggest failed" })); }
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/route") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const { text } = JSON.parse(body || "{}");
        if (!text) { res.statusCode = 400; return res.end(JSON.stringify({ error: "text required" })); }
        const r = await route(text);
        log({ ev: "route", text: text, intent: r.intent, client: r.client });
        res.end(JSON.stringify(r));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ intent: "none" })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/search") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on("end", async () => {
      try {
        const { query, topK } = JSON.parse(body || "{}");
        if (!query) { res.statusCode = 400; return res.end(JSON.stringify({ error: "query required" })); }
        const results = await search(query, topK);
        log({ ev: "search", query: query, hits: results.length });
        res.end(JSON.stringify({ results: results }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "search failed" })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/resolve") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on("end", async () => {
      try {
        const { question, clientId } = JSON.parse(body || "{}");
        if (!question || !Number.isInteger(clientId)) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question + integer clientId required" })); }
        const out = await resolve(question, clientId);
        log({ ev: "resolve", question, clientId, rowCount: out.rowCount, sql: out.sql });
        res.end(JSON.stringify(out));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ reply: "Sorry, my brain hit an error." })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/resolve-client") {
    // Resolve a client by a PARTIAL name via token-AND on webClients.Name — guaranteed to surface the row if it
    // exists (e.g. "Burger King Rest 2494" -> "Burger King 056 ( rest # 2494) …"), independent of the CRM UI search.
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const q = String(JSON.parse(body || "{}").q || "");
        const STOP = { client: 1, clients: 1, customer: 1, customers: 1, account: 1, open: 1, find: 1, show: 1, the: 1, for: 1, please: 1, me: 1, to: 1, of: 1, an: 1 };
        const toks = q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(t => t && t.length >= 2 && !STOP[t]).slice(0, 8); // [a-z0-9] only, drop command/stop words -> safe to inline in LIKE
        if (!toks.length) return res.end(JSON.stringify({ results: [] }));
        const where = toks.map(t => "Name LIKE '%" + t + "%'").join(" AND ");
        const sql = "SELECT TOP 80 ID, Name FROM webClients WHERE " + where + " ORDER BY LEN(Name)"; // return the full set; the chat paginates with "Show more"
        const r = await jpost(EXECUTOR + "/exec-aggregate", { sql, question: "resolve client by name" });
        const rows = (r && r.rows) || [];
        log({ ev: "resolve-client", toks: toks.length, hits: rows.length });
        res.end(JSON.stringify({ results: rows.map(x => ({ id: x.ID, text: x.Name })) }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ results: [] })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/aggregate") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const { question } = JSON.parse(body || "{}");
        if (!question) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question required" })); }
        const out = await resolveAggregate(question);
        log({ ev: "aggregate", question, rowCount: out.rowCount, sql: out.sql });
        res.end(JSON.stringify(out));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ reply: "Sorry, I couldn't run that report." })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/analyze") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const b = JSON.parse(body || "{}"); const question = b.question, model = b.model;
        if (!question) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question required" })); }
        const client = (/^\d+$/.test(String(b.clientId))) ? { id: parseInt(b.clientId, 10), name: String(b.clientName || "").slice(0, 80) } : null;
        const out = await analyze(question, model, client);
        log({ ev: "analyze", question, model: out.model, sqls: out.sqls, ok: !out.error });
        res.end(JSON.stringify(out));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ reply: "Sorry, I couldn't run that analysis." })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/skill") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const { question } = JSON.parse(body || "{}");
        if (!question) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question required" })); }
        const out = await trySkill(question);
        log({ ev: "skill-endpoint", question, skill: out && out.skill });
        res.end(JSON.stringify(out || { skill: null }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "skill failed" })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/agent") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const b = JSON.parse(body || "{}"); const question = b.question, model = b.model;
        if (!question) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question required" })); }
        const client = (/^\d+$/.test(String(b.clientId))) ? { id: parseInt(b.clientId, 10), name: String(b.clientName || "").slice(0, 80) } : null;
        const out = await agent(question, model, { client: client });
        log({ ev: "agent", question, client: client && client.id, model: out.model, steps: out.steps, forced: !!out.forced });
        res.end(JSON.stringify(out));
      } catch (e) { log({ ev: "agent-error", error: String(e && e.stack || e && e.message || e).slice(0, 400) }); res.statusCode = 500; res.end(JSON.stringify({ reply: "Sorry, the agent hit an error.", detail: String(e && e.message || e).slice(0, 200) })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/induce") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", async () => {
      try {
        const { question } = JSON.parse(body || "{}");
        if (!question) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question required" })); }
        const out = await agent(question, null, { skipSkill: true });
        const uniq = [...new Set((out.trace || []).filter(t => t.action === "SQL" && !t.error && t.sql).map(t => t.sql))];
        const candidate = uniq.length ? await distillCandidate(question, uniq) : null;
        log({ ev: "induce", question, sqlCount: uniq.length, candidate: candidate && candidate.name });
        res.end(JSON.stringify({ answer: out.reply, sqlsUsed: uniq.length, candidate: candidate, note: candidate ? undefined : "could not consolidate into a single deterministic skill (likely needs JS/multi-step)" }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "induce failed", detail: String(e && e.message || e).slice(0, 200) })); }
    });
    return;
  }
  if (req.method === "GET" && req.url.replace(/\/$/, "") === "/skills") {
    return res.end(JSON.stringify({ approved: loadSkills(), candidates: readJsonArr(CANDIDATES_FILE) }));
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/skills/approve") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e3) req.destroy(); });
    req.on("end", () => {
      try {
        const { id } = JSON.parse(body || "{}");
        const cands = readJsonArr(CANDIDATES_FILE); const c = cands.find(x => x.id === id);
        if (!c) { res.statusCode = 404; return res.end(JSON.stringify({ error: "candidate not found" })); }
        const reg = readJsonArr(REGISTRY_FILE);
        if (!reg.some(s => s.name === c.name)) reg.push({ id: c.id, name: c.name, description: c.description, sql: c.sql, phrase_hint: c.phrase_hint, question: c.question, approved: new Date().toISOString() });
        writeJsonArr(REGISTRY_FILE, reg); writeJsonArr(CANDIDATES_FILE, cands.filter(x => x.id !== id)); _regMtime = -1;
        log({ ev: "skill-approved", name: c.name });
        res.end(JSON.stringify({ ok: true, approved: c.name, totalSkills: reg.length }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "approve failed" })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/skills/reject") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e3) req.destroy(); });
    req.on("end", () => {
      try {
        const { id } = JSON.parse(body || "{}");
        writeJsonArr(CANDIDATES_FILE, readJsonArr(CANDIDATES_FILE).filter(x => x.id !== id)); _regMtime = -1;
        res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "reject failed" })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/selftest") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on("end", async () => {
      let qs = [], n = 8, para = false;
      try { const b = JSON.parse(body || "{}"); if (Array.isArray(b.questions)) qs = b.questions.filter(x => typeof x === "string"); n = Math.min(20, Math.max(1, parseInt(b.n, 10) || 8)); para = !!b.paraphrase; } catch (e) {}
      if (!qs.length) { try { qs = await genTestQuestions(n); } catch (e) { qs = []; } }
      if (!qs.length) { res.statusCode = 500; return res.end(JSON.stringify({ error: "could not generate questions" })); }
      selfTest(qs, { paraphrase: para }).then(r => log({ ev: "selftest-done", total: r.length, holes: r.filter(x => x.flags && x.flags.length).length })).catch(e => log({ ev: "selftest-fail", error: String(e && e.message || e) }));
      res.end(JSON.stringify({ ok: true, started: qs.length, questions: qs, note: "self-test running in background (each question may run twice) — GET /selftest for the report" }));
    });
    return;
  }
  if (req.method === "GET" && req.url.replace(/\/$/, "") === "/selftest") {
    let rep = { note: "no self-test has been run yet" };
    try { rep = JSON.parse(fs.readFileSync(SKILLS_DIR + "/selftest_report.json", "utf8")); } catch (e) {}
    return res.end(JSON.stringify(rep));
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/audit") {
    scheduledAudit().then(s => log({ ev: "audit-manual-done", s })).catch(e => log({ ev: "audit-fail", error: String(e && e.message || e) }));
    return res.end(JSON.stringify({ ok: true, note: "audit running in background (regression + fresh discovery) — GET /audit for the report" }));
  }
  if (req.method === "GET" && req.url.replace(/\/$/, "") === "/audit") {
    let rep = { note: "no audit has run yet" }; try { rep = JSON.parse(fs.readFileSync(SKILLS_DIR + "/audit_report.json", "utf8")); } catch (e) {}
    return res.end(JSON.stringify(rep));
  }
  if (req.method === "GET" && req.url.replace(/\/$/, "") === "/regression") {
    return res.end(JSON.stringify({ count: loadRegression().length, cases: loadRegression() }));
  }
  if (req.method === "POST" && (req.url.replace(/\/$/, "") === "/regression/add" || req.url.replace(/\/$/, "") === "/schema/facts/add")) {
    const isFact = req.url.indexOf("schema") >= 0;
    let body = ""; req.on("data", c => { body += c; if (body.length > 4000) req.destroy(); });
    req.on("end", () => {
      try {
        const b = JSON.parse(body || "{}");
        if (isFact) {
          if (!b.fact) { res.statusCode = 400; return res.end(JSON.stringify({ error: "fact required" })); }
          const reg = readJsonArr(SCHEMA_FACTS_FILE);
          if (!reg.some(s => s.fact === b.fact)) reg.push({ id: "sf_add_" + reg.length, scope: String(b.scope || "manual").slice(0, 30), fact: String(b.fact).slice(0, 300), approved: new Date().toISOString() });
          writeJsonArr(SCHEMA_FACTS_FILE, reg); _sfMtime = -1;
          return res.end(JSON.stringify({ ok: true, totalFacts: reg.length }));
        }
        if (!b.question) { res.statusCode = 400; return res.end(JSON.stringify({ error: "question required" })); }
        const set = readJsonArr(REGRESSION_FILE);
        const c = { q: String(b.question).slice(0, 200) };
        if (Array.isArray(b.any)) c.any = b.any.map(String); else if (b.contains) c.contains = String(b.contains);
        if (!set.some(x => x.q === c.q)) set.push(c);
        writeJsonArr(REGRESSION_FILE, set); _regsetMtime = -1;
        res.end(JSON.stringify({ ok: true, totalCases: set.length }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "add failed" })); }
    });
    return;
  }
  if (req.method === "GET" && req.url.replace(/\/$/, "") === "/gaps") {
    let g = [];
    try { g = fs.readFileSync(SKILLS_DIR + "/gaps.jsonl", "utf8").trim().split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean).slice(-50).reverse(); } catch (e) {}
    return res.end(JSON.stringify({ count: g.length, gaps: g }));
  }
  if (req.method === "GET" && req.url.replace(/\/$/, "") === "/schema") {
    fetch(EXECUTOR + "/schema").then(r => r.json()).then(s => {
      const tables = Object.keys(s).map(t => ({ table: t, columns: (s[t] || []).length }));
      res.end(JSON.stringify({ tables, facts: loadSchemaFacts(), candidates: readJsonArr(SCHEMA_FACTS_CAND) }));
    }).catch(() => res.end(JSON.stringify({ tables: [], facts: loadSchemaFacts(), candidates: readJsonArr(SCHEMA_FACTS_CAND) })));
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/schema/refresh") {
    bustSchema();
    proposeSchemaFacts().then(r => log({ ev: "schema-refresh-done", proposed: r.proposed, dead: r.dead })).catch(e => log({ ev: "schema-refresh-fail", error: String(e && e.message || e) }));
    return res.end(JSON.stringify({ ok: true, note: "structural cache busted; null-profiling + fact proposal running in background — GET /schema shortly for new candidates" }));
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/schema/facts/approve") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e3) req.destroy(); });
    req.on("end", () => {
      try {
        const { id } = JSON.parse(body || "{}");
        const cands = readJsonArr(SCHEMA_FACTS_CAND), c = cands.find(x => x.id === id);
        if (!c) { res.statusCode = 404; return res.end(JSON.stringify({ error: "candidate not found" })); }
        const reg = readJsonArr(SCHEMA_FACTS_FILE);
        if (!reg.some(s => s.fact === c.fact)) reg.push({ id: c.id, scope: c.scope, fact: c.fact, approved: new Date().toISOString() });
        writeJsonArr(SCHEMA_FACTS_FILE, reg); writeJsonArr(SCHEMA_FACTS_CAND, cands.filter(x => x.id !== id)); _sfMtime = -1;
        log({ ev: "schema-fact-approved", fact: c.fact.slice(0, 80) });
        res.end(JSON.stringify({ ok: true, totalFacts: reg.length }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "approve failed" })); }
    });
    return;
  }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/schema/facts/reject") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e3) req.destroy(); });
    req.on("end", () => {
      try {
        const { id } = JSON.parse(body || "{}");
        writeJsonArr(SCHEMA_FACTS_CAND, readJsonArr(SCHEMA_FACTS_CAND).filter(x => x.id !== id));
        res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "reject failed" })); }
    });
    return;
  }
  res.statusCode = 404; res.end(JSON.stringify({ error: "not found" }));
});
server.listen(PORT, () => log({ ev: "up", port: PORT, model: LLM, embed: EMB, executor: EXECUTOR }));
// Systematic continuous self-audit: regression + fresh discovery on an interval (on-prem, no external cron).
if (AUDIT_INTERVAL_MS > 0) {
  setInterval(() => { scheduledAudit().catch(e => log({ ev: "audit-fail", error: String(e && e.message || e) })); }, AUDIT_INTERVAL_MS);
  log({ ev: "audit-scheduled", everyHours: +(AUDIT_INTERVAL_MS / 3600000).toFixed(1) });
}
