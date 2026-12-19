// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kaanarici/belljar/sdks/go/v1_0"
)

type recordedCall struct {
	op            string
	args          map[string]any
	clientVersion string
}

type recordingTransport struct {
	calls []recordedCall
	reply map[string]any
}

func (r *recordingTransport) TransportKind() string { return "remote" }

func (r *recordingTransport) Invoke(_ context.Context, op string, args map[string]any, clientVersion string) (map[string]any, error) {
	cp := make(map[string]any, len(args))
	for k, v := range args {
		cp[k] = v
	}
	r.calls = append(r.calls, recordedCall{op: op, args: cp, clientVersion: clientVersion})
	out := make(map[string]any, len(r.reply))
	for k, v := range r.reply {
		out[k] = v
	}
	return out, nil
}

func TestGeneratedMetadata(t *testing.T) {
	if GeneratedCatalogVersion != "1.1" {
		t.Fatalf("GeneratedCatalogVersion = %q, want 1.1", GeneratedCatalogVersion)
	}
	if GeneratedCatalogMinClient != "1.0" {
		t.Fatalf("GeneratedCatalogMinClient = %q, want 1.0", GeneratedCatalogMinClient)
	}
	if CatalogClientVersion != "1.1" {
		t.Fatalf("CatalogClientVersion = %q, want 1.1", CatalogClientVersion)
	}
	if CatalogVersionHeader != "x-belljar-catalog-version" {
		t.Fatalf("CatalogVersionHeader = %q", CatalogVersionHeader)
	}
	if StateHeader != "x-belljar-state" || StateHeaderNone != "none" {
		t.Fatalf("StateHeader=%q StateHeaderNone=%q", StateHeader, StateHeaderNone)
	}
	if !slices.Equal(CatalogOpNames, []string{"snapshot", "watch"}) {
		t.Fatalf("CatalogOpNames = %v", CatalogOpNames)
	}
	spec, ok := CatalogErrors["version_unsupported"]
	if !ok || spec.Status != 426 || spec.Retryable {
		t.Fatalf("CatalogErrors[version_unsupported] = %+v, ok=%v", spec, ok)
	}
}

