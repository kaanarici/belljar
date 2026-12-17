#!/bin/sh
# P08 blank-host checks. Artifacts come from package.ts in $OUT (bun-*, go-*, rust-*, timer-*).
#   blank-host.sh mac <OUT>                               fresh temp HOME, env -i, 2-command curl install, doctor, faults, cold start
#   blank-host.sh linux <OUT> <arm64|amd64> <image> <glibc|musl> [chrome]
#                                                          fresh container; with "chrome", install Chromium and run doctor as non-root
# DOCKER_OPTS is passed to docker run (e.g. --security-opt seccomp=unconfined so Chrome can use its userns sandbox).
# Prints one JSON object per line on stdout.
set -eu
mode=$1 OUT=$2
N=${N:-30}

if [ "$mode" = mac ]; then
  S=$(mktemp -d /tmp/p08/mac.XXXX)
  mkdir -p "$S/www"
  for a in bun go rust; do gzip -9 -c "$OUT/$a-darwin-arm64" > "$S/www/belljar-$a-darwin-arm64.gz"; done
  printf '#!/bin/sh\nsleep 30\n' > "$S/hang.sh"; printf '#!/bin/sh\necho "fatal: boom" >&2\nexit 1\n' > "$S/crash.sh"
  chmod +x "$S/hang.sh" "$S/crash.sh"
  python3 -m http.server 8765 --bind 127.0.0.1 --directory "$S/www" >/dev/null 2>&1 &
  srv=$!
  trap 'kill $srv 2>/dev/null; pkill -f "$S" 2>/dev/null || true' EXIT
  sleep 1
  for a in bun go rust; do
    H=$(mktemp -d "$S/home-$a.XXXX")
    clean() { env -i HOME="$H" TMPDIR="$H/tmp/" PATH="$H/.local/bin:/usr/bin:/bin" "$@"; }
    mkdir -p "$H/tmp"
    # The documented install: command 1 downloads and installs, command 2 runs doctor.
    t0=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
    clean sh -c "mkdir -p ~/.local/bin && curl -fsSL http://127.0.0.1:8765/belljar-$a-darwin-arm64.gz | gunzip > ~/.local/bin/belljar && chmod +x ~/.local/bin/belljar"
    t1=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
    d=$( [ $a = bun ] && echo "doctor --json" || echo doctor )
    rc=0; clean sh -c "cd ~ && belljar $d" > "$S/doctor-$a.json" 2>"$S/doctor-$a.err" || rc=$?
    t2=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
    printf '{"host":"mac","alt":"%s","install_ms":%s,"doctor_ms":%s,"doctor_rc":%s}\n' "$a" $((t1 - t0)) $((t2 - t1)) $rc
    v=$( [ $a = bun ] && echo --help || echo version )
    printf '{"host":"mac","alt":"%s","cold_start":%s}\n' "$a" "$(clean "$OUT/timer-darwin-arm64" "$N" "$H/.local/bin/belljar" $v)"
    for f in hang crash ro_home; do
      rc=0; FH=$H; [ $f = ro_home ] && { FH=$(mktemp -d "$S/ro.XXXX"); chmod 500 "$FH"; }
      t0=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
      if [ $f = ro_home ]; then
        env -i HOME="$FH" TMPDIR="$H/tmp/" PATH=/usr/bin:/bin "$H/.local/bin/belljar" $d > "$S/f-$a-$f.out" 2>&1 || rc=$?
      else
        clean env BELLJAR_CHROME_PATH="$S/$f.sh" belljar $d > "$S/f-$a-$f.out" 2>&1 || rc=$?
      fi
      t1=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
      failed=$(tr -d '\n' < "$S/f-$a-$f.out" | grep -o '"name": *"[a-z_]*", *"ok": *false' | grep -o '"[a-z_]*",' | tr -d '",' | tr '\n' ' ')
      printf '{"host":"mac","alt":"%s","fault":"%s","rc":%s,"ms":%s,"failed_checks":"%s"}\n' "$a" $f $rc $((t1 - t0)) "$failed"
      [ $f = ro_home ] && chmod 700 "$FH"
    done
    pgrep -f "$H" >/dev/null && echo "{\"host\":\"mac\",\"alt\":\"$a\",\"leak\":\"process under $H still running\"}"
  done
  echo "{\"scratch\":\"$S\"}"
  exit 0
