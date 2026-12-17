// SPDX-License-Identifier: Apache-2.0
// L1 Density probe companion binary:
//   session-proc : Candidate A dedicated per-session process (owns state + CDP WS + ctl socket)
//   host-proc    : Candidate B shared host process (owns N session actors in one address space)
//   relay-proc   : Native Go HTTP/CONNECT egress relay (1 listener = per-session, N listeners = shared host)
package main

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type targetSpec struct {
	ID        string `json:"id"`
	WsURL     string `json:"wsUrl"`
	SessionID string `json:"sessionId"`
}

type sessionActor struct {
	id         string
	sessionID  string
	grants     map[string]int64
	targets    map[string]string
	eventRing  [256]string
	ringIdx    int
	queue      chan func()
	mu         sync.Mutex
	evalResult string
}

func newActor(id, sessionID string) *sessionActor {
	a := &sessionActor{
		id:        id,
		sessionID: sessionID,
		grants:    map[string]int64{"owner": time.Now().Add(time.Hour).UnixNano()},
		targets:   map[string]string{"main": sessionID},
		queue:     make(chan func(), 16),
	}
	for i := 0; i < 64; i++ {
		a.eventRing[i] = fmt.Sprintf(`{"seq":%d,"sid":"%s","type":"init"}`, i, id)
	}
	a.ringIdx = 64
	return a
}

// Minimal RFC 6455 client for CDP warmup & keepalive
type miniWS struct {
	conn net.Conn
	br   *bufio.Reader
	mu   sync.Mutex
}

func dialWS(rawURL string) (*miniWS, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	conn, err := net.DialTimeout("tcp", u.Host, 5*time.Second)
	if err != nil {
		return nil, err
	}
	keyBytes := make([]byte, 16)
	_, _ = rand.Read(keyBytes)
	key := base64.StdEncoding.EncodeToString(keyBytes)
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}
	fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, u.Host, key)
	br := bufio.NewReaderSize(conn, 16<<10)
	line, err := br.ReadString('\n')
	if err != nil || !strings.Contains(line, "101") {
		conn.Close()
		return nil, fmt.Errorf("ws handshake failed: %q %v", line, err)
	}
	for {
		h, err := br.ReadString('\n')
		if err != nil {
			conn.Close()
			return nil, err
		}
		if h == "\r\n" || h == "\n" {
			break
		}
	}
	return &miniWS{conn: conn, br: br}, nil
}

func (w *miniWS) sendText(p []byte) error {
	var hdr [14]byte
	hdr[0] = 0x81
	n := 2
	l := len(p)
	switch {
	case l < 126:
		hdr[1] = 0x80 | byte(l)
	case l < 65536:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(l))
		n = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(l))
		n = 10
	}
	mask := [4]byte{0x12, 0x34, 0x56, 0x78}
	copy(hdr[n:n+4], mask[:])
	n += 4
	masked := make([]byte, l)
	for i := range p {
		masked[i] = p[i] ^ mask[i&3]
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	_, err := w.conn.Write(append(hdr[:n], masked...))
	return err
}

func (w *miniWS) readFrame() (byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(w.br, h[:]); err != nil {
		return 0, nil, err
	}
	op := h[0] & 0x0f
	plen := uint64(h[1] & 0x7f)
	if plen == 126 {
		var b [2]byte
		if _, err := io.ReadFull(w.br, b[:]); err != nil {
			return 0, nil, err
		}
		plen = uint64(binary.BigEndian.Uint16(b[:]))
	} else if plen == 127 {
		var b [8]byte
		if _, err := io.ReadFull(w.br, b[:]); err != nil {
			return 0, nil, err
		}
		plen = binary.BigEndian.Uint64(b[:])
	}
	p := make([]byte, plen)
	if _, err := io.ReadFull(w.br, p); err != nil {
		return 0, nil, err
	}
	return op, p, nil
}

func warmupCDP(ws *miniWS, id int, sessionID string) error {
	req := map[string]any{
		"id":     id,
		"method": "Runtime.evaluate",
		"params": map[string]any{"expression": "1+1", "returnByValue": true},
	}
	if sessionID != "" {
		req["sessionId"] = sessionID
	}
	b, _ := json.Marshal(req)
	if err := ws.sendText(b); err != nil {
		return err
	}
	deadline := time.Now().Add(5 * time.Second)
	_ = ws.conn.SetReadDeadline(deadline)
	for {
		op, p, err := ws.readFrame()
		if err != nil {
			return err
		}
		if op == 1 {
			var resp struct {
				ID int `json:"id"`
			}
			if json.Unmarshal(p, &resp) == nil && resp.ID == id {
				_ = ws.conn.SetReadDeadline(time.Time{})
				return nil
			}
		}
	}
}

