/* ============================================================================
   Plan Wise — Voice Assistant v21 (out-of-box skills): date/time/calendar
   questions ("what's today's date", "how many days until July 4", "the date
   30 days from now") route to /ai/skill (deterministic, Node). Plus more
   analytics skills (underpayers, stats, ranking) reachable via the engine.
   v20 (compute + investigative routing): comparison/
   trend/ratio questions go to /ai/analyze; "unusual/abnormal/outlier" anomaly
   questions go to the agentic loop /ai/agent; simple questions stay on the fast
   SQL path. parse() detects these and the LLM router returns analyze/agent.
   v19 (refreshed help text: greeting, fallback,
   suggestion-chip and unsupported-browser hints now reflect real capabilities —
   balances, reports, invoices, search — and drop ALL placeholder client names.
   v17 (hands-free disambiguation: when several
   matches are offered, the assistant WAITS and accepts a spoken pick — by
   number ("the second one"), by name, or "cancel" — instead of talking past
   the choices. v16 invoice-number lookups; v15 full question taxonomy.
   v14 (rotating recommendations + more natural voice)
   v13: aggregate questions ("total revenue this month", "who owes the most",
   "top 5 clients by balance") now run as company-wide reports via /ai/aggregate
   and are spoken back — not refused.
   v12 (router fallback + cross-client handling)
   v12: if the fast name-extractor whiffs (e.g. "compare sonic", "most money"),
   the request is handed to the LLM router instead of failing — so complex
   phrasings resolve, and cross-client questions ("who owes the most") get a
   clear "I can only look at one client at a time" instead of a bogus lookup.
   v11 (LLM intent router understands any phrasing)
   v11: requests that aren't a clear command go to /ai/route — the GPU model
   returns {intent, client, question} and we dispatch: data question about a
   named client -> engine (digits/words), description -> search, etc. So
   "what pests did Sonic have" is answered, not just navigated. Plain
   "<things> with <attribute>" still takes the instant search path (no LLM).
   v10 (robust client-name extraction)
   v10: data questions extract the client name by removing ALL stopwords/verbs
   (token-level), so "how much has Sonic paid" -> "Sonic" (not "has sonic").
   v9 (search is the default — "find" is optional)
   v9: intent fallback — any descriptive request that isn't a clear command
   (nav / open client / balance question) is treated as a semantic search, so
   "restaurant with a roach problem" behaves exactly like "find a restaurant
   with a roach problem". Low-confidence matches are phrased tentatively.
   v8 (no cut-off + hands-free conversation loop)
   v8: (1) longer end-of-speech window so it never cuts you off mid-request;
       (2) after it answers, it speaks then automatically returns to listening
       for your next request (until you tap to stop or close) — no re-tapping.
   v7 (contextual suggestions + search + data Q)
   v7: shows tappable suggested questions — generic starters when idle, and
   client-specific ones (balance, last visit pests, paid-this-year…) whenever a
   client is opened (via voice, a search result, or window.PW_VA_SUGGEST(id)).
   v6: "find a restaurant with roaches", "which clients have mice", "clients on
   Main Street" -> /ai/search (bge-m3 vector search over clients + service
   history) -> reads back the best matches and offers to open one.
   v5: balance/billed/paid/owed/totals -> /ai/resolve (RAG -> Qwen-Coder SQL ->
   read-only executor -> spoken answer). Grid-reader kept as an offline fallback.
   ----------------------------------------------------------------------------
   (history) v4 (balance works across invoices + service tickets)
   ----------------------------------------------------------------------------
   Improvements over v1:
   - DOESN'T CUT YOU OFF: continuous recognition + a silence timer (~1.7s) so you
     can pause mid-sentence; it finalizes only after you actually stop.
   - HUMANIZED VOICE: picks a natural system voice, warmer pacing + phrasing,
     and pauses the mic while it speaks (so it never talks over / cuts itself).
   - SMARTER LOCAL PARSER: many more verbs/synonyms + better fuzzy matching.
   - LLM-READY: if window.PW_VOICE_LLM_URL is set, anything the local parser
     can't confidently handle is POSTed to that endpoint (the "read engine")
     which returns a structured action + a spoken reply. Until then it's local.

   Read-only actions only (navigate / open client). No writes. Self-replacing:
   safe to load over an older version.
   ============================================================================ */
