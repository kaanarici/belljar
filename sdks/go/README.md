# Belljar Go SDK

Go client for Belljar sessions, covering snapshots, watching page changes, navigation, actions, tabs, screenshots, human handoff, downloads and uploads, encrypted profiles, live view grants, and CDP endpoint grants.
Zero third-party runtime dependencies (Go 1.22+ standard library only).

## Install

```bash
go get github.com/kaanarici/belljar/sdks/go
```

For local sessions, make sure the compiled `belljar` binary is on `PATH` (or pass `BinaryPath` / set `BELLJAR_BIN`).

## Usage

```go
package main

import (
	"context"
	"fmt"
	"log"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func main() {
	ctx := context.Background()
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()

	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"https://news.ycombinator.com"}})
	if err != nil {
		log.Fatal(err)
	}
	defer session.Close(ctx, "client_ended")

	if _, err := session.Goto(ctx, "https://news.ycombinator.com", nil); err != nil {
		log.Fatal(err)
	}
	snap, err := session.Snapshot(ctx, belljar.SnapshotCatalogInput{IncludeProvenance: belljar.Ptr(true)})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(snap["tree"])

	// A step names its target as the page does. The error says when it was refused or failed.
	more := map[string]any{"op": "click", "target": map[string]any{"role": "link", "name": "More"}}
	if _, err := session.Act(ctx, more, nil); err != nil {
		log.Fatal(err)
	}
	// Also: {"op": "drag", "target": "#card", "to": "#done"}, "button": "right", "count": 2,
	// "modifiers": []string{"Shift"}, a point {"x": 420, "y": 130} as a target, and {"op": "reload"}

	// Tabs and screenshots
	tab2, err := session.OpenTab(ctx, "https://news.ycombinator.com/newest")
	if err != nil {
		log.Fatal(err)
	}
	shot, err := session.Screenshot(ctx)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(shot.Format, shot.Bytes, shot.SHA256)
	_ = session.CloseTab(ctx, tab2.TargetID)

	initial, err := session.WatchPoll(ctx, belljar.WatchCatalogInput{After: belljar.Ptr(0), WaitMs: belljar.Ptr(0)})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(initial["cursor"], len(initial["events"].([]any)))
}
```

`Goto` and `Act` return an `*ActionRefusalError` for a step that was refused or failed, beside the receipt. Its text says what to do next, and `Reason` is a code such as `target_not_found` or `origin_not_allowed`. A step that may have worked is no error: its receipt has the `effect` `unverifiable` or `suspected_noop`. A loop that hands every receipt to a model passes `map[string]any{"throwOnRefusal": false}`. A click that opens a tab names it in `receipt["openedTab"]`.

Start a server on your own machine, or point at a router:

```bash
BELLJAR_DAEMON_API_KEY=dev-secret belljar daemon --port 8790
```

Log in once and save it, then open later sessions already signed in. The server keeps saved logins encrypted in `~/.belljar/profiles`, with their key beside them, so anyone who can read both files can use the logins. [Saved logins](../../docs/DEPLOYMENT.md#saved-logins) says how to keep the key elsewhere, and what to do behind a router.

```go
browser := belljar.CreateBrowser(belljar.Options{
	Endpoint: "http://127.0.0.1:8790",
	APIKey:   "dev-secret",
})
defer browser.Close()
site := []string{"https://example.com"}

first, err := browser.Open(ctx, belljar.OpenOptions{Allow: site})
if err != nil {
	log.Fatal(err)
}
if _, err := first.Goto(ctx, site[0], nil); err != nil {
	log.Fatal(err)
}
// Sign in here, then keep the login. A session with nothing to keep is refused.
if _, err := first.SaveProfile(ctx, belljar.SaveProfileOptions{ProfileID: "acct", AllowedOrigins: site}); err != nil {
	log.Fatal(err)
}
_ = first.Close(ctx, "client_ended")

session, err := browser.Open(ctx, belljar.OpenOptions{
	Allow:   site,
	Profile: &belljar.ProfileOptions{ProfileID: "acct", AllowedOrigins: site},
})
if err != nil {
	log.Fatal(err)
}
defer session.Close(ctx, "client_ended")

_, _ = session.Goto(ctx, site[0], nil) // already signed in
_, _ = session.Upload(ctx, "hello.txt", strings.NewReader("hello")) // or an open *os.File, up to 100 MiB
live, _ := session.CreateLiveViewGrant(ctx, belljar.LiveViewGrantOptions{Mode: "watch", TTLMs: 30_000})
_, _ = session.FetchLiveFrame(ctx, live.Token)
cdp, _ := session.CreateCdpGrant(ctx, belljar.CdpGrantOptions{Scope: "cdp_owner", TTLMs: 30_000})
fmt.Println(cdp.DiscoveryURL, cdp.WSURL)
_, _ = session.PauseHandoff(ctx, "manual")
_, _ = session.ResumeHandoff(ctx, belljar.HandoffResumeOptions{Reviewed: true})
```

`Goto` returns an `*EgressRefusedError` when the session may not reach the site, and waits up to 30 s for a page. `DownloadTo` streams a download into any `io.Writer`. A session lasts 5 minutes unless you set `TTLMs` (at most 24 hours; it ends sooner after 30 minutes without use). An interactive live view link keeps the session alive for its own `TTLMs`.

## When the connection breaks

A session is yours until the server says it is gone. `Open` and `Close` ask again, under the same key, when an answer is lost. `browser.Close()` ends every session it opened and returns `*SessionsLeftOpenError` if one may still be open; call it again to try again. A session is ended even if its context is over.

When the context of an action ends, or its answer is lost, the client asks the server whether it had begun. If not, it never will, and you get the context's error or a retryable `network_error`. If it had begun, or nobody can say, you get an `*HTTPError` with code `action_unknown_after_dispatch`: look at the page before you repeat it. `session.ProfileVersion` is the version of the saved profile it was opened with.
