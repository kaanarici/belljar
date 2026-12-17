// SPDX-License-Identifier: Apache-2.0
// Minimal competing CDP WebSocket relay prototype in Rust:
// zero external crates, single-threaded non-blocking poll(2) event loop, RFC 6455 framing.

use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicBool, Ordering};

const WS_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

const POLLIN: i16 = 0x0001;
const POLLOUT: i16 = 0x0004;
const POLLERR: i16 = 0x0008;
const POLLHUP: i16 = 0x0010;
const POLLNVAL: i16 = 0x0020;

unsafe extern "C" {
    fn poll(fds: *mut PollFd, nfds: NfdsT, timeout: i32) -> i32;
}

#[cfg(target_os = "linux")]
type NfdsT = u64;
#[cfg(not(target_os = "linux"))]
type NfdsT = u32;

static STOP: AtomicBool = AtomicBool::new(false);

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64) * 8;
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn ws_accept(key: &str) -> String {
    let mut buf = Vec::with_capacity(key.len() + WS_GUID.len());
    buf.extend_from_slice(key.trim().as_bytes());
    buf.extend_from_slice(WS_GUID);
    base64_encode(&sha1(&buf))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

fn encode_ws_frame(out: &mut Vec<u8>, fin: bool, opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) {
    let b0 = (if fin { 0x80 } else { 0 }) | (opcode & 0x0f);
    out.push(b0);
    let mask_bit = if mask.is_some() { 0x80u8 } else { 0 };
    let len = payload.len();
    if len < 126 {
        out.push(mask_bit | (len as u8));
    } else if len <= 0xffff {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    if let Some(m) = mask {
        out.extend_from_slice(&m);
        let start = out.len();
        out.extend_from_slice(payload);
        for (i, b) in out[start..].iter_mut().enumerate() {
            *b ^= m[i & 3];
        }
    } else {
        out.extend_from_slice(payload);
    }
}

struct ParsedFrame {
    fin: bool,
    opcode: u8,
    payload: Vec<u8>,
    consumed: usize,
}

fn try_parse_ws_frame(buf: &[u8]) -> Option<ParsedFrame> {
    if buf.len() < 2 {
        return None;
    }
    let fin = (buf[0] & 0x80) != 0;
    let opcode = buf[0] & 0x0f;
    let masked = (buf[1] & 0x80) != 0;
    let mut pos = 2usize;
    let plen: usize = match buf[1] & 0x7f {
        126 => {
            if buf.len() < pos + 2 {
                return None;
            }
            let v = u16::from_be_bytes([buf[pos], buf[pos + 1]]) as usize;
            pos += 2;
            v
        }
        127 => {
            if buf.len() < pos + 8 {
                return None;
            }
            let v = u64::from_be_bytes([
                buf[pos],
                buf[pos + 1],
                buf[pos + 2],
                buf[pos + 3],
                buf[pos + 4],
                buf[pos + 5],
                buf[pos + 6],
                buf[pos + 7],
            ]) as usize;
            pos += 8;
            v
        }
        v => v as usize,
    };
    let mask_key = if masked {
        if buf.len() < pos + 4 {
            return None;
        }
        let k = [buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]];
        pos += 4;
        Some(k)
    } else {
        None
    };
    if buf.len() < pos + plen {
        return None;
    }
    let mut payload = buf[pos..pos + plen].to_vec();
    if let Some(k) = mask_key {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= k[i & 3];
        }
    }
    Some(ParsedFrame {
        fin,
        opcode,
        payload,
        consumed: pos + plen,
    })
}

struct UpstreamTarget {
    host: String,
    path: String,
}

fn parse_ws_url(raw: &str) -> Result<UpstreamTarget, String> {
    let rest = raw
        .strip_prefix("ws://")
        .ok_or_else(|| format!("unsupported upstream scheme: {raw}"))?;
    let (host, path) = match rest.find('/') {
        Some(i) => (rest[..i].to_string(), rest[i..].to_string()),
        None => (rest.to_string(), "/".to_string()),
    };
    Ok(UpstreamTarget { host, path })
}

struct Session {
    client: TcpStream,
    client_rx: Vec<u8>,
    client_tx: Vec<u8>,
    client_tx_off: usize,
    client_ws_ready: bool,

    upstream: Option<TcpStream>,
    upstream_rx: Vec<u8>,
    upstream_tx: Vec<u8>,
    upstream_tx_off: usize,
    upstream_ws_ready: bool,

    mask_seq: u32,
    dead: bool,
}

