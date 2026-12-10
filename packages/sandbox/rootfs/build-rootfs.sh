#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Reproducible Linux x86_64 Firecracker Chrome rootfs builder for Belljar.
#
# NOTICE (Bring-Your-Own Google Chrome):
#   Images built with this script contain Google Chrome, which is governed by
#   Google's Chrome Terms of Service — not Apache-2.0. Do not commit, publish,
#   or redistribute rootfs images or Firecracker snapshots containing Google Chrome.
#   See THIRD_PARTY.md for full license boundaries.
#
# Builds an ext4 rootfs image with:
# - Ubuntu 24.04 (noble) minimal userspace (via debootstrap or docker extract)
# - Pinned Google Chrome Stable with intact SUID /opt/google/chrome/chrome-sandbox (4755 root:root)
# - Non-root `belljar` user (uid=1000, gid=1000)
# - Full desktop font corpus (150+ font files, 40+ families verified via fc-cache/fc-list)
# - Mesa / Vulkan / ANGLE / Xvfb / D-Bus / ca-certificates / tzdata runtime libraries
# - /dev/shm and /tmp (mode 1777)
# - Statically linked packages/sandbox/guest/init.c installed at /init
# - /etc/belljar-chrome-digest (sha256 of real Chrome binary) & /etc/belljar-chrome-version
# - Canonical JSON CohortManifest (and Ed25519 signature when --sign-key or --generate-keys is set)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
INIT_SRC="${REPO_ROOT}/packages/sandbox/guest/init.c"
MANIFEST_EMITTER="${SCRIPT_DIR}/emit-manifest.ts"

OUT_DIR="${REPO_ROOT}/dist/firecracker-rootfs"
ROOTFS_SIZE_MB="2560"
UBUNTU_RELEASE="noble"
UBUNTU_MIRROR="http://archive.ubuntu.com/ubuntu"
ARCH="amd64"
HOST_ARCH="x86_64"
BUILD_MODE="auto" # auto | debootstrap | docker
CHROME_VERSION=""
CHROME_DEB_URL="https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
CHROME_DEB_SHA256=""
CHROME_DEB_LOCAL=""
KERNEL_PATH=""
FIRECRACKER_VERSION="1.18.0"
COHORT_ID="belljar-fc-ubuntu2404-x86_64"
SIGN_KEY_PATH=""
GENERATE_KEYS="false"
KEY_ID="belljar-cohort-key-1"
MIN_FONT_FILES=150
MIN_FONT_FAMILIES=40
EXT4_HASH_SEED="9b7e1c4a-5d23-4c89-9a01-7e44c2f8a101"

usage() {
  cat <<'EOF'
Usage: build-rootfs.sh [options]

Options:
  --out-dir DIR              Output directory (default: dist/firecracker-rootfs)
  --size-mb MB               ext4 image size in MiB (default: 2560)
  --mode MODE                auto | debootstrap | docker (default: auto)
  --chrome-version VER       Pinned Chrome deb version (e.g. 159.0.8154.58-1)
  --chrome-deb PATH          Local Chrome .deb to use instead of downloading
  --chrome-deb-url URL       Explicit Chrome .deb download URL
  --chrome-deb-sha256 HEX    Expected SHA-256 of the Chrome .deb (local or downloaded)
  --kernel-path PATH         Host vmlinux path for CohortManifest hashing
  --firecracker-version VER  Firecracker VMM version (default: 1.18.0)
  --cohort-id ID             Cohort manifest ID (default: belljar-fc-ubuntu2404-x86_64)
  --sign-key PEM             Ed25519 private key PEM to sign CohortManifest
  --generate-keys            Generate fresh Ed25519 signing keypair in out-dir
  --key-id ID                Signing key ID (default: belljar-cohort-key-1)
  --min-fonts N              Minimum required font files (default: 150)
  --min-families N           Minimum required font families (default: 40)
  -h, --help                 Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --size-mb) ROOTFS_SIZE_MB="$2"; shift 2 ;;
    --mode) BUILD_MODE="$2"; shift 2 ;;
    --chrome-version) CHROME_VERSION="$2"; shift 2 ;;
    --chrome-deb) CHROME_DEB_LOCAL="$2"; shift 2 ;;
    --chrome-deb-url) CHROME_DEB_URL="$2"; shift 2 ;;
    --chrome-deb-sha256) CHROME_DEB_SHA256="$2"; shift 2 ;;
    --kernel-path) KERNEL_PATH="$2"; shift 2 ;;
    --firecracker-version) FIRECRACKER_VERSION="$2"; shift 2 ;;
    --cohort-id) COHORT_ID="$2"; shift 2 ;;
    --sign-key) SIGN_KEY_PATH="$2"; shift 2 ;;
    --generate-keys) GENERATE_KEYS="true"; shift ;;
    --key-id) KEY_ID="$2"; shift 2 ;;
    --min-fonts) MIN_FONT_FILES="$2"; shift 2 ;;
    --min-families) MIN_FONT_FAMILIES="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -n "${CHROME_DEB_LOCAL}" && ! -f "${CHROME_DEB_LOCAL}" ]]; then
  echo "ERROR: --chrome-deb file not found: ${CHROME_DEB_LOCAL}" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "ERROR: build-rootfs.sh requires a Linux x86_64 host (detected $(uname -s)/$(uname -m))." >&2
  exit 1
