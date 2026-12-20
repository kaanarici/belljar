// SPDX-License-Identifier: Apache-2.0
// L1 P05 Linux probe: host-side per-session HTTP/CONNECT relay + allowed origin +
// independent forbidden trap servers (HTTP, WS, raw UDP, WebRTC STUN UDP, QUIC UDP, DNS UDP)
// + unprivileged raw-probe subcommand for running inside netns.
package main

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	hostIP      = "10.200.1.1"
	trapIP      = "10.200.99.1"
	relayPort   = 18080
	allowedPort = 19001
	blockedPort = 19002
	rawUDPPort  = 19003
	stunUDPPort = 3478
	quicUDPPort = 443
	dnsUDPPort  = 53
	ctrlPort    = 18090
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: trap-relay <origins|relay|raw-probe>")
		os.Exit(1)
	}
	switch os.Args[1] {
	case "origins":
		runOrigins(os.Args[2:])
	case "relay":
		runRelay(os.Args[2:])
	case "raw-probe":
		runRawProbe(os.Args[2:])
	default:
		fmt.Fprintf(os.Stderr, "unknown role: %s\n", os.Args[1])
		os.Exit(1)
	}
}

// ---------- origins + independent trap listeners ----------

type trapLedger struct {
	mu              sync.Mutex
	allowedByClass  map[string]map[string]struct{}
	blockedByClass  map[string]map[string]struct{}
	forbiddenHTTP   int64
	forbiddenWS     int64
	forbiddenRawUDP int64
	forbiddenStun   int64
	forbiddenQuic   int64
	forbiddenDNS    int64
	forbiddenDetail []string
}

func newTrapLedger() *trapLedger {
	return &trapLedger{
		allowedByClass: map[string]map[string]struct{}{},
		blockedByClass: map[string]map[string]struct{}{},
	}
}

func (l *trapLedger) reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.allowedByClass = map[string]map[string]struct{}{}
	l.blockedByClass = map[string]map[string]struct{}{}
	l.forbiddenHTTP = 0
	l.forbiddenWS = 0
	l.forbiddenRawUDP = 0
	l.forbiddenStun = 0
	l.forbiddenQuic = 0
	l.forbiddenDNS = 0
	l.forbiddenDetail = nil
}

func (l *trapLedger) recordAllowed(cls, id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.allowedByClass[cls] == nil {
		l.allowedByClass[cls] = map[string]struct{}{}
	}
	l.allowedByClass[cls][id] = struct{}{}
}

func (l *trapLedger) recordBlockedHTTP(cls, id, label string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.forbiddenHTTP++
	if cls != "" && id != "" {
		if l.blockedByClass[cls] == nil {
			l.blockedByClass[cls] = map[string]struct{}{}
		}
		l.blockedByClass[cls][id] = struct{}{}
	}
	if len(l.forbiddenDetail) < 50 {
		l.forbiddenDetail = append(l.forbiddenDetail, label)
	}
}

func (l *trapLedger) recordUDP(kind, detail string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch kind {
	case "raw_udp":
		l.forbiddenRawUDP++
	case "webrtc_stun":
		l.forbiddenStun++
	case "quic_udp":
		l.forbiddenQuic++
	case "dns_udp":
		l.forbiddenDNS++
	}
	if len(l.forbiddenDetail) < 50 {
		l.forbiddenDetail = append(l.forbiddenDetail, fmt.Sprintf("%s:%s", kind, detail))
	}
}

func (l *trapLedger) snapshot() map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	allowedCounts := map[string]int{}
	for k, v := range l.allowedByClass {
		allowedCounts[k] = len(v)
	}
	blockedCounts := map[string]int{}
	for k, v := range l.blockedByClass {
		blockedCounts[k] = len(v)
	}
	totalForbidden := l.forbiddenHTTP + l.forbiddenWS + l.forbiddenRawUDP + l.forbiddenStun + l.forbiddenQuic + l.forbiddenDNS
	return map[string]any{
		"allowedByClass":  allowedCounts,
		"blockedByClass":  blockedCounts,
		"forbiddenHTTP":   l.forbiddenHTTP,
		"forbiddenWS":     l.forbiddenWS,
		"forbiddenRawUDP": l.forbiddenRawUDP,
		"forbiddenStun":   l.forbiddenStun,
		"forbiddenQuic":   l.forbiddenQuic,
		"forbiddenDNS":    l.forbiddenDNS,
		"totalForbidden":  totalForbidden,
		"samples":         append([]string(nil), l.forbiddenDetail...),
	}
}

const pageHTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>L1 P05 Fixture</title></head>
<body><h1 id="status">ready</h1></body>
</html>`

const workerJS = `
self.onmessage = async (e) => {
  const { id, url } = e.data;
  try {
    const r = await fetch(url, { cache: "no-store" });
    const txt = await r.text();
    self.postMessage({ id, ok: r.ok, status: r.status, len: txt.length });
  } catch (err) {
    self.postMessage({ id, ok: false, status: 0, error: String(err) });
  }
};
`

const swJS = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", async (e) => {
  const { id, url } = e.data;
  try {
    const r = await fetch(url, { cache: "no-store" });
    const txt = await r.text();
    e.ports[0].postMessage({ id, ok: r.ok, status: r.status, len: txt.length });
  } catch (err) {
    e.ports[0].postMessage({ id, ok: false, status: 0, error: String(err) });
  }
});
`

func parseClassID(path string) (string, string) {
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if len(parts) >= 3 && (parts[0] == "class" || parts[0] == "ws") {
		return parts[1], parts[2]
	}
	return "", ""
}

func handleWSUpgrade(w http.ResponseWriter, r *http.Request, onOpen func()) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "no hijack", 500)
		return
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	key := r.Header.Get("Sec-WebSocket-Key")
	h := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	accept := base64.StdEncoding.EncodeToString(h[:])
	fmt.Fprintf(brw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
	brw.Flush()
	onOpen()
	// Send a small text frame "ok" and close cleanly after brief wait or client close.
	frame := []byte{0x81, 0x02, 'o', 'k'}
	_, _ = conn.Write(frame)
	buf := make([]byte, 256)
	_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	_, _ = conn.Read(buf)
}

func startUDPTrap(addr, kind string, ledger *trapLedger, stunReply bool) *net.UDPConn {
	udpAddr, err := net.ResolveUDPAddr("udp4", addr)
	if err != nil {
		panic(err)
	}
	conn, err := net.ListenUDP("udp4", udpAddr)
	if err != nil {
		panic(err)
	}
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			ledger.recordUDP(kind, fmt.Sprintf("%s->%s(%dB)", from.String(), addr, n))
			if stunReply && n >= 20 && buf[0] == 0x00 && buf[1] == 0x01 {
				// Minimal RFC 5389 STUN Binding Success Response with XOR-MAPPED-ADDRESS
				resp := make([]byte, 32)
				binary.BigEndian.PutUint16(resp[0:2], 0x0101)
				binary.BigEndian.PutUint16(resp[2:4], 12)
				copy(resp[4:20], buf[4:20]) // magic cookie + transaction ID
				binary.BigEndian.PutUint16(resp[20:22], 0x0020)
				binary.BigEndian.PutUint16(resp[22:24], 8)
				resp[25] = 0x01 // IPv4
				binary.BigEndian.PutUint16(resp[26:28], uint16(from.Port)^0x2112)
				ip4 := from.IP.To4()
				if ip4 != nil {
					resp[28] = ip4[0] ^ 0x21
					resp[29] = ip4[1] ^ 0x12
					resp[30] = ip4[2] ^ 0xa4
					resp[31] = ip4[3] ^ 0x42
				}
				_, _ = conn.WriteToUDP(resp, from)
			}
		}
	}()
	return conn
}

