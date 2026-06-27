# Hardened sandbox image for running LLM-generated JS compute.
# The CONTAINER is the security boundary; it is always launched with
# --network none --read-only --cap-drop ALL --security-opt no-new-privileges
# and memory/cpu/pids limits (see server.py). This image just provides a
# minimal non-root Node runtime + the I/O harness.
FROM node:20-alpine

# unprivileged user (BusyBox adduser syntax)
RUN addgroup -S sbx && adduser -S -G sbx sbx

WORKDIR /app
COPY runner.js /app/runner.js
USER sbx

# --max-old-space-size caps the V8 heap; the container --memory is the hard wall.
ENTRYPOINT ["node", "--max-old-space-size=192", "/app/runner.js"]
