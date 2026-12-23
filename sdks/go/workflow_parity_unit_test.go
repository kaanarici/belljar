// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

var (
	testPNGBytes  = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0x0d, 'I', 'H', 'D', 'R'}
	testJPEGBytes = []byte{0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 'J', 'F', 'I', 'F', 0, 1}
)

type capturedHTTPRequest struct {
	method  string
	rawPath string
	headers http.Header
	body    map[string]any
}

func makeTestSession(t *testing.T, origin, handle string, gen int, token string) *BrowserSession {
	t.Helper()
	hc, err := NewHTTPClient(origin, true)
	if err != nil {
		t.Fatal(err)
	}
	tr := NewHTTPSessionTransport(hc, handle, gen, token, "remote")
	return &BrowserSession{
		http:       hc,
		held:       (&holder{}).hold(hc, "api_key_1", nil),
		ID:         handle,
		Handle:     handle,
		Generation: gen,
		Transport:  tr,
		Catalog:    NewCatalogClient(tr),
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func TestTabsLifecycleAndErrors(t *testing.T) {
	var mu sync.Mutex
	var reqs []capturedHTTPRequest

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		reqs = append(reqs, capturedHTTPRequest{
			method:  r.Method,
			rawPath: r.URL.RequestURI(),
			headers: r.Header.Clone(),
			body:    body,
		})
		mu.Unlock()

		op, _ := body["op"].(string)
		args, _ := body["args"].(map[string]any)
		switch op {
		case "tabList":
			if len(args) != 0 {
				t.Errorf("tabList args = %v, want empty", args)
			}
			writeJSON(w, 200, map[string]any{
				"value": []map[string]any{
					{"targetId": "t1", "url": "http://127.0.0.1/a", "title": "A", "active": true},
					{"targetId": "t2", "url": "http://127.0.0.1/b", "title": "B", "active": false, "openerId": "t1"},
				},
				"meta": map[string]any{"seq": 1},
			})
		case "tabOpen":
			u, _ := args["url"].(string)
			if u == "" {
				u = "about:blank"
			}
			writeJSON(w, 200, map[string]any{
				"value": map[string]any{"targetId": "t3", "url": u, "title": "New", "active": true},
				"meta":  map[string]any{"seq": 2},
			})
		case "tabSwitch":
			if args["targetId"] == "missing" {
				writeJSON(w, 404, map[string]any{"error": map[string]any{"code": "not_found", "reason": "tab_not_found"}})
				return
			}
			writeJSON(w, 200, map[string]any{
				"value": map[string]any{"targetId": args["targetId"], "url": "http://127.0.0.1/a", "title": "A", "active": true},
				"meta":  map[string]any{"seq": 3},
			})
		case "tabClose":
			if args["targetId"] == "t1" {
				writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "last_tab"}})
				return
			}
			writeJSON(w, 200, map[string]any{"value": nil, "meta": map[string]any{"seq": 4}})
		default:
			writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "unknown_op"}})
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	sess := makeTestSession(t, srv.URL, "lease-1", 3, "sess_tok")

	tabs, err := sess.ListTabs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	wantTabs := []TabInfo{
		{TargetID: "t1", URL: "http://127.0.0.1/a", Title: "A", Active: true},
		{TargetID: "t2", URL: "http://127.0.0.1/b", Title: "B", Active: false, OpenerID: "t1"},
	}
	if !reflect.DeepEqual(tabs, wantTabs) {
		t.Fatalf("ListTabs = %+v, want %+v", tabs, wantTabs)
	}
	aliasTabs, err := sess.Tabs(ctx)
	if err != nil || !reflect.DeepEqual(aliasTabs, wantTabs) {
		t.Fatalf("Tabs = %+v err=%v", aliasTabs, err)
	}

	opened, err := sess.OpenTab(ctx, "http://127.0.0.1/c")
	if err != nil || opened.TargetID != "t3" || opened.URL != "http://127.0.0.1/c" {
		t.Fatalf("OpenTab = %+v err=%v", opened, err)
	}
	openedBlank, err := sess.OpenTab(ctx, "")
	if err != nil || openedBlank.URL != "about:blank" {
		t.Fatalf("OpenTab blank = %+v err=%v", openedBlank, err)
	}

	switched, err := sess.SwitchTab(ctx, "t1")
	if err != nil || switched.TargetID != "t1" {
		t.Fatalf("SwitchTab = %+v err=%v", switched, err)
	}
	if err := sess.CloseTab(ctx, "t3"); err != nil {
		t.Fatalf("CloseTab failed: %v", err)
	}

	_, err = sess.SwitchTab(ctx, "missing")
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 404 || httpErr.Reason != "tab_not_found" {
		t.Fatalf("expected 404 tab_not_found, got %v", err)
	}
	err = sess.CloseTab(ctx, "t1")
	if !errors.As(err, &httpErr) || httpErr.Status != 409 || httpErr.Reason != "last_tab" {
		t.Fatalf("expected 409 last_tab, got %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	for _, r := range reqs {
		if r.rawPath != "/v1/leases/lease-1/ops" {
			t.Fatalf("unexpected path %q", r.rawPath)
		}
		if r.headers.Get("Authorization") != "Bearer sess_tok" {
			t.Fatalf("missing bearer header: %v", r.headers)
		}
		if r.headers.Get("If-Match") != `"g3"` {
			t.Fatalf("If-Match = %q, want \"g3\"", r.headers.Get("If-Match"))
		}
		if r.headers.Get(StateHeader) != StateHeaderNone {
			t.Fatalf("state header = %q", r.headers.Get(StateHeader))
		}
		op, _ := r.body["op"].(string)
		if (op == "tabOpen" || op == "tabSwitch" || op == "tabClose") && r.headers.Get("Idempotency-Key") == "" {
			t.Fatalf("missing Idempotency-Key for %s", op)
		}
	}
}

