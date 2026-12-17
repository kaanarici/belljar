// SPDX-License-Identifier: Apache-2.0
// P08: one static Rust executable whose roles are chosen by argv[1] (doctor, relay, version). Zero crates.
mod relay;

use std::io::{Read, Write};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn dup2(old: i32, new: i32) -> i32;
    fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
}

struct Check {
    name: &'static str,
    ok: bool,
    detail: String,
    hint: String,
    ms: u128,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("version") => println!("belljar p08-dev rust {}/{}", std::env::consts::OS, std::env::consts::ARCH),
        Some("relay") => {
            if let Err(e) = relay::relay_main(&args[2..]) {
                eprintln!("relay: {e}");
                std::process::exit(1);
            }
        }
        Some("doctor") => std::process::exit(doctor()),
        _ => {
            eprintln!("usage: belljar doctor|relay|version");
            std::process::exit(2);
        }
    }
}

fn timeout() -> Duration {
    let ms = std::env::var("BELLJAR_DOCTOR_TIMEOUT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(2500);
    Duration::from_millis(ms)
}

fn find_chrome() -> (Option<String>, Vec<String>) {
    let mut cands = vec![std::env::var("BELLJAR_CHROME_PATH").unwrap_or_default()];
    if cfg!(target_os = "macos") {
        cands.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into());
    } else {
        for c in ["/opt/google/chrome/chrome", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"] {
            cands.push(c.into());
        }
    }
    let mut tried = vec![];
    for c in cands.into_iter().filter(|c| !c.is_empty()) {
        use std::os::unix::fs::PermissionsExt;
        tried.push(c.clone());
        if let Ok(m) = std::fs::metadata(&c) {
            if m.is_file() && m.permissions().mode() & 0o111 != 0 {
                return (Some(c), tried);
            }
        }
    }
    (None, tried)
}

fn doctor() -> i32 {
    let mut checks: Vec<Check> = vec![];
    let mut add = |name, ok, detail: String, hint: &str, t0: Instant| {
        checks.push(Check { name, ok, detail, hint: hint.into(), ms: t0.elapsed().as_millis() })
    };

    let t0 = Instant::now();
    let dir = std::env::var("BELLJAR_HOME").map(PathBuf::from).unwrap_or_else(|_| {
        PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/".into())).join(".belljar")
    });
    let probe = dir.join(".doctor-probe");
    match std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&probe, b"ok")) {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            add("state_dir", true, dir.display().to_string(), "", t0)
        }
        Err(e) => add("state_dir", false, e.to_string(), "Make the state dir writable or set BELLJAR_HOME", t0),
    }

    let t0 = Instant::now();
    let (chrome, tried) = find_chrome();
    let Some(chrome) = chrome else {
        add("chrome_binary", false, format!("no Chrome found; checked {tried:?}"), "Install Google Chrome Stable or set BELLJAR_CHROME_PATH", t0);
        return report(&checks);
    };
    match std::fs::read(&chrome) {
        Ok(bytes) => add("chrome_binary", true, format!("{chrome} sha256:{}", hex(&sha256(&bytes))), "", t0),
        Err(e) => {
            add("chrome_binary", false, e.to_string(), "Check permissions on the Chrome binary", t0);
            return report(&checks);
        }
    }

    let t0 = Instant::now();
    let (ok, detail, leaked) = launch(&chrome);
    let hint = if ok {
        ""
    } else if detail.contains("as root without --no-sandbox") {
        "Run as a non-root user; Belljar never disables the Chrome sandbox"
    } else if detail.contains("No usable sandbox") {
        "Chrome sandbox unavailable: allow unprivileged user namespaces (in a container, a seccomp profile that permits unshare(CLONE_NEWUSER))"
    } else {
        "Ensure Chrome can start with --headless=new --remote-debugging-pipe on this host"
    };
    add("cold_launch", ok, detail, hint, t0);
    let t0 = Instant::now();
    if leaked {
        add("process_reap", false, "Chrome process group still alive 1s after Browser.close (force-killed)".into(), "Check signal permissions", t0);
    } else {
        add("process_reap", true, "0 leaked Chrome processes".into(), "", t0);
    }
    report(&checks)
}

