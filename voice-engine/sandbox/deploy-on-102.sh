#!/usr/bin/env bash
# Run this ON machine .102 (the GPU box), as a user with docker + sudo.
# It builds the hardened sandbox image, installs the pw-sandbox service,
# firewalls the port to .101 only, and prints the token for the orchestrator.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGE=pw-sandbox:latest
PORT=6062
ALLOW_FROM=71.251.218.101      # only the orchestrator host may call the sandbox

echo "[1/6] Building hardened sandbox image ($IMAGE)..."
docker build -t "$IMAGE" "$DIR"

echo "[2/6] Ensuring token at /etc/pw-sandbox/token..."
sudo mkdir -p /etc/pw-sandbox
if [ ! -s /etc/pw-sandbox/token ]; then
  openssl rand -hex 32 | sudo tee /etc/pw-sandbox/token >/dev/null
  sudo chmod 600 /etc/pw-sandbox/token
fi
TOKEN="$(sudo cat /etc/pw-sandbox/token)"

echo "[3/6] Installing service to /opt/pw-sandbox..."
sudo mkdir -p /opt/pw-sandbox
sudo cp "$DIR/server.py" /opt/pw-sandbox/server.py

echo "[4/6] Writing systemd unit..."
sudo tee /etc/systemd/system/pw-sandbox.service >/dev/null <<UNIT
[Unit]
Description=Plan Wise code sandbox (Docker-isolated JS compute)
After=docker.service
Requires=docker.service

[Service]
Environment=PW_SANDBOX_PORT=$PORT
Environment=PW_SANDBOX_IMAGE=$IMAGE
Environment=PW_SANDBOX_TIMEOUT_MS=6000
EnvironmentFile=/etc/pw-sandbox/env
ExecStart=/usr/bin/python3 /opt/pw-sandbox/server.py
Restart=always
RestartSec=2
User=root

[Install]
WantedBy=multi-user.target
UNIT

# token via EnvironmentFile so it is not visible in `systemctl cat`
printf 'PW_SANDBOX_TOKEN=%s\n' "$TOKEN" | sudo tee /etc/pw-sandbox/env >/dev/null
sudo chmod 600 /etc/pw-sandbox/env

echo "[5/6] Firewalling port $PORT to $ALLOW_FROM only..."
if command -v ufw >/dev/null 2>&1; then
  sudo ufw allow from "$ALLOW_FROM" to any port "$PORT" proto tcp || true
  sudo ufw deny "$PORT"/tcp || true
  echo "    (recommend also: sudo ufw allow from $ALLOW_FROM to any port 11434 proto tcp; sudo ufw deny 11434/tcp  # lock Ollama)"
else
  echo "    !! ufw not present — port $PORT is open to all callers; it is protected ONLY by the bearer token."
fi

echo "[6/6] Starting service..."
sudo systemctl daemon-reload
sudo systemctl enable --now pw-sandbox
sleep 2
sudo systemctl is-active pw-sandbox || { echo "service failed"; sudo journalctl -u pw-sandbox -n 20 --no-pager; exit 1; }

echo
echo "=== pw-sandbox is up on :$PORT ==="
echo "ORCHESTRATOR TOKEN (set this on .101): $TOKEN"
echo "Health: curl -s http://127.0.0.1:$PORT/health"