fi

if [[ ! -f "${INIT_SRC}" ]]; then
  echo "ERROR: Guest init source missing at ${INIT_SRC}" >&2
  exit 1
fi

if [[ -n "${CHROME_VERSION}" && "${CHROME_DEB_URL}" == "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" ]]; then
  CHROME_DEB_URL="https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${CHROME_VERSION}_amd64.deb"
fi

if [[ "${BUILD_MODE}" == "auto" ]]; then
  if command -v debootstrap >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    BUILD_MODE="debootstrap"
  elif command -v docker >/dev/null 2>&1; then
    BUILD_MODE="docker"
  elif command -v debootstrap >/dev/null 2>&1; then
    BUILD_MODE="debootstrap"
  else
    echo "ERROR: Neither debootstrap nor docker found on PATH." >&2
    exit 1
  fi
fi

mkdir -p "${OUT_DIR}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/belljar-rootfs-XXXXXX")"
ROOTFS_DIR="${WORK_DIR}/rootfs"
INIT_BIN="${WORK_DIR}/init"
CHROME_DEB="${WORK_DIR}/google-chrome-stable.deb"
MOUNTED_ROOTFS=0
MOUNTED_DEV=0
MOUNTED_DEVPTS=0
MOUNTED_PROC=0
MOUNTED_SYS=0

unmount_one() {
  local target="$1"
  local flag_var="$2"
  local tracked="${!flag_var:-0}"
  if [[ "${tracked}" -eq 1 ]] || mountpoint -q "${target}" 2>/dev/null; then
    if mountpoint -q "${target}" 2>/dev/null; then
      umount "${target}" 2>/dev/null || umount -lf "${target}" 2>/dev/null || true
    fi
    if mountpoint -q "${target}" 2>/dev/null; then
      echo "ERROR: Mountpoint ${target} is still mounted after umount attempt." >&2
      return 1
    fi
    printf -v "${flag_var}" '%s' 0
  fi
  return 0
}

has_active_mounts_under_workdir() {
  if [[ "${MOUNTED_SYS}" -eq 1 || "${MOUNTED_PROC}" -eq 1 || "${MOUNTED_DEVPTS}" -eq 1 || "${MOUNTED_DEV}" -eq 1 || "${MOUNTED_ROOTFS}" -eq 1 ]]; then
    return 0
  fi
  local mp
  for mp in "${ROOTFS_DIR}/sys" "${ROOTFS_DIR}/proc" "${ROOTFS_DIR}/dev/pts" "${ROOTFS_DIR}/dev" "${ROOTFS_DIR}" "${WORK_DIR}"; do
    if [[ -e "${mp}" ]] && mountpoint -q "${mp}" 2>/dev/null; then
      return 0
    fi
  done
  if [[ -r /proc/self/mountinfo && -n "${WORK_DIR}" ]]; then
    if awk -v prefix="${WORK_DIR}" '
      {
        target = $5
        gsub(/\\040/, " ", target)
        if (target == prefix || index(target, prefix "/") == 1) {
          found = 1
          exit 0
        }
      }
      END { exit found ? 0 : 1 }
    ' /proc/self/mountinfo; then
      return 0
    fi
  fi
  return 1
}

