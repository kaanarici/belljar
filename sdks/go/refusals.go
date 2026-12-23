// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// ActionRefusalError is returned for a step that was refused or that failed, and for a page that did not load.
type ActionRefusalError struct {
	// Reason is a code such as target_not_found, controller_busy or origin_not_allowed.
	Reason string
	// Detail says what happened.
	Detail string
	// Receipt is what the call returned beside this error.
	Receipt map[string]any
	advice  string
}

func (e *ActionRefusalError) Error() string {
	if e.advice == "" {
		return e.Detail
	}
	return e.Detail + ". " + e.advice
}

// EgressRefusedError is an ActionRefusalError for a site that the session may not reach.
type EgressRefusedError struct {
	ActionRefusalError
	URL string
}

func (e *EgressRefusedError) Unwrap() error {
	return &e.ActionRefusalError
}

const look = "Snapshot shows what is on the page"

var words = regexp.MustCompile(`^(?:text=)?(\p{L}[\p{L}\p{N} ,'!?&-]*)$`)

// A driver, such as Playwright, acted on the page and is gone.
const unreviewed = "A driver holds control (held): it acted on this page and is gone, and nobody has looked at the page since"

// adviceFor says in Go what to do next about a refusal.
func adviceFor(reason, detail string, target any, rawURL string) string {
	switch reason {
	case "target_not_found":
		if text, ok := target.(string); ok {
			if found := words.FindStringSubmatch(text); found != nil {
				return fmt.Sprintf("To find it by its name, use \"target\": map[string]any{\"name\": %q}", found[1])
			}
		}
		return look
	case "ambiguous_ref":
		return "Give its whole name or its role, or a ref. " + look
	case "stale_snapshot", "node_detached":
		return "A ref is good until the page changes. " + look
	case "page_not_responding", "page_not_ready":
		return "Go to a page again to get away from it"
	case "expect_unmet":
		return "The step was sent, so look before you repeat it. " + look
	case "upload_path_refused":
		return "Give it one with UploadFile, and use the Path that returns"
	case "controller_busy":
		if detail == unreviewed {
			return "Look at it with Snapshot, then take control back with ResumeHandoff and Reviewed: true"
		}
		if detail != "Session is paused for handoff" {
			return ""
		}
		return "If this pause is yours, end it with ResumeHandoff; if a person is reviewing the page, wait for them"
	case "origin_not_allowed", "ssrf_private_ip_blocked":
		parsed, err := url.Parse(rawURL)
		if err != nil || parsed.Host == "" || (reason != "origin_not_allowed" && !IsLoopbackHost(parsed.Hostname())) {
			return ""
		}
		return fmt.Sprintf("To allow it, open the session with Allow: []string{%q, ...}", parsed.Scheme+"://"+parsed.Host)
	}
	return ""
}

func textOf(values ...any) string {
	for _, value := range values {
		if text, ok := value.(string); ok && text != "" {
			return text
		}
	}
	return ""
}

func throws(options map[string]any) bool {
	wanted, given := options["throwOnRefusal"].(bool)
	return wanted || !given
}

// checkDone returns an error for a step that surely did not do what was asked. One that may have says so in its receipt.
func checkDone(receipt, step map[string]any) error {
	outcome := textOf(receipt["outcome"])
	isUnknown := outcome == "action_unknown_after_dispatch" && receipt["effect"] != "refused"
	if receipt["ok"] == true || isUnknown {
		return nil
	}
	evidence, _ := receipt["evidence"].(map[string]any)
	reason := textOf(evidence["reason"], outcome)
	detail := textOf(receipt["error"], "the step failed ("+outcome+")")
	site := textOf(step["url"], receipt["url"])
	refused := ActionRefusalError{
		Reason:  reason,
		Detail:  detail,
		Receipt: receipt,
		advice:  adviceFor(reason, detail, step["target"], site),
	}
	if outcome == "egress_refused" {
		return &EgressRefusedError{refused, site}
	}
	return &refused
}

// checkArrived is the same for Goto. A page that says 404 or 403 is a page.
func checkArrived(result map[string]any, rawURL string) error {
	receipt, _ := result["receipt"].(map[string]any)
	outcome := textOf(receipt["outcome"])
	detail := textOf(receipt["detail"])
	if outcome == "egress_refused" {
		reason := textOf(receipt["refusalReason"], "origin_not_allowed")
		refused := ActionRefusalError{Reason: reason, Detail: detail, Receipt: receipt, advice: adviceFor(reason, detail, nil, rawURL)}
		return &EgressRefusedError{refused, rawURL}
	}
	// The proxy writes a page of its own when it finds no server, and says why. When the answer is a file to
	// download, Chrome gives up on the page.
	isPage := result["status"] != nil && detail == ""
	isThere := outcome == "ok" || isPage || strings.Contains(detail, "ERR_ABORTED")
	if isThere || outcome == "action_unknown_after_dispatch" {
		return nil
	}
	return &ActionRefusalError{Reason: "navigation_failed", Detail: rawURL + " did not load: " + textOf(detail, outcome), Receipt: receipt}
}
