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
  if (window.__pwVoiceVersion >= 28) return; window.__pwVoiceVersion = 28;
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
    try {
      if (!window.speechSynthesis) { afterSpeak(onDone); return; }
      window.speechSynthesis.cancel();
      // speak sentence-by-sentence: natural micro-pauses + avoids the Chrome long-text cutoff
      var chunks = (String(text).match(/[^.!?]+[.!?]*/g) || [String(text)]).map(function (s) { return s.trim(); }).filter(Boolean);
      speaking = true;
      var i = 0;
      (function next() {
        if (i >= chunks.length) { speaking = false; afterSpeak(onDone); return; }
        var u = new SpeechSynthesisUtterance(chunks[i++]);
        if (voice) u.voice = voice;
        u.rate = 0.97; u.pitch = 1.0; u.volume = 1;   // calm, natural pacing
        u.onend = next;
        u.onerror = function () { speaking = false; afterSpeak(onDone); };
        window.speechSynthesis.speak(u);
      })();
    } catch (e) { speaking = false; afterSpeak(onDone); }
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
    if (/\b(balance|owe|owes|owing|outstanding|due|how much|how many|total|totals|billed|invoiced|invoice|invoices|paid|payment|payments|amount|revenue|charged|spent|owed|sum)\b/.test(t)) {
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
  function openClient(query) {
    setStatus("Looking up “" + query + "”…");
    fetch("/DynamicForms/GetClients?q=" + encodeURIComponent(query) + "&page=1", { headers: { "X-Requested-With": "XMLHttpRequest" } })
      .then(function (r) { return r.json(); }).then(function (data) {
        var res = (data && data.results) || [];
        if (!res.length) { reply("I couldn't find anyone matching " + query + "."); return; }
        var exact = res.filter(function (x) { return score(query, x.text) >= 0.85; });
        if (exact.length === 1) return go(exact[0]);
        if (res.length === 1) return go(res[0]);
        renderChoices(res.slice(0, 6), query);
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
    try {
      var data = await (await fetch("/DynamicForms/GetClients?q=" + encodeURIComponent(query) + "&page=1", { headers: { "X-Requested-With": "XMLHttpRequest" } })).json();
      var res = (data && data.results) || [];
      if (!res.length) { reply("I couldn't find a client called " + query + "."); return; }
      client = res.filter(function (x) { return score(query, x.text) >= 0.8; })[0] || res[0];
      name = client.text.split(" - ")[0];
    } catch (e) { reply("I couldn't reach the client list."); return; }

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
    try {
      var data = await (await fetch("/DynamicForms/GetClients?q=" + encodeURIComponent(query) + "&page=1", { headers: { "X-Requested-With": "XMLHttpRequest" } })).json();
      var res = (data && data.results) || [];
      if (!res.length) return null;
      var exact = res.filter(function (x) { return score(query, x.text) >= 0.85; });
      if (exact.length === 1) return exact[0];
      if (res.length === 1) return res[0];
      return { ambiguous: res.slice(0, 6) };
    } catch (e) { return null; }
  }

  /* ---------- STATIC COMPLEX QUESTION via the agentic /ai/resolve engine ---------- */
  async function answerData(query, full, fromRouter) {
    if (!query) {
      if (activeClient) return askEngine(full || "", { id: activeClient.id, text: activeClient.text }); // "their balance" with a client open -> use it
      if (fromRouter) { reply("I couldn't tell which client you meant — name the client, or open one first."); return; }
      return askRouter(full || "");
    }
    setStatus("Looking up " + query + "…");
    var c = await resolveClient(query);
    // quick extractor missed (e.g. "compare sonic") -> let the LLM router re-read the request; guard against re-looping
    if (!c) { if (fromRouter) { reply("I couldn't find a client called " + query + "."); return; } return askRouter(full || query); }
    if (c.ambiguous) {
      presentChoices("I found a few. Which one — say the number or the name.", c.ambiguous, function (x) { return x.text; }, function (x) { askEngine(full, x); });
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
  function detectCurrentClient() {
    try {
      fetch("/DynamicForms/GetCurrentClientName", { headers: { "X-Requested-With": "XMLHttpRequest" } })
        .then(function (r) { return r.text(); })
        .then(function (name) {
          name = (name || "").replace(/^\s*"|"\s*$/g, "").trim();   // action returns a bare/quoted string
          if (!name) { activeClient = null; return; }               // no client selected
          fetch("/DynamicForms/GetClients?q=" + encodeURIComponent(shortName(name)) + "&page=1", { headers: { "X-Requested-With": "XMLHttpRequest" } })
            .then(function (r) { return r.json(); })
            .then(function (d) {
              var res = (d && d.results) || [];
              var hit = res.filter(function (x) { return score(name, x.text) >= 0.8; })[0] || res[0];
              if (hit && parseInt(hit.id, 10) >= 0) activeClient = { id: parseInt(hit.id, 10), text: hit.text || name };
            }).catch(function () {});
        }).catch(function () {});
    } catch (e) {}
  }
  function askSearch(query) {
    setStatus("Searching for " + query + "…");
    fetch("/ai/search", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify({ query: query, topK: 5 }) })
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
    var wrap = el("div", "pw-va__choices");
    (list || []).forEach(function (item) {
      var b = el("button", "pw-va__choice"); var lab = labelFn(item);
      if (opts.html) b.innerHTML = "<strong>" + lab + "</strong>"; else b.textContent = lab;
      if (opts.titleFn) b.title = opts.titleFn(item) || "";
      b.onclick = function () { clearChoices(); wrap.remove(); addMsg("user", lab); pickFn(item); };
      wrap.appendChild(b);
    });
    if (threadEl) { threadEl.appendChild(wrap); scrollThread(); }
    pendingChoices = { list: (list || []), pick: pickFn };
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
    presentChoices("I found a few. Which one?", list, function (c) { return c.text; }, function (c) { window.__pwGo && window.__pwGo(c); });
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
      ".pw-va__choices{align-self:flex-start;flex-direction:column;display:flex;gap:6px;max-width:90%;margin:0;}" +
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
      ".pw-va__suggchip:hover{background:var(--pw-accent-mid,#dfe6f5);}";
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
    function open() { detectCurrentClient(); panel.classList.add("pw-va--open"); welcome(); fetchSuggest(); try { inputEl.focus(); } catch (e) {} }
    function close() { convoMode = false; clearChoices(); panel.classList.remove("pw-va--open"); stop(); }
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

  function init() { try { if (!document.querySelector(".mainTreeViewContainer")) return; if (!document.querySelector(".pw-va__fab")) buildUI(); } catch (e) {} }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { setTimeout(init, 400); });
  else setTimeout(init, 400);
})();
