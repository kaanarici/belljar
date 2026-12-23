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
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

func decodeWireValue(raw any, dst any) error {
	encoded, err := json.Marshal(raw)
	if err != nil {
		return err
	}
	return json.Unmarshal(encoded, dst)
}

func originFromURL(rawURL, fallback string) string {
	parsed, err := url.Parse(rawURL)
	if err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != "" {
		return parsed.Scheme + "://" + parsed.Host
	}
	return fallback
}

func wsOriginFromHTTP(httpOrigin string) string {
	parsed, err := url.Parse(httpOrigin)
	if err != nil || parsed.Host == "" {
		return httpOrigin
	}
	scheme := "ws"
	if parsed.Scheme == "https" {
		scheme = "wss"
	}
	return scheme + "://" + parsed.Host
}

func (s *BrowserSession) ListTabs(ctx context.Context) ([]TabInfo, error) {
	raw, err := s.Transport.CallOpRaw(ctx, "tabList", map[string]any{}, nil)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return []TabInfo{}, nil
	}
	var tabs []TabInfo
	if err := decodeWireValue(raw, &tabs); err != nil {
		return nil, fmt.Errorf("decode tabList reply: %w", err)
	}
	return tabs, nil
}

func (s *BrowserSession) Tabs(ctx context.Context) ([]TabInfo, error) {
	return s.ListTabs(ctx)
}

func (s *BrowserSession) OpenTab(ctx context.Context, rawURL string) (TabInfo, error) {
	args := map[string]any{}
	if rawURL != "" {
		args["url"] = rawURL
	}
	raw, err := s.Transport.CallOpRaw(ctx, "tabOpen", args, &CallOpOptions{IdempotencyKey: newUUID()})
	if err != nil {
		return TabInfo{}, err
	}
	var tab TabInfo
	if err := decodeWireValue(raw, &tab); err != nil {
		return TabInfo{}, fmt.Errorf("decode tabOpen reply: %w", err)
	}
	return tab, nil
}

func (s *BrowserSession) SwitchTab(ctx context.Context, targetID string) (TabInfo, error) {
	raw, err := s.Transport.CallOpRaw(ctx, "tabSwitch", map[string]any{"targetId": targetID}, &CallOpOptions{IdempotencyKey: newUUID()})
	if err != nil {
		return TabInfo{}, err
	}
	var tab TabInfo
	if err := decodeWireValue(raw, &tab); err != nil {
		return TabInfo{}, fmt.Errorf("decode tabSwitch reply: %w", err)
	}
	return tab, nil
}

func (s *BrowserSession) CloseTab(ctx context.Context, targetID string) error {
	_, err := s.Transport.CallOpRaw(ctx, "tabClose", map[string]any{"targetId": targetID}, &CallOpOptions{IdempotencyKey: newUUID()})
	return err
}

func (s *BrowserSession) Screenshot(ctx context.Context) (ScreenshotResult, error) {
	raw, meta, err := s.Transport.CallOpEnvelope(ctx, "controlScreenshot", map[string]any{}, nil)
	if err != nil {
		return ScreenshotResult{}, err
	}
	obj, _ := raw.(map[string]any)
	b64, _ := obj["base64"].(string)
	if b64 == "" {
		return ScreenshotResult{}, errors.New("missing base64 image payload in controlScreenshot reply")
	}
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return ScreenshotResult{}, fmt.Errorf("invalid base64 image payload in controlScreenshot reply: %w", err)
	}
	return newScreenshotResult(data, meta), nil
}

func (s *BrowserSession) DetectHandoff(ctx context.Context) (HandoffDetection, error) {
	raw, err := s.Transport.CallOpRaw(ctx, "handoffDetect", map[string]any{}, nil)
	if err != nil {
		return HandoffDetection{}, err
	}
	var out HandoffDetection
	if err := decodeWireValue(raw, &out); err != nil {
		return HandoffDetection{}, fmt.Errorf("decode handoffDetect reply: %w", err)
	}
	return out, nil
}

func (s *BrowserSession) PauseHandoff(ctx context.Context, reason string) (HandoffPauseResult, error) {
	if reason == "" {
		reason = "manual"
	}
	raw, err := s.Transport.CallOpRaw(ctx, "handoffPause", map[string]any{"reason": reason}, &CallOpOptions{IdempotencyKey: newUUID()})
	if err != nil {
		return HandoffPauseResult{}, err
	}
	var out HandoffPauseResult
	if err := decodeWireValue(raw, &out); err != nil {
		return HandoffPauseResult{}, fmt.Errorf("decode handoffPause reply: %w", err)
	}
	return out, nil
}