func TestV11ClientSerializesWireKeysAndOmitsNil(t *testing.T) {
	ctx := context.Background()
	tr := &recordingTransport{reply: map[string]any{"tree": "root"}}
	client := NewCatalogClient(tr)

	res, err := client.Snapshot(ctx, SnapshotCatalogInput{
		MaxNodes:          Ptr(50),
		IncludeProvenance: Ptr(true),
		Interactive:       Ptr(false),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(res, map[string]any{"tree": "root"}) {
		t.Fatalf("unexpected res: %v", res)
	}
	wantSnap := map[string]any{"maxNodes": 50, "includeProvenance": true, "interactive": false}
	if len(tr.calls) != 1 || tr.calls[0].op != "snapshot" || tr.calls[0].clientVersion != "1.1" || !reflect.DeepEqual(tr.calls[0].args, wantSnap) {
		t.Fatalf("unexpected snapshot call: %+v", tr.calls)
	}

	tr.calls = nil
	_, err = client.Watch(ctx, WatchCatalogInput{
		After:          Ptr(3),
		WaitMs:         Ptr(1500),
		PollIntervalMs: Ptr(25),
		DebounceMs:     Ptr(0),
		Interactive:    Ptr(true),
	})
	if err != nil {
		t.Fatal(err)
	}
	wantWatch := map[string]any{"after": 3, "waitMs": 1500, "pollIntervalMs": 25, "debounceMs": 0, "interactive": true}
	if len(tr.calls) != 1 || tr.calls[0].op != "watch" || tr.calls[0].clientVersion != "1.1" || !reflect.DeepEqual(tr.calls[0].args, wantWatch) {
		t.Fatalf("unexpected watch call: %+v", tr.calls)
	}
}

func TestV10ClientExcludesV11Fields(t *testing.T) {
	snapType := reflect.TypeOf(v1_0.SnapshotCatalogInput{})
	if _, found := snapType.FieldByName("IncludeProvenance"); found {
		t.Fatal("v1_0.SnapshotCatalogInput must not contain IncludeProvenance")
	}
	watchType := reflect.TypeOf(v1_0.WatchCatalogInput{})
	if _, found := watchType.FieldByName("Interactive"); found {
		t.Fatal("v1_0.WatchCatalogInput must not contain Interactive")
	}

	tr := &recordingTransport{}
	clientV10 := v1_0.NewCatalogClient(tr)
	if _, err := clientV10.Snapshot(context.Background(), v1_0.SnapshotCatalogInput{Interactive: Ptr(true)}); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"interactive": true}
	if len(tr.calls) != 1 || tr.calls[0].op != "snapshot" || tr.calls[0].clientVersion != "1.0" || !reflect.DeepEqual(tr.calls[0].args, want) {
		t.Fatalf("unexpected v1.0 call: %+v", tr.calls)
	}
}

func TestOpFieldsMatchStructFields(t *testing.T) {
	structTypes := map[string]reflect.Type{
		"snapshot": reflect.TypeOf(SnapshotCatalogInput{}),
		"watch":    reflect.TypeOf(WatchCatalogInput{}),
	}
	for opName, mapping := range CatalogOpFields {
		st := structTypes[opName]
		if st == nil {
			t.Fatalf("missing struct type for op %q", opName)
		}
		if st.NumField() != len(mapping) {
			t.Fatalf("op %q field count mismatch: struct=%d map=%d", opName, st.NumField(), len(mapping))
		}
		for goName := range mapping {
			if _, ok := st.FieldByName(goName); !ok {
				t.Fatalf("op %q missing struct field %q", opName, goName)
			}
		}
	}
}

func TestErrorMappingAndNonJSONErrors(t *testing.T) {
	body, _ := json.Marshal(map[string]any{
		"error": map[string]any{"code": "version_unsupported", "reason": "bad_ver", "retryable": false},
	})
	err := decodeHTTPError(426, body, "")
	var catErr *CatalogOpError
	if !errors.As(err, &catErr) {
		t.Fatalf("expected *CatalogOpError, got %T", err)
	}
	if catErr.Status != 426 || catErr.Code != "version_unsupported" || catErr.Retryable || catErr.Reason != "bad_ver" {
		t.Fatalf("unexpected CatalogOpError: %+v", catErr)
	}
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 426 {
		t.Fatalf("expected CatalogOpError to unwrap to HTTPError")
	}

	body2, _ := json.Marshal(map[string]any{
		"error": map[string]any{"code": "capacity_refused", "retryable": true},
	})
	err2 := decodeHTTPError(503, body2, "2")
	var catErr2 *CatalogOpError
	if errors.As(err2, &catErr2) {
		t.Fatalf("did not expect *CatalogOpError for capacity_refused")
	}
	var httpErr2 *HTTPError
	if !errors.As(err2, &httpErr2) {
		t.Fatalf("expected *HTTPError, got %T", err2)
	}
	if httpErr2.Status != 503 || !httpErr2.Retryable || httpErr2.RetryAfterMs == nil || *httpErr2.RetryAfterMs != 2000 {
		t.Fatalf("unexpected HTTPError: %+v", httpErr2)
	}

	// S3: non-JSON HTML 401 from a proxy must not become retryable internal_error
	err3 := decodeHTTPError(401, []byte("<html><body>Unauthorized</body></html>"), "")
	var catErr3 *CatalogOpError
	if errors.As(err3, &catErr3) {
		t.Fatalf("did not expect *CatalogOpError for HTML 401")
	}
	var httpErr3 *HTTPError
	if !errors.As(err3, &httpErr3) {
		t.Fatalf("expected *HTTPError, got %T", err3)
	}
	if httpErr3.Status != 401 || httpErr3.Code != "http_401" || httpErr3.Retryable {
		t.Fatalf("unexpected HTML 401 error: %+v", httpErr3)
	}
}

func TestResponseBoundAndRedactedEndpointFormat(t *testing.T) {
	raw, err := readBoundedBody(bytes.NewReader([]byte("abcd")), 4)
	if err != nil || string(raw) != "abcd" {
		t.Fatalf("readBoundedBody exact failed: raw=%q err=%v", raw, err)
	}
	_, err = readBoundedBody(bytes.NewReader([]byte("abcde")), 4)
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 413 || httpErr.Code != "payload_too_large" || httpErr.Retryable {
		t.Fatalf("expected 413 payload_too_large, got %v", err)
	}

	ep := ResolvedEndpoint{Endpoint: "http://127.0.0.1:9999", APIKey: "secret_token_xyz", IsLocal: true}
	for _, formatted := range []string{fmt.Sprintf("%v", ep), fmt.Sprintf("%+v", ep), fmt.Sprintf("%#v", ep)} {
		if strings.Contains(formatted, "secret_token_xyz") {
			t.Fatalf("ResolvedEndpoint leaked APIKey in %q", formatted)
		}
		if !strings.Contains(formatted, "[REDACTED]") {
			t.Fatalf("ResolvedEndpoint missing [REDACTED] in %q", formatted)
		}
	}
}

func TestCallOpSendsStateNoneHeader(t *testing.T) {
	var mu sync.Mutex
	var stateHeaders []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		stateHeaders = append(stateHeaders, r.Header.Get(StateHeader))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":{"ok":true}}`))
	}))
	defer srv.Close()

	hc, err := NewHTTPClient(srv.URL, true)
	if err != nil {
		t.Fatal(err)
	}
	tr := NewHTTPSessionTransport(hc, "h1", 1, "grant", "local")
	if _, err := tr.CallOp(context.Background(), "goto", map[string]any{"url": "http://127.0.0.1/"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := tr.CallOp(context.Background(), "act", map[string]any{"step": map[string]any{"op": "click"}}, nil); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(stateHeaders, []string{"none", "none"}) {
		t.Fatalf("state headers = %v, want [none none]", stateHeaders)
	}
}

func TestDaemonLockSerializesAndRecoversStalePID(t *testing.T) {
	rt := t.TempDir()
	lockPath := filepath.Join(rt, daemonLockFile)
	if err := os.WriteFile(lockPath, []byte("99999999\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := withDaemonLock(context.Background(), rt, 2*time.Second, func() error {
		if _, err := os.Stat(lockPath); err != nil {
			t.Fatalf("lock file missing while held: %v", err)
		}
		return nil
	}); err != nil {
		t.Fatalf("withDaemonLock failed to recover stale PID: %v", err)
	}
	if _, err := os.Stat(lockPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lock file still exists after release: %v", err)
	}

	var active, maxActive atomic.Int32
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := withDaemonLock(context.Background(), rt, 5*time.Second, func() error {
				cur := active.Add(1)
				for {
					prev := maxActive.Load()
					if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(40 * time.Millisecond)
				active.Add(-1)
				return nil
			}); err != nil {
				t.Errorf("concurrent withDaemonLock failed: %v", err)
			}
		}()
	}
	wg.Wait()
	if maxActive.Load() != 1 {
		t.Fatalf("max concurrent lock holders = %d, want 1", maxActive.Load())
	}
}

