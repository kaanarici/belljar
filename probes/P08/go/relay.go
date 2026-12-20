// SPDX-License-Identifier: Apache-2.0
// Minimal competing CDP WebSocket relay prototype in Go (pure stdlib, RFC 6455).
package main

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

func computeAccept(key string) string {
	h := sha1.New()
	_, _ = io.WriteString(h, strings.TrimSpace(key)+wsGUID)
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func serverHandshake(br *bufio.Reader, conn net.Conn) error {
	var wsKey string
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return err
		}
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			break
		}
		if idx := strings.IndexByte(trimmed, ':'); idx > 0 {
			name := strings.ToLower(strings.TrimSpace(trimmed[:idx]))
			if name == "sec-websocket-key" {
				wsKey = strings.TrimSpace(trimmed[idx+1:])
			}
		}
	}
	if wsKey == "" {
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
		return io.EOF
	}
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + computeAccept(wsKey) + "\r\n\r\n"
	_, err := io.WriteString(conn, resp)
	return err
}

func dialUpstream(rawURL string) (net.Conn, *bufio.Reader, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, nil, err
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		host += ":80"
	}
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}
	conn, err := net.Dial("tcp", host)
	if err != nil {
		return nil, nil, err
	}
	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
	var nonce [16]byte
	_, _ = rand.Read(nonce[:])
	key := base64.StdEncoding.EncodeToString(nonce[:])
	req := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, host, key,
	)
	if _, err := io.WriteString(conn, req); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	br := bufio.NewReaderSize(conn, 16*1024)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, " 101 ") {
		_ = conn.Close()
		if err == nil {
			err = fmt.Errorf("upstream handshake failed: %s", strings.TrimSpace(statusLine))
		}
		return nil, nil, err
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			_ = conn.Close()
			return nil, nil, err
		}
		if strings.TrimRight(line, "\r\n") == "" {
			break
		}
	}
	return conn, br, nil
}

func readFrame(r *bufio.Reader) (fin bool, opcode byte, payload []byte, err error) {
	var hdr [2]byte
	if _, err = io.ReadFull(r, hdr[:]); err != nil {
		return
	}
	fin = (hdr[0] & 0x80) != 0
	opcode = hdr[0] & 0x0f
	masked := (hdr[1] & 0x80) != 0
	plen := uint64(hdr[1] & 0x7f)
	if plen == 126 {
		var ext [2]byte
		if _, err = io.ReadFull(r, ext[:]); err != nil {
			return
		}
		plen = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if plen == 127 {
		var ext [8]byte
		if _, err = io.ReadFull(r, ext[:]); err != nil {
			return
		}
		plen = binary.BigEndian.Uint64(ext[:])
	}
	var maskKey [4]byte
	if masked {
		if _, err = io.ReadFull(r, maskKey[:]); err != nil {
			return
		}
	}
	payload = make([]byte, plen)
	if plen > 0 {
		if _, err = io.ReadFull(r, payload); err != nil {
			return
		}
		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i&3]
			}
		}
	}
	return
}

func writeFrame(w io.Writer, mu *sync.Mutex, fin bool, opcode byte, payload []byte, mask bool) error {
	var hdr [14]byte
	hLen := 2
	b0 := opcode & 0x0f
	if fin {
		b0 |= 0x80
	}
	hdr[0] = b0
	plen := uint64(len(payload))
	b1 := byte(0)
	if mask {
		b1 |= 0x80
	}
	if plen < 126 {
		hdr[1] = b1 | byte(plen)
	} else if plen <= 0xffff {
		hdr[1] = b1 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(plen))
		hLen = 4
	} else {
		hdr[1] = b1 | 127
		binary.BigEndian.PutUint64(hdr[2:10], plen)
		hLen = 10
	}
	var masked []byte
	if mask {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		copy(hdr[hLen:hLen+4], maskKey[:])
		hLen += 4
		masked = make([]byte, len(payload))
		for i, b := range payload {
			masked[i] = b ^ maskKey[i&3]
		}
	} else {
		masked = payload
	}
	mu.Lock()
	defer mu.Unlock()
	if _, err := w.Write(hdr[:hLen]); err != nil {
		return err
	}
	if len(masked) > 0 {
		_, err := w.Write(masked)
		return err
	}
	return nil
}

func pump(src *bufio.Reader, dst net.Conn, dstMu *sync.Mutex, srcConn net.Conn, srcMu *sync.Mutex, maskDst bool) {
	for {
		fin, op, payload, err := readFrame(src)
		if err != nil {
			return
		}
		switch op {
		case 0x8: // close
			_ = writeFrame(dst, dstMu, true, 0x8, payload, maskDst)
			return
		case 0x9: // ping -> pong back to source
			_ = writeFrame(srcConn, srcMu, true, 0xa, payload, !maskDst)
		case 0xa: // pong
			continue
		default:
			if err := writeFrame(dst, dstMu, fin, op, payload, maskDst); err != nil {
				return
			}
		}
	}
}

func handleClient(client net.Conn, upstreamURL string) {
	defer client.Close()
	if tc, ok := client.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
	clientBr := bufio.NewReaderSize(client, 16*1024)
	if err := serverHandshake(clientBr, client); err != nil {
		return
	}
	upstream, upstreamBr, err := dialUpstream(upstreamURL)
	if err != nil {
		return
	}
	defer upstream.Close()

	var clientMu, upstreamMu sync.Mutex
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		pump(clientBr, upstream, &upstreamMu, client, &clientMu, true)
		_ = upstream.Close()
	}()
	go func() {
		defer wg.Done()
		pump(upstreamBr, client, &clientMu, upstream, &upstreamMu, false)
		_ = client.Close()
	}()
	wg.Wait()
}

func relayMain(args []string) {
	fs := flag.NewFlagSet("relay", flag.ExitOnError)
	listenAddr := fs.String("listen", "127.0.0.1:0", "listen address")
	upstreamURL := fs.String("upstream", "", "upstream ws URL")
	_ = fs.Parse(args)
	if *upstreamURL == "" {
		fmt.Fprintln(os.Stderr, "missing --upstream")
		os.Exit(1)
	}

	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen error: %v\n", err)
		os.Exit(1)
	}
	defer ln.Close()

	tcpAddr := ln.Addr().(*net.TCPAddr)
	fmt.Printf("READY %d\n", tcpAddr.Port)
	_ = os.Stdout.Sync()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		_ = ln.Close()
		os.Exit(0)
	}()

	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go handleClient(conn, *upstreamURL)
	}
}