func TestScreenshotDecodesPNGJPEGAndRejectsCorruptBase64(t *testing.T) {
	replies := []map[string]any{
		{"value": map[string]any{"base64": base64.StdEncoding.EncodeToString(testPNGBytes)}, "meta": map[string]any{"seq": 5}},
		{"value": map[string]any{"base64": base64.StdEncoding.EncodeToString(testJPEGBytes)}, "meta": map[string]any{"seq": 6}},
		{"value": map[string]any{"base64": "!!!not-base64!!!"}, "meta": map[string]any{"seq": 7}},
	}
	idx := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		if body["op"] != "controlScreenshot" {
			t.Errorf("op = %v", body["op"])
		}
		writeJSON(w, 200, replies[idx])
		idx++
	}))
	defer srv.Close()

	ctx := context.Background()
	sess := makeTestSession(t, srv.URL, "lease-1", 1, "sess_tok")

	png, err := sess.Screenshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(testPNGBytes)
	if !bytes.Equal(png.Data, testPNGBytes) || png.Format != "png" || png.MimeType != "image/png" ||
		png.Bytes != len(testPNGBytes) || png.SHA256 != hex.EncodeToString(sum[:]) {
		t.Fatalf("unexpected PNG ScreenshotResult: %+v", png)
	}
	if png.Meta["seq"] != float64(5) {
		t.Fatalf("unexpected meta: %+v", png.Meta)
	}

	jpg, err := sess.Screenshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if jpg.Format != "jpeg" || jpg.MimeType != "image/jpeg" || !bytes.Equal(jpg.Data, testJPEGBytes) {
		t.Fatalf("unexpected JPEG ScreenshotResult: %+v", jpg)
	}

	if _, err := sess.Screenshot(ctx); err == nil {
		t.Fatal("expected error for corrupt base64 screenshot")
	}
}