impl Session {
    fn new(client: TcpStream) -> Self {
        let _ = client.set_nodelay(true);
        let _ = client.set_nonblocking(true);
        Self {
            client,
            client_rx: Vec::with_capacity(4096),
            client_tx: Vec::with_capacity(4096),
            client_tx_off: 0,
            client_ws_ready: false,
            upstream: None,
            upstream_rx: Vec::with_capacity(4096),
            upstream_tx: Vec::with_capacity(4096),
            upstream_tx_off: 0,
            upstream_ws_ready: false,
            mask_seq: 0x1357_9bdf,
            dead: false,
        }
    }

    fn next_mask(&mut self) -> [u8; 4] {
        self.mask_seq = self.mask_seq.wrapping_mul(1664525).wrapping_add(1013904223);
        self.mask_seq.to_be_bytes()
    }

    fn drain_tx(stream: &mut TcpStream, buf: &mut Vec<u8>, off: &mut usize) -> bool {
        while *off < buf.len() {
            match stream.write(&buf[*off..]) {
                Ok(0) => return false,
                Ok(n) => *off += n,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => return false,
            }
        }
        if *off == buf.len() {
            buf.clear();
            *off = 0;
        } else if *off > 65536 {
            buf.drain(..*off);
            *off = 0;
        }
        true
    }

    fn read_into(stream: &mut TcpStream, rx: &mut Vec<u8>) -> bool {
        let mut tmp = [0u8; 16384];
        loop {
            match stream.read(&mut tmp) {
                Ok(0) => return false,
                Ok(n) => rx.extend_from_slice(&tmp[..n]),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return true,
                Err(_) => return false,
            }
        }
    }

    fn on_client_readable(&mut self, target: &UpstreamTarget) {
        if !Self::read_into(&mut self.client, &mut self.client_rx) {
            self.dead = true;
            return;
        }
        if !self.client_ws_ready {
            if let Some(end) = find_header_end(&self.client_rx) {
                let hdr_text = String::from_utf8_lossy(&self.client_rx[..end]);
                let mut key: Option<String> = None;
                for line in hdr_text.lines() {
                    if let Some((name, val)) = line.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("sec-websocket-key") {
                            key = Some(val.trim().to_string());
                        }
                    }
                }
                self.client_rx.drain(..end);
                let Some(k) = key else {
                    self.client_tx
                        .extend_from_slice(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
                    let _ = Self::drain_tx(&mut self.client, &mut self.client_tx, &mut self.client_tx_off);
                    self.dead = true;
                    return;
                };
                let accept = ws_accept(&k);
                let resp = format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                );
                self.client_tx.extend_from_slice(resp.as_bytes());
                self.client_ws_ready = true;

                // Connect upstream immediately (local loopback TCP connect is <50us)
                match TcpStream::connect(&target.host) {
                    Ok(up) => {
                        let _ = up.set_nodelay(true);
                        let _ = up.set_nonblocking(true);
                        let req = format!(
                            "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
                            target.path, target.host
                        );
                        self.upstream_tx.extend_from_slice(req.as_bytes());
                        self.upstream = Some(up);
                    }
                    Err(_) => {
                        self.dead = true;
                        return;
                    }
                }
            }
        }
        if self.client_ws_ready && self.upstream_ws_ready {
            self.forward_client_frames();
        }
    }

    fn forward_client_frames(&mut self) {
        let mut consumed_total = 0usize;
        while let Some(frame) = try_parse_ws_frame(&self.client_rx[consumed_total..]) {
            consumed_total += frame.consumed;
            match frame.opcode {
                0x8 => {
                    let mask = self.next_mask();
                    encode_ws_frame(&mut self.upstream_tx, true, 0x8, &frame.payload, Some(mask));
                    self.dead = true;
                    break;
                }
                0x9 => {
                    encode_ws_frame(&mut self.client_tx, true, 0xa, &frame.payload, None);
                }
                0xa => {}
                op => {
                    let mask = self.next_mask();
                    encode_ws_frame(&mut self.upstream_tx, frame.fin, op, &frame.payload, Some(mask));
                }
            }
        }
        if consumed_total > 0 {
            self.client_rx.drain(..consumed_total);
        }
    }

    fn on_upstream_readable(&mut self) {
        let Some(up) = self.upstream.as_mut() else {
            self.dead = true;
            return;
        };
        if !Self::read_into(up, &mut self.upstream_rx) {
            self.dead = true;
            return;
        }
        if !self.upstream_ws_ready {
            if let Some(end) = find_header_end(&self.upstream_rx) {
                let hdr = String::from_utf8_lossy(&self.upstream_rx[..end]);
                if !hdr.contains(" 101 ") {
                    self.dead = true;
                    return;
                }
                self.upstream_rx.drain(..end);
                self.upstream_ws_ready = true;
                // Flush any queued client WS frames received while upstream handshake completed
                self.forward_client_frames();
            }
        }
        if self.upstream_ws_ready {
            let mut consumed_total = 0usize;
            while let Some(frame) = try_parse_ws_frame(&self.upstream_rx[consumed_total..]) {
                consumed_total += frame.consumed;
                match frame.opcode {
                    0x8 => {
                        encode_ws_frame(&mut self.client_tx, true, 0x8, &frame.payload, None);
                        self.dead = true;
                        break;
                    }
                    0x9 => {
                        let mask = self.next_mask();
                        encode_ws_frame(&mut self.upstream_tx, true, 0xa, &frame.payload, Some(mask));
                    }
                    0xa => {}
                    op => {
                        encode_ws_frame(&mut self.client_tx, frame.fin, op, &frame.payload, None);
                    }
                }
            }
            if consumed_total > 0 {
                self.upstream_rx.drain(..consumed_total);
            }
        }
    }

    fn flush_both(&mut self) {
        if self.client_tx_off < self.client_tx.len() {
            if !Self::drain_tx(&mut self.client, &mut self.client_tx, &mut self.client_tx_off) {
                self.dead = true;
            }
        }
        if let Some(up) = self.upstream.as_mut() {
            if self.upstream_tx_off < self.upstream_tx.len() {
                if !Self::drain_tx(up, &mut self.upstream_tx, &mut self.upstream_tx_off) {
                    self.dead = true;
                }
            }
        }
    }
}