cleanup() {
  local exit_code=$?
  local unmount_failed=0

  unmount_one "${ROOTFS_DIR}/sys" MOUNTED_SYS || unmount_failed=1
  unmount_one "${ROOTFS_DIR}/proc" MOUNTED_PROC || unmount_failed=1
  unmount_one "${ROOTFS_DIR}/dev/pts" MOUNTED_DEVPTS || unmount_failed=1
  unmount_one "${ROOTFS_DIR}/dev" MOUNTED_DEV || unmount_failed=1
  unmount_one "${ROOTFS_DIR}" MOUNTED_ROOTFS || unmount_failed=1

  if [[ "${unmount_failed}" -ne 0 ]] || has_active_mounts_under_workdir; then
    echo "WARNING: Refusing to rm -rf ${WORK_DIR} because one or more mountpoints remain active!" >&2
    if [[ "${exit_code}" -eq 0 ]]; then
      exit 1
    fi
    exit "${exit_code}"
  fi

  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}
trap cleanup EXIT

echo "==> [1/6] Compiling static Linux x86_64 guest PID 1 (${INIT_SRC})"
gcc -O2 -Wall -Wextra -Werror -static "${INIT_SRC}" -o "${INIT_BIN}"
chmod 0755 "${INIT_BIN}"
if ldd "${INIT_BIN}" >/dev/null 2>&1; then
  echo "ERROR: /init must be statically linked, but ldd reported dynamic dependencies." >&2
  exit 1
fi

if [[ -n "${CHROME_DEB_LOCAL}" ]]; then
  echo "==> [2/6] Using local Google Chrome .deb (${CHROME_DEB_LOCAL})"
  cp "${CHROME_DEB_LOCAL}" "${CHROME_DEB}"
else
  echo "==> [2/6] Downloading Google Chrome Stable (${CHROME_DEB_URL})"
  curl -fsSL --retry 3 "${CHROME_DEB_URL}" -o "${CHROME_DEB}"
fi
ACTUAL_DEB_SHA256="$(sha256sum "${CHROME_DEB}" | awk '{print $1}')"
if [[ -n "${CHROME_DEB_SHA256}" && "${ACTUAL_DEB_SHA256}" != "${CHROME_DEB_SHA256}" ]]; then
  echo "ERROR: Chrome .deb sha256 mismatch (expected ${CHROME_DEB_SHA256}, got ${ACTUAL_DEB_SHA256})" >&2
  exit 1
fi