func TestHandoffDetectPauseResumeCancel(t *testing.T) {
	var mu sync.Mutex
	var lastArgs map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		op, _ := body["op"].(string)
		args, _ := body["args"].(map[string]any)
		mu.Lock()
		lastArgs = args
		mu.Unlock()

		switch op {
		case "handoffDetect":
			writeJSON(w, 200, map[string]any{
				"value": map[string]any{
					"needed": true,
					"kind":   "auth_required",
					"reason": "auth_required",
					"url":    "http://127.0.0.1/login",
				},
				"meta": map[string]any{"seq": 1},
			})
		case "goto":
			writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "action_refused:controller_busy", "message": unreviewed}})
		case "handoffPause":
			writeJSON(w, 200, map[string]any{"value": map[string]any{"state": "paused_for_human"}, "meta": map[string]any{"seq": 2}})
		case "handoffResume":
			if reviewed, _ := args["reviewed"].(bool); !reviewed {
				writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "action_refused:review_required"}})
				return
			}
			writeJSON(w, 200, map[string]any{
				"value": map[string]any{
					"state":    "resumed",
					"turn":     4,
					"interval": map[string]any{"writer": "human", "writes": 1, "outcome": "held"},
					"snapshot": map[string]any{"snapshotId": 9, "tree": "root"},
				},
				"meta": map[string]any{"seq": 3},
			})
		case "handoffCancel":
			writeJSON(w, 200, map[string]any{"value": map[string]any{"state": "active"}, "meta": map[string]any{"seq": 4}})
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	sess := makeTestSession(t, srv.URL, "lease-1", 1, "sess_tok")

	if _, err := sess.Goto(ctx, "http://127.0.0.1/", nil); err == nil || !strings.Contains(err.Error(), "ResumeHandoff and Reviewed: true") {
		t.Fatalf("Goto after a driver = %v", err)
	}
	det, err := sess.DetectHandoff(ctx)
	if err != nil || !det.Needed || det.Reason != "auth_required" || det.URL != "http://127.0.0.1/login" {
		t.Fatalf("DetectHandoff = %+v err=%v", det, err)
	}

	paused, err := sess.PauseHandoff(ctx, "")
	if err != nil || paused.State != "paused_for_human" {
		t.Fatalf("PauseHandoff = %+v err=%v", paused, err)
	}
	mu.Lock()
	if lastArgs["reason"] != "manual" {
		t.Fatalf("default pause reason = %v, want manual", lastArgs["reason"])
	}
	mu.Unlock()

	_, err = sess.ResumeHandoff(ctx, HandoffResumeOptions{})
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 409 {
		t.Fatalf("expected 409 on unreviewed resume, got %v", err)
	}

	resumed, err := sess.ResumeHandoff(ctx, HandoffResumeOptions{Reviewed: true})
	if err != nil || resumed.State != "resumed" || resumed.Turn == nil || *resumed.Turn != 4 ||
		resumed.Interval == nil || resumed.Interval.Writer != "human" || resumed.Interval.Writes != 1 ||
		resumed.Snapshot["tree"] != "root" {
		t.Fatalf("ResumeHandoff = %+v err=%v", resumed, err)
	}

	cancelled, err := sess.CancelHandoff(ctx)
	if err != nil || cancelled.State != "active" {
		t.Fatalf("CancelHandoff = %+v err=%v", cancelled, err)
	}
}