func (s *BrowserSession) ResumeHandoff(ctx context.Context, opts HandoffResumeOptions) (HandoffResumeResult, error) {
	args := map[string]any{}
	if opts.Reviewed {
		args["reviewed"] = true
	}
	if opts.UpdatedState != nil {
		args["updatedState"] = opts.UpdatedState
	}
	raw, err := s.Transport.CallOpRaw(ctx, "handoffResume", args, &CallOpOptions{IdempotencyKey: newUUID()})
	if err != nil {
		return HandoffResumeResult{}, err
	}
	var out HandoffResumeResult
	if err := decodeWireValue(raw, &out); err != nil {
		return HandoffResumeResult{}, fmt.Errorf("decode handoffResume reply: %w", err)
	}
	return out, nil
}

func (s *BrowserSession) CancelHandoff(ctx context.Context) (HandoffCancelResult, error) {
	raw, err := s.Transport.CallOpRaw(ctx, "handoffCancel", map[string]any{}, &CallOpOptions{IdempotencyKey: newUUID()})
	if err != nil {
		return HandoffCancelResult{}, err
	}
	var out HandoffCancelResult
	if err := decodeWireValue(raw, &out); err != nil {
		return HandoffCancelResult{}, fmt.Errorf("decode handoffCancel reply: %w", err)
	}
	return out, nil
}

func (s *BrowserSession) ListDownloads(ctx context.Context) ([]DownloadEntry, error) {
	_, data, _, err := s.Transport.RequestLeaseJSON(ctx, http.MethodGet, "/downloads", RequestOptions{
		Timeout: 20 * time.Second,
	}, false)
	if err != nil {
		return nil, err
	}
	var envelope struct {
		Downloads []DownloadEntry `json:"downloads"`
	}
	if err := decodeWireValue(data, &envelope); err != nil {
		return nil, fmt.Errorf("decode downloads reply: %w", err)
	}
	if envelope.Downloads == nil {
		return []DownloadEntry{}, nil
	}
	return envelope.Downloads, nil
}

// WaitForDownload returns the next finished download that no earlier call returned. DownloadFile fetches it. A timeout of
// 0 means 10 seconds.
func (s *BrowserSession) WaitForDownload(ctx context.Context, timeout time.Duration) (DownloadEntry, error) {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	raw, err := s.Transport.CallOpRaw(ctx, "waitForDownload", map[string]any{"timeoutMs": timeout.Milliseconds()}, &CallOpOptions{
		IdempotencyKey: newUUID(),
		Timeout:        timeout + 15*time.Second,
	})
	if err != nil {
		return DownloadEntry{}, err
	}
	var entry DownloadEntry
	if err := decodeWireValue(raw, &entry); err != nil {
		return DownloadEntry{}, fmt.Errorf("decode waitForDownload reply: %w", err)
	}
	return entry, nil
}

// SaveOptions says how DownloadFile saves.
type SaveOptions struct {
	// Replace a file that is there already. Without it that is an error, since a website may have chosen the name.
	Replace bool
}

// DownloadFile fetches a download by its name: into Data, or to destPath, however large. Where a file is already the
// error is fs.ErrExist, unless SaveOptions say to replace it. It lasts as long as ctx allows.
func (s *BrowserSession) DownloadFile(ctx context.Context, filename, destPath string, how ...SaveOptions) (DownloadedFile, error) {
	path := "/downloads/" + url.PathEscape(filename)
	opts := RequestOptions{Timeout: noTimeout}
	digest := sha256.New()
	if destPath == "" {
		var data bytes.Buffer
		opts.Out = io.MultiWriter(&data, digest)
		if _, _, _, err := s.Transport.RequestLeaseBytes(ctx, http.MethodGet, path, opts); err != nil {
			return DownloadedFile{}, err
		}
		return DownloadedFile{Filename: filename, Bytes: int64(data.Len()), SHA256: hex.EncodeToString(digest.Sum(nil)), Data: data.Bytes()}, nil
	}
	mayReplace := len(how) > 0 && how[0].Replace
	taken := fmt.Errorf("%s already exists and was left as it is. To replace it, pass belljar.SaveOptions{Replace: true}: %w", destPath, fs.ErrExist)
	isTaken := func() bool {
		_, err := os.Lstat(destPath)
		return !mayReplace && err == nil
	}
	if isTaken() {
		return DownloadedFile{}, taken
	}
	// Not named after the file, whose name may be as long as names can be.
	draft, err := os.CreateTemp(filepath.Dir(destPath), ".*.partial")
	if err != nil {
		return DownloadedFile{}, err
	}
	defer os.Remove(draft.Name())
	defer draft.Close()
	opts.Out = io.MultiWriter(draft, digest)
	if _, _, _, err := s.Transport.RequestLeaseBytes(ctx, http.MethodGet, path, opts); err != nil {
		return DownloadedFile{}, err
	}
	info, err := draft.Stat()
	if err == nil {
		err = draft.Close()
	}
	if err == nil && (mayReplace || os.Link(draft.Name(), destPath) != nil) {
		// Taken meanwhile, or a drive without links.
		if isTaken() {
			return DownloadedFile{}, taken
		}
		err = os.Rename(draft.Name(), destPath)
	}
	if err != nil {
		return DownloadedFile{}, err
	}
	return DownloadedFile{Filename: filename, Bytes: info.Size(), SHA256: hex.EncodeToString(digest.Sum(nil)), Path: destPath}, nil
}

