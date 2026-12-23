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
	"time"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func main() {
	browser := belljar.CreateBrowser(belljar.Options{Endpoint: os.Args[1], APIKey: os.Args[2]})
	var session *belljar.BrowserSession
	press := map[string]any{"op": "press", "key": "Enter"}
	lines := bufio.NewScanner(os.Stdin)
	for lines.Scan() {
		ctx, cancel := context.WithCancel(context.Background())
		var err error
		switch lines.Text() {
		case "open":
			session, err = browser.Open(ctx, belljar.OpenOptions{})
		case "open-briefly":
			brief, done := context.WithTimeout(ctx, 300*time.Millisecond)
			session, err = browser.Open(brief, belljar.OpenOptions{})
			done()
		case "act":
			_, err = session.Act(ctx, press, nil)
		case "act-cancelled":
			cancel()
			_, err = session.Act(ctx, press, nil)
		case "end":
			err = session.Close(ctx, "")
		case "end-cancelled":
			cancel()
			err = session.Close(ctx, "")
		case "close":
			err = browser.Close()
		}
		cancel()
		said := map[string]any{"ok": err == nil}
		if err != nil {
			said["error"] = err.Error()
			said["isCancelled"] = errors.Is(err, context.Canceled)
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