func TestFilesUploadListDownloadBinaryAndErrors(t *testing.T) {
	rawBlob := make([]byte, 256*8)
	for i := range rawBlob {
		rawBlob[i] = byte(i % 256)
	}
	sum := sha256.Sum256(rawBlob)
	blobSHA := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sess_tok" {
			writeJSON(w, 401, map[string]any{"error": map[string]any{"code": "unauthorized"}})
			return
		}
		uri := r.URL.RequestURI()
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/leases/lease-1/uploads":
			filename := r.URL.Query().Get("filename")
			if filename == "../bad" {
				writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "invalid_filename"}})
				return
			}
			decoded, err := io.ReadAll(r.Body)
			if err != nil || r.Header.Get("Content-Type") != "application/octet-stream" {
				writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "invalid_body"}})
				return
			}
			dSum := sha256.Sum256(decoded)
			writeJSON(w, 201, map[string]any{
				"uploadId": "up-1",
				"filename": filename,
				"path":     "/tmp/lease/uploads/" + filename,
				"bytes":    len(decoded),
				"sha256":   hex.EncodeToString(dSum[:]),
			})
		case r.Method == http.MethodGet && uri == "/v1/leases/lease-1/downloads":
			writeJSON(w, 200, map[string]any{
				"downloads": []map[string]any{
					{
						"filename":          "report final.bin",
						"bytes":             len(rawBlob),
						"suggestedFilename": "report final.bin",
						"sha256":            blobSHA,
					},
				},
			})
		case r.Method == http.MethodGet && uri == "/v1/leases/lease-1/downloads/report%20final.bin":
			w.Header().Set("Content-Type", "application/octet-stream")
			w.WriteHeader(200)
			_, _ = w.Write(rawBlob)
		case r.Method == http.MethodGet && uri == "/v1/leases/lease-1/downloads/a%2Fb":
			writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "invalid_filename"}})
		default:
			writeJSON(w, 404, map[string]any{"error": map[string]any{"code": "not_found", "reason": "download_not_found"}})
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	sess := makeTestSession(t, srv.URL, "lease-1", 1, "sess_tok")

	receipt, err := sess.Upload(ctx, "payload.bin", bytes.NewReader(rawBlob))
	if err != nil {
		t.Fatal(err)
	}
	wantReceipt := UploadReceipt{
		UploadID: "up-1",
		Filename: "payload.bin",
		Path:     "/tmp/lease/uploads/payload.bin",
		Bytes:    int64(len(rawBlob)),
		SHA256:   blobSHA,
	}
	if receipt != wantReceipt {
		t.Fatalf("UploadBytes = %+v, want %+v", receipt, wantReceipt)
	}
	dir := t.TempDir()
	mine, out := filepath.Join(dir, "payload.bin"), filepath.Join(dir, "out.bin")
	if err := os.WriteFile(mine, rawBlob, 0o600); err != nil {
		t.Fatal(err)
	}
	if again, err := sess.UploadFile(ctx, mine); err != nil || again != wantReceipt {
		t.Fatalf("UploadFile = %+v err=%v", again, err)
	}
	if _, err := sess.UploadFile(ctx, filepath.Join(dir, "missing.bin")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected a missing file, got %v", err)
	}
	saved, err := sess.DownloadFile(ctx, "report final.bin", out)
	onDisk, _ := os.ReadFile(out)
	if err != nil || saved.SHA256 != blobSHA || saved.Bytes != int64(len(rawBlob)) || !bytes.Equal(onDisk, rawBlob) {
		t.Fatalf("DownloadFile = %+v err=%v", saved, err)
	}

	_, err = sess.Upload(ctx, "../bad", strings.NewReader("x"))
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 400 || httpErr.Reason != "invalid_filename" {
		t.Fatalf("expected 400 invalid_filename, got %v", err)
	}

	entries, err := sess.ListDownloads(ctx)
	if err != nil || len(entries) != 1 || entries[0].Filename != "report final.bin" || entries[0].SHA256 != blobSHA {
		t.Fatalf("ListDownloads = %+v err=%v", entries, err)
	}

	got, err := sess.DownloadFile(ctx, "report final.bin", "")
	if err != nil || !bytes.Equal(got.Data, rawBlob) || got.SHA256 != blobSHA {
		t.Fatalf("DownloadFile mismatch len=%d err=%v", len(got.Data), err)
	}

	// A source of unknown length is counted as it is sent.
	_, err = sess.Upload(ctx, "big.bin", io.MultiReader(bytes.NewReader(make([]byte, MaxUploadBytes+1))))
	if !errors.As(err, &httpErr) || httpErr.Code != "payload_too_large" {
		t.Fatalf("expected payload_too_large, got %v", err)
	}

	_, err = sess.DownloadFile(ctx, "a/b", "")
	if !errors.As(err, &httpErr) || httpErr.Status != 400 || httpErr.Reason != "invalid_filename" {
		t.Fatalf("expected 400 invalid_filename for a/b, got %v", err)
	}

	_, err = sess.DownloadFile(ctx, "missing.bin", "")
	if !errors.As(err, &httpErr) || httpErr.Status != 404 {
		t.Fatalf("expected 404 for missing.bin, got %v", err)
	}
}

