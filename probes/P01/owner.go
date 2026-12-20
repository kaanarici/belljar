// P01 probe: can the node agent restart while client sockets and Chrome stay intact?
// One binary, three roles:
//
//	session  owns one Chrome over --remote-debugging-pipe and serves one WebSocket client
//	agent    adopts sessions over local IPC; in -mode fd it owns the listener and hands each
//	         accepted, unread TCP socket to its session with SCM_RIGHTS
//	term     stable shared terminator: owns the listener and every client socket, relays bytes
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
	"syscall"
	"time"
)

var version = "dev"

func main() {
	switch os.Args[1] {
	case "session":
		session(os.Args[2:])
	case "agent":
		agent(os.Args[2:])
	case "term":
		term(os.Args[2:])
	default:
		panic("role")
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

func session(args []string) {
	fs := flag.NewFlagSet("session", flag.ExitOnError)
	id := fs.String("id", "", "")
	dir := fs.String("dir", "", "")
	chrome := fs.String("chrome", "", "")
	ephemeral := fs.Bool("ephemeral", false, "")
	must(fs.Parse(args))

	toR, toW, _ := os.Pipe()
	fromR, fromW, _ := os.Pipe()
	udd := filepath.Join(*dir, "chrome-"+*id)
	cmd := exec.Command(*chrome, "--headless", "--remote-debugging-pipe", "--user-data-dir="+udd,
		"--use-mock-keychain", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
		"--disable-background-networking", "about:blank")
	cmd.ExtraFiles = []*os.File{toR, fromW}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	must(cmd.Start())
	toR.Close()
	fromW.Close()
	s := &sess{id: *id, chromePid: cmd.Process.Pid, started: time.Now().UnixNano(), toChrome: toW}
	killChrome := func() { syscall.Kill(-s.chromePid, syscall.SIGKILL) }

	go func() { cmd.Wait(); os.Exit(3) }() // Chrome gone: the session is gone
	if *ephemeral {
		go func() { io.Copy(io.Discard, os.Stdin); killChrome(); os.Exit(0) }()
	}
	go func() { // Chrome -> current client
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
				c.write(1, msg[:len(msg)-1])
			}
		}
	}()

	data, err := net.Listen("unix", filepath.Join(*dir, *id+".data"))
	must(err)
	go func() {
		for {
			c, err := data.Accept()
			if err != nil {
				return
			}
			go s.serve(c)
		}
	}()
	ctl, err := net.Listen("unix", filepath.Join(*dir, *id+".ctl"))
	must(err)
	for {
		c, err := ctl.Accept()
		if err != nil {
			return
		}
		go s.control(c.(*net.UnixConn))
	}
}

