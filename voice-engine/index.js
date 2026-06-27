/* ============================================================================
   Plan Wise — Voice Read-Engine (sidecar)
   ----------------------------------------------------------------------------
   A tiny, dependency-free Node service that turns a natural-language utterance
   into a structured, *suggested* action. It does NOT touch the database and has
   NO privileges: it only returns {action} for the browser to execute under the
   user's own session (so all existing permissions still apply).

   Pipeline (the "good embedding" part):
     1. Embed the utterance (nomic-embed-text via Ollama).
     2. Embed the per-tenant capability/nav labels (cached) -> cosine similarity
        -> top-K candidate sections (this is the RAG retrieval).
     3. Ask the LLM (Qwen2.5, JSON-constrained) to pick ONE action from the
        retrieved candidates + the openClient tool, and fill its params.
     4. Return { reply, action: { type: 'nav'|'client'|'none', target?, query? } }.

   Env:
     OLLAMA_URL   (default http://pw-ollama:11434)
     LLM_MODEL    (default qwen2.5:1.5b)
     EMBED_MODEL  (default nomic-embed-text)
     PORT         (default 6060)
   ============================================================================ */
const http = require("http");

const OLLAMA = process.env.OLLAMA_URL || "http://pw-ollama:11434";
const LLM = process.env.LLM_MODEL || "qwen2.5:1.5b";
const EMB = process.env.EMBED_MODEL || "nomic-embed-text";
const PORT = parseInt(process.env.PORT || "6060", 10);
const TOPK = 6;

const embCache = new Map(); // label -> vector

async function ollama(path, body) {
  const r = await fetch(OLLAMA + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("ollama " + r.status);
  return r.json();
}
async function embed(text) {
  const d = await ollama("/api/embeddings", { model: EMB, prompt: text });
  return d.embedding || [];
}
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
async function embedLabels(labels) {
  const out = [];
  for (const l of labels) {
    if (!embCache.has(l)) { try { embCache.set(l, await embed(l)); } catch (e) { embCache.set(l, null); } }
    const v = embCache.get(l);
    if (v) out.push({ label: l, vec: v });
  }
  return out;
}

async function resolve(text, capabilities) {
  const labels = Array.isArray(capabilities) ? capabilities.slice(0, 60) : [];
  let candidates = labels;
  try {
    const q = await embed(text);
    const scored = (await embedLabels(labels)).map(x => ({ label: x.label, s: cosine(q, x.vec) }));
    scored.sort((a, b) => b.s - a.s);
    candidates = scored.slice(0, TOPK).map(x => x.label);
  } catch (e) { /* if embeddings fail, fall back to all labels */ }

  const sys =
    "You map a user utterance to exactly ONE action and reply with ONLY a JSON object.\n" +
    "Actions:\n" +
    "  navigate  -> {\"action\":\"navigate\",\"target\":\"<one of the SECTIONS below, verbatim>\"}\n" +
    "  openClient-> {\"action\":\"openClient\",\"query\":\"<customer/client name>\"}\n" +
    "  none      -> {\"action\":\"none\"}  (if it is neither)\n" +
    "Pick navigate only if the target clearly matches a SECTION. Use openClient when the user names a customer/client/account.\n" +
    "SECTIONS: " + JSON.stringify(candidates) + "\n" +
    "Examples: \"show invoices\" -> {\"action\":\"navigate\",\"target\":\"Invoices\"} ; " +
    "\"pull up acme corp\" -> {\"action\":\"openClient\",\"query\":\"acme corp\"}";
  const prompt = sys + "\nUtterance: \"" + String(text).slice(0, 300) + "\"\nJSON:";

  let action = { type: "none" }, raw = "{}";
  try {
    const d = await ollama("/api/generate", { model: LLM, format: "json", stream: false, options: { num_predict: 60, temperature: 0 }, prompt });
    raw = d.response || "{}";
    const o = JSON.parse(raw);
    if (o.action === "navigate" && o.target) action = { type: "nav", target: o.target };
    else if (o.action === "openClient" && o.query) action = { type: "client", query: o.query };
  } catch (e) { /* leave as none */ }

  let reply;
  if (action.type === "nav") reply = "Opening " + action.target + ".";
  else if (action.type === "client") reply = "Opening " + action.query + ".";
  else reply = "I'm not sure how to do that yet.";
  return { reply, action, candidates };
}

const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || "https://rbk.plan-wise.us";
const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  // CORS — only the Plan Wise app may call this; the engine has no DB access/privileges anyway.
  res.setHeader("Access-Control-Allow-Origin", ALLOW_ORIGIN);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
  if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
  if (req.method === "GET" && req.url === "/health") { res.end(JSON.stringify({ ok: true, model: LLM, embed: EMB })); return; }
  if (req.method === "POST" && req.url.replace(/\/$/, "") === "/resolve") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on("end", async () => {
      try {
        const { text, capabilities } = JSON.parse(body || "{}");
        if (!text) { res.statusCode = 400; res.end(JSON.stringify({ error: "no text" })); return; }
        const out = await resolve(text, capabilities);
        res.end(JSON.stringify(out));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: "engine", reply: "Sorry, I had trouble with that." })); }
    });
    return;
  }
  res.statusCode = 404; res.end(JSON.stringify({ error: "not found" }));
});
server.listen(PORT, () => console.log("voice-engine on :" + PORT + " -> LLM " + LLM + ", EMB " + EMB + " @ " + OLLAMA));