func TestProfilesOpenOptionAndSaveProfile(t *testing.T) {
	var mu sync.Mutex
	var createBody map[string]any
	var saveBodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)

		switch {
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.RequestURI(), "/v1/leases?"):
			mu.Lock()
			createBody = body
			mu.Unlock()
			writeJSON(w, 201, map[string]any{
				"handle":   "lease-p",
				"acquired": map[string]any{"leaseId": "lease-p"},
				"status": map[string]any{
					"ready":      true,
					"generation": 1,
					"owner":      map[string]any{"token": "owner_tok"},
					"profile":    map[string]any{"name": "acct-1", "version": 0},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/leases/lease-p/control":
			writeJSON(w, 200, map[string]any{
				"grant": map[string]any{"generation": 1, "token": "sess_tok"},
				"meta":  map[string]any{"seq": 1},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/leases/lease-p/profile/save":
			mu.Lock()
			saveBodies = append(saveBodies, body)
			mu.Unlock()
			if ev, ok := body["expectedVersion"].(float64); ok && int(ev) == 0 {
				writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "bad_request", "reason": "profile_version_conflict"}})
				return
			}
			writeJSON(w, 200, map[string]any{
				"principalId":    "tenant-1",
				"profileId":      body["profileId"],
				"version":        2,
				"keyId":          "k1",
				"algorithm":      "aes-256-gcm",
				"allowedOrigins": body["allowedOrigins"],
				"createdAtMs":    100,
				"updatedAtMs":    200,
			})
		case r.Method == http.MethodDelete:
			w.WriteHeader(204)
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	browser := CreateBrowser(Options{Endpoint: srv.URL, APIKey: "api-key"})
	defer browser.Close()

	sess, err := browser.Open(ctx, OpenOptions{
		Allow:   []string{"http://127.0.0.1:9000"},
		Profile: "acct-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sess.Close(ctx, "client_ended") }()

	mu.Lock()
	if createBody["profileId"] != "acct-1" {
		t.Fatalf("create profileId = %v", createBody["profileId"])
	}
	mu.Unlock()
	if sess.Profile == nil || sess.Profile.Name != "acct-1" || !sess.Profile.IsNew() {
		t.Fatalf("Profile = %+v", sess.Profile)
	}

	meta, err := sess.SaveProfile(ctx, SaveProfileOptions{
		AllowedOrigins:  []string{"http://127.0.0.1:9000"},
		ExpectedVersion: Ptr(1),
	})
	if err != nil {
		t.Fatal(err)
	}
	if meta.PrincipalID != "tenant-1" || meta.ProfileID != "acct-1" || meta.Version != 2 || meta.Algorithm != "aes-256-gcm" {
		t.Fatalf("SaveProfile = %+v", meta)
	}
	if sess.Profile.Version != 2 || sess.Profile.IsNew() {
		t.Fatalf("Profile after saving = %+v", sess.Profile)
	}

	_, err = sess.SaveProfile(ctx, SaveProfileOptions{
		ExpectedVersion: Ptr(0),
	})
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 409 || httpErr.Reason != "profile_version_conflict" {
		t.Fatalf("expected 409 profile_version_conflict, got %v", err)
	}

	sess.Profile = nil
	if _, err := sess.SaveProfile(ctx, SaveProfileOptions{}); err == nil || !strings.Contains(err.Error(), "open it with") {
		t.Fatalf("expected to be told to name a profile, got %v", err)
	}
	if _, err := sess.RegisterSecret(ctx, "pw", os.Getenv("BELLJAR_NO_SUCH_VARIABLE"), SecretOptions{}); err == nil || !strings.Contains(err.Error(), "pw is empty") {
		t.Fatalf("expected to be told that pw is empty, got %v", err)
	}
}

func TestLiveViewAndCdpGrantsFrameRevokeAndRedaction(t *testing.T) {
	frameCalls := 0
	var lastControl map[string]any
	var mu sync.Mutex

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/leases/lease-1/control" {
			if r.Header.Get("If-Match") != `"g3"` {
				t.Errorf("If-Match = %q", r.Header.Get("If-Match"))
			}
			if r.Header.Get("Authorization") != "Bearer sess_tok" {
				t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			lastControl = body
			mu.Unlock()

			if body["op"] == "revoke" {
				w.WriteHeader(204)
				return
			}
			if r.Header.Get("Idempotency-Key") == "" {
				t.Errorf("missing Idempotency-Key on issue")
			}
			scope, _ := body["scope"].(string)
			switch scope {
			case "live_view":
				mode, _ := body["mode"].(string)
				capVal := "read"
				if mode == "interactive" {
					capVal = "interact"
				}
				writeJSON(w, 201, map[string]any{
					"grant": map[string]any{
						"grantId":     "lv-1",
						"token":       "lv_secret_tok",
						"generation":  3,
						"scope":       "live_view",
						"capability":  capVal,
						"expiresAtMs": 999999,
					},
					"endpoint": map[string]any{
						"scope":      "live_view",
						"mode":       mode,
						"url":        srv.URL + "/v1/leases/lease-1/live",
						"livePath":   "/v1/leases/lease-1/live",
						"streamPath": "/v1/leases/lease-1/live/stream",
						"framePath":  "/v1/leases/lease-1/live/frame",
						"inputPath":  "/v1/leases/lease-1/live/input",
					},
				})
			case "cdp_owner", "cdp_observer":
				if _, hasExt := body["extensions"]; hasExt {
					writeJSON(w, 403, map[string]any{"error": map[string]any{"code": "forbidden", "reason": "extension_confinement_unavailable"}})
					return
				}
				capVal := "full"
				if scope == "cdp_observer" {
					capVal = "read"
				}
				reply := map[string]any{
					"grant": map[string]any{
						"grantId":     "cdp-1",
						"token":       "cdp_secret_tok",
						"generation":  3,
						"scope":       scope,
						"capability":  capVal,
						"expiresAtMs": 888888,
					},
					"endpoint": map[string]any{
						"scope":         scope,
						"cdpBasePath":   "/v1/leases/lease-1/cdp",
						"discoveryPath": "/v1/leases/lease-1/cdp/json/version",
						"wsPath":        "/v1/leases/lease-1/cdp/ws",
					},
				}
				if _, hasTicket := body["ticketTtlMs"]; hasTicket {
					reply["ticket"] = map[string]any{
						"token":        "ticket_secret_tok",
						"expiresAtMs":  777777,
						"discoveryUrl": srv.URL + "/v1/leases/lease-1/cdp?ticket=ticket_secret_tok",
						"wsUrl":        strings.Replace(srv.URL, "http://", "ws://", 1) + "/v1/leases/lease-1/cdp/ws?ticket=ticket_secret_tok",
					}
				}
				writeJSON(w, 201, reply)
			}
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/v1/leases/lease-1/live/frame" {
			if r.Header.Get("Authorization") != "Bearer lv_secret_tok" {
				writeJSON(w, 401, map[string]any{"error": map[string]any{"code": "unauthorized"}})
				return
			}
			frameCalls++
			if frameCalls == 1 {
				w.Header().Set("Content-Type", "image/jpeg")
				w.WriteHeader(200)
				_, _ = w.Write(testJPEGBytes)
				return
			}
			w.WriteHeader(204)
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	sess := makeTestSession(t, srv.URL, "lease-1", 3, "sess_tok")

	lv, err := sess.CreateLiveViewGrant(ctx, LiveViewGrantOptions{Mode: "interactive", TTLMs: 30_000, FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	if lv.GrantID != "lv-1" || lv.Scope != "live_view" || lv.Mode != "interactive" || lv.Capability != "interact" ||
		lv.ExpiresAtMs != 999999 || lv.Token != "lv_secret_tok" ||
		lv.URL != srv.URL+"/v1/leases/lease-1/live#token=lv_secret_tok" ||
		lv.FrameURL != srv.URL+"/v1/leases/lease-1/live/frame" ||
		lv.Headers["Authorization"] != "Bearer lv_secret_tok" {
		t.Fatalf("unexpected LiveViewGrant: %+v", lv)
	}
	for _, formatted := range []string{fmt.Sprintf("%v", lv), fmt.Sprintf("%+v", lv), fmt.Sprintf("%#v", lv)} {
		if strings.Contains(formatted, "lv_secret_tok") {
			t.Fatalf("LiveViewGrant leaked token in %q", formatted)
		}
	}

	frame1, err := sess.FetchLiveFrame(ctx, lv.Token)
	if err != nil || !bytes.Equal(frame1, testJPEGBytes) {
		t.Fatalf("FetchLiveFrame 1 = %v err=%v", frame1, err)
	}
	frame2, err := sess.FetchLiveFrame(ctx, lv.Token)
	if err != nil || frame2 != nil {
		t.Fatalf("FetchLiveFrame 2 = %v err=%v", frame2, err)
	}

	cdp, err := sess.CreateCdpGrant(ctx, CdpGrantOptions{
		Scope:         "cdp_owner",
		TTLMs:         25_000,
		Compatibility: "playwright",
		TicketTTLMs:   5_000,
	})
	if err != nil {
		t.Fatal(err)
	}
	wantWS := strings.Replace(srv.URL, "http://", "ws://", 1) + "/v1/leases/lease-1/cdp/ws"
	if cdp.GrantID != "cdp-1" || cdp.Scope != "cdp_owner" || cdp.DiscoveryURL != srv.URL+"/v1/leases/lease-1/cdp/json/version" ||
		cdp.WSURL != wantWS || cdp.Token != "cdp_secret_tok" || cdp.Ticket == nil || cdp.Ticket.Token != "ticket_secret_tok" {
		t.Fatalf("unexpected CdpGrant: %+v", cdp)
	}
	for _, formatted := range []string{fmt.Sprintf("%v", cdp), fmt.Sprintf("%+v", cdp), fmt.Sprintf("%#v", cdp)} {
		if strings.Contains(formatted, "cdp_secret_tok") || strings.Contains(formatted, "ticket_secret_tok") {
			t.Fatalf("CdpGrant leaked token in %q", formatted)
		}
	}

	if wsOriginFromHTTP("https://fleet.example.com:8443") != "wss://fleet.example.com:8443" {
		t.Fatalf("wsOriginFromHTTP https failed")
	}

	_, err = sess.CreateCdpGrant(ctx, CdpGrantOptions{Extensions: []string{"ext-a"}})
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 403 || httpErr.Reason != "extension_confinement_unavailable" {
		t.Fatalf("expected 403 extension_confinement_unavailable, got %v", err)
	}

	if err := sess.RevokeGrant(ctx, "lv-1"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if lastControl["op"] != "revoke" || lastControl["grantId"] != "lv-1" {
		t.Fatalf("unexpected revoke payload: %+v", lastControl)
	}
	mu.Unlock()
}

func TestClosedSessionRejectsNewMethods(t *testing.T) {
	ctx := context.Background()
	sess := makeTestSession(t, "http://127.0.0.1:1", "lease-1", 1, "sess_tok")
	sess.closed.Store(true)
	sess.Transport.MarkClosed()

	checks := []struct {
		name string
		err  error
	}{
		{"ListTabs", func() error { _, e := sess.ListTabs(ctx); return e }()},
		{"OpenTab", func() error { _, e := sess.OpenTab(ctx, ""); return e }()},
		{"SwitchTab", func() error { _, e := sess.SwitchTab(ctx, "t1"); return e }()},
		{"CloseTab", sess.CloseTab(ctx, "t1")},
		{"Screenshot", func() error { _, e := sess.Screenshot(ctx); return e }()},
		{"DetectHandoff", func() error { _, e := sess.DetectHandoff(ctx); return e }()},
		{"PauseHandoff", func() error { _, e := sess.PauseHandoff(ctx, "manual"); return e }()},
		{"ResumeHandoff", func() error { _, e := sess.ResumeHandoff(ctx, HandoffResumeOptions{}); return e }()},
		{"CancelHandoff", func() error { _, e := sess.CancelHandoff(ctx); return e }()},
		{"ListDownloads", func() error { _, e := sess.ListDownloads(ctx); return e }()},
		{"WaitForDownload", func() error { _, e := sess.WaitForDownload(ctx, 0); return e }()},
		{"DownloadFile", func() error { _, e := sess.DownloadFile(ctx, "a.bin", ""); return e }()},
		{"Upload", func() error { _, e := sess.Upload(ctx, "a.bin", strings.NewReader("hi")); return e }()},
		{"RegisterSecret", func() error { _, e := sess.RegisterSecret(ctx, "pw", "longer", SecretOptions{}); return e }()},
		{"CreateLiveViewGrant", func() error { _, e := sess.CreateLiveViewGrant(ctx, LiveViewGrantOptions{}); return e }()},
		{"FetchLiveFrame", func() error { _, e := sess.FetchLiveFrame(ctx, "tok"); return e }()},
		{"CreateCdpGrant", func() error { _, e := sess.CreateCdpGrant(ctx, CdpGrantOptions{}); return e }()},
		{"RevokeGrant", sess.RevokeGrant(ctx, "g1")},
	}
	for _, tc := range checks {
		if tc.err == nil {
			t.Errorf("%s succeeded on closed session", tc.name)
		}
	}
}