func runSessionProc(args []string) {
	fs := flag.NewFlagSet("session-proc", flag.ExitOnError)
	id := fs.String("id", "s0", "")
	wsURL := fs.String("ws-url", "", "")
	sessionID := fs.String("session-id", "", "")
	ctlSock := fs.String("ctl-sock", "", "")
	_ = fs.Parse(args)

	actor := newActor(*id, *sessionID)
	var ctlLn net.Listener
	if *ctlSock != "" {
		_ = os.Remove(*ctlSock)
		var err error
		ctlLn, err = net.Listen("unix", *ctlSock)
		if err != nil {
			panic(err)
		}
		go func() {
			for {
				c, err := ctlLn.Accept()
				if err != nil {
					return
				}
				go func(c net.Conn) {
					defer c.Close()
					_, _ = c.Write([]byte("OK\n"))
				}(c)
			}
		}()
	}

	// Open an ephemeral TCP listener as a per-session WS endpoint holder
	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	go func() {
		for {
			c, err := tcpLn.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()

	var ws *miniWS
	if *wsURL != "" {
		ws, err = dialWS(*wsURL)
		if err != nil {
			panic(err)
		}
		if err := warmupCDP(ws, 1, *sessionID); err != nil {
			panic(err)
		}
		actor.evalResult = "2"
	}

	_ = actor
	_ = ws
	out, _ := json.Marshal(map[string]any{
		"event": "ready",
		"role":  "session-proc",
		"id":    *id,
		"pid":   os.Getpid(),
		"port":  tcpLn.Addr().(*net.TCPAddr).Port,
	})
	fmt.Println(string(out))
	for {
		time.Sleep(time.Hour)
	}
}

func runHostProc(args []string) {
	fs := flag.NewFlagSet("host-proc", flag.ExitOnError)
	targetsFile := fs.String("targets-file", "", "")
	ctlSock := fs.String("ctl-sock", "", "")
	_ = fs.Parse(args)

	raw, err := os.ReadFile(*targetsFile)
	if err != nil {
		panic(err)
	}
	var specs []targetSpec
	if err := json.Unmarshal(raw, &specs); err != nil {
		panic(err)
	}

	if *ctlSock != "" {
		_ = os.Remove(*ctlSock)
		ctlLn, err := net.Listen("unix", *ctlSock)
		if err != nil {
			panic(err)
		}
		go func() {
			for {
				c, err := ctlLn.Accept()
				if err != nil {
					return
				}
				c.Close()
			}
		}()
	}

	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	go func() {
		for {
			c, err := tcpLn.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()

	wsPool := map[string]*miniWS{}
	actors := make([]*sessionActor, 0, len(specs))
	reqID := 1
	for _, sp := range specs {
		a := newActor(sp.ID, sp.SessionID)
		if sp.WsURL != "" {
			ws := wsPool[sp.WsURL]
			if ws == nil {
				ws, err = dialWS(sp.WsURL)
				if err != nil {
					panic(err)
				}
				wsPool[sp.WsURL] = ws
			}
			if err := warmupCDP(ws, reqID, sp.SessionID); err != nil {
				panic(err)
			}
			reqID++
			a.evalResult = "2"
		}
		actors = append(actors, a)
	}

	_ = actors
	out, _ := json.Marshal(map[string]any{
		"event":  "ready",
		"role":   "host-proc",
		"pid":    os.Getpid(),
		"actors": len(actors),
		"wsConns": len(wsPool),
		"port":   tcpLn.Addr().(*net.TCPAddr).Port,
	})
	fmt.Println(string(out))
	for {
		time.Sleep(time.Hour)
	}
}

func runRelayProc(args []string) {
	fs := flag.NewFlagSet("relay-proc", flag.ExitOnError)
	listeners := fs.Int("listeners", 1, "number of session proxy listeners")
	origin := fs.String("origin", "127.0.0.1:19001", "allowed target host:port")
	_ = fs.Parse(args)

	var reqs atomic.Int64
	tr := &http.Transport{MaxIdleConns: 64, MaxIdleConnsPerHost: 32}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqs.Add(1)
		if r.Method == http.MethodConnect {
			up, err := net.DialTimeout("tcp", *origin, 2*time.Second)
			if err != nil {
				http.Error(w, "err", 502)
				return
			}
			hj, _ := w.(http.Hijacker)
			c, _, err := hj.Hijack()
			if err != nil {
				up.Close()
				return
			}
			_, _ = c.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
			go func() { defer up.Close(); defer c.Close(); _, _ = io.Copy(up, c) }()
			go func() { defer up.Close(); defer c.Close(); _, _ = io.Copy(c, up) }()
			return
		}
		outReq, err := http.NewRequestWithContext(r.Context(), r.Method, "http://"+*origin+r.URL.RequestURI(), r.Body)
		if err != nil {
			http.Error(w, "bad", 400)
			return
		}
		resp, err := tr.RoundTrip(outReq)
		if err != nil {
			http.Error(w, "err", 502)
			return
		}
		defer resp.Body.Close()
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	})

	ports := make([]int, 0, *listeners)
	for i := 0; i < *listeners; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			panic(err)
		}
		ports = append(ports, ln.Addr().(*net.TCPAddr).Port)
		srv := &http.Server{Handler: handler}
		go srv.Serve(ln)
	}

	_ = sha1.New
	out, _ := json.Marshal(map[string]any{
		"event": "ready",
		"role":  "relay-proc",
		"pid":   os.Getpid(),
		"ports": ports,
	})
	fmt.Println(string(out))
	for {
		time.Sleep(time.Hour)
	}
}

func main() {
	if len(os.Args) < 2 {
		panic("usage: host-procs <session-proc|host-proc|relay-proc>")
	}
	switch os.Args[1] {
	case "session-proc":
		runSessionProc(os.Args[2:])
	case "host-proc":
		runHostProc(os.Args[2:])
	case "relay-proc":
		runRelayProc(os.Args[2:])
	default:
		panic("unknown role: " + os.Args[1])
	}
}