fn parse_arg(args: &[String], flag: &str) -> Result<String, String> {
    for i in 0..args.len() {
        if args[i] == flag {
            if let Some(v) = args.get(i + 1) {
                return Ok(v.clone());
            }
        }
    }
    Err(format!("missing {flag}"))
}

pub fn relay_main(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let listen = parse_arg(args, "--listen")?;
    let upstream_raw = parse_arg(args, "--upstream")?;
    let target = parse_ws_url(&upstream_raw)?;

    let listener = TcpListener::bind(&listen)?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    println!("READY {port}");
    io::stdout().flush()?;

    let mut sessions: Vec<Session> = Vec::new();
    let mut pollfds: Vec<PollFd> = Vec::new();

    while !STOP.load(Ordering::Relaxed) {
        pollfds.clear();
        pollfds.push(PollFd {
            fd: listener.as_raw_fd(),
            events: POLLIN,
            revents: 0,
        });

        let mut map: Vec<(usize, bool)> = Vec::with_capacity(sessions.len() * 2);
        for (idx, s) in sessions.iter().enumerate() {
            let mut ev = POLLIN;
            if s.client_tx_off < s.client_tx.len() {
                ev |= POLLOUT;
            }
            pollfds.push(PollFd {
                fd: s.client.as_raw_fd(),
                events: ev,
                revents: 0,
            });
            map.push((idx, true));

            if let Some(up) = s.upstream.as_ref() {
                let mut uev = POLLIN;
                if s.upstream_tx_off < s.upstream_tx.len() {
                    uev |= POLLOUT;
                }
                pollfds.push(PollFd {
                    fd: up.as_raw_fd(),
                    events: uev,
                    revents: 0,
                });
                map.push((idx, false));
            }
        }

        let rc = unsafe { poll(pollfds.as_mut_ptr(), pollfds.len() as NfdsT, 50) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }

        if (pollfds[0].revents & POLLIN) != 0 {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => sessions.push(Session::new(stream)),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
        }

        for (slot_idx, &(sess_idx, is_client)) in map.iter().enumerate() {
            let rev = pollfds[slot_idx + 1].revents;
            if rev == 0 {
                continue;
            }
            let s = &mut sessions[sess_idx];
            if s.dead {
                continue;
            }
            if (rev & (POLLERR | POLLNVAL)) != 0 {
                s.dead = true;
                continue;
            }
            if (rev & (POLLIN | POLLHUP)) != 0 {
                if is_client {
                    s.on_client_readable(&target);
                } else {
                    s.on_upstream_readable();
                }
            }
            s.flush_both();
        }

        // Flush any newly enqueued bytes from handshakes/forwarding
        for s in sessions.iter_mut() {
            if !s.dead {
                s.flush_both();
            }
        }
        sessions.retain(|s| !s.dead);
    }
    Ok(())
}
