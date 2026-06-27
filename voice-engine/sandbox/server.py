#!/usr/bin/env python3
"""
pw-sandbox: host service on .102 (the GPU box).

Receives {code, input} over HTTP and runs `code` in a single-use, locked-down
Docker container (--network none, --read-only, --cap-drop ALL, non-root, memory/
cpu/pids limits, wall-clock kill). Returns the container's JSON result verbatim.

Security model:
  - The container has NO network and NO DB credentials -> it cannot reach the
    database or the internet. Phase A is pure compute on data passed in.
  - Token-protected (Bearer). MUST also be firewalled to .101 only (see deploy).
  - Only requires python3 + docker on the host; the Node runtime lives in the image.
"""
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('PW_SANDBOX_PORT', '6062'))
TOKEN = os.environ.get('PW_SANDBOX_TOKEN', '')
IMAGE = os.environ.get('PW_SANDBOX_IMAGE', 'pw-sandbox:latest')
TIMEOUT = float(os.environ.get('PW_SANDBOX_TIMEOUT_MS', '6000')) / 1000.0
MAX_INPUT = 4_000_000
MAX_OUTPUT = 500_000

DOCKER_ARGS = [
    'docker', 'run', '--rm', '-i',
    '--network', 'none',
    '--read-only',
    '--tmpfs', '/tmp:size=16m',
    '--memory', '256m', '--memory-swap', '256m',
    '--cpus', '0.5',
    '--pids-limit', '64',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--ulimit', 'nofile=128:128',
    '--ulimit', 'fsize=4000000',
    IMAGE,
]


def run_in_docker(payload):
    try:
        p = subprocess.run(
            DOCKER_ARGS,
            input=json.dumps(payload).encode('utf-8'),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        return {'ok': False, 'error': 'sandbox timed out'}
    except FileNotFoundError:
        return {'ok': False, 'error': 'docker not found on host'}
    except Exception as e:  # noqa: BLE001
        return {'ok': False, 'error': 'spawn failed: ' + str(e)[:200]}
    out = p.stdout[:MAX_OUTPUT].decode('utf-8', 'replace')
    try:
        return json.loads(out)
    except Exception:  # noqa: BLE001
        return {'ok': False, 'error': 'no result', 'stderr': p.stderr[:300].decode('utf-8', 'replace')}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/health':
            return self._send(200, {'ok': True})
        return self._send(404, {'error': 'not found'})

    def do_POST(self):
        if self.path != '/run':
            return self._send(404, {'error': 'not found'})
        if not TOKEN or self.headers.get('Authorization') != 'Bearer ' + TOKEN:
            return self._send(401, {'error': 'unauthorized'})
        try:
            n = int(self.headers.get('Content-Length', '0') or '0')
        except ValueError:
            return self._send(400, {'error': 'bad length'})
        if n <= 0 or n > MAX_INPUT:
            return self._send(413, {'error': 'bad size'})
        body = self.rfile.read(n)
        try:
            payload = json.loads(body)
        except Exception:  # noqa: BLE001
            return self._send(400, {'error': 'bad json'})
        if not isinstance(payload.get('code'), str):
            return self._send(400, {'error': 'code required'})
        result = run_in_docker({'code': payload['code'], 'input': payload.get('input', {})})
        return self._send(200, result)

    def log_message(self, *args):  # silence default request logging
        return


if __name__ == '__main__':
    if not TOKEN:
        raise SystemExit('refusing to start: PW_SANDBOX_TOKEN is empty')
    print('pw-sandbox listening on :%d (image=%s)' % (PORT, IMAGE), flush=True)
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