fn launch(chrome: &str) -> (bool, String, bool) {
    let udd = std::env::temp_dir().join(format!("belljar-doctor-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&udd);
    let (in_r, mut in_w) = std::io::pipe().expect("pipe");
    let (mut out_r, out_w) = std::io::pipe().expect("pipe");
    use std::os::fd::AsRawFd;
    let (a, b) = (in_r.as_raw_fd(), out_w.as_raw_fd());
    let mut cmd = Command::new(chrome);
    cmd.args(["--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check"])
        .arg(format!("--user-data-dir={}", udd.display()));
    if cfg!(target_os = "macos") {
        cmd.arg("--use-mock-keychain");
    }
    cmd.arg("about:blank").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).process_group(0);
    unsafe {
        cmd.pre_exec(move || {
            // Move both ends above fd 10 first so dup2 into 3/4 cannot clobber the other end.
            let (ha, hb) = (fcntl(a, 0, 10), fcntl(b, 0, 10));
            if ha < 0 || hb < 0 || dup2(ha, 3) < 0 || dup2(hb, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (false, e.to_string(), false),
    };
    drop(in_r);
    drop(out_w);
    let pgid = child.id() as i32;
    let mut stderr = child.stderr.take().unwrap();
    let (etx, erx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        let _ = etx.send(s);
    });
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = vec![];
        let mut byte = [0u8; 1];
        while out_r.read(&mut byte).map(|n| n == 1).unwrap_or(false) && byte[0] != 0 {
            buf.push(byte[0]);
        }
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
    });
    let _ = in_w.write_all(b"{\"id\":1,\"method\":\"Browser.getVersion\"}\0");
    let (mut ok, mut detail) = (false, String::new());
    match rx.recv_timeout(timeout()) {
        Ok(s) => match s.split("\"product\":\"").nth(1).and_then(|r| r.split('"').next()) {
            Some(p) => (ok, detail) = (true, format!("ready, {p}")),
            None => detail = "no CDP reply".into(),
        },
        Err(_) => detail = format!("no CDP reply within {:?}", timeout()),
    }
    if !ok {
        // A failed launch is diagnosed now, not after a graceful-close wait.
        unsafe { kill(-pgid, 9) };
    }
    let _ = in_w.write_all(b"{\"id\":2,\"method\":\"Browser.close\"}\0");
    drop(in_w);
    let deadline = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < deadline && child.try_wait().ok().flatten().is_none() {
        std::thread::sleep(Duration::from_millis(10));
    }
    if child.try_wait().ok().flatten().is_none() {
        unsafe { kill(-pgid, 9) };
        let _ = child.wait();
    }
    let mut leaked = true; // poll up to 1 s for the whole group (zygote, renderers) to exit
    for _ in 0..50 {
        std::thread::sleep(Duration::from_millis(20));
        leaked = unsafe { kill(-pgid, 0) } == 0;
        if !leaked {
            break;
        }
    }
    unsafe { kill(-pgid, 9) };
    if !ok {
        let err = erx.recv_timeout(Duration::from_millis(200)).unwrap_or_default();
        let tail: String = err.chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
        detail = format!("{detail}; stderr: {tail}");
    }
    let _ = std::fs::remove_dir_all(&udd);
    (ok, detail, leaked)
}

fn report(checks: &[Check]) -> i32 {
    let ok = checks.iter().all(|c| c.ok);
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n");
    let items: Vec<String> = checks
        .iter()
        .map(|c| format!("    {{\"name\":\"{}\",\"ok\":{},\"detail\":\"{}\",\"hint\":\"{}\",\"ms\":{}}}", c.name, c.ok, esc(&c.detail), esc(&c.hint), c.ms))
        .collect();
    println!("{{\n  \"ok\": {ok},\n  \"os\": \"{}\",\n  \"arch\": \"{}\",\n  \"checks\": [\n{}\n  ]\n}}", std::env::consts::OS, std::env::consts::ARCH, items.join(",\n"));
    if ok { 0 } else { 1 }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let mut v = h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7].wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            let t2 = s0.wrapping_add(maj);
            v = [t1.wrapping_add(t2), v[0], v[1], v[2], v[3].wrapping_add(t1), v[4], v[5], v[6]];
        }
        for i in 0..8 {
            h[i] = h[i].wrapping_add(v[i]);
        }
    }
    let mut out = [0u8; 32];
    for i in 0..8 {
        out[i * 4..i * 4 + 4].copy_from_slice(&h[i].to_be_bytes());
    }
    out
}