(function () {
  "use strict";
  if (window.__pwVoiceVersion >= 49) return; window.__pwVoiceVersion = 49;
  // v16: invoice-number lookups ("total due of invoice 1101284") route to the cross-client engine.
  // v15: recommendations are now LLM-generated from live schema/client context (/ai/ideas),
  // shown instantly as static rotating chips then swapped for the generated ones.
  // remove any older instance's UI
  try { document.querySelectorAll(".pw-va__fab,.pw-va__panel").forEach(function (n) { n.remove(); }); } catch (e) {}

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var SILENCE_MS = 3500;          // wait this long after the user stops before acting (no cut-off, tolerates thinking pauses)
  var LLM_URL = window.PW_VOICE_LLM_URL || null;

  /* ---------- helpers ---------- */
  function el(t, c, h) { var e = document.createElement(t); if (c) e.className = c; if (h != null) e.innerHTML = h; return e; }
  function norm(s) { return (s || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim(); }
  function pick(a) { return a[Math.floor(0)] ; } // deterministic first (no Math.random need)

  /* ---------- humanized TTS ---------- */
  var voice = null;
  function loadVoice() {
    try {
      var vs = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
      // strongly prefer modern NEURAL voices (Edge "Online (Natural)", macOS Premium/Enhanced),
      // then good-quality named voices, then anything English.
      var prefs = [
        /online \(natural\)/i, /\bnatural\b/i, /\bneural\b/i,
        /\baria\b/i, /\bjenny\b/i, /\bemma\b/i, /\bava\b/i, /\bmichelle\b/i, /\bguy\b/i, /\bsonia\b/i, /\blibby\b/i,
        /premium/i, /enhanced/i, /\bsamantha\b/i, /\ballison\b/i, /\bzoe\b/i, /\bserena\b/i,
        /google us english/i, /google uk english female/i
      ];
      for (var i = 0; i < prefs.length; i++) { var v = vs.filter(function (x) { return /^en/i.test(x.lang) && prefs[i].test(x.name); })[0]; if (v) { voice = v; return; } }
      voice = vs.filter(function (x) { return /en-US/i.test(x.lang); })[0] || vs.filter(function (x) { return /^en/i.test(x.lang); })[0] || vs[0] || null;
    } catch (e) {}
  }
  if (window.speechSynthesis) { loadVoice(); window.speechSynthesis.onvoiceschanged = loadVoice; }
  var speaking = false;
  var convoMode = false;   // hands-free loop: keep listening between requests
  var resumeHook = null;   // assigned by buildUI; restarts the mic after a reply
  var pendingChoices = null; // {list, pick}: when set, the NEXT utterance is a pick (not a new command)
  function afterSpeak(onDone) { try { onDone && onDone(); } finally { if (convoMode && resumeHook) resumeHook(); } }
  function speak(text, onDone) {
    if (!window.speechSynthesis) { speaking = false; afterSpeak(onDone); return; }
    try { window.speechSynthesis.cancel(); } catch (e) {}
    // speak sentence-by-sentence: natural micro-pauses + avoids the Chrome long-text cutoff
    var chunks = (String(text).match(/[^.!?]+[.!?]*/g) || [String(text)]).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!chunks.length) { speaking = false; afterSpeak(onDone); return; }
    speaking = true;
    var i = 0, ended = false, wd = null;
    function finishAll() { if (ended) return; ended = true; clearTimeout(wd); speaking = false; try { window.speechSynthesis.cancel(); } catch (e) {} afterSpeak(onDone); }
    (function next() {
      clearTimeout(wd);
      if (i >= chunks.length) { finishAll(); return; }
      var chunk = chunks[i++], advanced = false;
      function adv() { if (advanced) return; advanced = true; clearTimeout(wd); next(); }
      try {
        var u = new SpeechSynthesisUtterance(chunk);
        if (voice) u.voice = voice;
        u.rate = 0.97; u.pitch = 1.0; u.volume = 1;   // calm, natural pacing
        u.onend = adv; u.onerror = adv;
        // Chrome intermittently DROPS onend (the utterance never "finishes"), so afterSpeak would never run and the
        // hands-free mic loop freezes. This watchdog advances anyway — the loop can never stall on a stuck utterance.
        wd = setTimeout(adv, Math.min(12000, 1400 + chunk.length * 90));
        window.speechSynthesis.speak(u);
      } catch (e) { finishAll(); }
    })();
  }
  var WARM = ["Sure", "Okay", "Got it", "On it", "Alright"]; // light, human prefix
  function warm() { return WARM[0]; }

  /* ---------- fuzzy ---------- */
  function score(a, b) {
    a = norm(a); b = norm(b); if (!a || !b) return 0;
    if (b.indexOf(a) !== -1 || a.indexOf(b) !== -1) return 0.92;
    var ta = a.split(" "), tb = b.split(" "), hit = 0;
    ta.forEach(function (t) { if (t.length > 1 && tb.indexOf(t) !== -1) hit++; });
    return hit / Math.max(ta.length, 1);
  }

  /* ---------- capability registry (nav from live tree) ---------- */
  function navItems() {
    var out = [];
    document.querySelectorAll(".mainTreeViewContainer span.fancytree-title").forEach(function (t) {
      var label = (t.textContent || "").trim(); if (label) out.push({ label: label, el: t });
    });
    return out;
  }
  function bestNav(phrase) {
    var best = null, bs = 0;
    navItems().forEach(function (it) { var s = score(phrase, it.label); if (s > bs) { bs = s; best = it; } });
    return bs >= 0.5 ? { item: best, conf: bs } : null;
  }

  /* ---------- intent parsing ---------- */
  var FILLER = /\b(please|could you|can you|would you|hey|um+|uh+|i want to|i wanna|i'd like to|let'?s|the|a|an|now|for me|go ahead and)\b/g;
  var OPEN = "(?:open|bring|bring up|pull up|show|show me|find|locate|switch to|go to|take me to|jump to|navigate to|load)";
  var CLIENT_RE = new RegExp("\\b" + OPEN + "?\\s*\\b(?:client|customer|account|profile of)\\s+(.+)", "i");
  var NAV_RE = new RegExp("\\b" + OPEN + "\\s+(.+)", "i");
  function cleanName(s) { return (s || "").replace(/\b(profile|page|up|record|account|please|now)\b/g, "").replace(/\s+/g, " ").trim(); }
  // stopwords removed when pulling a client name out of a data question (token-level, so "has"/"did"/etc. never stick to the name)
  var DATA_STOP = ("how much many what whats which who whose is are am be the a an of for on to in at by so far this that these those does do did done has have had been was were will get got give given gives tell show told know want need please can could would should may me my mine our ours us we you your they them their he she it its and or with about right currently today tonight now then total totals amount amounts balance balances owe owes owed owing outstanding due overdue bill billed billing invoice invoiced invoices paid pay payment payments payed receive received revenue charge charged spent spend sum credit credits debit account accounts client clients customer customers profile so far year years month months week weeks day days last latest recent recently").split(/\s+/).reduce(function (o, w) { o[w] = 1; return o; }, {});
  function extractName(t) { return (t || "").split(/\s+/).filter(function (w) { return w.length > 1 && !DATA_STOP[w]; }).join(" ").trim(); }
  // "current client", "this client", "them", "here" … -> the client currently open in the CRM, NOT a name to search
  function isCurrentRef(s) {
    var t = String(s || "").toLowerCase();
    return /\b(current|currently open|this|that|selected|active|present|the open)\s+(client|customer|account|profile|location|store|one)\b/.test(t)   // "current client" anywhere
        || /\b(them|theirs)\b/.test(t)
        || /^\s*(the |this )?(client|customer|profile)\s*$/.test(t);
  }

  function parse(text) {
    var t = norm(text).replace(FILLER, " ").replace(/\s+/g, " ").trim();
    if (/^(go|navigate|take me)?\s*(back|previous)$/.test(t)) return { kind: "system", op: "back" };
    if (/^(refresh|reload)$/.test(t)) return { kind: "system", op: "reload" };
    if (/^(home|dashboard)$/.test(t)) return { kind: "nav-find", phrase: "home" };
    // --- date / time / calendar -> deterministic utility skill ---
    if (/\b(today'?s date|what(?:'s| is)?( the)? (date|day)( today)?|what day is it|day of (the )?week|what time is it|current (date|time)|how many days (until|till|since|to|from)|days (until|till|since|between)|(date|day)\b.*(from now|from today|ago)|weeks? (from now|ago)|months? (from now|ago))\b/.test(t)) return { kind: "skill", phrase: text };
    // --- invoice-number lookup (global, not client-scoped) -> cross-client engine ---
    if (/\binvoice\b/.test(t) && /\b\d{3,}\b/.test(t)) return { kind: "aggregate", phrase: text };
    // --- investigative / ANOMALY questions -> router (returns "agent" -> multi-step loop) ---
    if (/\b(unusual|unusually|abnormal|anomal|outlier|outliers|suspicious|strange|weird|odd|out of the ordinary|stands? out)\b/.test(t)) return { kind: "route", phrase: text.trim() };
    // --- cross-period comparisons / trends / ratios -> router (returns "analyze") ---
    if (/\b(compare|compared to|versus|vs|trend|trending|over time|month over month|year over year|quarter over quarter|growth|collection rate|ratio|percentage|percent of|median)\b/.test(t)) return { kind: "route", phrase: text.trim() };
    // --- static complex data questions (balance, billed, paid, owed, totals…) -> AI engine ---
    if (/\b(balance|owe|owes|owing|outstanding|due|how much|how many|total|totals|billed|invoiced|invoice|invoices|paid|payment|payments|amount|revenue|charged|spent|owed|sum|number|phone|cell|mobile|fax|e-?mail|email|address|street|city|state|zip|zipcode|contact|ein|tax|account|restaurant|hours|footage|square|bedroom|bedrooms|bathroom|bathrooms|garage|medical|technician|frequency|renewal|located|location|reach|status|plan|profile|service type|business type|how often|sales rep|square feet|billing|fee|fees|station|stations|lights|misters|fiscal|annual|recurring|subdivision|setup|services)\b/.test(t)) {
      var who = extractName(t);
      return { kind: "data", query: who, full: text };
    }
    // --- semantic search (find clients/services by description) -> vector engine ---
    if (/\b(find|search|look for|looking for|which client|which customer|who has|who had|clients with|customers with|any client|anyone with|show me clients)\b/.test(t)) {
      var sq = text.replace(/^\s*(please\s+|can you\s+|could you\s+|hey\s+)?(find( me)?|search( for)?|look(ing)? for|show me|which|who (has|had))\b\s*/i, "").trim() || text;
      return { kind: "search", query: sq };
    }
    var m = t.match(CLIENT_RE);
    if (m && cleanName(m[1])) return { kind: "client", query: cleanName(m[1]) };
    m = t.match(NAV_RE);
    if (m) { var n = bestNav(m[1]); if (n) return { kind: "nav", target: n.item, conf: n.conf }; return { kind: "nav-find", phrase: m[1] }; }
    var n2 = bestNav(t);
    if (n2 && n2.conf >= 0.6) return { kind: "nav", target: n2.item, conf: n2.conf };
    // Descriptive statement (NOT a question) with a relation word -> instant search, no LLM.
    // "restaurant with a roach problem" == "find a restaurant with a roach problem".
    if (!/^(what|whats|when|how|which|does|do|did|is|are|has|have|had|who|whose|tell|show|give)\b/.test(t) && /\b(with|without|in|near|on|around|having|serviced by)\b/.test(t)) {
      return { kind: "search", query: text.trim() };
    }
    // Anything else with substance -> LLM intent router (e.g. "what pests did Sonic have").
    if (t && t.split(" ").filter(Boolean).length >= 2) return { kind: "route", phrase: text.trim() };
    return { kind: "unknown", phrase: t };
  }

  /* ---------- execution ---------- */
  /* ---------- TOKEN-AND client matching ----------
     A partial name like "Burger King 3 FLT" or "Burger King Rest 9983" must resolve to the ONE client whose full
     name "Burger King 005 (Rest #9983) (new)/3 FLT" contains ALL of those significant tokens — even though they
     aren't contiguous. Distinctive tokens (numbers like 9983, codes like FLT) MUST be present; if several full
     names match they are different locations -> disambiguate (the 5-digit ID tells them apart). */
  var CLIENT_STOP = { client: 1, clients: 1, customer: 1, customers: 1, account: 1, open: 1, find: 1, show: 1, the: 1, an: 1, for: 1, please: 1, me: 1, to: 1, of: 1 };
  function clientTokens(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(function (t) { return t && !CLIENT_STOP[t]; }); }
  function clientTokenScore(query, name) {
    var qt = clientTokens(query); if (!qt.length) return 0;
    var nstr = " " + clientTokens(name).join(" ") + " ";
    var matched = 0, dTot = 0, dHit = 0;
    qt.forEach(function (t) {
      var hit = nstr.indexOf(" " + t + " ") >= 0 || (t.length >= 3 && nstr.indexOf(t) >= 0); // short tokens (e.g. "3") must match as a whole word, not inside "9983"
      var distinct = /\d/.test(t) || t.length >= 4;            // numbers + longer codes are the disambiguators
      if (distinct) { dTot++; if (hit) dHit++; }
      if (hit) matched++;
    });
    if (dTot && dHit < dTot) return 0;                          // a distinctive token (9983 / FLT) missing -> wrong client
    return matched / qt.length;
  }
  function pickClient(query, results) {
    var scored = (results || []).map(function (r) { return { r: r, s: clientTokenScore(query, r.text || r.name || "") }; })
      .filter(function (x) { return x.s > 0; }).sort(function (a, b) { return b.s - a.s; });
    if (!scored.length) return null;
    var fulls = scored.filter(function (x) { return x.s >= 0.999; });
    if (fulls.length === 1) return { match: fulls[0].r };       // exactly one complete match -> open it
    if (fulls.length > 1) return { ambiguous: fulls.map(function (x) { return x.r; }) }; // many locations -> show ALL (the chooser paginates)
    if (scored.length === 1) return { match: scored[0].r };
    return { ambiguous: scored.slice(0, 50).map(function (x) { return x.r; }) };
  }
  async function getClients(term) {
    try { var d = await (await fetch("/DynamicForms/GetClients?q=" + encodeURIComponent(term) + "&page=1", { headers: { "X-Requested-With": "XMLHttpRequest" } })).json(); return (d && d.results) || []; }
    catch (e) { return []; }
  }
  async function fetchClientCandidates(query) {
    var qt = clientTokens(query);
    // query GetClients with the MOST distinctive token first (a long number like 9983, else a long word) so the
    // right row is in the candidate pool even when the chain (e.g. many Burger Kings) overflows page 1.
    var distinct = qt.filter(function (t) { return /\d/.test(t) && t.length >= 3; }).sort(function (a, b) { return b.length - a.length; })[0]
                || qt.filter(function (t) { return t.length >= 4; }).sort(function (a, b) { return b.length - a.length; })[0] || "";
    var terms = []; [query, qt.slice(-2).join(" "), distinct, qt.slice(0, 2).join(" ")].forEach(function (t) { t = (t || "").trim(); if (t && terms.indexOf(t) < 0) terms.push(t); });
    var seen = {}, all = [];
    for (var i = 0; i < terms.length && all.length < 60; i++) {
      var res = await getClients(terms[i]);
      res.forEach(function (x) { if (x && x.id != null && !seen[x.id]) { seen[x.id] = 1; all.push(x); } });
    }
    return all;
  }
  // unified resolver -> {match} | {ambiguous:[...]} | null. Primary source is the engine's token-AND SQL resolver
  // (/ai/resolve-client) — guaranteed to surface the exact row (e.g. "Burger King Rest 2494" -> the 2494 store)
  // even when the CRM UI search / semantic search miss it; supplemented by the permission-scoped GetClients.
  async function resolveClientSmart(query) {
    var cands = [], seen = {};
    try {
      var d = await (await fetch("/ai/resolve-client", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify({ q: query }) })).json();
      ((d && d.results) || []).forEach(function (x) { if (x && x.id != null && !seen[x.id]) { seen[x.id] = 1; cands.push(x); } });
    } catch (e) {}
    if (cands.length !== 1) {
      try { (await fetchClientCandidates(query)).forEach(function (x) { if (x && x.id != null && !seen[x.id]) { seen[x.id] = 1; cands.push(x); } }); } catch (e) {}
    }
    return cands.length ? pickClient(query, cands) : null;
  }
  function openClient(query) {
    setStatus("Looking up “" + query + "”…");
    resolveClientSmart(query).then(function (p) {
      if (!p) { reply("I couldn't find anyone matching " + query + "."); return; }
      if (p.ambiguous) { renderChoices(p.ambiguous, query); return; }
      go(p.match);
    }).catch(function () { setStatus("Couldn’t reach client search."); });
    function go(c) { var name = c.text.split(" - ")[0]; setActiveClient(c); reply(warm() + ", opening " + name + ".", function () { try { switchToClient(c.id); } catch (e) {} }); }
    window.__pwGo = go;
  }
  function doNav(item) { reply(warm() + ", opening " + item.label + ".", function () { try { item.el.click(); } catch (e) {} }); }
  function doSystem(op) {
    if (op === "back") return reply("Going back.", function () { history.back(); });
    if (op === "reload") return reply("Refreshing.", function () { location.reload(); });
  }

  // --- nav-tree helpers (find the form behind a menu item) ---
  function navTitleEl(re) {
    var els = Array.prototype.slice.call(document.querySelectorAll(".mainTreeViewContainer span.fancytree-title"));
    for (var i = 0; i < els.length; i++) { if (re.test(els[i].textContent || "")) return els[i]; }
    return null;
  }
  function navFormId(el) { try { return (window.jQuery && jQuery.ui && jQuery.ui.fancytree) ? jQuery.ui.fancytree.getNode(el).key : null; } catch (e) { return null; } }
  function fmtMoney(v) { var n = parseFloat(String(v).replace(/,/g, "")); if (isNaN(n)) return null; return "$" + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  // --- STATIC QUESTION: client balance ("what's the balance for client X") ---
  async function answerBalance(query) {
    setStatus("Looking up " + query + "'s balance…");
    var client, name = query;
    var p = await resolveClientSmart(query);
    if (!p) { reply("I couldn't find a client called " + query + "."); return; }
    client = p.match || (p.ambiguous && p.ambiguous[0]);   // token-AND best match; for a balance lookup take the strongest
    if (!client) { reply("I couldn't find a client called " + query + "."); return; }
    name = client.text.split(" - ")[0];

    // make the client current so its figures are in scope (the app helper adds the CSRF token)
    try { await fetchPostFormData("/DynamicForms/ClientChanged", { id: client.id }); } catch (e) {}

    // Read the balance from whatever financial grid the client actually has.
    // Invoices first (covers most billed clients), then Service Tickets — so it
    // works for far more than just clients that happen to have service tickets.
    var token = (document.querySelector('meta[name="csrf-token"]') || {}).content || "";
    async function readGrid(navRe, urlBase) {
      var el = navTitleEl(navRe); var fid = el ? navFormId(el) : null;
      if (!fid) return null;
      try {
        var g = await (await fetch(urlBase + fid + "?byClientFilter=CurrentClientServiceTickets&invoiceStatus=&invoiceDate=", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", "X-CSRF-TOKEN": token },
          body: JSON.stringify({ requiresCounts: true, skip: 0, take: 1, where: [], sorted: [] })
        })).json();
        var sums = (g && g.summaries) || [];
        // prefer the actual amount-due/outstanding field over a generic "balance"
        var b = sums.filter(function (s) { return /(balance.?due|amount.?due|outstanding|total.?due)/i.test(s.fieldName || ""); })[0]
             || sums.filter(function (s) { return /\bdue\b/i.test(s.fieldName || ""); })[0]
             || sums.filter(function (s) { return /balance/i.test(s.fieldName || ""); })[0];
        return { el: el, value: b ? b.value : null };
      } catch (e) { return null; }
    }

    var openEl = null, money = null;
    var srcs = [["/Invoicing/GetInvoicesGridRows/", /invoice/i], ["/Invoicing/GetServiceTicketGridRows/", /service ticket/i]];
    for (var i = 0; i < srcs.length; i++) {
      var r = await readGrid(srcs[i][1], srcs[i][0]);
      if (r && r.el && !openEl) openEl = r.el;
      if (r && r.value != null) { money = fmtMoney(r.value); if (money) break; }
    }
    if (money) reply(name + "'s outstanding balance is " + money + ".", function () { if (openEl) openEl.click(); });
    else reply("Opening " + name + "'s account — their balance is on screen.", function () { if (openEl) openEl.click(); });
  }

  /* ---------- resolve a client name -> id (permission-scoped GetClients) ---------- */
  async function resolveClient(query) {
    var p = await resolveClientSmart(query);   // token-AND matching: "Burger King 3 FLT" -> the one full name with all tokens
    if (!p) return null;
    if (p.ambiguous) return { ambiguous: p.ambiguous };
    return p.match;
  }

  /* ---------- STATIC COMPLEX QUESTION via the agentic /ai/resolve engine ---------- */
  async function answerData(query, full, fromRouter) {
    var curRef = isCurrentRef(query) || isCurrentRef(full);       // "current/this client" ANYWHERE -> the open client, not a name to search
    if (curRef) query = "";
    if (!query) {
      if (curRef || !activeClient) { try { await detectCurrentClient(); } catch (e) {} }   // refresh the open client (authoritative from the CRM)
      if (activeClient) return askEngine(full || "", { id: activeClient.id, text: activeClient.text }); // scope to the open client
      if (curRef) { reply("No client is open right now — open a client in the CRM first, then ask about the current client."); return; }  // never fall to search for a self-reference
      if (fromRouter) { reply("I couldn't tell which client you meant — name the client, or open one first."); return; }
      return askRouter(full || "");
    }
    setStatus("Looking up " + query + "…");
    var c = await resolveClient(query);
    // quick extractor missed (e.g. "compare sonic") -> let the LLM router re-read the request; guard against re-looping
    if (!c) { if (fromRouter) { reply("I couldn't find a client called " + query + "."); return; } return askRouter(full || query); }
    if (c.ambiguous) {
      presentChoices("I found " + (c.ambiguous || []).length + " matches — pick one (say the number or the name):", c.ambiguous, function (x) { return x.text; }, function (x) { askEngine(full, x); });
      return;
    }
    askEngine(full, c);
  }
  function askEngine(question, client) {
    var name = client.text.split(" - ")[0];
    var cid = parseInt(client.id, 10);
    if (!(cid >= 0)) { reply("I couldn't identify " + name + "'s account."); return; }
    setActiveClient(client);
    setStatus("Working out " + name + "'s numbers…");
    fetch("/ai/resolve", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify({ question: question, clientId: cid }) })
      .then(function (r) { return r.json(); })
      .then(function (a) { reply((a && a.reply) || ("I couldn't find that for " + name + "."), null, a && a.rows); })
      .catch(function () { reply("Sorry, I couldn't reach the engine just now — please try again in a moment."); });
  }

  /* ---------- SEMANTIC SEARCH via the vector engine (/ai/search) ---------- */
  function shortName(n) { return (n || "").split(/\s+--?\s+|\s-\s/)[0].replace(/\s+/g, " ").trim() || n; }
  // attach the currently-open client so the backend can scope "this client / their / them" questions
  function withClient(o) { if (activeClient && parseInt(activeClient.id, 10) >= 0) { o.clientId = activeClient.id; o.clientName = shortName(activeClient.text); } return o; }
  // authoritative current client from the CRM's currentManager (server session), via the existing endpoint
  async function detectCurrentClient() {
    try {
      var name = await (await fetch("/DynamicForms/GetCurrentClientName", { headers: { "X-Requested-With": "XMLHttpRequest" } })).text();
      name = (name || "").replace(/^\s*"|"\s*$/g, "").trim();       // action returns a bare/quoted string
      if (!name) { activeClient = null; return null; }              // no client selected
      var p = await resolveClientSmart(name);                       // robust token-AND resolve of the open client's name
      var hit = p && (p.match || (p.ambiguous && p.ambiguous[0]));
      if (hit && parseInt(hit.id, 10) >= 0) { activeClient = { id: parseInt(hit.id, 10), text: hit.text || name }; return activeClient; }
      return activeClient;   // keep any prior value rather than dropping it on a transient miss
    } catch (e) {}
  }
  function clientShort(t) { return String(t || "").split("  --")[0].split(" - ")[0].trim() || t; }
  function askSearch(query) {
    // A partial client NAME (store #, account #, distinctive token) -> resolve PRECISELY first; only a genuinely
    // descriptive search ("restaurants with roaches") should fall through to the semantic engine.
    resolveClientSmart(query).then(function (p) {
      if (p && p.match) { var c = p.match; setActiveClient(c); reply("Opening " + clientShort(c.text) + ".", function () { try { switchToClient(c.id); } catch (e) {} }); return; }
      if (p && p.ambiguous && p.ambiguous.length) {
        presentChoices("I found " + p.ambiguous.length + " matches — which one?", p.ambiguous, function (c) { return c.text; }, function (c) { setActiveClient(c); reply("Opening " + clientShort(c.text) + ".", function () { try { switchToClient(c.id); } catch (e) {} }); });
        return;
      }
      semanticSearch(query); // no client-name match -> descriptive/semantic search
    }).catch(function () { semanticSearch(query); });
  }
  function semanticSearch(query) {
    setStatus("Searching for " + query + "…");
    fetch("/ai/search", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify({ query: query, topK: 40 }) })
      .then(function (r) { return r.json(); })
      .then(function (a) {
        var res = (a && a.results) || [];
        if (!res.length) { reply("I couldn't find anything matching that."); return; }
        var topName = shortName(res[0].clientName);
        var weak = (res[0].score || 0) < 0.45; // low-confidence fallback match -> phrase tentatively
        var say = weak
          ? "I'm not fully sure what you meant, but the closest is " + topName + ". Tap one if it's right."
          : "I found " + res.length + (res.length === 1 ? " match: " + topName + "." : " matches. Closest is " + topName + ". Tap one to open it.");
        presentChoices(say, res,
          function (c) { return shortName(c.clientName) || ("client " + c.clientId); },
          function (c) { var nm = shortName(c.clientName) || ("client " + c.clientId); setActiveClient({ id: c.clientId, text: c.clientName }); reply("Opening " + nm + ".", function () { try { switchToClient(c.clientId); } catch (e) {} }); },
          { html: true, titleFn: function (c) { return c.snippet; } });
      })
      .catch(function () { reply("Sorry, I couldn't reach the search engine."); });
  }

  /* ---------- CROSS-CLIENT REPORT via /ai/aggregate ---------- */
  function askAggregate(text) {
    setStatus("Running the report…");
    fetch("/ai/aggregate", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(withClient({ question: text })) })
      .then(function (r) { return r.json(); })
      .then(function (a) { reply((a && a.reply) || "I couldn't run that report.", null, a && a.rows); })
      .catch(function () { reply("Sorry, I couldn't run that report."); });
  }

  /* ---------- DETERMINISTIC SKILLS (date/time/calendar + analytics) via /ai/skill ---------- */
  function askSkill(text) {
    setStatus("One moment…");
    fetch("/ai/skill", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(withClient({ question: text })) })
      .then(function (r) { return r.json(); })
      .then(function (a) { if (a && a.reply) reply(a.reply, null, a.rows); else askRouter(text); })
      .catch(function () { askRouter(text); });
  }

  /* ---------- COMPUTED ANALYSIS (comparisons, trends, ratios) via /ai/analyze ---------- */
  function askAnalyze(text) {
    setStatus("Crunching the numbers…");
    fetch("/ai/analyze", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(withClient({ question: text })) })
      .then(function (r) { return r.json(); })
      .then(function (a) { reply((a && a.reply) || "I couldn't work that out.", null, a && a.rows); })
      .catch(function () { reply("Sorry, I couldn't run that analysis."); });
  }

  /* ---------- INVESTIGATIVE / ANOMALY questions via the agentic loop /ai/agent (slow; multi-step) ---------- */
  function askAgent(text) {
    setStatus("Digging into that — this one takes a moment…");
    fetch("/ai/agent", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(withClient({ question: text })) })
      .then(function (r) { return r.json(); })
      .then(function (a) { reply((a && a.reply) || "I couldn't reach a clear answer on that.", null, a && a.rows); })
      .catch(function () { reply("Sorry, I couldn't finish that investigation."); });
  }

  /* ---------- LLM intent router (understands any phrasing) -> dispatch ---------- */
  function askRouter(text) {
    setStatus("Thinking…");
    fetch("/ai/route", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify({ text: text }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.intent === "aggregate") return askAggregate(text);
        if (j && j.intent === "analyze") return askAnalyze(text);
        if (j && j.intent === "agent") return askAgent(text);
        if (j && j.intent === "data" && j.client) return answerData(j.client, j.question || text, true);
        if (j && j.intent === "open" && j.client) return openClient(j.client);
        if (j && j.intent === "nav") { var n = bestNav((j.client || text).replace(/^(go to|open|navigate to|show me|show)\s+/i, "")); if (n) return doNav(n.item); }
        return askSearch(text); // default: treat as a search
      })
      .catch(function () { askSearch(text); });
  }

  function handle(text) {
    if (!text || !text.trim()) return;
    text = text.trim();
    clearSuggest();          // user is acting — drop the recommended-question chips
    addMsg("user", text);   // every command/question shows as a user bubble
    // Form-mode + form commands (edit row / add record wizard / debug form) take priority.
    if (formCommand(text)) return;
    // If we just offered choices, interpret this utterance as the user's PICK first.
    if (pendingChoices && pendingChoices.list && pendingChoices.list.length) {
      var pk = matchChoice(text, pendingChoices.list);
      if (pk === -2) { clearChoices(); reply("Okay, cancelled. What else?"); return; }
      if (pk >= 0) { var item = pendingChoices.list[pk], act = pendingChoices.pick; clearChoices(); act(item); return; }
      clearChoices(); // not a pick -> fall through and treat as a fresh command
    }
    var intent = parse(text);
    if (intent.kind === "route") return askRouter(intent.phrase);
    if (intent.kind === "skill") return askSkill(intent.phrase || text);
    if (intent.kind === "aggregate") return askAggregate(intent.phrase || text);
    if (intent.kind === "search") return askSearch(intent.query);
    if (intent.kind === "data") return answerData(intent.query, intent.full);
    if (intent.kind === "client") return openClient(intent.query);
    if (intent.kind === "nav") return doNav(intent.target);
    if (intent.kind === "system") return doSystem(intent.op);
    if (intent.kind === "nav-find") { var n = bestNav(intent.phrase); if (n) return doNav(n.item); }
    // Not confidently handled locally -> hand to the LLM "read engine" if configured
    if (LLM_URL) return askLLM(text);
    reply("I can look up a client’s balance, payments, last service or pests, run company-wide reports, find an invoice, search, and navigate. Try “who owes us the most”, “go to invoices”, or name a client and ask for their balance.");
  }

  /* ---------- LLM "read engine" fallback (server-side; optional) ---------- */
  function askLLM(text) {
    setStatus("Thinking…");
    var caps = navItems().map(function (i) { return i.label; });
    fetch(LLM_URL, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify({ text: text, capabilities: caps }) })
      .then(function (r) { return r.json(); })
      .then(function (a) {
        // expected: { reply, action: { type:'nav'|'client'|'none', target?, query? }, needsConfirm? }
        var say = (a && a.reply) || "Done.";
        if (a && a.action && a.action.type === "client" && a.action.query) return reply(say, function () { openClient(a.action.query); });
        if (a && a.action && a.action.type === "nav" && a.action.target) { var n = bestNav(a.action.target); if (n) return reply(say, function () { doNav(n.item); }); }
        reply(say);
      })
      .catch(function () { reply("Sorry, my brain isn’t reachable right now."); });
  }

  /* ---------- UI ---------- */
  var panel, statusEl, transcriptEl, choicesEl, suggEl, inputEl, fab, micBtn;
  var activeClient = null;
  function setActiveClient(c) {
    if (!c || !(parseInt(c.id, 10) >= 0)) return;
    activeClient = { id: parseInt(c.id, 10), text: c.text || ("client " + c.id) };
    if (panel && panel.classList.contains("pw-va--open")) { fetchSuggest(); fetchIdeas(); }
  }
  window.PW_VA_SUGGEST = function (id, name) { setActiveClient({ id: id, text: name }); }; // app can notify us when a client opens
  // Chat mode: DYNAMIC recommended questions only (LLM-generated, grounded in live schema / open
  // client) — no static STARTER_POOL. Rendered as tappable chips pinned at the bottom of the thread.
  function clearSuggest() { if (suggEl && suggEl.parentNode) suggEl.parentNode.removeChild(suggEl); suggEl = null; }
  function renderSuggest(label, items, runner) {
    if (!threadEl) return; clearSuggest(); if (!items || !items.length) return;
    suggEl = el("div", "pw-va__suggest");
    var h = el("div", "pw-va__suggesth"); h.textContent = label || "Recommended:"; suggEl.appendChild(h);
    items.slice(0, 5).forEach(function (q) {
      var b = el("button", "pw-va__suggchip"); b.textContent = q;
      b.onclick = function () { clearSuggest(); lastInputVoice = false; runner(q); };
      suggEl.appendChild(b);
    });
    threadEl.appendChild(suggEl); scrollThread();
  }
  function starters() {} // intentionally empty — no static questions
  function fetchIdeas() {
    if (!panel || !panel.classList.contains("pw-va--open")) return;
    fetch("/ai/ideas" + (activeClient ? "?clientId=" + activeClient.id : ""), { headers: { "X-Requested-With": "XMLHttpRequest" } })
      .then(function (r) { return r.json(); })
      .then(function (d) { var list = (d && d.ideas) || []; if (list.length) renderSuggest(activeClient ? ("Ask about " + shortName(activeClient.text) + ":") : "Recommended questions:", list, function (q) { handle(q); }); })
      .catch(function () {});
  }
  function fetchSuggest() {
    if (!activeClient) return fetchIdeas();
    fetch("/ai/suggest?clientId=" + activeClient.id, { headers: { "X-Requested-With": "XMLHttpRequest" } })
      .then(function (r) { return r.json(); })
      .then(function (d) { var s = (d && d.suggestions) || []; if (s.length) renderSuggest("Ask about " + (d.clientName || shortName(activeClient.text)) + ":", s, function (q) { askEngine(q, activeClient); }); else fetchIdeas(); })
      .catch(function () { fetchIdeas(); });
  }
  var WELCOMED = false;
  function welcome() {
    if (WELCOMED || !threadEl || threadEl.children.length) return; WELCOMED = true;
    addMsg("assistant", "Hi — ask me anything about your clients and billing: balances, collections, totals, reports, or find a client by name. Type below, or tap the mic to talk.");
  }
  var threadEl, typingEl, sendBtn, lastInputVoice = false;
  // --- session memory: persist the conversation in localStorage for 24h, then auto-expire ---
  var chatLog = [], CHAT_KEY = "pwVaChat_v1", CHAT_TTL = 24 * 3600 * 1000, restoring = false;
  function persistChat() { try { localStorage.setItem(CHAT_KEY, JSON.stringify({ ts: Date.now(), msgs: chatLog.slice(-120) })); } catch (e) {} }
  function restoreChat() {
    try {
      var raw = localStorage.getItem(CHAT_KEY); if (!raw) return;
      var d = JSON.parse(raw);
      if (!d || !d.ts || (Date.now() - d.ts) > CHAT_TTL || !Array.isArray(d.msgs)) { localStorage.removeItem(CHAT_KEY); return; } // expired -> delete
      restoring = true;
      d.msgs.forEach(function (m) { addMsg(m.role, m.text); if (m.rows) { try { var v = renderData(m.rows); if (v && threadEl) threadEl.appendChild(v); } catch (e) {} } });
      restoring = false; chatLog = d.msgs.slice(); scrollThread();
    } catch (e) { restoring = false; }
  }
  function scrollThread() { if (threadEl) threadEl.scrollTop = threadEl.scrollHeight; }
  function addMsg(role, text) {
    if (!threadEl) return null;
    var m = el("div", "pw-va__msg pw-va__msg--" + role); m.textContent = text;
    threadEl.appendChild(m); scrollThread();
    if (!restoring) { chatLog.push({ role: role, text: text }); persistChat(); }
    return m;
  }
  function setTyping(on) { if (typingEl) typingEl.style.display = on ? "flex" : "none"; scrollThread(); }
  function setStatus(s) { setTyping(!!s); }                              // transient progress -> typing indicator
  function setTranscript(s) { if (inputEl && s != null) inputEl.value = s; } // live speech fills the input box
  // --- rich rendering: a table (+ bar-chart toggle) when the answer carries structured rows ---
  function vIsNum(v) { return v !== null && v !== "" && v !== undefined && !isNaN(parseFloat(String(v).replace(/[$,%\s]/g, ""))); }
  function vNum(v) { return parseFloat(String(v).replace(/[$,%\s]/g, "")) || 0; }
  function prettyCol(c) { return String(c).replace(/_/g, " ").replace(/\b\w/g, function (m) { return m.toUpperCase(); }); }
  function buildBarChart(rows, labelCol, numCol) {
    var max = Math.max.apply(null, rows.map(function (r) { return Math.abs(vNum(r[numCol])); }).concat([1]));
    var c = el("div", "pw-va__chart");
    rows.forEach(function (r) {
      var row = el("div", "pw-va__barrow");
      var lab = el("span", "pw-va__barlabel"); lab.textContent = String(r[labelCol] == null ? "—" : r[labelCol]).slice(0, 22);
      var track = el("div", "pw-va__bartrack");
      var bar = el("div", "pw-va__bar"); bar.style.width = Math.max(2, Math.round(100 * Math.abs(vNum(r[numCol])) / max)) + "%";
      var val = el("span", "pw-va__barval"); val.textContent = String(r[numCol]);
      track.appendChild(bar); row.appendChild(lab); row.appendChild(track); row.appendChild(val); c.appendChild(row);
    });
    return c;
  }
  function renderData(rows) {
    if (!rows || !rows.length || rows.length < 2) return null;       // scalars/single rows stay text-only
    var cols = Object.keys(rows[0] || {}); if (!cols.length) return null;
    var wrap = el("div", "pw-va__data");
    var t = el("table", "pw-va__table");
    var thead = el("thead"), htr = el("tr");
    cols.forEach(function (c) { var th = el("th"); th.textContent = prettyCol(c); htr.appendChild(th); });
    thead.appendChild(htr); t.appendChild(thead);
    var tb = el("tbody");
    rows.slice(0, 30).forEach(function (r) {
      var tr = el("tr");
      cols.forEach(function (c) { var td = el("td"); var v = r[c]; td.textContent = (v == null ? "" : String(v)); if (vIsNum(v)) td.className = "pw-va__num"; tr.appendChild(td); });
      tb.appendChild(tr);
    });
    t.appendChild(tb); wrap.appendChild(t);
    // chart only when there's a label column + a numeric column
    var labelCol = cols.filter(function (c) { return rows.some(function (r) { return !vIsNum(r[c]); }); })[0] || cols[0];
    var numCol = cols.filter(function (c) { return c !== labelCol && rows.every(function (r) { return r[c] == null || vIsNum(r[c]); }); })[0];
    if (numCol) {
      var chart = buildBarChart(rows.slice(0, 12), labelCol, numCol); chart.style.display = "none";
      var toggle = el("button", "pw-va__viztoggle"); toggle.textContent = "📊 Chart"; var showing = false;
      toggle.onclick = function () { showing = !showing; chart.style.display = showing ? "block" : "none"; t.style.display = showing ? "none" : "table"; toggle.textContent = showing ? "📋 Table" : "📊 Chart"; scrollThread(); };
      wrap.appendChild(toggle); wrap.appendChild(chart);
    }
    try { if (panel) panel.classList.add("pw-va--rich"); } catch (e) {} // grow the box to fit tables/charts
    return wrap;
  }
  function reply(say, after, rows) {
    setTyping(false); addMsg("assistant", say);
    try { var viz = renderData(rows); if (viz && threadEl) { threadEl.appendChild(viz); scrollThread(); if (chatLog.length) { chatLog[chatLog.length - 1].rows = rows; persistChat(); } } } catch (e) {}
    if (lastInputVoice) { speak(say, after); }                           // spoke to it -> speak back
    else { if (after) { try { after(); } catch (e) {} } if (convoMode && resumeHook) resumeHook(); } // typed -> text only
  }
  function clearChoices() { pendingChoices = null; }
  // Render selectable choices AND remember them so the next spoken utterance can pick one by voice.
  function presentChoices(promptText, list, labelFn, pickFn, opts) {
    opts = opts || {};
    setTyping(false); addMsg("assistant", promptText); if (lastInputVoice) speak(promptText);
    list = list || [];
    var wrap = el("div", "pw-va__choices"), PAGE = 8, shown = 0, moreBtn = null;
    function mkBtn(item) {
      var b = el("button", "pw-va__choice");
      var lab; try { lab = labelFn(item); } catch (e) { lab = ""; }
      lab = (lab == null ? "" : String(lab));
      if (opts.html) b.innerHTML = "<strong>" + lab + "</strong>"; else b.textContent = lab;
      if (opts.titleFn) { try { b.title = opts.titleFn(item) || ""; } catch (e) {} }
      b.onclick = function () { clearChoices(); wrap.remove(); addMsg("user", lab); pickFn(item); };
      return b;
    }
    function page() {                                  // reveal the list a page at a time so a long list (e.g. all Burger Kings) fits + scrolls
      if (moreBtn) { moreBtn.remove(); moreBtn = null; }
      var end = Math.min(shown + PAGE, list.length);
      for (; shown < end; shown++) wrap.appendChild(mkBtn(list[shown]));
      if (shown < list.length) {
        moreBtn = el("button", "pw-va__choice pw-va__more");
        moreBtn.textContent = "Show " + Math.min(PAGE, list.length - shown) + " more (" + (list.length - shown) + " left)";
        moreBtn.onclick = function () { page(); scrollThread(); };
        wrap.appendChild(moreBtn);
      }
    }
    if (threadEl) threadEl.appendChild(wrap);   // attach FIRST so buttons are in the DOM even if a label fn throws
    page();
    scrollThread();
    pendingChoices = { list: list, pick: pickFn };
  }
  // Map a spoken utterance to one of the pending choices. Returns index, -2 for cancel, -1 for no match.
  function matchChoice(text, list) {
    var t = (" " + (text || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() + " ");
    if (!list || !list.length) return -1;
    if (/\b(cancel|never ?mind|none|nevermind|forget it|go back|stop it|that s all|nothing)\b/.test(t)) return -2;
    var ords = [
      /\b(first|1st|number one|option one|the one|one)\b/, /\b(second|2nd|number two|option two|two)\b/,
      /\b(third|3rd|number three|option three|three)\b/, /\b(fourth|4th|number four|option four|four)\b/,
      /\b(fifth|5th|number five|option five|five)\b/, /\b(sixth|6th|number six|option six|six)\b/
    ];
    for (var i = 0; i < ords.length && i < list.length; i++) { if (ords[i].test(t)) return i; }
    if (/\b(last|bottom|final|that one)\b/.test(t)) return list.length - 1;
    var m = t.match(/\b([1-9])\b/); if (m) { var n = parseInt(m[1], 10) - 1; if (n >= 0 && n < list.length) return n; }
    // unique name-word match across the choices
    var hits = [];
    for (var j = 0; j < list.length; j++) {
      var label = (list[j].text || list[j].clientName || "").toLowerCase().split(/\s+-\s+|--/)[0];
      var words = label.split(/[^a-z0-9]+/).filter(function (w) { return w.length > 3; });
      for (var k = 0; k < words.length; k++) { if (t.indexOf(" " + words[k]) >= 0 || t.indexOf(words[k] + " ") >= 0) { hits.push(j); break; } }
    }
    return hits.length === 1 ? hits[0] : -1;
  }
  function renderChoices(list, query) {
    presentChoices("I found " + (list || []).length + " matches — pick one:", list, function (c) { return c.text; }, function (c) { window.__pwGo && window.__pwGo(c); });
  }

  // Inject the chat-layout CSS (keeps the whole chat redesign in this one file).
  function injectChatCss() {
    if (document.getElementById("pw-va-chat-css")) return;
    var s = document.createElement("style"); s.id = "pw-va-chat-css";
    s.textContent =
      ".pw-va__panel{padding:0!important;overflow:hidden;width:380px;}" +
      ".pw-va__panel.pw-va--open{display:flex!important;flex-direction:column;height:560px;max-height:calc(100vh - 120px);}" +
      ".pw-va__head{padding:12px 14px;margin:0!important;border-bottom:1px solid var(--pw-border,#e7e5df);}" +
      ".pw-va__thread{flex:1 1 auto;min-height:0;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:9px;}" +
      ".pw-va__msg{max-width:84%;padding:9px 13px;border-radius:15px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word;}" +
      ".pw-va__msg--user{align-self:flex-end;background:var(--pw-accent,#2c5cc5);color:#fff;border-bottom-right-radius:4px;}" +
      ".pw-va__msg--assistant{align-self:flex-start;background:var(--pw-accent-soft,#f1f0ec);color:var(--pw-text,#1a1a1a);border-bottom-left-radius:4px;}" +
      ".pw-va__choices{align-self:flex-start;flex-direction:column;display:flex;gap:6px;max-width:94%;margin:0;}" +
      ".pw-va__choice{text-align:left;white-space:normal;word-break:break-word;line-height:1.35;}" +
      ".pw-va__more{text-align:center;font-weight:600;}" +
      ".pw-va__typing{align-items:center;gap:4px;padding:4px 18px 10px;}" +
      ".pw-va__typing span{width:7px;height:7px;border-radius:50%;background:#b9b7b0;display:inline-block;animation:pwvaTyp 1.2s infinite;}" +
      ".pw-va__typing span:nth-child(2){animation-delay:.2s;}.pw-va__typing span:nth-child(3){animation-delay:.4s;}" +
      "@keyframes pwvaTyp{0%,60%,100%{opacity:.3;transform:translateY(0);}30%{opacity:1;transform:translateY(-3px);}}" +
      ".pw-va__row{margin:0!important;padding:10px;border-top:1px solid var(--pw-border,#e7e5df);align-items:center;}" +
      ".pw-va__send{width:38px;height:38px;flex:0 0 38px;border-radius:50%;border:none;background:var(--pw-accent,#2c5cc5);color:#fff;cursor:pointer;}" +
      ".pw-va__mic{border-radius:50%;}" +
      // structured tables + bar charts in chat
      ".pw-va__data{align-self:flex-start;max-width:100%;width:100%;overflow-x:auto;margin:-2px 0 2px;}" +
      ".pw-va__table{border-collapse:collapse;font-size:12.5px;width:100%;background:#fff;border:1px solid var(--pw-border,#e7e5df);border-radius:8px;overflow:hidden;}" +
      ".pw-va__table th{background:var(--pw-accent-soft,#f1f0ec);text-align:left;padding:6px 9px;font-weight:600;border-bottom:1px solid var(--pw-border,#e7e5df);white-space:nowrap;}" +
      ".pw-va__table td{padding:5px 9px;border-bottom:1px solid var(--pw-border,#f0efe9);}" +
      ".pw-va__table tr:last-child td{border-bottom:none;}" +
      ".pw-va__table td.pw-va__num{text-align:right;font-variant-numeric:tabular-nums;}" +
      ".pw-va__viztoggle{margin:6px 0 2px;background:none;border:1px solid var(--pw-border-2,#d8d6cf);border-radius:8px;padding:3px 9px;font-size:12px;cursor:pointer;color:var(--pw-text-2,#666);}" +
      ".pw-va__chart{display:flex;flex-direction:column;gap:5px;padding:4px 2px;}" +
      ".pw-va__barrow{display:flex;align-items:center;gap:8px;font-size:12px;}" +
      ".pw-va__barlabel{flex:0 0 96px;text-align:right;color:var(--pw-text-2,#555);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}" +
      ".pw-va__bartrack{flex:1;background:var(--pw-accent-soft,#f1f0ec);border-radius:4px;height:16px;}" +
      ".pw-va__bar{height:16px;background:var(--pw-accent,#2c5cc5);border-radius:4px;min-width:2px;}" +
      ".pw-va__barval{flex:0 0 auto;font-variant-numeric:tabular-nums;color:var(--pw-text,#222);}" +
      // auto-grow: once a table/chart appears the panel widens + gets taller (stays compact for plain text)
      ".pw-va__panel.pw-va--rich{width:620px;max-width:calc(100vw - 24px);}" +
      ".pw-va__panel.pw-va--rich.pw-va--open{height:680px;max-height:calc(100vh - 90px);}" +
      // dynamic recommended-question chips (pinned at the bottom of the thread)
      ".pw-va__suggest{align-self:stretch;display:flex;flex-wrap:wrap;gap:6px;padding:2px 0 2px;}" +
      ".pw-va__suggesth{width:100%;font-size:11.5px;color:var(--pw-text-2,#888);margin-bottom:1px;}" +
      ".pw-va__suggchip{background:var(--pw-accent-soft,#f1f0ec);border:1px solid var(--pw-border-2,#d8d6cf);border-radius:14px;padding:6px 11px;font-size:12.5px;color:var(--pw-accent-active,#2c5cc5);cursor:pointer;text-align:left;}" +
      ".pw-va__suggchip:hover{background:var(--pw-accent-mid,#dfe6f5);}" +
      // DOCKED right-side panel — a sticky chat column BESIDE the app (not a floating popup). Pushes the page left.
      "@media (min-width:901px){" +
      ".pw-va__panel{position:fixed!important;top:0!important;right:0!important;bottom:auto!important;left:auto!important;height:100vh!important;max-height:100vh!important;width:390px!important;border-radius:0!important;box-shadow:-3px 0 16px rgba(0,0,0,.10);}" +
      ".pw-va__panel.pw-va--open,.pw-va__panel.pw-va--rich,.pw-va__panel.pw-va--rich.pw-va--open{height:100vh!important;max-height:100vh!important;width:390px!important;max-width:390px!important;}" +
      "body.pw-va-docked{margin-right:390px!important;}" +
      "body.pw-va-docked .pw-va__fab{display:none!important;}" +
      "}" +
      "@media (max-width:900px){" +   // narrow screens: full-screen overlay, don't shove the page
      ".pw-va__panel.pw-va--open{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-height:100vh!important;border-radius:0!important;}" +
      "}";
    document.head.appendChild(s);
  }
  function buildUI() {
    fab = el("button", "pw-va__fab"); fab.setAttribute("aria-label", "Assistant"); fab.innerHTML = "<i class='fas fa-comments'></i>";
    panel = el("div", "pw-va__panel"); panel.setAttribute("role", "dialog"); panel.setAttribute("aria-label", "Assistant chat");
    panel.innerHTML =
      "<div class='pw-va__head'><span><i class='fas fa-comments'></i> Assistant</span><button class='pw-va__x' aria-label='Close'>&times;</button></div>" +
      "<div class='pw-va__thread' role='log' aria-live='polite'></div>" +
      "<div class='pw-va__typing' style='display:none'><span></span><span></span><span></span></div>" +
      "<div class='pw-va__row'><input class='pw-va__input' placeholder='Ask about clients & billing…' aria-label='Message'><button class='pw-va__send' aria-label='Send'><i class='fas fa-paper-plane'></i></button><button class='pw-va__mic' aria-label='Talk'><i class='fas fa-microphone'></i></button></div>";
    document.body.appendChild(fab); document.body.appendChild(panel); injectChatCss();
    threadEl = panel.querySelector(".pw-va__thread"); typingEl = panel.querySelector(".pw-va__typing");
    inputEl = panel.querySelector(".pw-va__input"); micBtn = panel.querySelector(".pw-va__mic"); sendBtn = panel.querySelector(".pw-va__send");
    choicesEl = el("div"); // detached dummy so any legacy choicesEl clears stay harmless
    restoreChat(); // bring back the last 24h of conversation (tables/charts included)
    // pick up the CRM's currently-open client (set by switchToClient before its page reload)
    try { var cc = JSON.parse(localStorage.getItem("pwCurClient") || "null"); if (cc && parseInt(cc.id, 10) >= 0 && (Date.now() - (cc.ts || 0) < 12 * 3600 * 1000)) activeClient = { id: parseInt(cc.id, 10), text: cc.name || ("client " + cc.id) }; } catch (e) {} // instant hint
    detectCurrentClient(); // authoritative: ask the CRM's currentManager who's selected
    function send() { var v = (inputEl.value || "").trim(); if (!v) return; inputEl.value = ""; lastInputVoice = false; handle(v); }
    sendBtn.onclick = send;
    function open() { detectCurrentClient(); panel.classList.add("pw-va--open"); try { document.body.classList.add("pw-va-docked"); } catch (e) {} welcome(); fetchSuggest(); try { inputEl.focus(); } catch (e) {} }
    function close() { convoMode = false; clearChoices(); panel.classList.remove("pw-va--open"); try { document.body.classList.remove("pw-va-docked"); } catch (e) {} stop(); }
    fab.onclick = function () { panel.classList.contains("pw-va--open") ? close() : open(); };
    panel.querySelector(".pw-va__x").onclick = close;
    inputEl.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); send(); } });

    if (!SR) { micBtn.style.display = "none"; setStatus("Voice input isn’t supported here — just type a command, like “who owes us the most” or “go to invoices”."); return; }

    var rec = new SR(); rec.lang = (navigator.language || "en-US"); rec.interimResults = true; rec.continuous = true; rec.maxAlternatives = 1;
    var listening = false, finalText = "", silenceTimer = null;
    function arm() { clearTimeout(silenceTimer); silenceTimer = setTimeout(finalize, SILENCE_MS); }
    function finalize() { if (!listening) return; var t = (finalText || (inputEl && inputEl.value) || "").trim(); stop(); if (t) { lastInputVoice = true; if (inputEl) inputEl.value = ""; handle(t); } }
    function start() {
      if (speaking) { return; } // don't listen while we're talking
      convoMode = true; // entering/continuing the hands-free conversation
      try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch (e) {}
      try { finalText = ""; setTranscript(""); if (!pendingChoices) choicesEl.innerHTML = ""; setStatus(pendingChoices ? "Listening — say the number or the name (or “cancel”)." : "Listening… go ahead, take your time."); listening = true; fab.classList.add("pw-va--live"); micBtn.classList.add("pw-va--live"); rec.start(); arm(); } catch (e) {}
    }
    function stop() { listening = false; clearTimeout(silenceTimer); try { rec.stop(); } catch (e) {} fab.classList.remove("pw-va--live"); micBtn.classList.remove("pw-va--live"); }
    // after the assistant finishes speaking a reply, quietly resume listening for the next request
    resumeHook = function () {
      if (!panel.classList.contains("pw-va--open") || speaking || listening) return;
      setTimeout(function () { if (convoMode && !speaking && !listening && panel.classList.contains("pw-va--open")) start(); }, 450);
    };
    micBtn.onclick = function () { if (!panel.classList.contains("pw-va--open")) open(); if (listening) { convoMode = false; stop(); setStatus("Paused. Tap the mic to talk again."); } else { start(); } };
    fab.addEventListener("dblclick", function () { open(); start(); });
    rec.onresult = function (e) {
      var interim = "";
      for (var i = e.resultIndex; i < e.results.length; i++) { var r = e.results[i]; if (r.isFinal) finalText += r[0].transcript + " "; else interim += r[0].transcript; }
      setTranscript((finalText + interim).trim());
      arm(); // each chunk of speech resets the silence countdown — so pauses don't cut you off
    };
    rec.onerror = function (e) { if (e.error === "not-allowed" || e.error === "service-not-allowed") { convoMode = false; setStatus("Microphone blocked — type your command instead."); stop(); } };
    rec.onend = function () { if (listening) { try { rec.start(); } catch (e) {} } }; // keep the session alive until silence finalizes
  }

  /* ===================== FORM ASSISTANT: voice-driven service-ticket record entry =====================
     Drives the CRM's dynamic Edit/Add-Record modals (Syncfusion ej2 + select2 dropdowns). A guided
     wizard prompts each field, opens its dropdown, waits for the spoken value, fills it, advances, and
     Saves on command. `debug form` prints the live field structure into chat so I can map any widget. */
  var fw = null; // wizard state: { dlg, fields:[{el,label,kind}], idx, active }
  var fwWatch = null; // interval that re-arms the mic if the hands-free fill loop ever stalls
  var macroActive = false; // true while a compound "macro" command auto-runs its steps
  function fnorm(s) { return (s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim(); }
  // Identify the "Add New Record" popup specifically — NOT the parent Edit modal (which also contains the
  // grid headers SITE(S)/QTY and a "Save and close" button). Prefer the titled popup; fall back to a
  // record-entry dialog that has ≥3 ej2 dropdown inputs and is not the edit modal.
  function fa_visibleDialog() {
    var nodes = document.querySelectorAll('.e-dialog,.e-popup,[role="dialog"],.modal-content,.modal'), fallback = null;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i]; if (n.offsetParent === null) continue;
      var t = (n.textContent || "");
      if (/add new record/i.test(t)) return n;
      if (!/save and close/i.test(t) && /qty/i.test(t) && n.querySelectorAll('input.e-dropdownlist').length >= 3) fallback = n;
    }
    return fallback;
  }
  function fa_kind(host) {
    try { if (host.ej2_instances && host.ej2_instances[0]) return { t: "ej2", inst: host.ej2_instances[0] }; } catch (e) {}
    try { var c = host.querySelector ? host.querySelector('.e-control') : null; if (c && c.ej2_instances && c.ej2_instances[0]) return { t: "ej2", inst: c.ej2_instances[0] }; } catch (e) {}
    try { if (window.jQuery && jQuery(host).data && jQuery(host).data('select2')) return { t: "select2" }; } catch (e) {}
    if (host.tagName === "SELECT") return { t: "select" };
    return { t: "input" };
  }
  function fa_labelFor(el) {
    var hop = el;
    for (var k = 0; k < 6 && hop; k++) {
      var prev = hop.previousElementSibling;
      while (prev) { var tx = (prev.textContent || "").trim(); if (tx && tx.length < 42 && /[a-z]/i.test(tx)) return tx.replace(/\s+/g, " "); prev = prev.previousElementSibling; }
      hop = hop.parentElement;
    }
    return "";
  }
  // ej2 widgets render as <input class="e-control …">; the hidden backing <select class="e-ddl-hidden"> is a
  // duplicate to skip. Form controls and their <label>s appear 1:1 in DOM order, so zip labels by index
  // (verified live: 6 labels [SITE(S),METH.,EQUIP.,CHEMICAL…,QTY,Unit] aligned exactly with 6 controls).
  function fa_discover(dlg) {
    var labels = Array.prototype.slice.call(dlg.querySelectorAll('label')).filter(function (l) { return l.offsetParent !== null; }).map(function (l) { return (l.textContent || "").replace(/\s+/g, " ").trim(); }).filter(function (t) { return t; });
    var out = [], seen = [];
    var ctrls = dlg.querySelectorAll('input.e-control, input[type="text"], textarea.e-control');
    for (var i = 0; i < ctrls.length; i++) {
      var el = ctrls[i];
      if (el.offsetParent === null || (el.classList && el.classList.contains("e-ddl-hidden")) || seen.indexOf(el) >= 0) continue;
      seen.push(el);
      var inst = (el.ej2_instances && el.ej2_instances[0]) || null;
      out.push({ el: el, label: "", kind: inst ? { t: "ej2", inst: inst } : { t: "input" } });
    }
    for (var j = 0; j < out.length; j++) out[j].label = labels[j] || fa_labelFor(out[j].el) || ("field " + (j + 1));
    return out;
  }
  function inspectForm() {
    var dlg = fa_visibleDialog();
    if (!dlg) { addMsg("assistant", "I don't see the Add-Record popup. Open a ticket → Edit → + Add, then say 'debug form'."); return; }
    var fs = fa_discover(dlg), lines = ["FORM PROBE (" + fs.length + " controls):"];
    fs.forEach(function (f, i) {
      var opts = "";
      try { if (f.kind.t === "ej2" && Array.isArray(f.kind.inst.dataSource)) opts = " opts=" + f.kind.inst.dataSource.slice(0, 6).map(function (x) { return (typeof x === "object" ? (x.text || x.Value || Object.values(x)[0]) : x).toString().slice(0, 14); }).join("|"); } catch (e) {}
      lines.push((i + 1) + ". [" + (f.label || "?") + "] " + f.kind.t + (f.el.id ? " #" + f.el.id : "") + opts);
    });
    addMsg("assistant", lines.join("\n"));
  }
  function fa_clickByText(root, re) {
    var els = (root || document).querySelectorAll('button,a,span,div,.e-btn,input[type=button],input[type=submit]');
    for (var i = 0; i < els.length; i++) { var e = els[i]; if (e.offsetParent === null) continue; var t = (e.textContent || e.value || "").trim(); if (t.length < 26 && re.test(t)) { e.click(); return true; } }
    return false;
  }
  function fa_options(f) {
    try { var inst = f.kind && f.kind.inst; if (inst && Array.isArray(inst.dataSource)) { var fld = inst.fields || { text: "text" }; return inst.dataSource.map(function (x) { return (typeof x === "object") ? String(x[fld.text]) : String(x); }).filter(function (t) { return t && t.trim(); }); } } catch (e) {}
    return [];
  }
  function fa_set(f, value) {
    if (fw) { fw._prog = true; setTimeout(function () { if (fw) fw._prog = false; }, 200); } // suppress the manual-UI detector while WE set the value programmatically
    try {
      if (f.kind.t === "ej2") {
        var inst = f.kind.inst, fld = inst.fields || { text: "text", value: "value" }, nv = fnorm(value);
        if (Array.isArray(inst.dataSource)) {                                // dropdownlist / combobox
          var tof = function (x) { return (typeof x === "object") ? String(x[fld.text] != null ? x[fld.text] : (x.text || x.Text || "")) : String(x); };
          // drop the empty placeholder option, then: exact -> option-contains-value -> value-contains-option(len>=3).
          // (The old `value.indexOf(optionText)` matched the empty "" option for everything -> blank dropdowns.)
          var opts = inst.dataSource.map(function (x) { return { x: x, t: fnorm(tof(x)) }; }).filter(function (o) { return o.t.length > 0; });
          var pick = opts.filter(function (o) { return o.t === nv; })[0]
                  || opts.filter(function (o) { return o.t.indexOf(nv) >= 0; })[0]
                  || opts.filter(function (o) { return o.t.length >= 3 && nv.indexOf(o.t) >= 0; })[0];
          if (!pick) return false;                                           // no match -> wizard re-asks with hints
          try { inst.hidePopup && inst.hidePopup(); } catch (e) {}            // MUST close the popup BEFORE setting the value:
          inst.value = (typeof pick.x === "object") ? pick.x[fld.value] : pick.x; // setting it while the popup is open, then closing, makes ej2 revert to null (the voice-mode empty-field bug)
          try { inst.dataBind && inst.dataBind(); } catch (e) {}
          return true;
        }
        inst.value = value;                                                  // textbox / numeric
        try { inst.dataBind && inst.dataBind(); } catch (e) {}
        return true;
      }
      if (f.kind.t === "select" || f.kind.t === "select2") {
        var sel = f.el.tagName === "SELECT" ? f.el : f.el.querySelector('select'); if (!sel) return false;
        var o = Array.prototype.slice.call(sel.options).filter(function (x) { return fnorm(x.text) === fnorm(value); })[0] || Array.prototype.slice.call(sel.options).filter(function (x) { return fnorm(x.text).indexOf(fnorm(value)) >= 0; })[0];
        if (o) { sel.value = o.value; if (window.jQuery) jQuery(sel).val(o.value).trigger('change'); else sel.dispatchEvent(new Event('change', { bubbles: true })); return true; }
        return false;
      }
      var inp = f.el.tagName === "INPUT" ? f.el : f.el.querySelector('input');
      if (inp) { inp.value = value; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); return true; }
    } catch (e) {}
    return false;
  }
  function fa_currentText(f) {
    try { if (f.kind.t === "ej2") return f.kind.inst.text || f.kind.inst.value || ""; var inp = f.el && (f.el.tagName === "INPUT" ? f.el : f.el.querySelector("input")); return inp ? inp.value : ""; } catch (e) { return ""; }
  }
  // Hybrid input: if the user fills the CURRENT field directly in the UI (picks a dropdown option, types a value),
  // detect it via the control's change event and advance to the next field — so clicking and talking can be mixed.
  function fa_listenManual(f) {
    if (!f || f._listen) return; f._listen = true;
    var onChange = function (args) {
      if (args && args.isInteracted === false) return;       // ej2 programmatic change -> ignore
      if (!fw || fw._prog) return;                           // our own fa_set fill -> ignore
      if (fw.fields[fw.idx] !== f) return;                   // only the field we're currently waiting on
      if (fa_isEmpty(f)) return;                             // ignore clears
      addMsg("assistant", "Got " + (f.label || "that field").replace(/[\s:?.]+$/, "") + ": " + fa_currentText(f) + ".");
      fw.idx++; fa_prompt();
    };
    try {
      if (f.kind.t === "ej2" && f.kind.inst.addEventListener) f.kind.inst.addEventListener("change", onChange);
      else { var inp = f.el && (f.el.tagName === "INPUT" ? f.el : f.el.querySelector("input")); if (inp) inp.addEventListener("change", onChange); }
    } catch (e) {}
  }
  function fa_refocus() { try { if (!lastInputVoice && inputEl) setTimeout(function () { inputEl.focus(); }, 40); } catch (e) {} }
  function fa_prompt() {
    if (macroActive) return;   // during a scripted macro we fill fields directly — no per-field prompting/popup/speech
    if (!fw) return;
    if (fw.idx >= fw.fields.length) { var m = "That's all the fields. Say 'save' to add this record, 'back' to fix one, or 'cancel'."; addMsg("assistant", m); if (lastInputVoice) speak(m); fa_refocus(); return; }
    var f = fw.fields[fw.idx];
    fa_listenManual(f);   // also accept a direct UI pick/typing for this field and auto-advance
    // Auto-open the dropdown ONLY in voice mode. In text mode the ej2 popup overlays the page (high z-index)
    // and covers/steals focus from the chat input, so the user can't type — keep it closed and refocus chat.
    try {
      if (lastInputVoice && f.kind.t === "ej2" && f.kind.inst.showPopup) { var _ds = f.kind.inst.dataSource; if (_ds && _ds.length && _ds.length <= 60) f.kind.inst.showPopup(); } // skip huge lists (e.g. the chemical catalog) — rendering hundreds of rows can stall the UI
      else if (!lastInputVoice && f.kind.t === "ej2" && f.kind.inst.hidePopup) f.kind.inst.hidePopup();
    } catch (e) {}
    var q = (f.label || ("field " + (fw.idx + 1))).replace(/[\s:?.]+$/, "") + "?";
    addMsg("assistant", q); if (lastInputVoice) speak(q);
    fa_refocus();
  }
  // "+ Add" is a Syncfusion toolbar button: <div.e-toolbar-item><button.e-tbar-btn><span>Add</span></button></div>.
  // Click the BUTTON itself (clicking the wrapper <div> doesn't reliably fire the toolbar action), preferring
  // the one in the residential-areas grid toolbar (next to "Export to excel").
  function fa_clickAdd() {
    var cands = Array.prototype.slice.call(document.querySelectorAll('button.e-tbar-btn, button.e-btn, button, a, input[type=button]'))
      .filter(function (e) { return e.offsetParent !== null && /^\+?\s*add$/i.test((e.textContent || e.value || "").replace(/ /g, " ").replace(/\s+/g, " ").trim()); });
    var near = cands.filter(function (e) { var tb = e.closest('.e-toolbar, .e-grid, [class*="toolbar"]'); return tb && /export to excel/i.test(tb.textContent || ""); });
    var target = near[0] || cands[0];
    if (target) { target.click(); return true; }
    return false;
  }
  function fa_beginWizard(dlg) {
    var fields = fa_discover(dlg);
    if (!fields.length) { addMsg("assistant", "I opened the popup but couldn't read its fields — say 'debug form' so I can map them."); return; }
    fw = { dlg: dlg, fields: fields, idx: 0, active: true };
    addMsg("assistant", "Let's fill this record. I'll go field by field — say each value, or 'skip', 'back', 'cancel'. Say 'save' when done.");
    fa_watch();
    fa_prompt();
  }
  // Safety net: if the hands-free loop ever goes quiet mid-fill (dropped TTS event, recognition hiccup), re-arm the
  // mic. resumeHook() no-ops while already listening/speaking, so this only acts when the loop is genuinely stuck.
  // Self-clears when the wizard ends or the panel closes.
  function fa_watch() {
    if (fwWatch) { clearInterval(fwWatch); fwWatch = null; }
    fwWatch = setInterval(function () {
      if (!fw || !fw.active || !panel || !panel.classList.contains("pw-va--open")) { clearInterval(fwWatch); fwWatch = null; return; }
      if (lastInputVoice && convoMode && !speaking && resumeHook) { try { resumeHook(); } catch (e) {} }
    }, 2500);
  }
  function startRecordWizard() {
    var dlg = fa_visibleDialog();
    if (dlg) { fa_beginWizard(dlg); return; }                 // popup already open
    // No Add popup yet — click "+ Add" in the open Edit modal, then POLL for the popup (its open speed varies).
    if (!fa_clickAdd()) { addMsg("assistant", "Open a service ticket and click Edit first — then say 'add a record'."); return; }
    var tries = 0, iv = setInterval(function () {
      var d = fa_visibleDialog();
      if (d) { clearInterval(iv); fa_beginWizard(d); }
      else if (++tries >= 14) { clearInterval(iv); addMsg("assistant", "I clicked Add but the record popup didn't open — try clicking “+ Add” yourself, then say 'add a record'."); }
    }, 300);
  }
  function fa_isEmpty(f) {
    try {
      if (f.kind.t === "ej2") { var inst = f.kind.inst, v = inst.value, tx = inst.text; return (v == null || v === "") && (tx == null || String(tx).trim() === ""); }
      var inp = f.el && f.el.tagName === "INPUT" ? f.el : (f.el && f.el.querySelector ? f.el.querySelector("input") : null);
      return !inp || !String(inp.value || "").trim();
    } catch (e) { return false; }
  }
  function fa_emptyFields() { return fw ? fw.fields.filter(fa_isEmpty) : []; }
  function doSaveRecord() {
    var ok = fa_clickByText(fw.dlg, /^save$/i); fw = null;
    addMsg("assistant", ok ? "Saved this record. Say 'add a record' for another, or 'save and close' to finish." : "I couldn't find the Save button — click Save yourself.");
    if (lastInputVoice) speak(ok ? "Saved. Say add a record for another, or save and close to finish." : "I couldn't find the Save button.");
  }
  function wizardInput(text) {
    var t = fnorm(text);
    if (/^(cancel|stop|never mind|exit|quit)$/.test(t)) { fw = null; addMsg("assistant", "Cancelled."); return; }
    if (/^(save anyway|save it anyway|force save|save empty|yes save)$/.test(t)) { doSaveRecord(); return; }
    if (/^(save|save it|done|add it)$/.test(t)) {
      var empties = fa_emptyFields();                              // don't save a row with blank fields (the empty-METH bug)
      if (empties.length) {
        var names = empties.map(function (ef) { return (ef.label || "a field").replace(/[\s:?.]+$/, ""); });
        addMsg("assistant", "Not saved — still empty: " + names.join(", ") + ". Give me a value for each, or say 'save anyway' to save as is.");
        if (lastInputVoice) speak("Still empty: " + names.slice(0, 4).join(", ") + ". Please fill them, or say save anyway.");
        fw.idx = fw.fields.indexOf(empties[0]); fa_prompt();       // jump back to the first empty field
        return;
      }
      doSaveRecord(); return;
    }
    if (/^(save and close|finish|close it)$/.test(t)) { fa_clickByText(document, /save and close/i); fw = null; addMsg("assistant", "Saved and closed."); return; }
    if (/^(skip|next)$/.test(t)) { fw.idx++; fa_prompt(); return; }
    if (/^(back|previous|go back)$/.test(t)) { fw.idx = Math.max(0, fw.idx - 1); fa_prompt(); return; }
    if (fw.idx >= fw.fields.length) { fa_prompt(); return; }
    var f = fw.fields[fw.idx], done = fa_set(f, text);
    if (done) { addMsg("assistant", "Set " + (f.label || "field") + " to “" + text + "”."); fw.idx++; fa_prompt(); }
    else {
      var opts = fa_options(f);
      // Show options in TEXT only for short, manageable lists (Site/Meth/Unit…). NEVER for a huge catalog like the
      // hundreds of long chemical names. And NEVER speak the list — just a short "please repeat" so the mic re-arms
      // fast (afterSpeak()->resumeHook) and keeps listening until you actually give a value. Same for every field.
      var showList = opts.length > 0 && opts.length <= 25 && opts.slice(0, 8).every(function (o) { return o.length <= 45; });
      addMsg("assistant", "I couldn't match “" + text + "” for " + (f.label || "that field") + (showList ? ". Options include: " + opts.slice(0, 8).join(", ") : "") + ". Try again, or say 'skip'.");
      if (lastInputVoice) speak("Sorry, I didn't catch that. Please repeat, or say skip.");
    }
  }
  function editTicketByPosition(pos) {
    var map = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, fifth: 5, "5th": 5 };
    var edits = Array.prototype.slice.call(document.querySelectorAll('button,a,.e-btn,input[type=button]')).filter(function (e) { return e.offsetParent !== null && /^\s*edit\s*$/i.test((e.textContent || e.value || "").trim()); });
    var n = map[fnorm(pos)] || parseInt(pos, 10) || 0; if (fnorm(pos) === "last") n = edits.length;
    if (n >= 1 && edits[n - 1]) { edits[n - 1].click(); var m = "Opening the " + pos + " service ticket."; addMsg("assistant", m); if (lastInputVoice) speak(m); }
    else addMsg("assistant", "I couldn't find that row's Edit button.");
  }
  function editTicketByClient(name) {
    var rows = document.querySelectorAll('tr,.e-row'), nn = fnorm(name);
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].offsetParent === null || fnorm(rows[i].textContent).indexOf(nn) < 0) continue;
      var btn = Array.prototype.slice.call(rows[i].querySelectorAll('button,a,.e-btn,input[type=button]')).filter(function (e) { return /^\s*edit\s*$/i.test((e.textContent || e.value || "").trim()); })[0];
      if (btn) { btn.click(); var m = "Opening " + name + "'s service ticket."; addMsg("assistant", m); if (lastInputVoice) speak(m); return; }
    }
    addMsg("assistant", "I couldn't find a service ticket for “" + name + "”.");
  }
  /* ---------- compound "macro" command: run several steps from one utterance ----------
     e.g. "edit first ticket, add a record, site kitchen, method spot, qty 3, unit gallon, save and close" */
  function fa_editModalOpen() {
    return Array.prototype.slice.call(document.querySelectorAll('.e-dialog,[role="dialog"],.modal-content')).some(function (d) { return d.offsetParent !== null && /residential areas|technician|service status|save and close/i.test(d.textContent || ""); });
  }
  function macroWait(cond, done, timeoutMs) {
    var waited = 0, iv = setInterval(function () {
      waited += 150;
      if (cond()) { clearInterval(iv); setTimeout(done, 350); }
      else if (waited >= (timeoutMs || 7000)) { clearInterval(iv); done(); }
    }, 150);
  }
  var FIELD_ALIASES = [
    { re: /^(sites?|locations?|areas?)\b[:=\s]*/i, lab: /site/i },
    { re: /^(meth(od)?s?)\b[:=\s]*/i, lab: /meth/i },
    { re: /^(equip(ment)?)\b[:=\s]*/i, lab: /equip/i },
    { re: /^(chemicals?|chem|products?)\b[:=\s]*/i, lab: /chemical/i },
    { re: /^(qty|quantit(y|ies)|amount)\b[:=\s]*/i, lab: /qty|quantity/i },
    { re: /^(units?)\b[:=\s]*/i, lab: /unit/i }
  ];
  function macroSetField(s) {
    if (!fw || !fw.active) return false;
    for (var i = 0; i < FIELD_ALIASES.length; i++) {
      var m = s.match(FIELD_ALIASES[i].re); if (!m) continue;
      var value = s.slice(m[0].length).trim(); if (!value) return false;
      var f = fw.fields.filter(function (ff) { return FIELD_ALIASES[i].lab.test(ff.label || ""); })[0];
      if (!f) return false;
      var ok = fa_set(f, value);
      var ci = fw.fields.indexOf(f); if (ok && ci >= fw.idx) fw.idx = ci + 1;   // keep the wizard cursor moving forward
      addMsg("assistant", ok ? ("Set " + (f.label || "field").replace(/[\s:?.]+$/, "") + ": " + fa_currentText(f) + ".") : ("Couldn't match “" + value + "” for " + (f.label || "that field").replace(/[\s:?.]+$/, "") + "."));
      return true;
    }
    return false;
  }
  function macroExec(s, done) {
    s = (s || "").trim(); if (!s) { done(); return; }
    var pos = s.match(/^edit\s+(?:the\s+)?(first|second|third|fourth|fifth|last|1st|2nd|3rd|4th|5th|\d+)\b/i);
    if (pos) { editTicketByPosition(pos[1]); macroWait(fa_editModalOpen, done, 8000); return; }
    var ec = s.match(/^edit\s+(?:ticket\s+(?:for\s+)?|the\s+ticket\s+(?:for\s+)?)(.+)$/i);
    if (ec) { editTicketByClient(ec[1].trim()); macroWait(fa_editModalOpen, done, 8000); return; }
    if (/^(add|chemical|add chemical|add (a |an )?(new )?(record|chemical)|new record|add (a )?(residential )?area|add (a )?row)$/i.test(s)) {
      startRecordWizard(); macroWait(function () { return fw && fw.active; }, done, 9000); return;
    }
    if (/^(save and close|save & close|save and finish|finish editing|close (the )?(ticket|record|form))$/i.test(s)) {
      fw = null; if (fwWatch) { clearInterval(fwWatch); fwWatch = null; }
      var b = Array.prototype.slice.call(document.querySelectorAll('button, .e-btn, input[type="button"], input[type="submit"], a')).filter(function (x) { return x.offsetParent !== null && /^save\s*(?:&|and)\s*close$/i.test((x.textContent || x.value || "").replace(/\s+/g, " ").trim()); })[0];
      if (b) b.click(); addMsg("assistant", b ? "Saved and closed." : "I couldn't find the Save and close button."); setTimeout(done, 1000); return;
    }
    if (/^(save( it)?|done|add it)$/i.test(s)) {
      if (fw) { var em = fa_emptyFields(); if (em.length) addMsg("assistant", "Not saved — still empty: " + em.map(function (f) { return (f.label || "field").replace(/[\s:?.]+$/, ""); }).join(", ") + ". Add those, or say 'save anyway'."); else doSaveRecord(); }
      setTimeout(done, 1000); return;
    }
    if (/^(save anyway|force save)$/i.test(s)) { if (fw) doSaveRecord(); setTimeout(done, 1000); return; }
    if (macroSetField(s)) { setTimeout(done, 450); return; }
    if (fw && fw.active) { wizardInput(s); setTimeout(done, 450); return; }   // bare value -> current field
    done();
  }
  function macroRun(steps) {
    macroActive = true;
    var idx = 0;
    (function step() {
      if (idx >= steps.length) { macroActive = false; if (fw && fw.active) fa_prompt(); return; }
      macroExec(steps[idx++], function () { step(); });
    })();
  }
  // route form commands from the chat (called inside handle())
  function formCommand(text) {
    // compound command: several steps in one utterance (comma- or "then"-separated) -> run them in sequence
    var _segs = text.split(/\s*,\s*|\s+then\s+/i).map(function (s) { return s.trim(); }).filter(Boolean);
    if (_segs.length >= 2 && /^(edit|add|chemical|new record|fill|save|set|sites?|meth|equip|qty|quantity|units?|location|area|product)\b/i.test(_segs[0])) { macroRun(_segs); return true; }
    // "save and close" finishes the whole Edit modal — must work BOTH during the fill wizard and after it ends
    // (after a 'save', fw is null, so the wizard's own handler no longer runs).
    if (/^\s*(save and close|save & close|save and finish|finish editing|close (the )?(ticket|record|form))\s*[.!]*$/i.test(text)) {
      fw = null; if (fwWatch) { clearInterval(fwWatch); fwWatch = null; }
      // Target the actual BUTTON whose text is EXACTLY "Save and close". Substring matching can hit the footer
      // container (text "Save and closeSave") and click a non-button — which reports success but does nothing.
      var scBtn = Array.prototype.slice.call(document.querySelectorAll('button, .e-btn, input[type="button"], input[type="submit"], a'))
        .filter(function (b) { return b.offsetParent !== null && /^save\s*(?:&|and)\s*close$/i.test((b.textContent || b.value || "").replace(/\s+/g, " ").trim()); })[0];
      if (scBtn) scBtn.click();
      var scm = scBtn ? "Saved and closed." : "I couldn't find the Save and close button — open a ticket first.";
      addMsg("assistant", scm); if (lastInputVoice) speak(scm);
      return true;
    }
    if (fw && fw.active) { wizardInput(text); return true; }
    if (/^\s*(debug|inspect) form\b/i.test(text)) { inspectForm(); return true; }
    if (/^\s*(add|chemical|add chemical|add (a |an )?(new )?(record|chemical)|add (a )?(residential )?area|new record|fill (the )?form|add (a )?row)( please| now)?\s*[.!?]*$/i.test(text)) { startRecordWizard(); return true; }
    var em = text.match(/^\s*edit (?:the )?(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|last|\d+)(?:\s+(?:service )?ticket)?\s*$/i);
    if (em) { editTicketByPosition(em[1]); return true; }
    var ec = text.match(/^\s*edit (?:service )?ticket (?:for )?(.+)$/i);
    if (ec) { editTicketByClient(ec[1].trim()); return true; }
    return false;
  }

  function init() { try { if (!document.querySelector(".mainTreeViewContainer")) return; if (!document.querySelector(".pw-va__fab")) buildUI(); } catch (e) {} }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { setTimeout(init, 400); });
  else setTimeout(init, 400);
})();
