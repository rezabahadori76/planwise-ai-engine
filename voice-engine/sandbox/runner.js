'use strict';
/*
 * Runs INSIDE the locked-down container (one fresh container per call).
 * Reads {code, input} as JSON from stdin, runs the LLM-written compute body
 * with `data` bound to input, prints {ok, result} | {ok:false, error} to stdout.
 *
 * The container (--network none, --read-only, --cap-drop ALL, non-root,
 * memory/cpu/pids limits, outer wall-clock kill) is the REAL boundary. This
 * harness only shapes I/O and adds a soft in-process timeout + output caps.
 * Note: `require` is module-local in CommonJS, so it is NOT in scope inside the
 * AsyncFunction below — user code cannot import fs/net/child_process even before
 * the container limits apply.
 */
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { raw += c; if (raw.length > 8000000) finish({ ok: false, error: 'input too large' }); });
process.stdin.on('end', main);

function finish(obj) {
  let s;
  try { s = JSON.stringify(obj); } catch (e) { s = '{"ok":false,"error":"unserializable result"}'; }
  if (s.length > 300000) s = '{"ok":false,"error":"result too large"}';
  try { process.stdout.write(s); } catch (e) {}
  process.exit(0);
}

async function main() {
  let payload;
  try { payload = JSON.parse(raw); } catch (e) { return finish({ ok: false, error: 'bad payload json' }); }
  const code = payload && payload.code;
  const input = (payload && payload.input) || {};
  if (typeof code !== 'string' || !code.trim()) return finish({ ok: false, error: 'no code' });

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let fn;
  try { fn = new AsyncFunction('data', '"use strict";\n' + code); }
  catch (e) { return finish({ ok: false, error: 'compile: ' + (e && e.message || e) }); }

  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('compute timed out')), 3000));
  try {
    const result = await Promise.race([Promise.resolve(fn(input)), timeout]);
    finish({ ok: true, result });
  } catch (e) {
    finish({ ok: false, error: 'runtime: ' + (e && e.message || e) });
  }
}