// control: HELLO from an agent, then any number of SCM_RIGHTS socket handoffs.
func (s *sess) control(uc *net.UnixConn) {
	defer uc.Close()
	buf := make([]byte, 256)
	if _, err := uc.Read(buf); err != nil {
		return
	}
	s.curMu.Lock()
	hello, _ := json.Marshal(map[string]any{"id": s.id, "pid": os.Getpid(), "chromePid": s.chromePid,
		"started": s.started, "client": s.cur != nil, "clientsSeen": s.clientsSeen})
	s.curMu.Unlock()
	uc.Write(append(hello, '\n'))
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
		c.Write([]byte("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"))
		return
	}
	h := sha1.Sum([]byte(req.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	fmt.Fprintf(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		base64.StdEncoding.EncodeToString(h[:]))
	w := &wsConn{c: c}
	s.curMu.Lock()
	if s.cur != nil { // one controller per session
		s.curMu.Unlock()
		w.write(8, []byte{0x03, 0xf0})
		return
	}
	s.cur = w
	s.clientsSeen++
	s.curMu.Unlock()
	defer func() { s.curMu.Lock(); s.cur = nil; s.curMu.Unlock() }()
	var msg []byte
	for {
		fin, op, p, err := readFrame(br)
		if err != nil {
			return
		}
		switch op {
		case 8:
			w.write(8, p)
			return
		case 9:
			w.write(10, p)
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

// ---------- agent ----------

func agent(args []string) {
	t0 := time.Now()
	fs := flag.NewFlagSet("agent", flag.ExitOnError)
	dir := fs.String("dir", "", "")
	mode := fs.String("mode", "fd", "fd|term")
	port := fs.Int("port", 0, "")
	spawn := fs.Int("spawn", 0, "")
	chrome := fs.String("chrome", "", "")
	epoch := fs.Int("epoch", 0, "")
	ephemeral := fs.Bool("ephemeral", false, "")
	must(fs.Parse(args))

	self, _ := os.Executable()
	var keep []io.WriteCloser // ephemeral: parent pipes; EOF when this process dies
	for i := 0; i < *spawn; i++ {
		id := fmt.Sprintf("s%02d", i)
		cmd := exec.Command(self, "session", "-id", id, "-dir", *dir, "-chrome", *chrome)
		lf, _ := os.Create(filepath.Join(*dir, id+".log"))
		cmd.Stdout, cmd.Stderr = lf, lf
		if *ephemeral {
			cmd.Args = append(cmd.Args, "-ephemeral")
			w, _ := cmd.StdinPipe()
			keep = append(keep, w)
		} else {
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true} // outside the agent restart group
		}
		must(cmd.Start())
		go cmd.Wait()
	}
	for i := 0; i < *spawn; i++ {
		for p := filepath.Join(*dir, fmt.Sprintf("s%02d.ctl", i)); ; time.Sleep(5 * time.Millisecond) {
			if _, err := os.Stat(p); err == nil {
				break
			}
		}
	}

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
	out, _ := json.Marshal(map[string]any{"event": "adopted", "version": version, "epoch": *epoch, "pid": os.Getpid(),
		"ms": float64(time.Since(t0).Microseconds()) / 1000, "sessions": hellos, "lost": lost})
	fmt.Println(string(out))

	if *mode == "fd" {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
		must(err)
		fmt.Printf("{\"event\":\"listening\",\"ms\":%.3f}\n", float64(time.Since(t0).Microseconds())/1000)
		var mu sync.Mutex
		for {
			c, err := ln.Accept()
			if err != nil {
				continue
			}
			go func(tc *net.TCPConn) {
				line, ok := peekLine(tc)
				if !ok {
					tc.Close()
					return
				}
				f := strings.Fields(line)
				if len(f) < 2 || !strings.HasPrefix(f[1], "/s/") {
					http.ReadRequest(bufio.NewReader(tc))
					tc.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"))
					tc.Close()
					return
				}
				mu.Lock()
				uc := ctls[strings.TrimPrefix(f[1], "/s/")]
				mu.Unlock()
				file, err := tc.File()
				tc.Close()
				if err != nil || uc == nil {
					if file != nil {
						file.Close()
					}
					return
				}
				uc.WriteMsgUnix([]byte{1}, syscall.UnixRights(int(file.Fd())), nil)
				file.Close() // the session now holds the only copy
			}(c.(*net.TCPConn))
		}
	}
	_ = keep
	for {
		time.Sleep(time.Hour) // hold adopted IPC; select{} would trip Go's deadlock detector
	}
}

// peekLine reads the request line with MSG_PEEK so the session receives the stream unread
// (a TLS ClientHello would be peeked for SNI the same way).
func peekLine(tc *net.TCPConn) (string, bool) {
	rc, err := tc.SyscallConn()
	if err != nil {
		return "", false
	}
	buf := make([]byte, 2048)
	var line string
	var ok bool
	rc.Read(func(fd uintptr) bool {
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

// ---------- terminator ----------

func term(args []string) {
	fs := flag.NewFlagSet("term", flag.ExitOnError)
	dir := fs.String("dir", "", "")
	port := fs.Int("port", 0, "")
	must(fs.Parse(args))
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	must(err)
	fmt.Println(`{"event":"listening"}`)
	for {
		c, err := ln.Accept()
		if err != nil {
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			br := bufio.NewReaderSize(c, 64<<10)
			var line string
			for {
				b, _ := br.Peek(br.Buffered())
				if i := bytes.Index(b, []byte("\r\n")); i >= 0 {
					line = string(b[:i])
					break
				}
				if _, err := br.Peek(br.Buffered() + 1); err != nil {
					return
				}
			}
			f := strings.Fields(line)
			if len(f) < 2 || !strings.HasPrefix(f[1], "/s/") {
				http.ReadRequest(br)
				c.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"))
				return
			}
			up, err := net.Dial("unix", filepath.Join(*dir, strings.TrimPrefix(f[1], "/s/")+".data"))
			if err != nil {
				return
			}
			defer up.Close()
			go func() { io.Copy(c, up); c.Close() }()
			io.Copy(up, br)
		}(c)
	}
}
