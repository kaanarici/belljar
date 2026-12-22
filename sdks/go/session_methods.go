// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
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

// Download returns the whole file; DownloadTo streams a large one.
func (s *BrowserSession) Download(ctx context.Context, filename string) ([]byte, error) {
	var out bytes.Buffer
	if err := s.DownloadTo(ctx, filename, &out); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// DownloadTo streams a download into out. It lasts as long as ctx allows.
func (s *BrowserSession) DownloadTo(ctx context.Context, filename string, out io.Writer) error {
	_, _, _, err := s.Transport.RequestLeaseBytes(ctx, http.MethodGet, "/downloads/"+url.PathEscape(filename), RequestOptions{
		Timeout: noTimeout,
		Out:     out,
	})
	return err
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

// Upload streams up to 100 MiB from content (an open file, or bytes.NewReader for data in memory) and lasts
// as long as ctx allows.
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

var fullAddress = regexp.MustCompile(`(?i)^https?://[^\s/?#*]+`)

// checkLoginOrigins refuses partial addresses: cookies are looked up by these, so one would find none.
func checkLoginOrigins(origins []string) error {
	for _, origin := range origins {
		if !fullAddress.MatchString(origin) {
			return fmt.Errorf("allowed origin %q is not a full address such as https://example.com or http://127.0.0.1:8080", origin)
		}
	}
	return nil
}

func (s *BrowserSession) SaveProfile(ctx context.Context, opts SaveProfileOptions) (ProfileMetadata, error) {
	body := map[string]any{"profileId": opts.ProfileID}
	if len(opts.AllowedOrigins) > 0 {
		if err := checkLoginOrigins(opts.AllowedOrigins); err != nil {
			return ProfileMetadata{}, err
		}
		body["allowedOrigins"] = opts.AllowedOrigins
	}
	if opts.ExpectedVersion != nil {
		body["expectedVersion"] = *opts.ExpectedVersion
	}
	_, data, _, err := s.Transport.RequestLeaseJSON(ctx, http.MethodPost, "/profile/save", RequestOptions{
		Body:    body,
		Timeout: 30 * time.Second,
	}, false)
	if err != nil {
		return ProfileMetadata{}, err
	}
	var meta ProfileMetadata
	if err := decodeWireValue(data, &meta); err != nil {
		return ProfileMetadata{}, fmt.Errorf("decode profile metadata: %w", err)
	}
	return meta, nil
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