// UploadFile gives the session a file of yours, up to 100 MiB. An "upload" step takes the Path this returns, and no
// other file.
func (s *BrowserSession) UploadFile(ctx context.Context, path string) (UploadReceipt, error) {
	file, err := os.Open(path)
	if err != nil {
		return UploadReceipt{}, err
	}
	defer file.Close()
	return s.Upload(ctx, filepath.Base(path), file)
}

type uploadLimit struct {
	io.Reader
	filename string
	sent     int64
}

func (u *uploadLimit) Read(p []byte) (int, error) {
	n, err := u.Reader.Read(p)
	u.sent += int64(n)
	if u.sent > MaxUploadBytes {
		return 0, uploadTooLarge(u.filename, "more than 100 MiB")
	}
	return n, err
}

func uploadTooLarge(filename, size string) error {
	return &HTTPError{
		Status: http.StatusRequestEntityTooLarge,
		Code:   "payload_too_large",
		Reason: fmt.Sprintf("%s is %s (limit %d)", filename, size, MaxUploadBytes),
	}
}

// Upload is UploadFile for what is not in a file, such as bytes.NewReader(data). It lasts as long as ctx allows.
func (s *BrowserSession) Upload(ctx context.Context, filename string, content io.Reader) (UploadReceipt, error) {
	size := int64(-1)
	if seeker, ok := content.(io.Seeker); ok {
		if start, err := seeker.Seek(0, io.SeekCurrent); err == nil {
			end, err := seeker.Seek(0, io.SeekEnd)
			if err != nil {
				return UploadReceipt{}, err
			}
			if _, err := seeker.Seek(start, io.SeekStart); err != nil {
				return UploadReceipt{}, err
			}
			size = end - start
		}
	}
	if size > MaxUploadBytes {
		return UploadReceipt{}, uploadTooLarge(filename, fmt.Sprintf("%d bytes", size))
	}
	_, respData, _, err := s.Transport.RequestLeaseJSON(ctx, http.MethodPost, "/uploads?filename="+url.QueryEscape(filename), RequestOptions{
		Stream:     &uploadLimit{Reader: content, filename: filename},
		StreamSize: size,
		Timeout:    noTimeout,
	}, false)
	if err != nil {
		return UploadReceipt{}, err
	}
	var receipt UploadReceipt
	if err := decodeWireValue(respData, &receipt); err != nil {
		return UploadReceipt{}, fmt.Errorf("decode upload receipt: %w", err)
	}
	return receipt, nil
}

// RegisterSecret gives this session a secret for steps such as {"op": "fill", "target": ..., "secret": name}. It is
// filled only on its AllowedOrigins, sent nowhere else, and hidden in what the session returns. os.Getenv of a variable
// that is not set is refused by name.
func (s *BrowserSession) RegisterSecret(ctx context.Context, name, value string, opts SecretOptions) (SecretHandle, error) {
	if value == "" {
		return SecretHandle{}, fmt.Errorf("%s is empty. Is its environment variable set?", name)
	}
	body := struct {
		Name  string `json:"name"`
		Value string `json:"value"`
		SecretOptions
	}{name, value, opts}
	var handle SecretHandle
	err := s.requestInto(ctx, http.MethodPost, "/secrets", body, &handle)
	return handle, err
}

