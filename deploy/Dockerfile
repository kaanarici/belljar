# SPDX-License-Identifier: Apache-2.0
# Multi-stage Bun 1.4.4 + Debian Bookworm container image for Belljar daemon and router.
# Runs scripts directly on the Bun runtime rather than static `--compile` binaries.

FROM oven/bun:1.4.4-slim AS builder
WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
COPY packages ./packages
COPY skills ./skills

# The runtime executes TypeScript sources directly, so no `bun run build` here.
# Compile the tiny SCM_RIGHTS fdpass helper in the builder stage so the runtime image stays compiler-free
# and stripped-env child processes find the source-hash-named library directly beside native/fdpass.c.
RUN bun install --frozen-lockfile \
    && apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && ARCH="$(bun -e 'console.log(process.arch)')" \
    && DIGEST="$(sha256sum /app/packages/daemon/native/fdpass.c | cut -c1-16)" \
    && LIB="/app/packages/daemon/native/libfdpass-linux-${ARCH}-${DIGEST}.so" \
    && gcc -shared -fPIC -O2 -o "${LIB}" /app/packages/daemon/native/fdpass.c \
    && mkdir -p /usr/local/lib/belljar \
    && ln -s "${LIB}" /usr/local/lib/belljar/libfdpass.so \
    && rm -rf /var/lib/apt/lists/*

FROM debian:bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive
ARG TARGETARCH

# Installs Google Chrome Stable from Google's APT repository when the operator builds the image, on amd64 and
# arm64. Belljar never bundles or redistributes Google Chrome: whoever builds this image accepts Google's
# Chrome Terms of Service (https://www.google.com/chrome/terms/). Do not publish built images. See THIRD_PARTY.md.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    fonts-liberation \
    gnupg \
    xdg-utils \
    && ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && install -d -m 0755 /usr/share/keyrings \
    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
    && echo "deb [arch=${ARCH} signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends google-chrome-stable \
    && rm -rf /var/lib/apt/lists/*

# Copy the Bun runtime from the pinned oven/bun:1.4.4-slim stage
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
COPY --from=builder /usr/local/lib/belljar/libfdpass.so /usr/local/lib/belljar/libfdpass.so

RUN useradd --system --create-home --home-dir /var/lib/belljar --shell /usr/sbin/nologin belljar \
    && mkdir -p /etc/belljar /var/lib/belljar /var/tmp/belljar \
    && chown -R belljar:belljar /etc/belljar /var/lib/belljar /var/tmp/belljar \
    && chmod 0700 /etc/belljar /var/lib/belljar /var/tmp/belljar

WORKDIR /app
COPY --from=builder --chown=belljar:belljar /app/package.json /app/bun.lock /app/tsconfig.json ./
COPY --from=builder --chown=belljar:belljar /app/node_modules ./node_modules
COPY --from=builder --chown=belljar:belljar /app/packages ./packages
COPY --from=builder --chown=belljar:belljar /app/skills ./skills

USER belljar

# Authentication & runtime configuration:
#   - Set BELLJAR_DAEMON_API_KEY (or mount a 0600 key file and set BELLJAR_DAEMON_API_KEY_FILE) so clients
#     can authenticate with `Authorization: Bearer <key>`. Without a key the daemon exits at startup
#     (containers have no TTY); pass `--ephemeral-dev-key` for a throwaway key printed to stderr.
#   - Example (pass --shm-size=1g for /dev/shm and --cap-add=SYS_ADMIN or a Chrome seccomp profile for the Chromium namespace sandbox):
#       docker run --rm --init --shm-size=1g --cap-add=SYS_ADMIN -p 8790:8790 \
#         -e BELLJAR_DAEMON_API_KEY="belljar_sk_replace_me" belljar
#   - Override BELLJAR_DAEMON_PORT to change both the daemon bind port (read by packages/daemon/src/main.ts)
#     and the container HEALTHCHECK target.
#   - To run the fleet router instead, override CMD with `packages/fleet/src/main.ts` and configure
#     BELLJAR_FLEET_* env vars (and set BELLJAR_DAEMON_PORT=8780 if you want HEALTHCHECK to probe the router).
#   - Loopback egress stays disabled by default; never pass --allow-loopback-egress
#     (or BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS=1) on multi-tenant hosts.
ENV BELLJAR_DAEMON_HOST=0.0.0.0 \
    BELLJAR_DAEMON_PORT=8790 \
    BELLJAR_FDPASS_LIB=/usr/local/lib/belljar/libfdpass.so \
    TMPDIR=/var/tmp/belljar

EXPOSE 8790 8780

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${BELLJAR_DAEMON_PORT}/readyz" || exit 1

# packages/daemon/src/main.ts reads BELLJAR_DAEMON_HOST and BELLJAR_DAEMON_PORT directly from ENV.
# A restarted container numbers its processes afresh, so Belljar cannot tell which session files a crash left.
# This directory belongs to one container and nothing from its last run is alive: empty it. Never share it,
# and leave TMPDIR alone: a crash's session files in any other directory stay there.
ENTRYPOINT ["/bin/sh", "-c", "rm -rf /var/tmp/belljar/belljar-* /var/tmp/belljar/.org.chromium.* && exec /usr/local/bin/bun \"$@\"", "belljar"]
CMD ["packages/daemon/src/main.ts"]
