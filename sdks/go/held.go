// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// A session on a server is ours from before it is asked for until the server says it is gone. What was sent and
// not answered is not a failure: it is asked again until somebody knows. TypeScript and Python do the same.

const (
	// Longer than a router waits for its daemon.
	attemptTimeout = 12 * time.Second
	answerTimeout  = 30 * time.Second
)

// isUnanswered says whether the server may have done what it was asked: it was sent, and nothing came back.
func isUnanswered(err error) bool {
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) {
		return false
	}
	// The second is a router's word for it: its daemon did not answer.
	return httpErr.Status == 0 && !httpErr.isUnsent || httpErr.Code == "owner_unreachable"
}

// isUnclear says whether err settles nothing. A gateway's 502 and 504 say that it asked and was not answered.
func isUnclear(err error, askedAgain bool) bool {
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) {
		return false
	}
	if httpErr.Status == 0 {
		return askedAgain || isUnanswered(err)
	}
	if httpErr.Code == "placement_unknown" || httpErr.Code == "owner_unreachable" {
		return true
	}
	if askedAgain {
		return httpErr.Status >= 500
	}
	return httpErr.Status == http.StatusBadGateway || httpErr.Status == http.StatusGatewayTimeout
}

// untilAnswered repeats send, which must be safe to repeat: the same body under the same key, or the end of the
// same session. When isKnown is false the time was up, and nobody knows; err is why.
func untilAnswered(ctx context.Context, send func(context.Context) error) (isKnown bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, answerTimeout)
	defer cancel()
	var why error
	for pause := 250 * time.Millisecond; ; pause = min(pause*2, 2*time.Second) {
		err := send(ctx)
		if err == nil || !isUnclear(err, why != nil) {
			return true, err
		}
		// The server's own word for it says more than a silence.
		if why == nil || isUnanswered(why) {
			why = err
		}
		select {
		case <-ctx.Done():
			return false, why
		case <-time.After(time.Duration(float64(pause) * (0.5 + rand.Float64()/2))):
		}
	}
}

// holder has every session that is not known to be gone, also while it is being asked for.
type holder struct {
	mu   sync.Mutex
	held map[*heldSession]struct{}
}

func (h *holder) all() []*heldSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]*heldSession, 0, len(h.held))
	for one := range h.held {
		out = append(out, one)
	}
	return out
}

func (h *holder) letGo(one *heldSession) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.held, one)
}

type heldSession struct {
	http   *HTTPClient
	apiKey string
	body   map[string]any
	key    string
	by     *holder

	mu         sync.Mutex
	isGone     bool
	leaseID    string
	path       string
	generation int
}

func (h *holder) hold(httpClient *HTTPClient, apiKey string, body map[string]any) *heldSession {
	one := &heldSession{http: httpClient, apiKey: apiKey, body: body, key: newUUID(), by: h}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.held == nil {
		h.held = map[*heldSession]struct{}{}
	}
	h.held[one] = struct{}{}
	return one
}

func (s *heldSession) letGo() {
	s.isGone = true
	s.by.letGo(s)
}

// open has it made, or fails. Unless the server said no, there may be one all the same, and s is still held.
func (s *heldSession) open(ctx context.Context) (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ask(ctx)
}

func (s *heldSession) ask(ctx context.Context) (map[string]any, error) {
	if err := ctx.Err(); err != nil {
		s.letGo()
		return nil, err
	}
	var created map[string]any
	isKnown, err := untilAnswered(ctx, func(ctx context.Context) error {
		_, raw, _, err := s.http.RequestJSON(ctx, http.MethodPost, "/v1/leases?waitMs=1000", RequestOptions{
			Bearer:  s.apiKey,
			Headers: map[string]string{"Idempotency-Key": s.key},
			Body:    s.body,
			Timeout: attemptTimeout,
		})
		created, _ = raw.(map[string]any)
		return err
	})
	if err != nil {
		if isKnown {
			s.letGo()
		} else if ctx.Err() != nil {
			err = fmt.Errorf("%w: %w", ctx.Err(), err)
		}
		return nil, err
	}
	handle, _ := created["handle"].(string)
	s.leaseID = handle
	if acquired, ok := created["acquired"].(map[string]any); ok {
		if id, ok := acquired["leaseId"].(string); ok && id != "" {
			s.leaseID = id
		}
	}
	endsWithServer, _ := created["endsWithServer"].(bool)
	s.http.sessionsEndWithIt.Store(endsWithServer)
	s.path = "/v1/leases/" + url.PathEscape(handle)
	s.generation = generationOf(created["status"])
	return created, nil
}

