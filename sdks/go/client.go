// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

func Ptr[T any](v T) *T {
	return &v
}

func splitEgress(allow []string, egress map[string]any) map[string]any {
	out := make(map[string]any, len(egress)+2)
	for k, v := range egress {
		out[k] = v
	}
	if len(allow) > 0 {
		var allowed, loopback []string
		if existing, ok := out["allowedOrigins"].([]string); ok {
			allowed = append(allowed, existing...)
		}
		if existing, ok := out["allowLoopbackOrigins"].([]string); ok {
			loopback = append(loopback, existing...)
		}
		for _, raw := range allow {
			origin := strings.TrimSpace(raw)
			if origin == "" {
				continue
			}
			if origin == "*" {
				out["allowPublicInternet"] = true
				continue
			}
			parsed, err := url.Parse(origin)
			host := ""
			if err == nil {
				host = parsed.Hostname()
			}
			if IsLoopbackHost(host) {
				if !slices.Contains(loopback, origin) {
					loopback = append(loopback, origin)
				}
			} else if !slices.Contains(allowed, origin) {
				allowed = append(allowed, origin)
			}
		}
		if len(allowed) > 0 {
			out["allowedOrigins"] = allowed
		}
		if len(loopback) > 0 {
			out["allowLoopbackOrigins"] = loopback
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

type BrowserSession struct {
	http *HTTPClient
	held *heldSession
	// ID names this session to the shell and the audit log.
	ID         string
	Handle     string
	Generation int
	// Profile is the saved login of OpenOptions.Profile, or nil.
	Profile   *OpenedProfile
	Transport *HTTPSessionTransport
	Catalog   *CatalogClient
	closed    atomic.Bool
}

// replyTimeout outlasts the server's own limit, so its answer arrives instead of a client timeout.
func replyTimeout(options map[string]any) time.Duration {
	ms, _ := strconv.ParseFloat(fmt.Sprint(options["timeoutMs"]), 64)
	return max(35*time.Second, time.Duration(ms)*time.Millisecond+15*time.Second)
}

// Goto goes to a page and waits up to 30 s for it; options["timeoutMs"] changes that. The error is an
// *ActionRefusalError when it did not load, and an *EgressRefusedError when the session may not reach it.
func (s *BrowserSession) Goto(ctx context.Context, rawURL string, options map[string]any) (map[string]any, error) {
	args := map[string]any{"url": rawURL}
	if len(options) > 0 {
		args["options"] = options
	}
	result, err := s.Transport.CallOp(ctx, "goto", args, &CallOpOptions{IdempotencyKey: newUUID(), Timeout: replyTimeout(options)})
	var refused *HTTPError
	if errors.As(err, &refused) && strings.HasPrefix(refused.Reason, "action_refused:") {
		reason := strings.TrimPrefix(refused.Reason, "action_refused:")
		detail := rawURL + " was not opened (" + reason + ")"
		if refused.Message == unreviewed {
			detail = unreviewed
		}
		return nil, &ActionRefusalError{Reason: reason, Detail: detail, advice: adviceFor(reason, detail, nil, rawURL)}
	}
	if err != nil || !throws(options) {
		return result, err
	}
	return result, checkArrived(result, rawURL)
}

// Act takes one step, such as {"op": "click", "target": {"role": "button", "name": "Send"}}. The error is an
// *ActionRefusalError when the step was refused or failed. A step that may have worked returns a receipt that says
// so. A loop that hands every receipt to a model passes options {"throwOnRefusal": false}.
func (s *BrowserSession) Act(ctx context.Context, step, options map[string]any) (map[string]any, error) {
	args := map[string]any{"step": step}
	if len(options) > 0 {
		args["options"] = options
	}
	receipt, err := s.Transport.CallOp(ctx, "act", args, &CallOpOptions{IdempotencyKey: newUUID(), Timeout: replyTimeout(step)})
	if err != nil || !throws(options) {
		return receipt, err
	}
	return receipt, checkDone(receipt, step)
}

// Extract returns the text of what a CSS selector matches. The error is an *ActionRefusalError when nothing does. For
// a value for each of several fields, take the step {"op": "extract", "schema": ...} with Act.
func (s *BrowserSession) Extract(ctx context.Context, selector string) (string, error) {
	receipt, err := s.Act(ctx, map[string]any{"op": "extract", "selector": selector}, nil)
	text, _ := receipt["value"].(string)
	return text, err
}

// ExtractAll returns the text of everything a CSS selector matches, which may be nothing.
func (s *BrowserSession) ExtractAll(ctx context.Context, selector string) ([]string, error) {
	receipt, err := s.Act(ctx, map[string]any{"op": "extract", "selector": selector, "all": true}, nil)
	values, _ := receipt["value"].([]any)
	texts := make([]string, 0, len(values))
	for _, value := range values {
		if text, ok := value.(string); ok {
			texts = append(texts, text)
		}
	}
	return texts, err
}

func (s *BrowserSession) Snapshot(ctx context.Context, in SnapshotCatalogInput) (map[string]any, error) {
	return s.Catalog.Snapshot(ctx, in)
}

func (s *BrowserSession) WatchPoll(ctx context.Context, in WatchCatalogInput) (map[string]any, error) {
	return s.Catalog.Watch(ctx, in)
}

func (s *BrowserSession) Watch(ctx context.Context, in WatchCatalogInput, onEvent func(map[string]any) error) error {
	cursor := 0
	if in.After != nil {
		cursor = *in.After
	}
	if in.WaitMs == nil {
		in.WaitMs = Ptr(5_000)
	}
	for !s.closed.Load() {
		if err := ctx.Err(); err != nil {
			return err
		}
		in.After = Ptr(cursor)
		reply, err := s.Catalog.Watch(ctx, in)
		if err != nil {
			return err
		}
		if next, ok := reply["cursor"].(float64); ok {
			cursor = int(next)
		}
		if events, ok := reply["events"].([]any); ok {
			for _, raw := range events {
				ev, _ := raw.(map[string]any)
				if err := onEvent(ev); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Close ends the session, also when ctx is over. An error means it may still be open: call it again to try again.
func (s *BrowserSession) Close(ctx context.Context, reason string) error {
	s.closed.Store(true)
	s.Transport.MarkClosed()
	if reason == "" {
		reason = "client_ended"
	}
	err := s.held.close(ctx, reason)
	var lost *HTTPError
	if errors.As(err, &lost) && lost.Status == 0 {
		return fmt.Errorf("%w. Session %s may still be open on it", err, s.held.leaseID)
	}
	return err
}

type Options struct {
	// Endpoint is a server's address. Default: BELLJAR_ENDPOINT, and without one a private server on this machine.
	Endpoint string
	// APIKey is the server's key. Default: BELLJAR_API_KEY.
	APIKey            string
	BinaryPath        string
	RuntimeDir        string
	IdleShutdownMs    int
	StopDaemonOnClose *bool
}

type OpenOptions struct {
	// Allow lists the sites the session may reach, or "*" for the public internet.
	Allow  []string
	Egress map[string]any
	// TTLMs is how long the session may last: 5 minutes by default, at most 24 hours. It ends sooner when nobody has used
	// it for 30 minutes.
	TTLMs        int
	Capability   string
	ReadyTimeout time.Duration
	// Profile names a saved login, such as "acct". The session starts with its cookies and storage, or empty the first
	// time: session.Profile.IsNew() says which, and SaveProfile saves it.
	Profile string
}

type Belljar struct {
	endpoint          string
	apiKey            string
	binaryPath        string
	runtimeDir        string
	idleShutdownMs    int
	stopDaemonOnClose *bool
	resolved          *ResolvedEndpoint
	http              *HTTPClient
	sessions          holder
}

func CreateBrowser(opts Options) *Belljar {
	endpoint := strings.TrimSpace(opts.Endpoint)
	if endpoint == "" {
		endpoint = strings.TrimSpace(os.Getenv("BELLJAR_ENDPOINT"))
	}
	apiKey := strings.TrimSpace(opts.APIKey)
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("BELLJAR_API_KEY"))
	}
	return &Belljar{
		endpoint:          endpoint,
		apiKey:            apiKey,
		binaryPath:        opts.BinaryPath,
		runtimeDir:        opts.RuntimeDir,
		idleShutdownMs:    opts.IdleShutdownMs,
		stopDaemonOnClose: opts.StopDaemonOnClose,
	}
}

func (b *Belljar) DaemonPID() int {
	if b.resolved == nil {
		return 0
	}
	return b.resolved.DaemonPID
}

func (b *Belljar) ensureEndpoint(ctx context.Context) (*ResolvedEndpoint, *HTTPClient, error) {
	// A private server that somebody stopped is started again.
	if b.resolved != nil && b.http != nil && (!b.resolved.IsLocal || IsProcessAlive(b.resolved.DaemonPID)) {
		return b.resolved, b.http, nil
	}
	var resolved *ResolvedEndpoint
	if b.endpoint != "" {
		if b.apiKey == "" {
			return nil, nil, fmt.Errorf("%s needs a key: set BELLJAR_API_KEY or Options.APIKey", b.endpoint)
		}
		resolved = &ResolvedEndpoint{Endpoint: b.endpoint, APIKey: b.apiKey, IsLocal: false}
	} else {
		var err error
		resolved, err = ResolveOrStartLocalDaemon(ctx, LocalDaemonOptions{
			BinaryPath:     b.binaryPath,
			RuntimeDir:     b.runtimeDir,
			IdleShutdownMs: b.idleShutdownMs,
		})
		if err != nil {
			return nil, nil, err
		}
	}
	httpClient, err := NewHTTPClient(resolved.Endpoint, true)
	if err != nil {
		return nil, nil, err
	}
	b.resolved = resolved
	b.http = httpClient
	return resolved, httpClient, nil
}

func (b *Belljar) Version(ctx context.Context) (map[string]any, error) {
	_, httpClient, err := b.ensureEndpoint(ctx)
	if err != nil {
		return nil, err
	}
	_, data, _, err := httpClient.RequestJSON(ctx, http.MethodGet, "/v1/version", RequestOptions{Timeout: 10 * time.Second})
	if err != nil {
		return nil, err
	}
	out, _ := data.(map[string]any)
	return out, nil
}

func isLeaseReady(statusObj map[string]any) bool {
	if statusObj == nil || statusObj["owner"] == nil {
		return false
	}
	ready, exists := statusObj["ready"]
	if !exists || ready == nil {
		return false
	}
	if b, ok := ready.(bool); ok {
		return b
	}
	return true
}

func (b *Belljar) Open(ctx context.Context, opts OpenOptions) (*BrowserSession, error) {
	resolved, httpClient, err := b.ensureEndpoint(ctx)
	if err != nil {
		return nil, err
	}
	ttlMs := opts.TTLMs
	if ttlMs <= 0 {
		ttlMs = 5 * 60_000
	}
	capability := opts.Capability
	if capability == "" {
		capability = "full"
	}
	readyTimeout := opts.ReadyTimeout
	if readyTimeout <= 0 {
		readyTimeout = 30 * time.Second
	}
	payload := map[string]any{"ttlMs": ttlMs}
	if merged := splitEgress(opts.Allow, opts.Egress); merged != nil {
		payload["egress"] = merged
	}
	if opts.Profile != "" {
		payload["profileId"] = opts.Profile
	}
	held := b.sessions.hold(httpClient, resolved.APIKey, payload)
	created, err := held.open(ctx)
	var session *BrowserSession
	if err == nil {
		if session, err = attach(ctx, resolved, httpClient, created, held, capability, readyTimeout); err == nil {
			return session, nil
		}
		if ctx.Err() == nil {
			_ = held.close(ctx, "engine_crash")
		}
	}
	if ctx.Err() != nil {
		// The caller does not wait for this. Close does.
		go func() { _ = held.close(ctx, "client_ended") }()
	}
	return nil, err
}

func attach(ctx context.Context, resolved *ResolvedEndpoint, httpClient *HTTPClient, created map[string]any, held *heldSession, capability string, readyTimeout time.Duration) (*BrowserSession, error) {
	handle, _ := created["handle"].(string)
	statusObj, _ := created["status"].(map[string]any)
	encoded := url.PathEscape(handle)
	deadline := time.Now().Add(readyTimeout)
	for time.Now().Before(deadline) {
		if isLeaseReady(statusObj) {
			break
		}
		if fc, ok := statusObj["failureCode"].(string); ok && fc != "" {
			return nil, fmt.Errorf("lease readiness failed: %s", fc)
		}
		_, nextStatus, _, err := httpClient.RequestJSON(ctx, http.MethodGet, fmt.Sprintf("/v1/leases/%s?waitMs=2000&include=owner", encoded), RequestOptions{
			Bearer:  resolved.APIKey,
			Timeout: 20 * time.Second,
		})
		if err != nil {
			return nil, err
		}
		statusObj, _ = nextStatus.(map[string]any)
	}
	owner, _ := statusObj["owner"].(map[string]any)
	if !isLeaseReady(statusObj) || owner == nil {
		return nil, fmt.Errorf("timed out waiting for lease %s to become ready (state=%v)", handle, statusObj["state"])
	}
	genFloat, _ := statusObj["generation"].(float64)
	generation := int(genFloat)
	ownerToken, _ := owner["token"].(string)

	_, attachedRaw, _, err := httpClient.RequestJSON(ctx, http.MethodPost, fmt.Sprintf("/v1/leases/%s/control", encoded), RequestOptions{
		Bearer:  ownerToken,
		Headers: map[string]string{"If-Match": FormatGenerationETag(generation)},
		Body:    map[string]any{"op": "attach", "capability": capability},
		Timeout: 20 * time.Second,
	})
	if err != nil {
		return nil, err
	}
	attached, _ := attachedRaw.(map[string]any)
	grant, _ := attached["grant"].(map[string]any)
	grantGenFloat, _ := grant["generation"].(float64)
	grantGen := int(grantGenFloat)
	grantToken, _ := grant["token"].(string)
	kind := "remote"
	if resolved.IsLocal {
		kind = "local"
	}
	transport := NewHTTPSessionTransport(httpClient, handle, grantGen, grantToken, kind)
	var profile *OpenedProfile
	if err := decodeWireValue(statusObj["profile"], &profile); err != nil {
		return nil, fmt.Errorf("decode the session's profile: %w", err)
	}
	return &BrowserSession{
		http:       httpClient,
		held:       held,
		ID:         held.leaseID,
		Handle:     handle,
		Generation: grantGen,
		Profile:    profile,
		Transport:  transport,
		Catalog:    NewCatalogClient(transport),
	}, nil
}

// Close ends every session it opened. An error means one may still be open: call it again to try again.
func (b *Belljar) Close() error {
	err := b.sessions.closeAll(context.Background())
	if b.resolved != nil {
		shouldStop := false
		if b.stopDaemonOnClose != nil {
			shouldStop = *b.stopDaemonOnClose
		}
		if shouldStop && b.resolved.IsLocal {
			_, _ = StopLocalDaemon(context.Background(), LocalDaemonOptions{
				BinaryPath: b.resolved.BinaryPath,
				RuntimeDir: b.resolved.RuntimeDir,
			})
			if b.resolved.done != nil {
				select {
				case <-b.resolved.done:
				case <-time.After(250 * time.Millisecond):
				}
			}
		}
		b.resolved = nil
		b.http = nil
	}
	return err
}