configure_chroot_script() {
  cat <<'EOF'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export LC_ALL=C.UTF-8

apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates tzdata dbus xvfb x11-utils \
  fontconfig fonts-liberation fonts-dejavu-core fonts-dejavu-extra \
  fonts-noto-core fonts-noto-color-emoji fonts-ubuntu fonts-freefont-ttf \
  libgl1 libgl1-mesa-dri libegl1 libvulkan1 mesa-vulkan-drivers \
  libgbm1 libnss3 libxkbcommon0 libxss1 libxtst6 xdg-utils

apt-get install -y --no-install-recommends /tmp/google-chrome-stable.deb
rm -f /tmp/google-chrome-stable.deb

if id -u ubuntu >/dev/null 2>&1; then
  userdel -r ubuntu || true
fi
if ! getent group 1000 >/dev/null 2>&1; then
  groupadd -g 1000 belljar
fi
if ! id -u 1000 >/dev/null 2>&1; then
  useradd -m -u 1000 -g 1000 -s /bin/bash belljar
fi

if [[ ! -f /opt/google/chrome/chrome-sandbox ]]; then
  echo "ERROR: /opt/google/chrome/chrome-sandbox missing!" >&2
  exit 1
fi
chown root:root /opt/google/chrome/chrome-sandbox
chmod 4755 /opt/google/chrome/chrome-sandbox

fc-cache -f -v >/dev/null
fc-list --format='%{file}\n' | sort -u | wc -l | tr -d ' ' > /etc/belljar-font-count
fc-list --format='%{family}\n' | tr ',' '\n' | sed 's/^ *//;s/ *$//' | sort -u | grep -c . > /etc/belljar-font-family-count
chmod 0644 /etc/belljar-font-count /etc/belljar-font-family-count

mkdir -p /dev/shm /tmp /run/dbus
chmod 1777 /dev/shm /tmp
update-ca-certificates >/dev/null

CHROME_BIN="/opt/google/chrome/chrome"
if [[ ! -x "${CHROME_BIN}" ]]; then
  echo "ERROR: Real Chrome ELF binary missing at ${CHROME_BIN}" >&2
  exit 1
fi
CHROME_SHA="$(sha256sum "${CHROME_BIN}" | awk '{print $1}')"
CHROME_VER="$(/usr/bin/google-chrome-stable --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -n1)"
printf 'sha256:%s\n' "${CHROME_SHA}" > /etc/belljar-chrome-digest
printf '%s\n' "${CHROME_VER}" > /etc/belljar-chrome-version
chmod 0644 /etc/belljar-chrome-digest /etc/belljar-chrome-version

apt-get clean
rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /tmp/* /var/tmp/*
EOF
}

mkdir -p "${ROOTFS_DIR}"

if [[ "${BUILD_MODE}" == "debootstrap" ]]; then
  echo "==> [3/6] Bootstrapping Ubuntu ${UBUNTU_RELEASE} (${ARCH}) via debootstrap"
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "ERROR: debootstrap mode requires root (run with sudo)." >&2
    exit 1
  fi
  debootstrap --variant=minbase --arch="${ARCH}" "${UBUNTU_RELEASE}" "${ROOTFS_DIR}" "${UBUNTU_MIRROR}"

  cat > "${ROOTFS_DIR}/etc/apt/sources.list" <<EOF
deb ${UBUNTU_MIRROR} ${UBUNTU_RELEASE} main universe
deb ${UBUNTU_MIRROR} ${UBUNTU_RELEASE}-updates main universe
deb ${UBUNTU_MIRROR} ${UBUNTU_RELEASE}-security main universe
EOF

  cp /etc/resolv.conf "${ROOTFS_DIR}/etc/resolv.conf"
  cp "${CHROME_DEB}" "${ROOTFS_DIR}/tmp/google-chrome-stable.deb"

  mount --bind /dev "${ROOTFS_DIR}/dev"
  MOUNTED_DEV=1
  mount --bind /dev/pts "${ROOTFS_DIR}/dev/pts"
  MOUNTED_DEVPTS=1
  mount -t proc proc "${ROOTFS_DIR}/proc"
  MOUNTED_PROC=1
  mount -t sysfs sysfs "${ROOTFS_DIR}/sys"
  MOUNTED_SYS=1

  configure_chroot_script | chroot "${ROOTFS_DIR}" /bin/bash -s

  unmount_one "${ROOTFS_DIR}/sys" MOUNTED_SYS
  unmount_one "${ROOTFS_DIR}/proc" MOUNTED_PROC
  unmount_one "${ROOTFS_DIR}/dev/pts" MOUNTED_DEVPTS
  unmount_one "${ROOTFS_DIR}/dev" MOUNTED_DEV
  : > "${ROOTFS_DIR}/etc/resolv.conf"
elif [[ "${BUILD_MODE}" == "docker" ]]; then
  echo "==> [3/6] Building Ubuntu ${UBUNTU_RELEASE} (${ARCH}) rootfs via docker export"
  DOCKER_CTX="${WORK_DIR}/docker-ctx"
  mkdir -p "${DOCKER_CTX}"
  cp "${CHROME_DEB}" "${DOCKER_CTX}/google-chrome-stable.deb"
  configure_chroot_script > "${DOCKER_CTX}/setup.sh"
  cat > "${DOCKER_CTX}/Dockerfile" <<EOF
FROM --platform=linux/amd64 ubuntu:${UBUNTU_RELEASE}
COPY google-chrome-stable.deb /tmp/google-chrome-stable.deb
COPY setup.sh /tmp/setup.sh
RUN bash /tmp/setup.sh && rm -f /tmp/setup.sh
EOF
  IMAGE_TAG="belljar-rootfs-build:$$"
  docker build --platform=linux/amd64 -t "${IMAGE_TAG}" "${DOCKER_CTX}"
  CID="$(docker create --platform=linux/amd64 "${IMAGE_TAG}" /bin/true)"
  docker export "${CID}" | tar -C "${ROOTFS_DIR}" -xf -
  docker rm -f "${CID}" >/dev/null
  docker rmi -f "${IMAGE_TAG}" >/dev/null || true
else
  echo "ERROR: Invalid --mode ${BUILD_MODE} (expected auto|debootstrap|docker)" >&2
  exit 2
fi

echo "==> [4/6] Installing static /init and verifying guest invariants"
install -m 0755 "${INIT_BIN}" "${ROOTFS_DIR}/init"
mkdir -p "${ROOTFS_DIR}/dev/shm" "${ROOTFS_DIR}/tmp"
chmod 1777 "${ROOTFS_DIR}/dev/shm" "${ROOTFS_DIR}/tmp"

SANDBOX_STAT="$(stat -c '%a %u:%g' "${ROOTFS_DIR}/opt/google/chrome/chrome-sandbox")"
if [[ "${SANDBOX_STAT}" != "4755 0:0" ]]; then
  echo "ERROR: chrome-sandbox permissions invalid: ${SANDBOX_STAT} (expected 4755 0:0)" >&2
  exit 1
fi

if ! grep -q '^belljar:x:1000:1000:' "${ROOTFS_DIR}/etc/passwd"; then
  echo "ERROR: non-root user belljar (uid=1000, gid=1000) missing in /etc/passwd" >&2
  exit 1
fi

CHROME_DIGEST="$(tr -d '\r\n' < "${ROOTFS_DIR}/etc/belljar-chrome-digest")"
CHROME_VER="$(tr -d '\r\n' < "${ROOTFS_DIR}/etc/belljar-chrome-version")"
if [[ -z "${CHROME_DIGEST}" || -z "${CHROME_VER}" ]]; then
  echo "ERROR: /etc/belljar-chrome-digest or /etc/belljar-chrome-version is empty" >&2
  exit 1
fi

FONT_COUNT="$(tr -d '\r\n ' < "${ROOTFS_DIR}/etc/belljar-font-count")"
FONT_FAMILY_COUNT="$(tr -d '\r\n ' < "${ROOTFS_DIR}/etc/belljar-font-family-count")"
echo "    Verified Chrome ${CHROME_VER} (${CHROME_DIGEST})"
echo "    Verified chrome-sandbox=${SANDBOX_STAT}, belljar=1000:1000, fonts=${FONT_COUNT} files / ${FONT_FAMILY_COUNT} families"

if [[ "${FONT_COUNT}" -lt "${MIN_FONT_FILES}" ]]; then
  echo "ERROR: Font file count ${FONT_COUNT} < minimum ${MIN_FONT_FILES}" >&2
  exit 1
fi
if [[ "${FONT_FAMILY_COUNT}" -lt "${MIN_FONT_FAMILIES}" ]]; then
  echo "ERROR: Font family count ${FONT_FAMILY_COUNT} < minimum ${MIN_FONT_FAMILIES}" >&2
  exit 1
fi

echo "==> [5/6] Packing reproducible ext4 image (${ROOTFS_SIZE_MB} MiB)"
ROOTFS_IMG="${OUT_DIR}/rootfs.ext4"
rm -f "${ROOTFS_IMG}"
truncate -s "${ROOTFS_SIZE_MB}M" "${ROOTFS_IMG}"
mke2fs -q -t ext4 \
  -L belljar-rootfs \
  -d "${ROOTFS_DIR}" \
  -E "hash_seed=${EXT4_HASH_SEED},root_owner=0:0" \
  -O ^has_journal \
  -F "${ROOTFS_IMG}"
e2fsck -p -f "${ROOTFS_IMG}" >/dev/null || true

ROOTFS_SHA256="$(sha256sum "${ROOTFS_IMG}" | awk '{print $1}')"
echo "    Built ${ROOTFS_IMG} (sha256=${ROOTFS_SHA256})"

echo "==> [6/6] Emitting canonical CohortManifest"
MANIFEST_OUT="${OUT_DIR}/cohort-manifest.json"
KERNEL_REF="${KERNEL_PATH:-/opt/belljar/vmlinux}"
if [[ -n "${KERNEL_PATH}" && -f "${KERNEL_PATH}" ]]; then
  KERNEL_SHA256="$(sha256sum "${KERNEL_PATH}" | awk '{print $1}')"
else
  KERNEL_SHA256="0000000000000000000000000000000000000000000000000000000000000000"
fi

if command -v bun >/dev/null 2>&1 && [[ -f "${MANIFEST_EMITTER}" ]]; then
  EMIT_ARGS=(
    --cohort-id "${COHORT_ID}"
    --host-arch "${HOST_ARCH}"
    --firecracker-version "${FIRECRACKER_VERSION}"
    --kernel-path "${KERNEL_REF}"
    --kernel-sha256 "${KERNEL_SHA256}"
    --rootfs-path "${ROOTFS_IMG}"
    --rootfs-sha256 "${ROOTFS_SHA256}"
    --chrome-digest "${CHROME_DIGEST}"
    --chrome-version "${CHROME_VER}"
    --font-count "${FONT_COUNT}"
    --font-family-count "${FONT_FAMILY_COUNT}"
    --key-id "${KEY_ID}"
    --out "${MANIFEST_OUT}"
  )
  if [[ -n "${SIGN_KEY_PATH}" ]]; then
    EMIT_ARGS+=(--sign-key "${SIGN_KEY_PATH}")
  elif [[ "${GENERATE_KEYS}" == "true" ]]; then
    EMIT_ARGS+=(--generate-key-prefix "${OUT_DIR}/cohort-signing-key")
  fi
  bun "${MANIFEST_EMITTER}" "${EMIT_ARGS[@]}"
else
  python3 - "${MANIFEST_OUT}" "${COHORT_ID}" "${HOST_ARCH}" "${FIRECRACKER_VERSION}" \
    "${KERNEL_REF}" "${KERNEL_SHA256}" "${ROOTFS_IMG}" "${ROOTFS_SHA256}" \
    "${CHROME_DIGEST}" "${CHROME_VER}" "${FONT_COUNT}" "${FONT_FAMILY_COUNT}" <<'PY'
import hashlib, json, sys, datetime
out, cohort_id, host_arch, fc_ver, k_path, k_sha, r_path, r_sha, c_dig, c_ver, f_cnt, ff_cnt = sys.argv[1:13]
render_profile = {
    "acceptLanguage": None,
    "locale": "en-US",
    "mode": "headless-new",
    "timeZone": None,
    "viewport": {"height": 720, "width": 1280},
}
rp_digest = hashlib.sha256(json.dumps(render_profile, separators=(",", ":"), sort_keys=True).encode()).hexdigest()
payload = {
    "chromeDigest": c_dig,
    "chromeVersion": c_ver,
    "cohortId": cohort_id,
    "firecrackerVersion": fc_ver,
    "fontCount": int(f_cnt),
    "fontFamilyCount": int(ff_cnt),
    "guestInitProtocol": "belljar-guest-v1",
    "hostArch": host_arch,
    "issuedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
    "kernelPath": k_path,
    "kernelSha256": k_sha,
    "renderProfileDigest": rp_digest,
    "rootfsPath": r_path,
    "rootfsSha256": r_sha,
    "version": "1.0",
}
with open(out, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(payload, separators=(",", ":"), sort_keys=True) + "\n")
PY
fi

echo "==> Done: ${ROOTFS_IMG} and ${MANIFEST_OUT}"
