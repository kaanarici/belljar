// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// callOffTimeout is how long a caller who gave up waits to hear whether it had begun.
const callOffTimeout = 2 * time.Second

func IsLoopbackHost(host string) bool {
	clean := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if clean == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(clean)
	if err != nil {
		return false
	}
	return addr.IsLoopback()
}

func ValidateEndpointURL(raw string, allowInsecureLoopback bool) (string, bool, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.Hostname() == "" {
		return "", false, fmt.Errorf("invalid Belljar endpoint URL: %q", raw)
	}
	loopback := IsLoopbackHost(parsed.Hostname())
	if parsed.Scheme == "http" && !(allowInsecureLoopback && loopback) {
		return "", false, fmt.Errorf("endpoint must use HTTPS for non-loopback origins: %q", raw)
	}
	return fmt.Sprintf("%s://%s", parsed.Scheme, parsed.Host), loopback, nil
}

func FormatGenerationETag(generation int) string {
	return fmt.Sprintf(`"g%d"`, generation)
}

func parseRetryAfterMs(headerValue string) *int {
	if strings.TrimSpace(headerValue) == "" {
		return nil
	}
	secs, err := strconv.ParseFloat(strings.TrimSpace(headerValue), 64)
	if err != nil || secs < 0 {
		return nil
	}
	ms := int(math.Round(secs * 1000))
	return &ms
}

func readBoundedBody(r io.Reader, maxBytes int) ([]byte, error) {
	limited := io.LimitReader(r, int64(maxBytes)+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return nil, &HTTPError{
			Status:    0,
			Code:      "network_error",
			Retryable: true,
			Reason:    err.Error(),
			Cause:     err,
		}
	}
	if len(raw) > maxBytes {
		return nil, &HTTPError{
			Status:    http.StatusRequestEntityTooLarge,
			Code:      "payload_too_large",
			Retryable: false,
			Reason:    fmt.Sprintf("response_exceeded_%d_bytes", maxBytes),
		}
	}
	return raw, nil
}

func decodeHTTPError(status int, rawBody []byte, retryAfterHeader string) error {
	var parsed map[string]any
	if len(rawBody) > 0 {
		_ = json.Unmarshal(rawBody, &parsed)
	}
	errObj, _ := parsed["error"].(map[string]any)
	rawCode, _ := errObj["code"].(string)
	code := strings.TrimSpace(rawCode)
	hasCode := code != ""
	if !hasCode {
		code = fmt.Sprintf("http_%d", status)
	}
	reason, _ := errObj["reason"].(string)
	var retryablePtr *bool
	if r, ok := errObj["retryable"].(bool); ok {
		retryablePtr = &r
	}
	var retryAfterMs *int
	if v, ok := errObj["retryAfterMs"].(float64); ok {
		ms := int(v)
		retryAfterMs = &ms
	} else {
		retryAfterMs = parseRetryAfterMs(retryAfterHeader)
	}
	requestID, _ := errObj["requestId"].(string)
	message, _ := errObj["message"].(string)
	if hasCode {
		if _, known := CatalogErrors[code]; known {
			return NewCatalogOpError(code, reason, &status, retryablePtr, retryAfterMs, requestID, message)
		}
	}
	retryable := false
	if retryablePtr != nil {
		retryable = *retryablePtr
	}
	return &HTTPError{
		Status:       status,
		Code:         code,
		Retryable:    retryable,
		Reason:       reason,
		RetryAfterMs: retryAfterMs,
		RequestID:    requestID,
		Message:      message,
	}
}

type RequestOptions struct {
	Bearer   string
	Headers  map[string]string
	Body     any
	Timeout  time.Duration
	MaxBytes int
	// Stream is a raw request body used instead of Body; StreamSize is its length, or -1 when unknown.
	Stream     io.Reader
	StreamSize int64
	// Out receives the reply body instead of the returned bytes, without a size limit.
	Out io.Writer
}