func TestStopLocalDaemonDelegatesToCLIAndDefaultCloseDoesNotStop(t *testing.T) {
	dir := t.TempDir()
	rt := filepath.Join(dir, "rt")
	if err := os.MkdirAll(rt, 0o700); err != nil {
		t.Fatal(err)
	}
	record := filepath.Join(dir, "invoked.txt")
	stub := filepath.Join(dir, "belljar")
	script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n%%s\\n' \"$*\" \"$BELLJAR_RUNTIME_DIR\" > %q\nprintf '{\"ok\":true,\"stopped\":true,\"pid\":12345,\"stale\":false}\\n'\n", record)
	if err := os.WriteFile(stub, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	// Default Belljar.Close() leaves shared daemon running
	b := CreateBrowser(Options{RuntimeDir: rt, BinaryPath: stub})
	b.resolved = &ResolvedEndpoint{
		Endpoint:    "http://127.0.0.1:9999",
		APIKey:      "k",
		IsLocal:     true,
		DaemonPID:   12345,
		RuntimeDir:  rt,
		BinaryPath:  stub,
		StartedByUs: true,
	}
	b.Close()
	if _, err := os.Stat(record); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("default Close() unexpectedly invoked daemon stop")
	}

	res, err := StopLocalDaemon(context.Background(), LocalDaemonOptions{RuntimeDir: rt, BinaryPath: stub})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Stopped || res.PID != 12345 {
		t.Fatalf("unexpected stop result: %+v", res)
	}
	got, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(got)), "\n")
	if len(lines) != 2 || lines[0] != "daemon stop --json" || lines[1] != rt {
		t.Fatalf("unexpected CLI invocation: %q", string(got))
	}
}

func TestWatchCloseConcurrentRace(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":{"cursor":1,"events":[]}}`))
	}))
	defer srv.Close()

	hc, err := NewHTTPClient(srv.URL, true)
	if err != nil {
		t.Fatal(err)
	}
	tr := NewHTTPSessionTransport(hc, "h1", 1, "grant", "local")
	sess := &BrowserSession{
		http:       hc,
		apiKey:     "k",
		LeaseID:    "l",
		Handle:     "h1",
		Generation: 1,
		Transport:  tr,
		Catalog:    NewCatalogClient(tr),
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = sess.Watch(ctx, WatchCatalogInput{After: Ptr(0), WaitMs: Ptr(0)}, func(_ map[string]any) error {
			return nil
		})
	}()
	time.Sleep(10 * time.Millisecond)
	_ = sess.Close(context.Background(), "client_ended")
	<-done
}

