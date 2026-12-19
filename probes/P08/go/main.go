// SPDX-License-Identifier: Apache-2.0
// P08: one static Go executable whose roles are chosen by argv[1] (doctor, relay, version).
package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

var version = "p08-dev"

type check struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
	Hint   string `json:"hint,omitempty"`
	Ms     int64  `json:"ms"`
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: belljar doctor|relay|version")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "version":
		fmt.Printf("belljar %s go %s/%s\n", version, runtime.GOOS, runtime.GOARCH)
	case "relay":
		relayMain(os.Args[2:])
	case "doctor":
		os.Exit(doctor())
	default:
		fmt.Fprintln(os.Stderr, "unknown role", os.Args[1])
		os.Exit(2)
	}
}

func timeoutMs() time.Duration {
	if v, err := strconv.Atoi(os.Getenv("BELLJAR_DOCTOR_TIMEOUT_MS")); err == nil && v > 0 {
		return time.Duration(v) * time.Millisecond
	}
	return 2500 * time.Millisecond
}

func stateDir() string {
	if d := os.Getenv("BELLJAR_HOME"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".belljar")
}

func findChrome() (string, []string) {
	cands := []string{os.Getenv("BELLJAR_CHROME_PATH")}
	if runtime.GOOS == "darwin" {
		cands = append(cands, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
	} else {
		cands = append(cands, "/opt/google/chrome/chrome", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser")
	}
	var tried []string
	for _, c := range cands {
		if c == "" {
			continue
		}
		tried = append(tried, c)
		if st, err := os.Stat(c); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return c, tried
		}
	}
	return "", tried
}

func doctor() int {
	var checks []check
	add := func(c check, t0 time.Time) { c.Ms = time.Since(t0).Milliseconds(); checks = append(checks, c) }

	t0 := time.Now()
	dir := stateDir()
	probe := filepath.Join(dir, ".doctor-probe")
	err := os.MkdirAll(dir, 0o700)
	if err == nil {
		err = os.WriteFile(probe, []byte("ok"), 0o600)
		_ = os.Remove(probe)
	}
	if err != nil {
		add(mk("state_dir", false, err.Error(), "Make "+dir+" writable or set BELLJAR_HOME"), t0)
	} else {
		add(mk("state_dir", true, dir, ""), t0)
	}

	t0 = time.Now()
	chrome, tried := findChrome()
	if chrome == "" {
		add(mk("chrome_binary", false, fmt.Sprintf("no Chrome found; checked %v", tried), "Install Google Chrome Stable or set BELLJAR_CHROME_PATH"), t0)
		return report(checks)
	}
	f, err := os.Open(chrome)
	if err != nil {
		add(mk("chrome_binary", false, err.Error(), "Check permissions on "+chrome), t0)
		return report(checks)
	}
	h := sha256.New()
	_, _ = io.Copy(h, f)
	f.Close()
	add(mk("chrome_binary", true, chrome+" sha256:"+hex.EncodeToString(h.Sum(nil)), ""), t0)

	t0 = time.Now()
	ok, detail, leaked := launch(chrome)
	hint := ""
	if !ok {
		hint = "Ensure Chrome can start with --headless=new --remote-debugging-pipe on this host"
		if bytes.Contains([]byte(detail), []byte("as root without --no-sandbox")) {
			hint = "Run as a non-root user; Belljar never disables the Chrome sandbox"
		} else if bytes.Contains([]byte(detail), []byte("No usable sandbox")) {
			hint = "Chrome sandbox unavailable: allow unprivileged user namespaces (in a container, a seccomp profile that permits unshare(CLONE_NEWUSER))"
		}
	}
	add(mk("cold_launch", ok, detail, hint), t0)

	t0 = time.Now()
	if leaked {
		add(mk("process_reap", false, "Chrome process group still alive 1s after Browser.close (force-killed)", "Check signal permissions"), t0)
	} else {
		add(mk("process_reap", true, "0 leaked Chrome processes", ""), t0)
	}
	return report(checks)
}

func launch(chrome string) (bool, string, bool) {
	udd, err := os.MkdirTemp("", "belljar-doctor-")
	if err != nil {
		return false, err.Error(), false
	}
	defer os.RemoveAll(udd)
	inR, inW, _ := os.Pipe()   // we write -> Chrome fd 3
	outR, outW, _ := os.Pipe() // Chrome fd 4 -> we read
	args := []string{"--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", "--user-data-dir=" + udd}
	if runtime.GOOS == "darwin" {
		args = append(args, "--use-mock-keychain")
	}
	cmd := exec.Command(chrome, append(args, "about:blank")...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	cmd.ExtraFiles = []*os.File{inR, outW}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return false, err.Error(), false
	}
	pgid := cmd.Process.Pid
	inR.Close()
	outW.Close()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	reply := make(chan string, 1)
	go func() {
		s, _ := bufio.NewReader(outR).ReadString(0)
		reply <- s
	}()
	_, _ = inW.Write([]byte(`{"id":1,"method":"Browser.getVersion"}` + "\x00"))
	var ok bool
	var detail string
	select {
	case s := <-reply:
		var msg struct {
			Result struct{ Product string } `json:"result"`
		}
		if json.Unmarshal(bytes.TrimRight([]byte(s), "\x00"), &msg) == nil && msg.Result.Product != "" {
			ok, detail = true, "ready, "+msg.Result.Product
		} else {
			detail = "no CDP reply; stderr: " + tail(stderr.String())
		}
	case <-time.After(timeoutMs()):
		detail = fmt.Sprintf("no CDP reply within %v; stderr: %s", timeoutMs(), tail(stderr.String()))
	}
	if !ok { // a failed launch is diagnosed now, not after a graceful-close wait
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}
	_, _ = inW.Write([]byte(`{"id":2,"method":"Browser.close"}` + "\x00"))
	inW.Close()
	select {
	case <-done:
	case <-time.After(1500 * time.Millisecond):
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		<-done
	}
	leaked := true // poll up to 1 s for the whole group (zygote, renderers) to exit
	for i := 0; i < 50 && leaked; i++ {
		time.Sleep(20 * time.Millisecond)
		leaked = syscall.Kill(-pgid, 0) == nil
	}
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	outR.Close()
	return ok, detail, leaked
}

func tail(s string) string {
	if len(s) > 600 {
		s = s[len(s)-600:]
	}
	return s
}

func report(checks []check) int {
	ok := true
	for _, c := range checks {
		ok = ok && c.OK
	}
	b, _ := json.MarshalIndent(map[string]any{"ok": ok, "os": runtime.GOOS, "arch": runtime.GOARCH, "checks": checks}, "", "  ")
	fmt.Println(string(b))
	if ok {
		return 0
	}
	return 1
}

func mk(name string, ok bool, detail, hint string) check {
	return check{Name: name, OK: ok, Detail: detail, Hint: hint}
}