func generationOf(status any) int {
	fields, _ := status.(map[string]any)
	generation, _ := fields["generation"].(float64)
	return int(generation)
}

// close returns nil once the server has it back, no longer knows it or is gone with it, and an error when nobody can say. A
// caller who no longer waits for anything still wants it gone, so the end of ctx does not stop this.
func (s *heldSession) close(ctx context.Context, reason string) error {
	ctx = context.WithoutCancel(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.isGone {
		return nil
	}
	if s.path == "" {
		// Only its key can say which one it is.
		if _, err := s.ask(ctx); err != nil {
			if s.isGone {
				return nil
			}
			return err
		}
	}
	_, err := untilAnswered(ctx, func(ctx context.Context) error {
		err := s.end(ctx, reason)
		var httpErr *HTTPError
		if !errors.As(err, &httpErr) || httpErr.Code != "stale_generation" {
			return err
		}
		// Its browser came up after we last looked.
		_, status, _, err := s.http.RequestJSON(ctx, http.MethodGet, s.path, RequestOptions{Bearer: s.apiKey, Timeout: attemptTimeout})
		if err != nil {
			return err
		}
		s.generation = generationOf(status)
		return s.end(ctx, reason)
	})
	var httpErr *HTTPError
	if errors.As(err, &httpErr) && (httpErr.Code == "not_found" || httpErr.Code == "lease_lost" || httpErr.Code == "lease_expired") {
		err = nil
	}
	if err == nil {
		s.letGo()
	}
	return err
}

func (s *heldSession) end(ctx context.Context, reason string) error {
	_, _, _, err := s.http.RequestJSON(ctx, http.MethodDelete, s.path+"?reason="+url.QueryEscape(reason), RequestOptions{
		Bearer:  s.apiKey,
		Headers: map[string]string{"If-Match": FormatGenerationETag(s.generation)},
		Timeout: attemptTimeout,
	})
	return err
}

// closeAll ends everything that is held, or says what may be left.
func (h *holder) closeAll(ctx context.Context) error {
	all := h.all()
	errs := make([]error, len(all))
	var wg sync.WaitGroup
	for i, one := range all {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = one.close(ctx, "pool_shutdown")
		}()
	}
	wg.Wait()
	left := &SessionsLeftOpenError{}
	for i, err := range errs {
		if err != nil {
			left.LeaseIDs = append(left.LeaseIDs, all[i].leaseID)
			left.Errs = append(left.Errs, err)
		}
	}
	if len(left.Errs) == 0 {
		return nil
	}
	return left
}

// SessionsLeftOpenError says that the server did not confirm that these ended, so they may stay open until their
// time is up. The client still holds them: Close tries again.
type SessionsLeftOpenError struct {
	// LeaseIDs has "" for one that was asked for and never confirmed.
	LeaseIDs []string
	Errs     []error
}

func (e *SessionsLeftOpenError) Error() string {
	names := make([]string, len(e.LeaseIDs))
	for i, id := range e.LeaseIDs {
		names[i] = id
		if id == "" {
			names[i] = "one never confirmed"
		}
	}
	return fmt.Sprintf("%d session(s) may still be open on the server: %s", len(names), strings.Join(names, ", "))
}

func (e *SessionsLeftOpenError) Unwrap() []error {
	return e.Errs
}