func TestEndpointValidationAndEgressSplit(t *testing.T) {
	origin, loopback, err := ValidateEndpointURL("http://127.0.0.1:8787/", true)
	if err != nil || origin != "http://127.0.0.1:8787" || !loopback {
		t.Fatalf("unexpected result: origin=%q loopback=%v err=%v", origin, loopback, err)
	}
	origin, loopback, err = ValidateEndpointURL("https://api.example.com", true)
	if err != nil || origin != "https://api.example.com" || loopback {
		t.Fatalf("unexpected result: origin=%q loopback=%v err=%v", origin, loopback, err)
	}
	if _, _, err := ValidateEndpointURL("http://api.example.com", true); err == nil {
		t.Fatal("expected error for non-loopback http URL")
	}

	egress := splitEgress([]string{"http://127.0.0.1:9000", "https://docs.example.com"}, nil)
	want := map[string]any{
		"allowedOrigins":       []string{"https://docs.example.com"},
		"allowLoopbackOrigins": []string{"http://127.0.0.1:9000"},
	}
	if !reflect.DeepEqual(egress, want) {
		t.Fatalf("splitEgress = %#v, want %#v", egress, want)
	}

	// "*" means the public web, as in the TypeScript SDK; the daemon rejects it as an origin.
	egress = splitEgress([]string{"*", " https://docs.example.com ", ""}, nil)
	want = map[string]any{
		"allowPublicInternet": true,
		"allowedOrigins":      []string{"https://docs.example.com"},
	}
	if !reflect.DeepEqual(egress, want) {
		t.Fatalf("splitEgress(*) = %#v, want %#v", egress, want)
	}
	if got := splitEgress([]string{"*"}, nil); !reflect.DeepEqual(got, map[string]any{"allowPublicInternet": true}) {
		t.Fatalf("splitEgress([*]) = %#v", got)
	}
}

func TestDaemonLaunchSpecOwnersAndProxyStrip(t *testing.T) {
	rt := "/tmp/belljar-rt"
	locator := filepath.Join(rt, daemonLocatorFile)
	key := filepath.Join(rt, daemonKeyFile)
	journal := filepath.Join(rt, daemonJournalFile)

	t.Setenv(envSessionOwners, "")
	argsOff := buildDaemonStartArgs(60000, key, locator, journal, true)
	if slices.Contains(argsOff, "--owner-dir") {
		t.Fatalf("expected no --owner-dir when %s is unset: %v", envSessionOwners, argsOff)
	}
	if !slices.Contains(argsOff, "--allow-loopback-egress") {
		t.Fatalf("expected --allow-loopback-egress: %v", argsOff)
	}

	t.Setenv(envSessionOwners, "1")
	argsOn := buildDaemonStartArgs(60000, key, locator, journal, false)
	idx := slices.Index(argsOn, "--owner-dir")
	if idx < 0 || idx+1 >= len(argsOn) || argsOn[idx+1] != filepath.Join(rt, daemonOwnerDir) {
		t.Fatalf("expected --owner-dir %q in %v", filepath.Join(rt, daemonOwnerDir), argsOn)
	}
	if slices.Contains(argsOn, "--allow-loopback-egress") {
		t.Fatalf("unexpected --allow-loopback-egress: %v", argsOn)
	}

	cleaned := cleanLocalDaemonEnv([]string{
		"PATH=/usr/bin",
		"HTTP_PROXY=http://u:p@proxy:8080",
		"HTTPS_PROXY=http://u:p@proxy:8080",
		"ALL_PROXY=socks5://proxy:1080",
		"http_proxy=http://proxy:8080",
		"https_proxy=http://proxy:8080",
		"all_proxy=socks5://proxy:1080",
		"NO_PROXY=example.com",
	})
	envMap := make(map[string]string, len(cleaned))
	for _, entry := range cleaned {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			envMap[k] = v
		}
	}
	if envMap["PATH"] != "/usr/bin" {
		t.Fatalf("PATH missing from cleaned env: %v", envMap)
	}
	for _, forbidden := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"} {
		if _, exists := envMap[forbidden]; exists {
			t.Fatalf("proxy var %s leaked into cleaned env: %v", forbidden, envMap)
		}
	}
	if envMap["NO_PROXY"] != daemonNoProxyValue || envMap["no_proxy"] != daemonNoProxyValue {
		t.Fatalf("unexpected NO_PROXY/no_proxy in cleaned env: %v", envMap)
	}
}

func TestZeroRuntimeDependenciesInGoMod(t *testing.T) {
	data, err := os.ReadFile("go.mod")
	if err != nil {
		t.Fatal(err)
	}
	if regexp.MustCompile(`(?m)^\s*require\b`).Match(data) {
		t.Fatalf("go.mod must declare zero runtime dependencies:\n%s", string(data))
	}
}