// ListSecrets returns the registered secrets, without their values.
func (s *BrowserSession) ListSecrets(ctx context.Context) ([]SecretHandle, error) {
	var reply struct {
		Secrets []SecretHandle `json:"secrets"`
	}
	err := s.requestInto(ctx, http.MethodGet, "/secrets", nil, &reply)
	return reply.Secrets, err
}

// DeleteSecret forgets a secret. It returns false when there was none.
func (s *BrowserSession) DeleteSecret(ctx context.Context, name string) (bool, error) {
	var reply struct {
		Deleted bool `json:"deleted"`
	}
	err := s.requestInto(ctx, http.MethodDelete, "/secrets/"+url.PathEscape(name), nil, &reply)
	return reply.Deleted, err
}

// SaveProfile saves this session's login, encrypted, under the name it was opened with: OpenOptions{Profile: "acct"}.
func (s *BrowserSession) SaveProfile(ctx context.Context, opts SaveProfileOptions) (ProfileMetadata, error) {
	if s.Profile == nil {
		return ProfileMetadata{}, errors.New(`this session has no profile to save: open it with OpenOptions{Profile: "a-name"}`)
	}
	body := map[string]any{"profileId": s.Profile.Name}
	if len(opts.AllowedOrigins) > 0 {

		body["allowedOrigins"] = opts.AllowedOrigins
	}
	if opts.ExpectedVersion != nil {
		body["expectedVersion"] = *opts.ExpectedVersion
	}
	var saved ProfileMetadata
	if err := s.requestInto(ctx, http.MethodPost, "/profile/save", body, &saved); err != nil {
		return ProfileMetadata{}, err
	}
	s.Profile = &OpenedProfile{Name: s.Profile.Name, Version: saved.Version}
	return saved, nil
}

func (s *BrowserSession) requestInto(ctx context.Context, method, path string, body, into any) error {
	_, data, _, err := s.Transport.RequestLeaseJSON(ctx, method, path, RequestOptions{Body: body, Timeout: 60 * time.Second}, true)
	if err != nil {
		return err
	}
	if err := decodeWireValue(data, into); err != nil {
		return fmt.Errorf("decode the reply of %s: %w", path, err)
	}
	return nil
}

type wireControlIssueReply struct {
	Grant struct {
		GrantID     string `json:"grantId"`
		Token       string `json:"token"`
		Generation  int    `json:"generation"`
		Scope       string `json:"scope"`
		Capability  string `json:"capability"`
		ExpiresAtMs int64  `json:"expiresAtMs"`
	} `json:"grant"`
	Endpoint struct {
		Scope         string `json:"scope"`
		Mode          string `json:"mode"`
		URL           string `json:"url"`
		LivePath      string `json:"livePath"`
		StreamPath    string `json:"streamPath"`
		FramePath     string `json:"framePath"`
		InputPath     string `json:"inputPath"`
		CdpBasePath   string `json:"cdpBasePath"`
		DiscoveryPath string `json:"discoveryPath"`
		WSPath        string `json:"wsPath"`
	} `json:"endpoint"`
	Ticket *LoopbackCdpTicket `json:"ticket,omitempty"`
}

func (s *BrowserSession) CreateLiveViewGrant(ctx context.Context, opts LiveViewGrantOptions) (LiveViewGrant, error) {
	mode := opts.Mode
	if mode == "" {
		mode = "watch"
	}
	body := map[string]any{
		"op":    "issue",
		"scope": "live_view",
		"mode":  mode,
	}
	if opts.TTLMs > 0 {
		body["ttlMs"] = opts.TTLMs
	}
	if opts.FPS > 0 {
		body["fps"] = opts.FPS
	}
	idem := opts.IdempotencyKey
	if idem == "" {
		idem = newUUID()
	}
	_, data, _, err := s.Transport.Control(ctx, body, idem)
	if err != nil {
		return LiveViewGrant{}, err
	}
	var reply wireControlIssueReply
	if err := decodeWireValue(data, &reply); err != nil {
		return LiveViewGrant{}, fmt.Errorf("decode live_view grant reply: %w", err)
	}
	if reply.Endpoint.Scope != "live_view" {
		return LiveViewGrant{}, fmt.Errorf("unexpected endpoint scope for live_view grant: %q", reply.Endpoint.Scope)
	}
	pageURL := reply.Endpoint.URL
	if pageURL == "" {
		pageURL = s.http.Origin + reply.Endpoint.LivePath
	}
	origin := originFromURL(pageURL, s.http.Origin)
	embedURL := pageURL + "#token=" + url.QueryEscape(reply.Grant.Token)
	return LiveViewGrant{
		GrantID:     reply.Grant.GrantID,
		Scope:       reply.Grant.Scope,
		Mode:        reply.Endpoint.Mode,
		Capability:  reply.Grant.Capability,
		Generation:  reply.Grant.Generation,
		ExpiresAtMs: reply.Grant.ExpiresAtMs,
		PageURL:     pageURL,
		URL:         embedURL,
		StreamURL:   origin + reply.Endpoint.StreamPath,
		FrameURL:    origin + reply.Endpoint.FramePath,
		InputURL:    origin + reply.Endpoint.InputPath,
		LivePath:    reply.Endpoint.LivePath,
		StreamPath:  reply.Endpoint.StreamPath,
		FramePath:   reply.Endpoint.FramePath,
		InputPath:   reply.Endpoint.InputPath,
		Token:       reply.Grant.Token,
		Headers:     map[string]string{"Authorization": "Bearer " + reply.Grant.Token},
	}, nil
}

