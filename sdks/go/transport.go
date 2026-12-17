// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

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

func decodeHTTPError(status int, rawBody []byte, retryAfterHeader string) error {
	var parsed map[string]any
	if len(rawBody) > 0 {
		_ = json.Unmarshal(rawBody, &parsed)
	}
	errObj, _ := parsed["error"].(map[string]any)
	code, _ := errObj["code"].(string)
	if code == "" {
		code = "internal_error"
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
	if _, known := CatalogErrors[code]; known {
		return NewCatalogOpError(code, reason, &status, retryablePtr, retryAfterMs, requestID, message)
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
	Bearer  string
	Headers map[string]string
	Body    any
	Timeout time.Duration
}

type HTTPClient struct {
	Origin     string
	IsLoopback bool
	client     *http.Client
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

func (c *HTTPClient) RequestJSON(ctx context.Context, method, path string, opts RequestOptions) (int, any, http.Header, error) {
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 35 * time.Second
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var bodyReader io.Reader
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
	for k, v := range opts.Headers {
		req.Header.Set(k, v)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		var httpErr *HTTPError
		if errors.As(err, &httpErr) {
			return 0, nil, nil, httpErr
		}
		return 0, nil, nil, &HTTPError{
			Status:    0,
			Code:      "network_error",
			Retryable: true,
			Reason:    err.Error(),
		}
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return 0, nil, resp.Header, &HTTPError{
			Status:    0,
			Code:      "network_error",
			Retryable: true,
			Reason:    err.Error(),
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, nil, resp.Header, decodeHTTPError(resp.StatusCode, raw, resp.Header.Get("Retry-After"))
	}
	if resp.StatusCode == http.StatusNoContent || len(raw) == 0 {
		return resp.StatusCode, nil, resp.Header, nil
	}
	var decoded any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return resp.StatusCode, nil, resp.Header, err
	}
	return resp.StatusCode, decoded, resp.Header, nil
}

func IsProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	if err == nil || errors.Is(err, syscall.EPERM) {
		return true
	}
	return false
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
	if v := strings.TrimSpace(os.Getenv("BELLJAR_RUNTIME_DIR")); v != "" {
		return v, nil
	}
	if v := strings.TrimSpace(os.Getenv("BELLJAR_HOME")); v != "" {
		return filepath.Join(v, "run"), nil
	}
	if v := strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")); v != "" {
		return filepath.Join(v, "belljar"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".belljar", "run"), nil
}

func resolveBinaryPath(override string) (string, error) {
	checkFile := func(p, label string) (string, error) {
		st, err := os.Stat(p)
		if err != nil || st.IsDir() {
			return "", fmt.Errorf("%s not found: %s", label, p)
		}
		return p, nil
	}
	if strings.TrimSpace(override) != "" {
		return checkFile(override, "Belljar binary")
	}
	if v := strings.TrimSpace(os.Getenv("BELLJAR_BIN")); v != "" {
		return checkFile(v, "BELLJAR_BIN")
	}
	found, err := exec.LookPath("belljar")
	if err != nil {
		return "", errors.New("could not find installed `belljar` binary on PATH; install belljar or pass BinaryPath / set BELLJAR_BIN")
	}
	return found, nil
}

type ResolvedEndpoint struct {
	Endpoint    string
	APIKey      string
	IsLocal     bool
	DaemonPID   int
	LocatorPath string
	StartedByUs bool
	done        <-chan error
}

func isDaemonHealthy(ctx context.Context, rawURL string) bool {
	httpClient, err := NewHTTPClient(rawURL, true)
	if err != nil {
		return false
	}
	status, _, _, err := httpClient.RequestJSON(ctx, http.MethodGet, "/v1/health", RequestOptions{Timeout: 2 * time.Second})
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
	BinaryPath          string
	RuntimeDir          string
	AllowLoopbackEgress bool
	IdleShutdownMs      int
	StartupTimeout      time.Duration
}

type daemonLocator struct {
	URL string `json:"url"`
	PID int    `json:"pid"`
}

func ResolveOrStartLocalDaemon(ctx context.Context, opts LocalDaemonOptions) (*ResolvedEndpoint, error) {
	rtDir, err := resolveRuntimeDir(opts.RuntimeDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(rtDir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Chmod(rtDir, 0o700)
	locatorPath := filepath.Join(rtDir, "daemon.json")
	keyPath := filepath.Join(rtDir, "daemon.key")
	journalPath := filepath.Join(rtDir, "daemon-journal.sqlite")

	if locBytes, err := os.ReadFile(locatorPath); err == nil {
		if keyBytes, err := os.ReadFile(keyPath); err == nil {
			var loc daemonLocator
			if json.Unmarshal(locBytes, &loc) == nil {
				apiKey := strings.TrimSpace(string(keyBytes))
				if loc.URL != "" && apiKey != "" && IsProcessAlive(loc.PID) && isDaemonHealthy(ctx, loc.URL) {
					return &ResolvedEndpoint{
						Endpoint:    loc.URL,
						APIKey:      apiKey,
						IsLocal:     true,
						DaemonPID:   loc.PID,
						LocatorPath: locatorPath,
						StartedByUs: false,
					}, nil
				}
			}
		}
	}

	binary, err := resolveBinaryPath(opts.BinaryPath)
	if err != nil {
		return nil, err
	}
	apiKey := newLocalAPIKey()
	if err := writePrivateFile(keyPath, apiKey+"\n"); err != nil {
		return nil, err
	}
	_ = os.Remove(locatorPath)

	idleMs := opts.IdleShutdownMs
	if idleMs <= 0 {
		idleMs = 60_000
	}
	allowLoopback := opts.AllowLoopbackEgress || os.Getenv("BELLJAR_ALLOW_LOOPBACK_EGRESS") == "1"
	args := []string{
		"daemon",
		"--host", "127.0.0.1",
		"--port", "0",
		"--backend", "local",
		"--warm-pool", "0",
		"--idle-shutdown-ms", strconv.Itoa(idleMs),
		"--api-key-file", keyPath,
		"--locator-file", locatorPath,
		"--journal-db", journalPath,
	}
	if allowLoopback {
		args = append(args, "--allow-loopback-egress")
	}

	cmd := exec.Command(binary, args...)
	cmd.Env = cleanLocalEnv()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	startupTimeout := opts.StartupTimeout
	if startupTimeout <= 0 {
		startupTimeout = 15 * time.Second
	}
	deadline := time.Now().Add(startupTimeout)
	for time.Now().Before(deadline) {
		select {
		case waitErr := <-done:
			return nil, fmt.Errorf("local belljar daemon exited early: %v", waitErr)
		case <-ctx.Done():
			StopLocalDaemon(cmd.Process.Pid, locatorPath, done, time.Second)
			return nil, ctx.Err()
		default:
		}
		if locBytes, err := os.ReadFile(locatorPath); err == nil {
			var loc daemonLocator
			if json.Unmarshal(locBytes, &loc) == nil && loc.URL != "" {
				pid := loc.PID
				if pid == 0 {
					pid = cmd.Process.Pid
				}
				if isDaemonHealthy(ctx, loc.URL) {
					return &ResolvedEndpoint{
						Endpoint:    loc.URL,
						APIKey:      apiKey,
						IsLocal:     true,
						DaemonPID:   pid,
						LocatorPath: locatorPath,
						StartedByUs: true,
						done:        done,
					}, nil
				}
			}
		}
		time.Sleep(40 * time.Millisecond)
	}

	StopLocalDaemon(cmd.Process.Pid, locatorPath, done, time.Second)
	return nil, errors.New("timed out starting private local belljar daemon")
}

func StopLocalDaemon(pid int, locatorPath string, done <-chan error, grace time.Duration) {
	if grace <= 0 {
		grace = 5 * time.Second
	}
	waitExit := func(d time.Duration) bool {
		if done != nil {
			select {
			case <-done:
				return true
			case <-time.After(d):
				return !IsProcessAlive(pid)
			}
		}
		deadline := time.Now().Add(d)
		for time.Now().Before(deadline) {
			if !IsProcessAlive(pid) {
				return true
			}
			time.Sleep(50 * time.Millisecond)
		}
		return !IsProcessAlive(pid)
	}
	if pid > 0 && IsProcessAlive(pid) {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		if !waitExit(grace) && IsProcessAlive(pid) {
			if err := syscall.Kill(-pid, syscall.SIGKILL); errors.Is(err, syscall.EPERM) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
			_ = waitExit(2 * time.Second)
		}
	}
	if locatorPath != "" {
		_ = os.Remove(locatorPath)
	}
}

type CallOpOptions struct {
	IdempotencyKey string
	CatalogVersion *string
	Timeout        time.Duration
}

type HTTPSessionTransport struct {
	http          *HTTPClient
	Handle        string
	Generation    int
	grantToken    string
	transportKind string
	Closed        bool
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

func (t *HTTPSessionTransport) CallOp(ctx context.Context, op string, args map[string]any, opts *CallOpOptions) (map[string]any, error) {
	if t.Closed {
		return nil, fmt.Errorf("session for handle %s is closed", t.Handle)
	}
	if args == nil {
		args = map[string]any{}
	}
	headers := map[string]string{
		"If-Match": FormatGenerationETag(t.Generation),
	}
	timeout := 35 * time.Second
	if opts != nil {
		if opts.IdempotencyKey != "" {
			headers["Idempotency-Key"] = opts.IdempotencyKey
		}
		if opts.CatalogVersion != nil {
			headers[CatalogVersionHeader] = *opts.CatalogVersion
		}
		if opts.Timeout > 0 {
			timeout = opts.Timeout
		}
	}
	encoded := url.PathEscape(t.Handle)
	_, data, _, err := t.http.RequestJSON(ctx, http.MethodPost, "/v1/leases/"+encoded+"/ops", RequestOptions{
		Bearer:  t.grantToken,
		Headers: headers,
		Body:    map[string]any{"op": op, "args": args},
		Timeout: timeout,
	})
	if err != nil {
		return nil, err
	}
	envelope, _ := data.(map[string]any)
	val, _ := envelope["value"].(map[string]any)
	return val, nil
}

func (t *HTTPSessionTransport) Invoke(ctx context.Context, op string, args map[string]any, clientVersion string) (map[string]any, error) {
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
	ver := clientVersion
	if ver == "" {
		ver = GeneratedCatalogVersion
	}
	idem := ""
	if op == "snapshot" {
		idem = newUUID()
	}
	return t.CallOp(ctx, op, args, &CallOpOptions{
		IdempotencyKey: idem,
		CatalogVersion: &ver,
		Timeout:        timeout,
	})
}
