// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"regexp"
	"slices"
	"testing"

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

func TestErrorMapping(t *testing.T) {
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