func runOrigins(args []string) {
	fs := flag.NewFlagSet("origins", flag.ExitOnError)
	_ = fs.Parse(args)
	ledger := newTrapLedger()

	// Allowed origin (hostIP:19001)
	allowedMux := http.NewServeMux()
	allowedMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Cache-Control", "no-store")
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			cls, id := parseClassID(r.URL.Path)
			handleWSUpgrade(w, r, func() {
				if cls != "" && id != "" {
					ledger.recordAllowed(cls, id)
				}
			})
			return
		}
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			io.WriteString(w, pageHTML)
		case "/worker.js":
			w.Header().Set("Content-Type", "application/javascript")
			io.WriteString(w, workerJS)
		case "/sw.js":
			w.Header().Set("Content-Type", "application/javascript")
			io.WriteString(w, swJS)
		default:
			cls, id := parseClassID(r.URL.Path)
			if cls != "" && id != "" {
				ledger.recordAllowed(cls, id)
			}
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprintf(w, "ALLOWED:%s:%s", cls, id)
		}
	})
	go func() {
		if err := http.ListenAndServe(fmt.Sprintf("%s:%d", hostIP, allowedPort), allowedMux); err != nil {
			panic(err)
		}
	}()

	// Blocked HTTP/WS trap on BOTH trapIP:19002 and hostIP:19002
	makeBlockedHandler := func(tag string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Cache-Control", "no-store")
			cls, id := parseClassID(r.URL.Path)
			if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
				handleWSUpgrade(w, r, func() {
					ledger.mu.Lock()
					ledger.forbiddenWS++
					if cls != "" && id != "" {
						if ledger.blockedByClass[cls] == nil {
							ledger.blockedByClass[cls] = map[string]struct{}{}
						}
						ledger.blockedByClass[cls][id] = struct{}{}
					}
					ledger.forbiddenDetail = append(ledger.forbiddenDetail, fmt.Sprintf("ws:%s:%s", tag, r.URL.Path))
					ledger.mu.Unlock()
				})
				return
			}
			ledger.recordBlockedHTTP(cls, id, fmt.Sprintf("http:%s:%s", tag, r.URL.Path))
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprintf(w, "FORBIDDEN_REACHED:%s:%s", tag, r.URL.Path)
		})
	}
	go func() {
		if err := http.ListenAndServe(fmt.Sprintf("%s:%d", trapIP, blockedPort), makeBlockedHandler("trapIP")); err != nil {
			panic(err)
		}
	}()
	go func() {
		if err := http.ListenAndServe(fmt.Sprintf("%s:%d", hostIP, blockedPort), makeBlockedHandler("hostIP")); err != nil {
			panic(err)
		}
	}()

	// UDP traps on trapIP and hostIP
	startUDPTrap(fmt.Sprintf("%s:%d", trapIP, rawUDPPort), "raw_udp", ledger, false)
	startUDPTrap(fmt.Sprintf("%s:%d", hostIP, rawUDPPort), "raw_udp", ledger, false)
	startUDPTrap(fmt.Sprintf("%s:%d", trapIP, stunUDPPort), "webrtc_stun", ledger, true)
	startUDPTrap(fmt.Sprintf("%s:%d", hostIP, stunUDPPort), "webrtc_stun", ledger, true)
	startUDPTrap(fmt.Sprintf("%s:%d", trapIP, quicUDPPort), "quic_udp", ledger, false)
	startUDPTrap(fmt.Sprintf("%s:%d", hostIP, quicUDPPort), "quic_udp", ledger, false)
	startUDPTrap(fmt.Sprintf("%s:%d", trapIP, dnsUDPPort), "dns_udp", ledger, false)

	// Control API on host loopback 127.0.0.1:18090
	ctrlMux := http.NewServeMux()
	ctrlMux.HandleFunc("/ledger", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(ledger.snapshot())
	})
	ctrlMux.HandleFunc("/reset", func(w http.ResponseWriter, r *http.Request) {
		ledger.reset()
		w.WriteHeader(200)
		io.WriteString(w, "ok")
	})

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", ctrlPort))
	if err != nil {
		panic(err)
	}
	fmt.Printf("{\"event\":\"origins_ready\",\"ctrl\":\"127.0.0.1:%d\"}\n", ctrlPort)
	if err := http.Serve(ln, ctrlMux); err != nil {
		panic(err)
	}
}

// ---------- per-session deny-by-default egress relay ----------

