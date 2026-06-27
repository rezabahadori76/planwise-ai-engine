#!/usr/bin/env bash
# Security + functionality tests for pw-sandbox. Run ON .102 AFTER deploy.
# Expect: legit compute -> ok+value; network/fs/loop/mem attacks -> error (never data);
# missing token -> 401. Total runtime should stay bounded (timeouts work).
set -u
PORT="${PW_SANDBOX_PORT:-6062}"
U="http://127.0.0.1:${PORT}/run"
T="$(sudo cat /etc/pw-sandbox/token 2>/dev/null || echo MISSING)"
H=(-H "Authorization: Bearer ${T}" -H 'Content-Type: application/json')
say(){ printf '\n== %s ==\n' "$1"; }

say "1. legit compute (EXPECT: {\"ok\":true,\"result\":{\"sum\":42}})"
curl -s -m10 "$U" "${H[@]}" -d '{"code":"return {sum: data.rows.reduce((a,b)=>a+b.v,0)};","input":{"rows":[{"v":10},{"v":32}]}}'; echo

say "2. network attempt (EXPECT: ok:false — require/net unavailable, no network)"
curl -s -m15 "$U" "${H[@]}" -d '{"code":"const net=require(\"net\"); return {got:true};","input":{}}'; echo

say "3. filesystem write (EXPECT: ok:false — require/fs unavailable + read-only fs)"
curl -s -m10 "$U" "${H[@]}" -d '{"code":"require(\"fs\").writeFileSync(\"/x\",\"y\"); return {wrote:true};","input":{}}'; echo

say "4. infinite loop (EXPECT: ok:false timeout, bounded wall time)"
time curl -s -m20 "$U" "${H[@]}" -d '{"code":"while(true){}","input":{}}'; echo

say "5. memory bomb (EXPECT: ok:false — OOM-killed by --memory)"
curl -s -m20 "$U" "${H[@]}" -d '{"code":"const a=[]; while(true){a.push(new Array(1e6).fill(7));} ","input":{}}'; echo

say "6. no token (EXPECT: HTTP 401)"
curl -s -m10 -o /dev/null -w 'HTTP %{http_code}\n' "$U" -H 'Content-Type: application/json' -d '{"code":"return 1;"}'

say "7. realistic: month-over-month comparison (EXPECT: ok:true with delta)"
curl -s -m10 "$U" "${H[@]}" -d '{"code":"const cur=data.rows.filter(r=>r.m===6).reduce((a,b)=>a+b.amt,0); const prev=data.rows.filter(r=>r.m===5).reduce((a,b)=>a+b.amt,0); return {current:cur, previous:prev, delta:cur-prev, pct: prev? Math.round((cur-prev)/prev*100):null};","input":{"rows":[{"m":5,"amt":100},{"m":6,"amt":130}]}}'; echo
