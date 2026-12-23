// SPDX-License-Identifier: Apache-2.0

// Does what it is told on stdin, one word a line, and says how that went. packages/sdk/test/ownership.test.ts
// runs the same commands through every client.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func main() {
	browser := belljar.CreateBrowser(belljar.Options{Endpoint: os.Args[1], APIKey: os.Args[2]})
	var session *belljar.BrowserSession
	profileVersion := 0
	press := map[string]any{"op": "press", "key": "Enter"}
	click := map[string]any{"op": "click", "target": "#go"}
	lines := bufio.NewScanner(os.Stdin)
	for lines.Scan() {
		ctx, cancel := context.WithCancel(context.Background())
		var err error
		var receipt map[string]any
		word, given, _ := strings.Cut(lines.Text(), " ")
		ttlMs := 0
		if word == "open-for" {
			ttlMs, err = strconv.Atoi(given)
			word = "open"
		}
		switch word {
		case "step":
			var step map[string]any
			if err = json.Unmarshal([]byte(given), &step); err == nil {
				receipt, err = session.Act(ctx, step, nil)
			}
		case "open":
			session, err = browser.Open(ctx, belljar.OpenOptions{Allow: os.Args[3:], TTLMs: ttlMs})
		case "open-with-profile":
			session, err = browser.Open(ctx, belljar.OpenOptions{Profile: &belljar.ProfileOptions{ProfileID: "work"}})
			if err == nil {
				profileVersion = session.ProfileVersion
			}
		case "open-briefly":
			brief, done := context.WithTimeout(ctx, 300*time.Millisecond)
			session, err = browser.Open(brief, belljar.OpenOptions{})
			done()
		case "act":
			_, err = session.Act(ctx, press, nil)
		case "act-cancelled":
			cancel()
			_, err = session.Act(ctx, press, nil)
		case "click-briefly":
			brief, done := context.WithTimeout(ctx, 500*time.Millisecond)
			_, err = session.Act(brief, click, nil)
			done()
		case "click":
			_, err = session.Act(ctx, click, nil)
		case "end":
			err = session.Close(ctx, "")
		case "end-cancelled":
			cancel()
			err = session.Close(ctx, "")
		case "close":
			err = browser.Close()
		}
		cancel()
		said := map[string]any{"ok": err == nil, "profileVersion": profileVersion, "receipt": receipt}
		if err != nil {
			said["error"] = err.Error()
			said["isCancelled"] = errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
			var left *belljar.SessionsLeftOpenError
			if errors.As(err, &left) {
				said["code"], said["retryable"] = "sessions_left_open", true
			}
			var refusal *belljar.HTTPError
			if left == nil && errors.As(err, &refusal) {
				said["code"] = refusal.Code
				said["retryable"] = refusal.Retryable
			}
		}
		raw, _ := json.Marshal(said)
		fmt.Println(string(raw))
	}
}