func (s *BrowserSession) FetchLiveFrame(ctx context.Context, liveViewToken string) ([]byte, error) {
	status, raw, _, err := s.Transport.RequestLeaseBytes(ctx, http.MethodGet, "/live/frame", RequestOptions{
		Bearer:   liveViewToken,
		Timeout:  15 * time.Second,
		MaxBytes: MaxResponseBytes,
	})
	if err != nil {
		return nil, err
	}
	if status == http.StatusNoContent || len(raw) == 0 {
		return nil, nil
	}
	return raw, nil
}

func (s *BrowserSession) CreateCdpGrant(ctx context.Context, opts CdpGrantOptions) (CdpGrant, error) {
	scope := opts.Scope
	if scope == "" {
		scope = "cdp_owner"
	}
	body := map[string]any{
		"op":    "issue",
		"scope": scope,
	}
	if opts.TTLMs > 0 {
		body["ttlMs"] = opts.TTLMs
	}
	if opts.Compatibility != "" {
		body["compatibility"] = opts.Compatibility
	}
	if opts.TicketTTLMs > 0 {
		body["ticketTtlMs"] = opts.TicketTTLMs
	}
	if len(opts.Extensions) > 0 {
		body["extensions"] = opts.Extensions
	}
	idem := opts.IdempotencyKey
	if idem == "" {
		idem = newUUID()
	}
	_, data, _, err := s.Transport.Control(ctx, body, idem)
	if err != nil {
		return CdpGrant{}, err
	}
	var reply wireControlIssueReply
	if err := decodeWireValue(data, &reply); err != nil {
		return CdpGrant{}, fmt.Errorf("decode cdp grant reply: %w", err)
	}
	if reply.Endpoint.Scope != "cdp_owner" && reply.Endpoint.Scope != "cdp_observer" {
		return CdpGrant{}, fmt.Errorf("unexpected endpoint scope for CDP grant: %q", reply.Endpoint.Scope)
	}
	httpOrigin := s.http.Origin
	wsOrigin := wsOriginFromHTTP(httpOrigin)
	return CdpGrant{
		GrantID:       reply.Grant.GrantID,
		Scope:         reply.Grant.Scope,
		Capability:    reply.Grant.Capability,
		Generation:    reply.Grant.Generation,
		ExpiresAtMs:   reply.Grant.ExpiresAtMs,
		CdpBaseURL:    httpOrigin + reply.Endpoint.CdpBasePath,
		DiscoveryURL:  httpOrigin + reply.Endpoint.DiscoveryPath,
		WSURL:         wsOrigin + reply.Endpoint.WSPath,
		CdpBasePath:   reply.Endpoint.CdpBasePath,
		DiscoveryPath: reply.Endpoint.DiscoveryPath,
		WSPath:        reply.Endpoint.WSPath,
		Token:         reply.Grant.Token,
		Headers:       map[string]string{"Authorization": "Bearer " + reply.Grant.Token},
		Ticket:        reply.Ticket,
	}, nil
}

func (s *BrowserSession) RevokeGrant(ctx context.Context, grantID string) error {
	_, _, _, err := s.Transport.Control(ctx, map[string]any{
		"op":      "revoke",
		"grantId": grantID,
	}, "")
	return err
}