// noTimeout leaves a transfer's duration to the caller's context.
const noTimeout time.Duration = -1

type HTTPClient struct {
	Origin     string
	IsLoopback bool
	client     *http.Client
	// Whether they end when nobody listens there any more: not behind a tunnel, a router or a container.
	sessionsEndWithIt atomic.Bool
}

func NewHTTPClient(endpoint string, allowInsecureLoopback bool) (*HTTPClient, error) {
	origin, loopback, err := ValidateEndpointURL(endpoint, allowInsecureLoopback)
	if err != nil {
		return nil, err
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if loopback {
		tr.Proxy = nil
	}
	client := &http.Client{
		Transport: tr,
		CheckRedirect: func(req *http.Request, _ []*http.Request) error {
			code := http.StatusFound
			if req.Response != nil {
				code = req.Response.StatusCode
			}
			return &HTTPError{
				Status:    code,
				Code:      "unexpected_redirect",
				Retryable: false,
				Reason:    "redirect_to_" + req.URL.String(),
			}
		},
	}
	return &HTTPClient{Origin: origin, IsLoopback: loopback, client: client}, nil
}

// learnPlace takes what the server says of a session: a digest of its machine and port.
func (c *HTTPClient) learnPlace(endsWith any) {
	origin, _ := url.Parse(c.Origin)
	host, err := os.Hostname()
	sum := sha256.Sum256([]byte(host + ":" + origin.Port()))
	c.sessionsEndWithIt.Store(err == nil && c.IsLoopback && endsWith == hex.EncodeToString(sum[:]))
}

func (c *HTTPClient) RequestBytes(ctx context.Context, method, path string, opts RequestOptions) (int, []byte, http.Header, error) {
	timeout := opts.Timeout
	if timeout == 0 {
		timeout = 35 * time.Second
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = MaxResponseBytes
	}
	reqCtx := ctx
	if timeout > 0 {
		var cancel context.CancelFunc
		reqCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	// Go asks again by itself when a kept connection dies, so its last error may not be about the first try.
	var isSent atomic.Bool
	reqCtx = httptrace.WithClientTrace(reqCtx, &httptrace.ClientTrace{
		WroteHeaderField: func(string, []string) { isSent.Store(true) },
	})

	bodyReader := opts.Stream
	if opts.Body != nil {
		raw, err := json.Marshal(opts.Body)
		if err != nil {
			return 0, nil, nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, c.Origin+path, bodyReader)
	if err != nil {
		return 0, nil, nil, err
	}
	if opts.Bearer != "" {
		req.Header.Set("Authorization", "Bearer "+opts.Bearer)
	}
	if opts.Body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if opts.Stream != nil {
		req.Header.Set("Content-Type", "application/octet-stream")
		req.ContentLength = opts.StreamSize
		if opts.StreamSize == 0 {
			req.Body = http.NoBody
		}
	}
	for k, v := range opts.Headers {
		req.Header.Set(k, v)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		var httpErr *HTTPError
		if errors.As(err, &httpErr) {
			return 0, nil, nil, httpErr
		}
		message := ""
		// Where nobody listens any more the server is gone, whatever became of a first try on a kept connection.
		isRefused := errors.Is(err, syscall.ECONNREFUSED)
		code := "network_error"
		if reqCtx.Err() == nil && (!isSent.Load() || isRefused) {
			message = "The Belljar server at " + c.Origin + " does not answer. Check that it runs there, then try again"
			if isRefused && c.sessionsEndWithIt.Load() && strings.HasPrefix(path, "/v1/leases/") {
				code = "lease_lost"
				message = "The Belljar server at " + c.Origin + " is gone, so this session ended. Open a new one"
			}
		}
		return 0, nil, nil, &HTTPError{
			Status:    0,
			Code:      code,
			Retryable: code == "network_error",
			Reason:    err.Error(),
			Message:   message,
			Cause:     err,
			isUnsent:  !isSent.Load(),
		}
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errRaw, readErr := readBoundedBody(resp.Body, MaxResponseBytes)
		if readErr != nil {
			return 0, nil, resp.Header, readErr
		}
		return resp.StatusCode, nil, resp.Header, decodeHTTPError(resp.StatusCode, errRaw, resp.Header.Get("Retry-After"))
	}
	if opts.Out != nil {
		_, err := io.Copy(opts.Out, resp.Body)
		return resp.StatusCode, nil, resp.Header, err
	}
	raw, err := readBoundedBody(resp.Body, maxBytes)
	if err != nil {
		return 0, nil, resp.Header, err
	}
	return resp.StatusCode, raw, resp.Header, nil
}

func (c *HTTPClient) RequestJSON(ctx context.Context, method, path string, opts RequestOptions) (int, any, http.Header, error) {
	status, raw, headers, err := c.RequestBytes(ctx, method, path, opts)
	if err != nil {
		return status, nil, headers, err
	}
	if status == http.StatusNoContent || len(raw) == 0 {
		return status, nil, headers, nil
	}
	var decoded any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		// Cut off on the way.
		return 0, nil, headers, &HTTPError{Code: "network_error", Retryable: true, Reason: err.Error(), Cause: err}
	}
	return status, decoded, headers, nil
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func newLocalAPIKey() string {
	var b [24]byte
	_, _ = rand.Read(b[:])
	return "belljar_local_" + base64.RawURLEncoding.EncodeToString(b[:])
}

func writePrivateFile(path, content string) error {
	parent := filepath.Dir(path)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(parent, 0o700)
	var suffix [4]byte
	_, _ = rand.Read(suffix[:])
	tmp := filepath.Join(parent, fmt.Sprintf("%s.tmp.%d.%s", filepath.Base(path), os.Getpid(), hex.EncodeToString(suffix[:])))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(content); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	return os.Rename(tmp, path)
}

func resolveRuntimeDir(override string) (string, error) {
	if strings.TrimSpace(override) != "" {
		return override, nil
	}
	if v := strings.TrimSpace(os.Getenv(envRuntimeDir)); v != "" {
		return v, nil
	}
	if v := strings.TrimSpace(os.Getenv(envHome)); v != "" {
		return filepath.Join(v, "run"), nil
	}
	if v := strings.TrimSpace(os.Getenv(envXdgRuntimeDir)); v != "" {
		return filepath.Join(v, "belljar"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".belljar", "run"), nil
}

// resolveCommand says how to run belljar: what was named, the clone of the repository this was built in, or the one on
// PATH.
func resolveCommand(override string) ([]string, error) {
	checkFile := func(p, label string) ([]string, error) {
		st, err := os.Stat(p)
		if err != nil || st.IsDir() {
			return nil, fmt.Errorf("%s not found: %s", label, p)
		}
		return []string{p}, nil
	}
	if strings.TrimSpace(override) != "" {
		return checkFile(override, "Belljar binary")
	}
	if v := strings.TrimSpace(os.Getenv(envBin)); v != "" {
		return checkFile(v, "BELLJAR_BIN")
	}
	needs := "the belljar program on PATH"
	if _, here, _, ok := runtime.Caller(0); ok && strings.HasSuffix(filepath.ToSlash(here), "/sdks/go/transport.go") {
		cli := filepath.Join(filepath.Dir(here), "..", "..", "packages", "cli", "src", "cli.ts")
		if _, err := os.Stat(cli); err == nil {
			if bun, err := exec.LookPath("bun"); err == nil {
				return []string{bun, cli}, nil
			}
			needs = "Bun, which runs this clone of Belljar"
		}
	}
	found, err := exec.LookPath("belljar")
	if err != nil {
		return nil, fmt.Errorf("a browser on this machine needs %s. Install it, name the program in BELLJAR_BIN, or set BELLJAR_ENDPOINT and BELLJAR_API_KEY to use a server", needs)
	}
	return []string{found}, nil
}

func resolveIdleShutdownMs(override int) int {
	if override > 0 {
		return override
	}
	if raw := strings.TrimSpace(os.Getenv(envIdleShutdownMs)); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			return parsed
		}
	}
	return daemonDefaultIdleMs
}

type ResolvedEndpoint struct {
	Endpoint    string
	APIKey      string
	IsLocal     bool
	DaemonPID   int
	LocatorPath string
	RuntimeDir  string
	BinaryPath  string
	StartedByUs bool
	done        <-chan error
}

func (r ResolvedEndpoint) Format(s fmt.State, verb rune) {
	type redactedEndpoint struct {
		Endpoint    string
		APIKey      string
		IsLocal     bool
		DaemonPID   int
		LocatorPath string
		RuntimeDir  string
		BinaryPath  string
		StartedByUs bool
	}
	masked := ""
	if r.APIKey != "" {
		masked = "[REDACTED]"
	}
	view := redactedEndpoint{
		Endpoint:    r.Endpoint,
		APIKey:      masked,
		IsLocal:     r.IsLocal,
		DaemonPID:   r.DaemonPID,
		LocatorPath: r.LocatorPath,
		RuntimeDir:  r.RuntimeDir,
		BinaryPath:  r.BinaryPath,
		StartedByUs: r.StartedByUs,
	}
	switch {
	case verb == 'v' && s.Flag('#'):
		fmt.Fprintf(s, "%#v", view)
	case verb == 'v' && s.Flag('+'):
		fmt.Fprintf(s, "%+v", view)
	default:
		fmt.Fprintf(s, "%v", view)
	}
}

func isDaemonHealthy(ctx context.Context, rawURL string) bool {
	httpClient, err := NewHTTPClient(rawURL, true)
	if err != nil {
		return false
	}
	status, _, _, err := httpClient.RequestJSON(ctx, http.MethodGet, daemonHealthPath, RequestOptions{Timeout: 2 * time.Second})
	return err == nil && status >= 200 && status < 300
}

func cleanLocalEnv() []string {
	out := make([]string, 0, len(os.Environ())+2)
	for _, entry := range os.Environ() {
		key, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		lower := strings.ToLower(key)
		if lower == "http_proxy" || lower == "https_proxy" || lower == "all_proxy" {
			continue
		}
		out = append(out, entry)
	}
	out = append(out, "NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost")
	return out
}

type LocalDaemonOptions struct {
	BinaryPath     string
	RuntimeDir     string
	IdleShutdownMs int
	StartupTimeout time.Duration
}

type daemonLocator struct {
	URL      string            `json:"url"`
	PID      int               `json:"pid"`
	Settings map[string]string `json:"settings"`
}

// assertFollowed fails if a server with these settings ignores a variable that is set here. The shell and Python do
// the same.
func assertFollowed(settings map[string]string) error {
	for name, digest := range settings {
		value := strings.TrimSpace(os.Getenv(name))
		if value == "" {
			continue
		}
		for _, end := range []string{"_DIR", "_FILE", "_PATH", "_BUNDLE"} {
			if absolute, err := filepath.Abs(value); err == nil && strings.HasSuffix(name, end) {
				value = absolute
				if there, err := filepath.EvalSymlinks(absolute); err == nil {
					value = there
				}
				break
			}
		}
		if sum := sha256.Sum256([]byte(value)); hex.EncodeToString(sum[:]) != digest {
			return fmt.Errorf("your private Belljar server already runs, and was started without this %s, so it would ignore it. "+
				"\"belljar daemon stop\" ends it and its sessions, and the next one follows it. "+
				"To keep both, set BELLJAR_RUNTIME_DIR to another folder", name)
		}
	}
	return nil
}

func killStartupChild(pid int, done <-chan error) {
	if pid > 0 {
		if err := syscall.Kill(-pid, syscall.SIGKILL); errors.Is(err, syscall.EPERM) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}

func ResolveOrStartLocalDaemon(ctx context.Context, opts LocalDaemonOptions) (*ResolvedEndpoint, error) {
	rtDir, err := resolveRuntimeDir(opts.RuntimeDir)
	if err != nil {
		return nil, err
	}
	locatorPath := filepath.Join(rtDir, daemonLocatorFile)
	keyPath := filepath.Join(rtDir, daemonKeyFile)
	journalPath := filepath.Join(rtDir, daemonJournalFile)

	startupTimeout := opts.StartupTimeout
	if startupTimeout <= 0 {
		startupTimeout = daemonStartupTimeout
	}
	lockTimeout := daemonLockTimeout
	if candidate := startupTimeout + 5*time.Second; candidate > lockTimeout {
		lockTimeout = candidate
	}
	idleMs := resolveIdleShutdownMs(opts.IdleShutdownMs)

	var resolved *ResolvedEndpoint
	err = withDaemonLock(ctx, rtDir, lockTimeout, func() error {
		if locBytes, readErr := os.ReadFile(locatorPath); readErr == nil {
			if keyBytes, keyErr := os.ReadFile(keyPath); keyErr == nil {
				var loc daemonLocator
				if json.Unmarshal(locBytes, &loc) == nil {
					apiKey := strings.TrimSpace(string(keyBytes))
					if loc.URL != "" && apiKey != "" && IsProcessAlive(loc.PID) && isDaemonHealthy(ctx, loc.URL) {
						if err := assertFollowed(loc.Settings); err != nil {
							return err
						}
						resolved = &ResolvedEndpoint{
							Endpoint:    loc.URL,
							APIKey:      apiKey,
							IsLocal:     true,
							DaemonPID:   loc.PID,
							LocatorPath: locatorPath,
							RuntimeDir:  rtDir,
							BinaryPath:  strings.TrimSpace(opts.BinaryPath),
							StartedByUs: false,
						}
						return nil
					}
				}
			}
		}

		command, binErr := resolveCommand(opts.BinaryPath)
		if binErr != nil {
			return binErr
		}
		apiKey := newLocalAPIKey()
		if writeErr := writePrivateFile(keyPath, apiKey+"\n"); writeErr != nil {
			return writeErr
		}
		_ = os.Remove(locatorPath)

		args := buildDaemonStartArgs(idleMs, keyPath, locatorPath, journalPath)
		cmd := exec.Command(command[0], append(command[1:], args...)...)
		cmd.Env = cleanLocalEnv()
		logPath := filepath.Join(rtDir, daemonLogFile)
		logFile, logErr := os.OpenFile(logPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if logErr != nil {
			return logErr
		}
		defer logFile.Close()
		cmd.Stderr = logFile
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if startErr := cmd.Start(); startErr != nil {
			return startErr
		}
		done := make(chan error, 1)
		go func() {
			done <- cmd.Wait()
		}()

		deadline := time.Now().Add(startupTimeout)
		for time.Now().Before(deadline) {
			select {
			case waitErr := <-done:
				_ = os.Remove(locatorPath)
				said, _ := os.ReadFile(logPath)
				return fmt.Errorf("the local Belljar daemon ended at once: %v. %s", waitErr, strings.TrimSpace(string(said)))
			case <-ctx.Done():
				killStartupChild(cmd.Process.Pid, done)
				_ = os.Remove(locatorPath)
				return ctx.Err()
			default:
			}
			if locBytes, readErr := os.ReadFile(locatorPath); readErr == nil {
				var loc daemonLocator
				if json.Unmarshal(locBytes, &loc) == nil && loc.URL != "" {
					pid := loc.PID
					if pid == 0 {
						pid = cmd.Process.Pid
					}
					if pid == cmd.Process.Pid && isDaemonHealthy(ctx, loc.URL) {
						resolved = &ResolvedEndpoint{
							Endpoint:    loc.URL,
							APIKey:      apiKey,
							IsLocal:     true,
							DaemonPID:   pid,
							LocatorPath: locatorPath,
							RuntimeDir:  rtDir,
							BinaryPath:  strings.TrimSpace(opts.BinaryPath),
							StartedByUs: true,
							done:        done,
						}
						return nil
					}
				}
			}
			time.Sleep(daemonStartupPoll)
		}

		killStartupChild(cmd.Process.Pid, done)
		_ = os.Remove(locatorPath)
		return errors.New("timed out starting private local belljar daemon")
	})
	if err != nil {
		return nil, err
	}
	return resolved, nil
}

func StopLocalDaemon(ctx context.Context, opts LocalDaemonOptions) (CLIDaemonStopResult, error) {
	rtDir, err := resolveRuntimeDir(opts.RuntimeDir)
	if err != nil {
		return CLIDaemonStopResult{}, err
	}
	command, err := resolveCommand(opts.BinaryPath)
	if err != nil {
		return CLIDaemonStopResult{}, err
	}
	return runCLIDaemonStop(ctx, command, rtDir, cleanLocalEnv(), daemonStopCommandTimeout)
}

type CallOpOptions struct {
	IdempotencyKey string
	Timeout        time.Duration
}

type HTTPSessionTransport struct {
	http          *HTTPClient
	Handle        string
	Generation    int
	grantToken    string
	transportKind string
	closed        atomic.Bool
}

func NewHTTPSessionTransport(httpClient *HTTPClient, handle string, generation int, grantToken, transportKind string) *HTTPSessionTransport {
	return &HTTPSessionTransport{
		http:          httpClient,
		Handle:        handle,
		Generation:    generation,
		grantToken:    grantToken,
		transportKind: transportKind,
	}
}

func (t *HTTPSessionTransport) TransportKind() string {
	return t.transportKind
}

func (t *HTTPSessionTransport) MarkClosed() {
	t.closed.Store(true)
}

func (t *HTTPSessionTransport) IsClosed() bool {
	return t.closed.Load()
}

func (t *HTTPSessionTransport) ensureOpen() error {
	if t.closed.Load() {
		return fmt.Errorf("session for handle %s is closed", t.Handle)
	}
	return nil
}

func (t *HTTPSessionTransport) leasePath(subPath string) string {
	return "/v1/leases/" + url.PathEscape(t.Handle) + subPath
}

func (t *HTTPSessionTransport) CallOpEnvelope(ctx context.Context, op string, args map[string]any, opts *CallOpOptions) (any, map[string]any, error) {
	if err := t.ensureOpen(); err != nil {
		return nil, nil, err
	}
	// Cancelled before it was sent, so it does not happen.
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	attempt := newUUID()
	if args == nil {
		args = map[string]any{}
	}
	headers := map[string]string{
		"If-Match":          FormatGenerationETag(t.Generation),
		StateHeader:         StateHeaderNone,
		"X-Belljar-Attempt": attempt,
	}
	timeout := 35 * time.Second
	if opts != nil {
		if opts.IdempotencyKey != "" {
			headers["Idempotency-Key"] = opts.IdempotencyKey
		}
		if opts.Timeout > 0 {
			timeout = opts.Timeout
		}
	}
	_, data, _, err := t.http.RequestJSON(ctx, http.MethodPost, t.leasePath("/ops"), RequestOptions{
		Bearer:  t.grantToken,
		Headers: headers,
		Body:    map[string]any{"op": op, "args": args},
		Timeout: timeout,
	})
	// A look at the page can be repeated. Everything else that has a key may have happened.
	if opts != nil && opts.IdempotencyKey != "" && op != "snapshot" && isUnanswered(err) {
		if t.callOff(ctx, attempt) {
			if ctx.Err() != nil {
				err = ctx.Err()
			}
			return nil, nil, err
		}
		return nil, nil, &HTTPError{Code: "action_unknown_after_dispatch", Reason: err.Error(), Cause: err}
	}
	if err != nil {
		return nil, nil, err
	}
	envelope, _ := data.(map[string]any)
	meta, _ := envelope["meta"].(map[string]any)
	return envelope["value"], meta, nil
}

// callOff has the server leave a request undone that nobody got an answer to. False when it had begun, or may have.
func (t *HTTPSessionTransport) callOff(ctx context.Context, attempt string) bool {
	_, said, _, err := t.http.RequestJSON(context.WithoutCancel(ctx), http.MethodDelete, t.leasePath("/ops/"+attempt), RequestOptions{
		Bearer:  t.grantToken,
		Timeout: callOffTimeout,
	})
	reply, _ := said.(map[string]any)
	begun, isKnown := reply["begun"].(bool)
	return err == nil && isKnown && !begun
}

func (t *HTTPSessionTransport) CallOpRaw(ctx context.Context, op string, args map[string]any, opts *CallOpOptions) (any, error) {
	val, _, err := t.CallOpEnvelope(ctx, op, args, opts)
	return val, err
}

func (t *HTTPSessionTransport) CallOp(ctx context.Context, op string, args map[string]any, opts *CallOpOptions) (map[string]any, error) {
	raw, err := t.CallOpRaw(ctx, op, args, opts)
	if err != nil {
		return nil, err
	}
	val, _ := raw.(map[string]any)
	return val, nil
}

func (t *HTTPSessionTransport) RequestLeaseJSON(ctx context.Context, method, subPath string, opts RequestOptions, includeIfMatch bool) (int, any, http.Header, error) {
	if err := t.ensureOpen(); err != nil {
		return 0, nil, nil, err
	}
	reqOpts := opts
	if reqOpts.Bearer == "" {
		reqOpts.Bearer = t.grantToken
	}
	if includeIfMatch {
		headers := make(map[string]string, len(reqOpts.Headers)+1)
		for k, v := range reqOpts.Headers {
			headers[k] = v
		}
		headers["If-Match"] = FormatGenerationETag(t.Generation)
		reqOpts.Headers = headers
	}
	return t.http.RequestJSON(ctx, method, t.leasePath(subPath), reqOpts)
}

func (t *HTTPSessionTransport) RequestLeaseBytes(ctx context.Context, method, subPath string, opts RequestOptions) (int, []byte, http.Header, error) {
	if err := t.ensureOpen(); err != nil {
		return 0, nil, nil, err
	}
	reqOpts := opts
	if reqOpts.Bearer == "" {
		reqOpts.Bearer = t.grantToken
	}
	return t.http.RequestBytes(ctx, method, t.leasePath(subPath), reqOpts)
}

func (t *HTTPSessionTransport) Control(ctx context.Context, body map[string]any, idempotencyKey string) (int, any, http.Header, error) {
	headers := map[string]string{}
	if idempotencyKey != "" {
		headers["Idempotency-Key"] = idempotencyKey
	}
	return t.RequestLeaseJSON(ctx, http.MethodPost, "/control", RequestOptions{
		Headers: headers,
		Body:    body,
		Timeout: 20 * time.Second,
	}, true)
}

func (t *HTTPSessionTransport) Invoke(ctx context.Context, op string, args map[string]any) (map[string]any, error) {
	timeout := 35 * time.Second
	if rawWait, ok := args["waitMs"]; ok {
		var waitMs float64
		switch v := rawWait.(type) {
		case int:
			waitMs = float64(v)
		case int64:
			waitMs = float64(v)
		case float64:
			waitMs = v
		}
		candidate := time.Duration(waitMs)*time.Millisecond + 15*time.Second
		if candidate > timeout {
			timeout = candidate
		}
	}
	idem := ""
	if op == "snapshot" {
		idem = newUUID()
	}
	return t.CallOp(ctx, op, args, &CallOpOptions{
		IdempotencyKey: idem,
		Timeout:        timeout,
	})
}
