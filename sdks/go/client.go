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

	"github.com/kaanarici/belljar/sdks/go/v1_0"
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
	http       *HTTPClient
	apiKey     string
	LeaseID    string
	Handle     string
	Generation int
	Transport  *HTTPSessionTransport
	Catalog    *CatalogClient
	CatalogV10 *v1_0.CatalogClient
	closed     atomic.Bool
}

// replyTimeout outlasts the server's own limit, so its answer arrives instead of a client timeout.
func replyTimeout(options map[string]any) time.Duration {
	ms, _ := strconv.ParseFloat(fmt.Sprint(options["timeoutMs"]), 64)
	return max(35*time.Second, time.Duration(ms)*time.Millisecond+15*time.Second)
}

// Goto opens rawURL and waits up to 30 s for it; options["timeoutMs"] changes that. When the session may not
// reach the site it returns an *EgressRefusedError along with the navigation result.
func (s *BrowserSession) Goto(ctx context.Context, rawURL string, options map[string]any) (map[string]any, error) {
	args := map[string]any{"url": rawURL}
	if len(options) > 0 {
		args["options"] = options
	}
	nav, err := s.Transport.CallOp(ctx, "goto", args, &CallOpOptions{IdempotencyKey: newUUID(), Timeout: replyTimeout(options)})
	if err != nil {
		return nil, err
	}
	receipt, _ := nav["receipt"].(map[string]any)
	if receipt["outcome"] == "egress_refused" {
		reason, _ := receipt["refusalReason"].(string)
		detail, _ := receipt["detail"].(string)
		return nav, &EgressRefusedError{URL: rawURL, Reason: reason, Detail: detail}
	}
	return nav, nil
}

func (s *BrowserSession) Act(ctx context.Context, step, options map[string]any) (map[string]any, error) {
	args := map[string]any{"step": step}
	if len(options) > 0 {
		args["options"] = options
	}
	return s.Transport.CallOp(ctx, "act", args, &CallOpOptions{IdempotencyKey: newUUID(), Timeout: replyTimeout(step)})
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

func (s *BrowserSession) Close(ctx context.Context, reason string) error {
	if s.closed.Swap(true) {
		return nil
	}
	s.Transport.MarkClosed()
	if reason == "" {
		reason = "client_ended"
	}
	path := fmt.Sprintf("/v1/leases/%s?reason=%s", url.PathEscape(s.Handle), url.QueryEscape(reason))
	for range 20 {
		status, _, headers, err := s.http.RequestJSON(ctx, http.MethodDelete, path, RequestOptions{
			Bearer:  s.apiKey,
			Headers: map[string]string{"If-Match": FormatGenerationETag(s.Generation)},
			Timeout: 15 * time.Second,
		})
		if err != nil {
			var httpErr *HTTPError
			if errors.As(err, &httpErr) && (httpErr.Status == http.StatusNotFound || httpErr.Status == http.StatusGone) {
				return nil
			}
			return err
		}
		if status == http.StatusOK || status == http.StatusNoContent {
			return nil
		}
		delay := 100 * time.Millisecond
		if ra := strings.TrimSpace(headers.Get("Retry-After")); ra != "" {
			if secs, err := strconv.ParseFloat(ra, 64); err == nil {
				d := time.Duration(secs * float64(time.Second))
				if d < 25*time.Millisecond {
					d = 25 * time.Millisecond
				}
				if d > 500*time.Millisecond {
					d = 500 * time.Millisecond
				}
				delay = d
			}
		}
		time.Sleep(delay)
	}
	return nil
}

type Options struct {
	Endpoint            string
	APIKey              string
	BinaryPath          string
	RuntimeDir          string
	AllowLoopbackEgress bool
	IdleShutdownMs      int
	StopDaemonOnClose   *bool
}

type OpenOptions struct {
	Allow  []string
	Egress map[string]any
	// TTLMs is how long the session may last: 5 minutes by default, at most 24 hours. It ends sooner when nobody
	// has used it for 30 minutes.
	TTLMs        int
	Capability   string
	ReadyTimeout time.Duration
	Profile      *ProfileOptions
}

type Belljar struct {
	endpoint            string
	apiKey              string
	binaryPath          string
	runtimeDir          string
	allowLoopbackEgress bool
	idleShutdownMs      int
	stopDaemonOnClose   *bool
	resolved            *ResolvedEndpoint
	http                *HTTPClient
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
		endpoint:            endpoint,
		apiKey:              apiKey,
		binaryPath:          opts.BinaryPath,
		runtimeDir:          opts.RuntimeDir,
		allowLoopbackEgress: opts.AllowLoopbackEgress,
		idleShutdownMs:      opts.IdleShutdownMs,
		stopDaemonOnClose:   opts.StopDaemonOnClose,
	}
}

func (b *Belljar) DaemonPID() int {
	if b.resolved == nil {
		return 0
	}
	return b.resolved.DaemonPID
}

func (b *Belljar) ensureEndpoint(ctx context.Context) (*ResolvedEndpoint, *HTTPClient, error) {
	if b.resolved != nil && b.http != nil {
		return b.resolved, b.http, nil
	}
	var resolved *ResolvedEndpoint
	if b.endpoint != "" {
		if b.apiKey == "" {
			return nil, nil, errors.New("remote endpoint requires APIKey or BELLJAR_API_KEY")
		}
		resolved = &ResolvedEndpoint{Endpoint: b.endpoint, APIKey: b.apiKey, IsLocal: false}
	} else {
		var err error
		resolved, err = ResolveOrStartLocalDaemon(ctx, LocalDaemonOptions{
			BinaryPath:          b.binaryPath,
			RuntimeDir:          b.runtimeDir,
			AllowLoopbackEgress: b.allowLoopbackEgress,
			IdleShutdownMs:      b.idleShutdownMs,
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
	if opts.Profile != nil {
		if strings.TrimSpace(opts.Profile.ProfileID) == "" {
			return nil, errors.New("profile requires a non-empty ProfileID")
		}
		payload["profileId"] = opts.Profile.ProfileID
		if len(opts.Profile.AllowedOrigins) > 0 {
			if err := checkLoginOrigins(opts.Profile.AllowedOrigins); err != nil {
				return nil, err
			}
			payload["profileAllowedOrigins"] = opts.Profile.AllowedOrigins
		}
	}
	_, createdRaw, _, err := httpClient.RequestJSON(ctx, http.MethodPost, "/v1/leases?waitMs=2000", RequestOptions{
		Bearer:  resolved.APIKey,
		Headers: map[string]string{"Idempotency-Key": newUUID()},
		Body:    payload,
		Timeout: 30 * time.Second,
	})
	if err != nil {
		return nil, err
	}
	created, _ := createdRaw.(map[string]any)
	handle, _ := created["handle"].(string)
	statusObj, _ := created["status"].(map[string]any)
	leaseID := handle
	if acquired, ok := created["acquired"].(map[string]any); ok {
		if id, ok := acquired["leaseId"].(string); ok && id != "" {
			leaseID = id
		}
	}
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
	return &BrowserSession{
		http:       httpClient,
		apiKey:     resolved.APIKey,
		LeaseID:    leaseID,
		Handle:     handle,
		Generation: grantGen,
		Transport:  transport,
		Catalog:    NewCatalogClient(transport),
		CatalogV10: v1_0.NewCatalogClient(transport),
	}, nil
}

func (b *Belljar) Close() {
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
}
