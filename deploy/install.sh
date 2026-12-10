#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Single-command systemd bootstrap for Belljar daemon + router on Ubuntu 24.04+.
# Writes all credentials as 0600 files under /etc/belljar (never on process argv).

set -euo pipefail

INSTALL_DIR="${BELLJAR_INSTALL_DIR:-/opt/belljar}"
CONFIG_DIR="${BELLJAR_CONFIG_DIR:-/etc/belljar}"
STATE_DIR="${BELLJAR_STATE_DIR:-/var/lib/belljar}"
SYSTEMD_DIR="${BELLJAR_SYSTEMD_DIR:-/etc/systemd/system}"
SERVICE_USER="${BELLJAR_SERVICE_USER:-belljar}"
ROLE="${BELLJAR_INSTALL_ROLE:-all}" # all | daemon | router
SOURCE_DIR="${BELLJAR_SOURCE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "error: deploy/install.sh must run as root (try: sudo bash deploy/install.sh)" >&2
  exit 1
fi

if [[ "${ROLE}" != "all" && "${ROLE}" != "daemon" && "${ROLE}" != "router" ]]; then
  echo "error: invalid BELLJAR_INSTALL_ROLE='${ROLE}' (expected all|daemon|router)" >&2
  exit 1
fi

detect_bun_bin() {
  if [[ -n "${BELLJAR_BUN_BIN:-}" && -x "${BELLJAR_BUN_BIN}" ]]; then
    printf '%s\n' "${BELLJAR_BUN_BIN}"
    return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    command -v bun
    return 0
  fi
  local sudo_home=""
  if [[ -n "${SUDO_USER:-}" ]] && command -v getent >/dev/null 2>&1; then
    sudo_home="$(getent passwd "${SUDO_USER}" | cut -d: -f6 || true)"
  fi
  local candidate
  for candidate in \
    "${HOME}/.bun/bin/bun" \
    ${sudo_home:+"${sudo_home}/.bun/bin/bun"} \
    "/usr/local/bin/bun" \
    "/usr/bin/bun"; do
    if [[ -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done
  return 1
}

if ! BUN_BIN="$(detect_bun_bin)"; then
  echo "error: bun 1.4.4+ is required (checked PATH, \$HOME/.bun/bin/bun, /usr/local/bin/bun, /usr/bin/bun; override with BELLJAR_BUN_BIN)" >&2
  exit 1
fi

if [[ "${BUN_BIN}" == /root/* || "${BUN_BIN}" == /home/* ]]; then
  echo "warning: detected bun at '${BUN_BIN}', which is inaccessible under systemd ProtectHome=yes; consider installing bun to /usr/local/bin/bun." >&2
fi

generate_secret() {
  local prefix="$1"
  local raw
  if command -v openssl >/dev/null 2>&1; then
    raw="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=\n')"
  else
    raw="$(head -c 36 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
  fi
  printf '%s%s\n' "${prefix}" "${raw}"
}

write_file_if_missing_from_stdin() {
  local path="$1"
  if [[ -f "${path}" ]]; then
    chmod 0600 "${path}"
    chown "${SERVICE_USER}:${SERVICE_USER}" "${path}"
    return 0
  fi
  local tmp="${path}.tmp.$$"
  (
    umask 077
    cat > "${tmp}"
  )
  chmod 0600 "${tmp}"
  chown "${SERVICE_USER}:${SERVICE_USER}" "${tmp}"
  mv "${tmp}" "${path}"
}

write_secret_if_missing() {
  local path="$1"
  local content="$2"
  printf '%s\n' "${content}" | write_file_if_missing_from_stdin "${path}"
}

escape_sed_replacement() {
  printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'
}

install_service_unit() {
  local src="$1"
  local dest="$2"
  local escaped_bun escaped_install escaped_config escaped_state escaped_user
  escaped_bun="$(escape_sed_replacement "${BUN_BIN}")"
  escaped_install="$(escape_sed_replacement "${INSTALL_DIR}")"
  escaped_config="$(escape_sed_replacement "${CONFIG_DIR}")"
  escaped_state="$(escape_sed_replacement "${STATE_DIR}")"
  escaped_user="$(escape_sed_replacement "${SERVICE_USER}")"

  local tmp="${dest}.tmp.$$"
  sed \
    -e "s|^ExecStart=/usr/local/bin/bun |ExecStart=${escaped_bun} |" \
    -e "s|/opt/belljar|${escaped_install}|g" \
    -e "s|/etc/belljar|${escaped_config}|g" \
    -e "s|/var/lib/belljar|${escaped_state}|g" \
    -e "s|^User=belljar$|User=${escaped_user}|" \
    -e "s|^Group=belljar$|Group=${escaped_user}|" \
    "${src}" > "${tmp}"
  chmod 0644 "${tmp}"
  mv "${tmp}" "${dest}"
}

if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "${STATE_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

mkdir -p "${CONFIG_DIR}" "${STATE_DIR}"
chown "${SERVICE_USER}:${SERVICE_USER}" "${CONFIG_DIR}" "${STATE_DIR}"
chmod 0700 "${CONFIG_DIR}" "${STATE_DIR}"

if [[ "${SOURCE_DIR}" != "${INSTALL_DIR}" ]]; then
  mkdir -p "${INSTALL_DIR}"
  cp -a "${SOURCE_DIR}/package.json" "${SOURCE_DIR}/bun.lock" "${SOURCE_DIR}/tsconfig.json" "${INSTALL_DIR}/"
  rm -rf "${INSTALL_DIR}/packages" "${INSTALL_DIR}/scripts"
  cp -a "${SOURCE_DIR}/packages" "${SOURCE_DIR}/scripts" "${INSTALL_DIR}/"
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"
  (cd "${INSTALL_DIR}" && su -s /bin/bash "${SERVICE_USER}" -c "$(printf '%q' "${BUN_BIN}") install --frozen-lockfile")
elif [[ ! -d "${INSTALL_DIR}/node_modules" ]]; then
  (cd "${INSTALL_DIR}" && su -s /bin/bash "${SERVICE_USER}" -c "$(printf '%q' "${BUN_BIN}") install --frozen-lockfile")
fi

# Provision 0600 credential files (idempotent: preserves existing secrets on re-run)
write_secret_if_missing "${CONFIG_DIR}/daemon-api.key" "$(generate_secret "belljar_sk_")"
write_secret_if_missing "${CONFIG_DIR}/capacity.key" "$(generate_secret "belljar_cap_")"
write_secret_if_missing "${CONFIG_DIR}/node-service.key" "$(generate_secret "belljar_svc_")"
write_secret_if_missing "${CONFIG_DIR}/admin.key" "$(generate_secret "belljar_adm_")"
write_secret_if_missing "${CONFIG_DIR}/route-signing.key" "$(generate_secret "belljar_rk_")"

if [[ ! -f "${CONFIG_DIR}/fleet-api-keys.txt" ]]; then
  default_client_key="$(generate_secret "belljar_sk_")"
  write_secret_if_missing "${CONFIG_DIR}/fleet-api-keys.txt" "default:key-1:${default_client_key}"
fi

if [[ ! -f "${CONFIG_DIR}/daemon.env" ]]; then
  NODE_HOST_ID="$(hostname -s)"
  write_file_if_missing_from_stdin "${CONFIG_DIR}/daemon.env" <<EOF
# Belljar Host Daemon environment (loaded by belljar-daemon.service)
# Secret files are provisioned with mode 0600 under ${CONFIG_DIR}.
# Loopback egress is disabled by default; never enable --allow-loopback-egress
# (BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS=1) on multi-tenant hosts.
BELLJAR_DAEMON_NODE_ID=${NODE_HOST_ID}
BELLJAR_DAEMON_API_KEY_FILE=${CONFIG_DIR}/daemon-api.key
BELLJAR_DAEMON_CAPACITY_KEY_FILE=${CONFIG_DIR}/capacity.key
BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN_FILE=${CONFIG_DIR}/node-service.key
BELLJAR_DAEMON_ADMIN_TOKEN_FILE=${CONFIG_DIR}/admin.key
EOF
fi

if [[ ! -f "${CONFIG_DIR}/router.env" ]]; then
  write_file_if_missing_from_stdin "${CONFIG_DIR}/router.env" <<EOF
# Belljar Fleet Router environment (loaded by belljar-router.service)
# Secret files are provisioned with mode 0600 under ${CONFIG_DIR}.
# For multi-router HA, set BELLJAR_FLEET_INTENT_STORE=postgres and BELLJAR_FLEET_DATABASE_URL_FILE=${CONFIG_DIR}/database.url.
BELLJAR_FLEET_NODES=node-1=http://127.0.0.1:8790
BELLJAR_FLEET_MAX_INTENTS_PER_TENANT=10000
BELLJAR_FLEET_ROUTE_SECRET_FILE=${CONFIG_DIR}/route-signing.key
BELLJAR_FLEET_API_KEYS_FILE=${CONFIG_DIR}/fleet-api-keys.txt
BELLJAR_FLEET_CAPACITY_KEY_FILE=${CONFIG_DIR}/capacity.key
BELLJAR_FLEET_NODE_SERVICE_TOKEN_FILE=${CONFIG_DIR}/node-service.key
BELLJAR_FLEET_ADMIN_TOKEN_FILE=${CONFIG_DIR}/admin.key
EOF
fi

if [[ "${ROLE}" == "all" || "${ROLE}" == "daemon" ]]; then
  install_service_unit "${SOURCE_DIR}/deploy/systemd/belljar-daemon.service" "${SYSTEMD_DIR}/belljar-daemon.service"
fi

if [[ "${ROLE}" == "all" || "${ROLE}" == "router" ]]; then
  install_service_unit "${SOURCE_DIR}/deploy/systemd/belljar-router.service" "${SYSTEMD_DIR}/belljar-router.service"
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  if [[ "${ROLE}" == "all" || "${ROLE}" == "daemon" ]]; then
    systemctl enable --now belljar-daemon.service
  fi
  if [[ "${ROLE}" == "all" || "${ROLE}" == "router" ]]; then
    systemctl enable --now belljar-router.service
  fi
fi

echo "Belljar installed (${ROLE})."
echo "  Bun binary:        ${BUN_BIN}"
echo "  Config dir (0700): ${CONFIG_DIR}"
echo "  State dir  (0700): ${STATE_DIR}"
echo "  Daemon readyz:     http://127.0.0.1:8790/readyz"
echo "  Router readyz:     http://127.0.0.1:8780/readyz"
echo "  Metrics:           http://127.0.0.1:8790/metrics and http://127.0.0.1:8780/metrics"
echo "  Note: secrets were written with mode 0600 under ${CONFIG_DIR}; put Caddy or a cloud LB in front for TLS."
echo
echo "Client API keys (not printed here; read them as root):"
if [[ "${ROLE}" == "all" || "${ROLE}" == "router" ]]; then
  echo "  Router (port 8780): ${CONFIG_DIR}/fleet-api-keys.txt (format tenant:keyId:key; the key is the third field)"
fi
if [[ "${ROLE}" == "all" || "${ROLE}" == "daemon" ]]; then
  echo "  Daemon (port 8790): ${CONFIG_DIR}/daemon-api.key"
fi
echo
echo "Health check:"
echo "  curl -fsS http://127.0.0.1:8790/readyz"
if [[ "${ROLE}" == "all" || "${ROLE}" == "router" ]]; then
  echo "  curl -fsS http://127.0.0.1:8780/readyz"
fi
if [[ "${ROLE}" == "all" || "${ROLE}" == "daemon" ]]; then
  echo "Authenticated capacity check (reads the capacity key from disk, never echoes it):"
  echo "  sudo sh -c 'curl -fsS -H \"Authorization: Bearer \$(cat ${CONFIG_DIR}/capacity.key)\" http://127.0.0.1:8790/v1/capacity'"
fi
echo
if [[ "${ROLE}" == "all" || "${ROLE}" == "daemon" ]]; then
  if command -v google-chrome-stable >/dev/null 2>&1 || command -v google-chrome >/dev/null 2>&1; then
    echo "Google Chrome: found."
  else
    echo "Google Chrome: NOT found. This script does not install it. Install Google Chrome Stable separately"
    echo "  (https://www.google.com/chrome/) before creating leases; the daemon cannot launch browsers without it."
  fi
fi
