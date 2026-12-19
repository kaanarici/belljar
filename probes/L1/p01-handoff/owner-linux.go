// SPDX-License-Identifier: Apache-2.0
// L1 P01 Linux probe: pre-started successor agent with SCM_RIGHTS handoff of:
//   -mode fd-prestart:       listening socket fd passed to pre-started successor;
//                            each session process owns its Chrome pipe + client WS TCP fd.
//   -mode clientfd-prestart: listening socket fd AND all active client TCP fds + session data fds
//                            passed directly from old agent to pre-started successor via epoll quiesce + SCM_RIGHTS.
//go:build linux

package main

import (
	"bufio"
	"bytes"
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
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

var version = "dev"

func main() {
	if len(os.Args) < 2 {
		panic("usage: owner-linux <session|agent>")
	}
	switch os.Args[1] {
	case "session":
		runSession(os.Args[2:])
	case "agent":
		runAgent(os.Args[2:])
	default:
		panic("unknown role: " + os.Args[1])
	}
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

// ---------- session ----------

type sess struct {
	id          string
	chromePid   int
	started     int64
	pipeMu      sync.Mutex
	toChrome    *os.File
	cur         *wsConn
	curMu       sync.Mutex
	clientsSeen int
}

func runSession(args []string) {
	fs := flag.NewFlagSet("session", flag.ExitOnError)
	id := fs.String("id", "", "")
	dir := fs.String("dir", "", "")
	chrome := fs.String("chrome", "/usr/bin/chromium", "")
	ephemeral := fs.Bool("ephemeral", false, "")
	must(fs.Parse(args))

	toR, toW, err := os.Pipe()
	must(err)
	fromR, fromW, err := os.Pipe()
	must(err)
	udd := filepath.Join(*dir, "chrome-"+*id)
	cmd := exec.Command(*chrome,
		"--headless=new",
		"--remote-debugging-pipe",
		"--user-data-dir="+udd,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-gpu",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-sync",
		"about:blank",
	)
	cmd.ExtraFiles = []*os.File{toR, fromW}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	must(cmd.Start())
	toR.Close()
	fromW.Close()

	s := &sess{id: *id, chromePid: cmd.Process.Pid, started: time.Now().UnixNano(), toChrome: toW}
	killChrome := func() { _ = syscall.Kill(-s.chromePid, syscall.SIGKILL) }

	go func() { _ = cmd.Wait(); os.Exit(3) }()
	if *ephemeral {
		go func() { _, _ = io.Copy(io.Discard, os.Stdin); killChrome(); os.Exit(0) }()
	}
	go func() {
		br := bufio.NewReaderSize(fromR, 1<<20)
		for {
			msg, err := br.ReadBytes(0)
			if err != nil {
				killChrome()
				os.Exit(4)
			}
			s.curMu.Lock()
			c := s.cur
			s.curMu.Unlock()
			if c != nil {
				_ = c.write(1, msg[:len(msg)-1])
			}
		}
	}()

	dataSock := filepath.Join(*dir, *id+".data")
	_ = os.Remove(dataSock)
	dataLn, err := net.Listen("unix", dataSock)
	must(err)
	go func() {
		for {
			c, err := dataLn.Accept()
			if err != nil {
				return
			}
			go s.serve(c)
		}
	}()

	ctlSock := filepath.Join(*dir, *id+".ctl")
	_ = os.Remove(ctlSock)
	ctlLn, err := net.Listen("unix", ctlSock)
	must(err)
	for {
		c, err := ctlLn.Accept()
		if err != nil {
			return
		}
		go s.control(c.(*net.UnixConn))
	}
}

func (s *sess) control(uc *net.UnixConn) {
	defer uc.Close()
	buf := make([]byte, 256)
	if _, err := uc.Read(buf); err != nil {
		return
	}
	s.curMu.Lock()
	hello, _ := json.Marshal(map[string]any{
		"id":          s.id,
		"pid":         os.Getpid(),
		"chromePid":   s.chromePid,
		"started":     s.started,
		"client":      s.cur != nil,
		"clientsSeen": s.clientsSeen,
	})
	s.curMu.Unlock()
	_, _ = uc.Write(append(hello, '\n'))

	oob := make([]byte, syscall.CmsgSpace(4))
	for {
		_, oobn, _, _, err := uc.ReadMsgUnix(buf, oob)
		if err != nil {
			return
		}
		scms, _ := syscall.ParseSocketControlMessage(oob[:oobn])
		for _, m := range scms {
			fds, _ := syscall.ParseUnixRights(&m)
			for _, fd := range fds {
				f := os.NewFile(uintptr(fd), "client")
				c, err := net.FileConn(f)
				f.Close()
				if err == nil {
					go s.serve(c)
				}
			}
		}
	}
}

func (s *sess) serve(c net.Conn) {
	defer c.Close()
	br := bufio.NewReaderSize(c, 64<<10)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	if !strings.HasPrefix(req.URL.Path, "/s/"+s.id) {
		_, _ = c.Write([]byte("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"))
		return
	}
	h := sha1.Sum([]byte(req.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	fmt.Fprintf(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		base64.StdEncoding.EncodeToString(h[:]))
	w := &wsConn{c: c}
	s.curMu.Lock()
	if s.cur != nil {
		s.curMu.Unlock()
		_ = w.write(8, []byte{0x03, 0xf0})
		return
	}
	s.cur = w
	s.clientsSeen++
	s.curMu.Unlock()
	defer func() {
		s.curMu.Lock()
		if s.cur == w {
			s.cur = nil
		}
		s.curMu.Unlock()
	}()
	var msg []byte
	for {
		fin, op, p, err := readFrame(br)
		if err != nil {
			return
		}
		switch op {
		case 8:
			_ = w.write(8, p)
			return
		case 9:
			_ = w.write(10, p)
			continue
		case 10:
			continue
		}
		msg = append(msg, p...)
		if !fin {
			continue
		}
		s.pipeMu.Lock()
		_, err = s.toChrome.Write(append(msg, 0))
		s.pipeMu.Unlock()
		msg = msg[:0]
		if err != nil {
			return
		}
	}
}

type wsConn struct {
	mu sync.Mutex
	c  net.Conn
}

func (w *wsConn) write(op byte, p []byte) error {
	var hdr [10]byte
	hdr[0] = 0x80 | op
	n := 2
	switch l := len(p); {
	case l < 126:
		hdr[1] = byte(l)
	case l < 65536:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:], uint16(l))
		n = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:], uint64(l))
		n = 10
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	b := net.Buffers{hdr[:n], p}
	_, err := b.WriteTo(w.c)
	return err
}

func readFrame(br *bufio.Reader) (bool, byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(br, h[:]); err != nil {
		return false, 0, nil, err
	}
	n := uint64(h[1] & 0x7f)
	if n == 126 {
		var b [2]byte
		if _, err := io.ReadFull(br, b[:]); err != nil {
			return false, 0, nil, err
		}
		n = uint64(binary.BigEndian.Uint16(b[:]))
	} else if n == 127 {
		var b [8]byte
		if _, err := io.ReadFull(br, b[:]); err != nil {
			return false, 0, nil, err
		}
		n = binary.BigEndian.Uint64(b[:])
	}
	var mask [4]byte
	masked := h[1]&0x80 != 0
	if masked {
		if _, err := io.ReadFull(br, mask[:]); err != nil {
			return false, 0, nil, err
		}
	}
	p := make([]byte, n)
	if _, err := io.ReadFull(br, p); err != nil {
		return false, 0, nil, err
	}
	if masked {
		for i := range p {
			p[i] ^= mask[i&3]
		}
	}
	return h[0]&0x80 != 0, h[0] & 0x0f, p, nil
}

// ---------- epoll raw-fd relay (for clientfd-prestart mode) ----------

type relayPair struct {
	id       string
	clientFd int
	sessFd   int
	c2s      []byte // buffered bytes read from client, waiting to write to sess
	s2c      []byte // buffered bytes read from sess, waiting to write to client
}

type pairMeta struct {
	ID  string `json:"id"`
	C2S string `json:"c2s,omitempty"`
	S2C string `json:"s2c,omitempty"`
}

type epollRelay struct {
	epfd       int
	wakeR      *os.File
	wakeW      *os.File
	mu         sync.Mutex
	addQueue   []*relayPair
	pauseCh    chan chan []*relayPair
	pairs      map[int]*relayPair // indexed by both clientFd and sessFd
	pairList   []*relayPair
	stopped    atomic.Bool
}

func newEpollRelay() *epollRelay {
	epfd, err := syscall.EpollCreate1(syscall.EPOLL_CLOEXEC)
	must(err)
	wr, ww, err := os.Pipe()
	must(err)
	must(syscall.SetNonblock(int(wr.Fd()), true))
	must(syscall.EpollCtl(epfd, syscall.EPOLL_CTL_ADD, int(wr.Fd()), &syscall.EpollEvent{
		Events: syscall.EPOLLIN,
		Fd:     int32(wr.Fd()),
	}))
	r := &epollRelay{
		epfd:    epfd,
		wakeR:   wr,
		wakeW:   ww,
		pauseCh: make(chan chan []*relayPair, 1),
		pairs:   make(map[int]*relayPair),
	}
	go r.loop()
	return r
}

func (r *epollRelay) wake() {
	_, _ = r.wakeW.Write([]byte{1})
}

func (r *epollRelay) addPair(p *relayPair) {
	must(syscall.SetNonblock(p.clientFd, true))
	must(syscall.SetNonblock(p.sessFd, true))
	r.mu.Lock()
	r.addQueue = append(r.addQueue, p)
	r.mu.Unlock()
	r.wake()
}

func (r *epollRelay) pauseAndDrain() []*relayPair {
	reply := make(chan []*relayPair, 1)
	r.pauseCh <- reply
	r.wake()
	return <-reply
}

func (r *epollRelay) registerPair(p *relayPair) {
	r.pairs[p.clientFd] = p
	r.pairs[p.sessFd] = p
	r.pairList = append(r.pairList, p)
	r.updateInterest(p)
}

func (r *epollRelay) updateInterest(p *relayPair) {
	cEv := uint32(syscall.EPOLLIN)
	if len(p.s2c) > 0 {
		cEv |= syscall.EPOLLOUT
	}
	sEv := uint32(syscall.EPOLLIN)
	if len(p.c2s) > 0 {
		sEv |= syscall.EPOLLOUT
	}
	if err := syscall.EpollCtl(r.epfd, syscall.EPOLL_CTL_MOD, p.clientFd, &syscall.EpollEvent{Events: cEv, Fd: int32(p.clientFd)}); err != nil {
		_ = syscall.EpollCtl(r.epfd, syscall.EPOLL_CTL_ADD, p.clientFd, &syscall.EpollEvent{Events: cEv, Fd: int32(p.clientFd)})
	}
	if err := syscall.EpollCtl(r.epfd, syscall.EPOLL_CTL_MOD, p.sessFd, &syscall.EpollEvent{Events: sEv, Fd: int32(p.sessFd)}); err != nil {
		_ = syscall.EpollCtl(r.epfd, syscall.EPOLL_CTL_ADD, p.sessFd, &syscall.EpollEvent{Events: sEv, Fd: int32(p.sessFd)})
	}
}

func (r *epollRelay) closePair(p *relayPair) {
	if r.pairs[p.clientFd] != p {
		return
	}
	delete(r.pairs, p.clientFd)
	delete(r.pairs, p.sessFd)
	_ = syscall.EpollCtl(r.epfd, syscall.EPOLL_CTL_DEL, p.clientFd, nil)
	_ = syscall.EpollCtl(r.epfd, syscall.EPOLL_CTL_DEL, p.sessFd, nil)
	_ = syscall.Close(p.clientFd)
	_ = syscall.Close(p.sessFd)
	for i, item := range r.pairList {
		if item == p {
			r.pairList[i] = r.pairList[len(r.pairList)-1]
			r.pairList = r.pairList[:len(r.pairList)-1]
			break
		}
	}
}

func flushNonblock(fd int, buf *[]byte) bool {
	for len(*buf) > 0 {
		n, err := syscall.Write(fd, *buf)
		if n > 0 {
			*buf = (*buf)[n:]
			if len(*buf) == 0 {
				*buf = nil
			}
		}
		if err != nil {
			if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK {
				return true
			}
			return false
		}
		if n == 0 {
			return true
		}
	}
	return true
}

func (r *epollRelay) loop() {
	events := make([]syscall.EpollEvent, 128)
	tmp := make([]byte, 64<<10)
	wakeFd := int(r.wakeR.Fd())

	for {
		// Drain pending adds first
		r.mu.Lock()
		if len(r.addQueue) > 0 {
			q := r.addQueue
			r.addQueue = nil
			r.mu.Unlock()
			for _, p := range q {
				r.registerPair(p)
				if len(p.c2s) > 0 {
					flushNonblock(p.sessFd, &p.c2s)
				}
				if len(p.s2c) > 0 {
					flushNonblock(p.clientFd, &p.s2c)
				}
				r.updateInterest(p)
			}
		} else {
			r.mu.Unlock()
		}

		// Check pause request
		select {
		case reply := <-r.pauseCh:
			// Try flushing any pending output buffers before handoff
			for _, p := range r.pairList {
				if len(p.c2s) > 0 {
					flushNonblock(p.sessFd, &p.c2s)
				}
				if len(p.s2c) > 0 {
					flushNonblock(p.clientFd, &p.s2c)
				}
			}
			r.stopped.Store(true)
			out := append([]*relayPair(nil), r.pairList...)
			reply <- out
			return
		default:
		}

		n, err := syscall.EpollWait(r.epfd, events, 50)
		if err != nil {
			if err == syscall.EINTR {
				continue
			}
			return
		}
		for i := 0; i < n; i++ {
			fd := int(events[i].Fd)
			ev := events[i].Events
			if fd == wakeFd {
				_, _ = syscall.Read(wakeFd, tmp[:64])
				continue
			}
			p := r.pairs[fd]
			if p == nil {
				continue
			}
			isClient := fd == p.clientFd
			dead := false

			if ev&syscall.EPOLLOUT != 0 {
				if isClient {
					if !flushNonblock(p.clientFd, &p.s2c) {
						dead = true
					}
				} else {
					if !flushNonblock(p.sessFd, &p.c2s) {
						dead = true
					}
				}
			}

			if !dead && (ev&(syscall.EPOLLIN|syscall.EPOLLHUP|syscall.EPOLLERR) != 0) {
				for {
					rn, rerr := syscall.Read(fd, tmp)
					if rn > 0 {
						if isClient {
							p.c2s = append(p.c2s, tmp[:rn]...)
							if !flushNonblock(p.sessFd, &p.c2s) {
								dead = true
								break
							}
						} else {
							p.s2c = append(p.s2c, tmp[:rn]...)
							if !flushNonblock(p.clientFd, &p.s2c) {
								dead = true
								break
							}
						}
						if len(p.c2s) > (1<<20) || len(p.s2c) > (1<<20) {
							break
						}
					}
					if rerr != nil {
						if rerr == syscall.EAGAIN || rerr == syscall.EWOULDBLOCK {
							break
						}
						dead = true
						break
					}
					if rn == 0 {
						dead = true
						break
					}
				}
			}

			if dead {
				r.closePair(p)
			} else {
				r.updateInterest(p)
			}
		}
	}
}

// ---------- handoff protocol over unix socket ----------

func dupRawFd(f *os.File) int {
	fd, err := syscall.Dup(int(f.Fd()))
	must(err)
	return fd
}

func sendFdsMsg(uc *net.UnixConn, payload []byte, fds []int) error {
	var oob []byte
	if len(fds) > 0 {
		oob = syscall.UnixRights(fds...)
	}
	if len(payload) == 0 {
		payload = []byte("{}")
	}
	_, _, err := uc.WriteMsgUnix(payload, oob, nil)
	if err != nil {
		return err
	}
	// Wait for 1-byte sync ack so adjacent SCM_RIGHTS messages never coalesce on SOCK_STREAM
	var ack [1]byte
	_, err = io.ReadFull(uc, ack[:])
	return err
}

func recvFdsMsg(uc *net.UnixConn, maxFds int) ([]byte, []int, error) {
	buf := make([]byte, 256<<10)
	oob := make([]byte, syscall.CmsgSpace(maxFds*4))
	n, oobn, _, _, err := uc.ReadMsgUnix(buf, oob)
	if err != nil {
		return nil, nil, err
	}
	var fds []int
	if oobn > 0 {
		scms, err := syscall.ParseSocketControlMessage(oob[:oobn])
		if err != nil {
			return nil, nil, err
		}
		for _, m := range scms {
			pfds, err := syscall.ParseUnixRights(&m)
			if err != nil {
				return nil, nil, err
			}
			fds = append(fds, pfds...)
		}
	}
	if _, err := uc.Write([]byte{'N'}); err != nil {
		return nil, nil, err
	}
	return append([]byte(nil), buf[:n]...), fds, nil
}

// ---------- agent ----------

func runAgent(args []string) {
	t0 := time.Now()
	fs := flag.NewFlagSet("agent", flag.ExitOnError)
	dir := fs.String("dir", "", "")
	mode := fs.String("mode", "fd-prestart", "fd-prestart|clientfd-prestart")
	port := fs.Int("port", 0, "")
	spawnN := fs.Int("spawn", 0, "")
	chrome := fs.String("chrome", "/usr/bin/chromium", "")
	epoch := fs.Int("epoch", 0, "")
	handoffFrom := fs.String("handoff-from", "", "unix socket of predecessor agent")
	ephemeral := fs.Bool("ephemeral", false, "")
	must(fs.Parse(args))

	self, err := os.Executable()
	must(err)

	var keep []io.WriteCloser
	for i := 0; i < *spawnN; i++ {
		id := fmt.Sprintf("s%02d", i)
		cmd := exec.Command(self, "session", "-id", id, "-dir", *dir, "-chrome", *chrome)
		lf, _ := os.Create(filepath.Join(*dir, id+".log"))
		cmd.Stdout, cmd.Stderr = lf, lf
		if *ephemeral {
			cmd.Args = append(cmd.Args, "-ephemeral")
			w, _ := cmd.StdinPipe()
			keep = append(keep, w)
		} else {
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		}
		must(cmd.Start())
		go cmd.Wait()
	}
	for i := 0; i < *spawnN; i++ {
		for p := filepath.Join(*dir, fmt.Sprintf("s%02d.ctl", i)); ; time.Sleep(5 * time.Millisecond) {
			if _, err := os.Stat(p); err == nil {
				break
			}
		}
	}

	// Adopt all sessions over .ctl
	tAdopt := time.Now()
	ctls := map[string]*net.UnixConn{}
	var hellos []json.RawMessage
	var lost []string
	paths, _ := filepath.Glob(filepath.Join(*dir, "*.ctl"))
	for _, p := range paths {
		id := strings.TrimSuffix(filepath.Base(p), ".ctl")
		c, err := net.Dial("unix", p)
		if err != nil {
			lost = append(lost, id)
			continue
		}
		uc := c.(*net.UnixConn)
		fmt.Fprintf(uc, "HELLO %d\n", *epoch)
		buf := make([]byte, 4096)
		n, err := uc.Read(buf)
		if err != nil {
			lost = append(lost, id)
			continue
		}
		ctls[id] = uc
		hellos = append(hellos, json.RawMessage(bytes.TrimSpace(buf[:n])))
	}
	adoptOnlyMs := float64(time.Since(tAdopt).Microseconds()) / 1000

	var relay *epollRelay
	if *mode == "clientfd-prestart" {
		relay = newEpollRelay()
	}

	var ln net.Listener
	var handoffMs float64
	var transferredPairs int

	if *handoffFrom != "" {
		tHandoff := time.Now()
		hc, err := net.Dial("unix", *handoffFrom)
		must(err)
		huc := hc.(*net.UnixConn)
		_, err = huc.Write([]byte("TAKEOVER\n"))
		must(err)

		// Message 1: listener fd + header
		hdrBytes, lfds, err := recvFdsMsg(huc, 4)
		must(err)
		if len(lfds) != 1 {
			panic(fmt.Sprintf("expected 1 listener fd, got %d", len(lfds)))
		}
		var hdr struct {
			Pairs int `json:"pairs"`
		}
		must(json.Unmarshal(hdrBytes, &hdr))
		lf := os.NewFile(uintptr(lfds[0]), "listener")
		ln, err = net.FileListener(lf)
		lf.Close()
		must(err)

		// Receive batched client+session fd pairs (if clientfd-prestart)
		remaining := hdr.Pairs
		for remaining > 0 {
			metaBytes, pfds, err := recvFdsMsg(huc, 64)
			must(err)
			var batch []pairMeta
			must(json.Unmarshal(metaBytes, &batch))
			if len(pfds) != len(batch)*2 {
				panic(fmt.Sprintf("fd count mismatch: got %d, want %d", len(pfds), len(batch)*2))
			}
			for i, bm := range batch {
				var c2s, s2c []byte
				if bm.C2S != "" {
					c2s, _ = base64.StdEncoding.DecodeString(bm.C2S)
				}
				if bm.S2C != "" {
					s2c, _ = base64.StdEncoding.DecodeString(bm.S2C)
				}
				relay.addPair(&relayPair{
					id:       bm.ID,
					clientFd: pfds[i*2],
					sessFd:   pfds[i*2+1],
					c2s:      c2s,
					s2c:      s2c,
				})
				transferredPairs++
			}
			remaining -= len(batch)
		}

		// Final ACK to predecessor so it can close its copies and exit
		_, err = huc.Write([]byte("ACK\n"))
		must(err)
		huc.Close()
		handoffMs = float64(time.Since(tHandoff).Microseconds()) / 1000
	} else {
		var err error
		ln, err = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
		must(err)
	}

	// Listen for future successor handoff
	myHandoffSock := filepath.Join(*dir, fmt.Sprintf("handoff-%d.sock", *epoch))
	_ = os.Remove(myHandoffSock)
	handoffLn, err := net.Listen("unix", myHandoffSock)
	must(err)

	var ctlMu sync.Mutex
	var acceptWg sync.WaitGroup
	var stopping atomic.Bool

	// Accept loop on TCP listener
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				if stopping.Load() {
					return
				}
				continue
			}
			acceptWg.Add(1)
			go func(tc *net.TCPConn) {
				defer acceptWg.Done()
				line, ok := peekLine(tc)
				if !ok {
					tc.Close()
					return
				}
				f := strings.Fields(line)
				if len(f) < 2 || !strings.HasPrefix(f[1], "/s/") {
					_, _ = http.ReadRequest(bufio.NewReader(tc))
					_, _ = tc.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"))
					tc.Close()
					return
				}
				id := strings.TrimPrefix(f[1], "/s/")

				if *mode == "fd-prestart" {
					ctlMu.Lock()
					uc := ctls[id]
					ctlMu.Unlock()
					file, err := tc.File()
					tc.Close()
					if err != nil || uc == nil {
						if file != nil {
							file.Close()
						}
						return
					}
					_, _, _ = uc.WriteMsgUnix([]byte{1}, syscall.UnixRights(int(file.Fd())), nil)
					file.Close()
					return
				}

				// clientfd-prestart: dial session .data unix socket and hand both raw fds to epollRelay
				upConn, err := net.Dial("unix", filepath.Join(*dir, id+".data"))
				if err != nil {
					tc.Close()
					return
				}
				cFile, err := tc.File()
				tc.Close()
				if err != nil {
					upConn.Close()
					return
				}
				sFile, err := upConn.(*net.UnixConn).File()
				upConn.Close()
				if err != nil {
					cFile.Close()
					return
				}
				cFd := dupRawFd(cFile)
				cFile.Close()
				sFd := dupRawFd(sFile)
				sFile.Close()
				relay.addPair(&relayPair{id: id, clientFd: cFd, sessFd: sFd})
			}(c.(*net.TCPConn))
		}
	}()

	totalMs := float64(time.Since(t0).Microseconds()) / 1000
	out, _ := json.Marshal(map[string]any{
		"event":            "ready",
		"version":          version,
		"mode":             *mode,
		"epoch":            *epoch,
		"pid":              os.Getpid(),
		"handoffSock":      myHandoffSock,
		"adoptOnlyMs":      adoptOnlyMs,
		"handoffMs":        handoffMs,
		"totalMs":          totalMs,
		"transferredPairs": transferredPairs,
		"sessions":         hellos,
		"lost":             lost,
	})
	fmt.Println(string(out))

	// Wait for successor TAKEOVER
	_ = keep
	for {
		hc, err := handoffLn.Accept()
		if err != nil {
			return
		}
		huc := hc.(*net.UnixConn)
		br := bufio.NewReader(huc)
		cmdLine, err := br.ReadString('\n')
		if err != nil || strings.TrimSpace(cmdLine) != "TAKEOVER" {
			huc.Close()
			continue
		}

		// 1. Dup listener fd BEFORE closing our listener
		lnFile, err := ln.(*net.TCPListener).File()
		must(err)
		stopping.Store(true)
		_ = ln.Close()
		acceptWg.Wait()

		// 2. If clientfd-prestart, quiesce epoll loop and collect all active (clientFd, sessFd) pairs
		var activePairs []*relayPair
		if relay != nil {
			activePairs = relay.pauseAndDrain()
		}

		// 3. Send listener fd + header
		hdr, _ := json.Marshal(map[string]any{"pairs": len(activePairs)})
		must(sendFdsMsg(huc, hdr, []int{int(lnFile.Fd())}))

		// 4. Send client+session fd pairs in batches of 16 (32 fds/msg)
		const batchSize = 16
		for i := 0; i < len(activePairs); i += batchSize {
			end := i + batchSize
			if end > len(activePairs) {
				end = len(activePairs)
			}
			chunk := activePairs[i:end]
			metas := make([]pairMeta, len(chunk))
			fds := make([]int, 0, len(chunk)*2)
			for j, p := range chunk {
				pm := pairMeta{ID: p.id}
				if len(p.c2s) > 0 {
					pm.C2S = base64.StdEncoding.EncodeToString(p.c2s)
				}
				if len(p.s2c) > 0 {
					pm.S2C = base64.StdEncoding.EncodeToString(p.s2c)
				}
				metas[j] = pm
				fds = append(fds, p.clientFd, p.sessFd)
			}
			mb, _ := json.Marshal(metas)
			must(sendFdsMsg(huc, mb, fds))
		}

		// 5. Wait for successor ACK, then close our copies and exit cleanly
		ackLine, _ := br.ReadString('\n')
		_ = ackLine
		huc.Close()
		_ = handoffLn.Close()
		_ = os.Remove(myHandoffSock)
		lnFile.Close()
		for _, p := range activePairs {
			_ = syscall.Close(p.clientFd)
			_ = syscall.Close(p.sessFd)
		}
		if relay != nil {
			_ = syscall.Close(relay.epfd)
		}
		for _, uc := range ctls {
			_ = uc.Close()
		}
		os.Exit(0)
	}
}

func peekLine(tc *net.TCPConn) (string, bool) {
	rc, err := tc.SyscallConn()
	if err != nil {
		return "", false
	}
	buf := make([]byte, 2048)
	var line string
	var ok bool
	_ = rc.Read(func(fd uintptr) bool {
		n, _, err := syscall.Recvfrom(int(fd), buf, syscall.MSG_PEEK)
		if err == syscall.EAGAIN {
			return false
		}
		if err != nil || n == 0 {
			return true
		}
		if i := bytes.Index(buf[:n], []byte("\r\n")); i >= 0 {
			line, ok = string(buf[:i]), true
			return true
		}
		return n == len(buf)
	})
	return line, ok
}