fi

arch=$3 image=$4 libc=$5 chrome=${6:-}
bunsuf=$arch; [ "$libc" = musl ] && bunsuf=$arch-musl
docker run --rm ${DOCKER_OPTS:-} --platform "linux/$arch" -v "$OUT:/dist:ro" -e N="$N" -e BUNSUF="$bunsuf" -e ARCH="$arch" -e IMAGE="$image" -e CHROME="$chrome" "$image" sh -c '
set -eu
now() { cat /proc/uptime | cut -d" " -f1 | tr -d .; }  # centiseconds; only used for coarse install/doctor wall time
if [ -n "$CHROME" ]; then
  if command -v apt-get >/dev/null; then apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends chromium >/dev/null 2>&1; useradd -m u
  else apk add -q chromium >/dev/null; adduser -D u; fi
fi
id u >/dev/null 2>&1 || { if command -v useradd >/dev/null; then useradd -m u; else adduser -D u; fi; }
cp /dist/timer-linux-$ARCH /usr/local/bin/timer
for a in bun go rust; do
  src=/dist/$a-linux-$ARCH; [ $a = bun ] && src=/dist/bun-linux-$BUNSUF
  t0=$(now)
  su u -c "mkdir -p ~/.local/bin && gzip -9 -c $src | gunzip > ~/.local/bin/belljar && chmod +x ~/.local/bin/belljar"
  t1=$(now)
  B=$(su u -c 'printf %s "$HOME/.local/bin/belljar"')
  d="doctor"; [ $a = bun ] && d="doctor --json"
  v="version"; [ $a = bun ] && v="--help"
  rc=0; out=$(su u -c "cd ~ && $B $d" 2>&1) || rc=$?
  t2=$(now)
  failed=$(echo "$out" | tr -d "\n" | grep -o "\"name\": *\"[a-z_]*\", *\"ok\": *false" | grep -o "\"[a-z_]*\"," | tr -d "\",\n" | tr " " "+")
  hint=$(echo "$out" | grep -o "\"hint\": *\"[^\"]*\"" | head -1 | cut -c1-140 | tr -d "\"")
  cs=$(su u -c "timer $N $B $v" 2>&1 || echo "{\"error\":\"$(su u -c "$B $v" 2>&1 | head -1 | tr -d "\"")\"}")
  printf "{\"host\":\"%s/%s\",\"chrome\":\"%s\",\"alt\":\"%s\",\"install_cs\":%s,\"doctor_cs\":%s,\"doctor_rc\":%s,\"failed\":\"%s\",\"hint\":\"%s\",\"cold_start\":%s}\n" \
    "$IMAGE" "$ARCH" "${CHROME:-none}" $a $((t1-t0)) $((t2-t1)) $rc "$failed" "$hint" "$cs"
  if [ -n "$CHROME" ]; then
    rc=0; out=$(cd / && BELLJAR_DOCTOR_TIMEOUT_MS=8000 $B $d 2>&1) || rc=$?
    failed=$(echo "$out" | tr -d "\n" | grep -o "\"name\": *\"[a-z_]*\", *\"ok\": *false" | grep -o "\"[a-z_]*\"," | tr -d "\",\n" | tr " " "+")
    hint=$(echo "$out" | grep -o "\"hint\": *\"[^\"]*\"" | head -1 | cut -c1-140 | tr -d "\"")
    printf "{\"host\":\"%s/%s\",\"as\":\"root\",\"alt\":\"%s\",\"doctor_rc\":%s,\"failed\":\"%s\",\"hint\":\"%s\"}\n" "$IMAGE" "$ARCH" $a $rc "$failed" "$hint"
    [ $a = go ] && echo "$out" | head -40 >&2
  fi
done
'