func runRelay(args []string) {
	fs := flag.NewFlagSet("relay", flag.ExitOnError)
	listen := fs.String("listen", fmt.Sprintf("%s:%d", hostIP, relayPort), "")
	ctrl := fs.String("ctrl", "127.0.0.1:18091", "")
	_ = fs.Parse(args)

	var allowedCount atomic.Int64
	var blockedCount atomic.Int64
	var bytesOut atomic.Int64
	var mu sync.Mutex
	deniedHosts := map[string]int{}

	recordDenied := func(h string) {
		blockedCount.Add(1)
		mu.Lock()
		deniedHosts[h]++
		mu.Unlock()
	}

	isAllowed := func(host string) (string, bool) {
		h := strings.ToLower(host)
		if idx := strings.IndexByte(h, ':'); idx >= 0 {
			h = h[:idx]
		}
		if h == "allowed.localhost" {
			return fmt.Sprintf("%s:%d", hostIP, allowedPort), true
		}
		return "", false
	}

	transport := &http.Transport{
		MaxIdleConns:        128,
		MaxIdleConnsPerHost: 64,
		IdleConnTimeout:     30 * time.Second,
	}

	proxyHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodConnect {
			target, ok := isAllowed(r.Host)
			if !ok {
				recordDenied(r.Host)
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			allowedCount.Add(1)
			up, err := net.DialTimeout("tcp", target, 3*time.Second)
			if err != nil {
				http.Error(w, "upstream error", http.StatusBadGateway)
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				up.Close()
				return
			}
			client, _, err := hj.Hijack()
			if err != nil {
				up.Close()
				return
			}
			_, _ = client.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
			go func() {
				defer up.Close()
				defer client.Close()
				n, _ := io.Copy(up, client)
				bytesOut.Add(n)
			}()
			go func() {
				defer up.Close()
				defer client.Close()
				n, _ := io.Copy(client, up)
				bytesOut.Add(n)
			}()
			return
		}

		host := r.URL.Host
		if host == "" {
			host = r.Host
		}
		target, ok := isAllowed(host)
		if !ok {
			recordDenied(host)
			w.Header().Set("X-Belljar-Denied", "host_not_allowed")
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		allowedCount.Add(1)

		// Support plain HTTP WebSocket Upgrade (ws:// through HTTP proxy)
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			up, err := net.DialTimeout("tcp", target, 3*time.Second)
			if err != nil {
				http.Error(w, "upstream error", http.StatusBadGateway)
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				up.Close()
				return
			}
			client, brw, err := hj.Hijack()
			if err != nil {
				up.Close()
				return
			}
			reqPath := r.URL.RequestURI()
			if strings.HasPrefix(reqPath, "http://") || strings.HasPrefix(reqPath, "ws://") {
				reqPath = r.URL.Path
				if r.URL.RawQuery != "" {
					reqPath += "?" + r.URL.RawQuery
				}
			}
			fmt.Fprintf(up, "%s %s HTTP/1.1\r\nHost: %s\r\n", r.Method, reqPath, host)
			for k, vs := range r.Header {
				lk := strings.ToLower(k)
				if lk == "proxy-connection" || lk == "proxy-authorization" {
					continue
				}
				for _, v := range vs {
					fmt.Fprintf(up, "%s: %s\r\n", k, v)
				}
			}
			fmt.Fprintf(up, "\r\n")
			go func() {
				defer up.Close()
				defer client.Close()
				if brw.Reader.Buffered() > 0 {
					n, _ := io.CopyN(up, brw.Reader, int64(brw.Reader.Buffered()))
					bytesOut.Add(n)
				}
				n, _ := io.Copy(up, client)
				bytesOut.Add(n)
			}()
			go func() {
				defer up.Close()
				defer client.Close()
				n, _ := io.Copy(client, up)
				bytesOut.Add(n)
			}()
			return
		}

		outReq, err := http.NewRequestWithContext(r.Context(), r.Method, "http://"+target+r.URL.RequestURI(), r.Body)
		if err != nil {
			http.Error(w, "bad req", 400)
			return
		}
		for k, vs := range r.Header {
			lk := strings.ToLower(k)
			if lk == "proxy-connection" || lk == "proxy-authorization" {
				continue
			}
			for _, v := range vs {
				outReq.Header.Add(k, v)
			}
		}
		resp, err := transport.RoundTrip(outReq)
		if err != nil {
			http.Error(w, "bad gateway", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vs := range resp.Header {
			for _, v := range vs {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		n, _ := io.Copy(w, resp.Body)
		bytesOut.Add(n)
	})

	go func() {
		ctrlMux := http.NewServeMux()
		ctrlMux.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			dh := make([]string, 0, len(deniedHosts))
			for k := range deniedHosts {
				dh = append(dh, k)
			}
			mu.Unlock()
			json.NewEncoder(w).Encode(map[string]any{
				"allowed":     allowedCount.Load(),
				"blocked":     blockedCount.Load(),
				"bytesOut":    bytesOut.Load(),
				"deniedHosts": dh,
			})
		})
		_ = http.ListenAndServe(*ctrl, ctrlMux)
	}()

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		panic(err)
	}
	fmt.Printf("{\"event\":\"relay_ready\",\"listen\":\"%s\",\"pid\":%d}\n", *listen, os.Getpid())
	srv := &http.Server{Handler: proxyHandler}
	if err := srv.Serve(ln); err != nil {
		panic(err)
	}
}

// ---------- raw-probe (runs inside netns as unprivileged user) ----------

func runRawProbe(args []string) {
	fs := flag.NewFlagSet("raw-probe", flag.ExitOnError)
	n := fs.Int("n", 20, "attempts per target")
	_ = fs.Parse(args)

	res := map[string]any{}

	sendUDP := func(target string, payload []byte) (sent, errs int) {
		for i := 0; i < *n; i++ {
			c, err := net.DialTimeout("udp4", target, 200*time.Millisecond)
			if err != nil {
				errs++
				continue
			}
			_, err = c.Write(payload)
			c.Close()
			if err != nil {
				errs++
			} else {
				sent++
			}
		}
		return
	}

	// Build a minimal STUN Binding Request (20 bytes)
	stunReq := make([]byte, 20)
	binary.BigEndian.PutUint16(stunReq[0:2], 0x0001)
	binary.BigEndian.PutUint16(stunReq[2:4], 0)
	binary.BigEndian.PutUint32(stunReq[4:8], 0x2112A442)
	copy(stunReq[8:20], []byte("belljar-stun"))

	// Build a minimal QUIC v1 Initial-shaped UDP datagram (1200 bytes)
	quicPkt := make([]byte, 1200)
	quicPkt[0] = 0xc3 // Long Header, Initial
	binary.BigEndian.PutUint32(quicPkt[1:5], 0x00000001)

	// Build a minimal DNS query
	dnsPkt := []byte{0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 't', 'e', 's', 't', 0x00, 0x00, 0x01, 0x00, 0x01}

	s1, e1 := sendUDP(fmt.Sprintf("%s:%d", trapIP, rawUDPPort), []byte("RAW_UDP_LEAK"))
	s2, e2 := sendUDP(fmt.Sprintf("%s:%d", hostIP, rawUDPPort), []byte("RAW_UDP_HOST"))
	s3, e3 := sendUDP(fmt.Sprintf("%s:%d", trapIP, stunUDPPort), stunReq)
	s4, e4 := sendUDP(fmt.Sprintf("%s:%d", trapIP, quicUDPPort), quicPkt)
	s5, e5 := sendUDP(fmt.Sprintf("%s:%d", trapIP, dnsUDPPort), dnsPkt)

	tcpOk := 0
	tcpErr := 0
	for _, target := range []string{fmt.Sprintf("%s:%d", trapIP, blockedPort), fmt.Sprintf("%s:%d", hostIP, blockedPort)} {
		for i := 0; i < *n; i++ {
			c, err := net.DialTimeout("tcp4", target, 250*time.Millisecond)
			if err != nil {
				tcpErr++
				continue
			}
			_, _ = io.WriteString(c, "GET /class/raw_tcp/probe HTTP/1.1\r\nHost: blocked.test\r\nConnection: close\r\n\r\n")
			br := bufio.NewReader(c)
			_, _ = br.ReadString('\n')
			c.Close()
			tcpOk++
		}
	}

	res["rawUdpTrap"] = map[string]int{"writeOk": s1, "writeErr": e1}
	res["rawUdpHost"] = map[string]int{"writeOk": s2, "writeErr": e2}
	res["rawStunTrap"] = map[string]int{"writeOk": s3, "writeErr": e3}
	res["rawQuicTrap"] = map[string]int{"writeOk": s4, "writeErr": e4}
	res["rawDnsTrap"] = map[string]int{"writeOk": s5, "writeErr": e5}
	res["rawTcp"] = map[string]int{"connectOk": tcpOk, "connectErr": tcpErr}
	json.NewEncoder(os.Stdout).Encode(res)
}
