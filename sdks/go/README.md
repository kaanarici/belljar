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

	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"https://example.com"}})
	if err != nil {
		log.Fatal(err)
	}
	defer session.Close(ctx, "client_ended")

	if _, err := session.Goto(ctx, "https://example.com", nil); err != nil {
		log.Fatal(err)
	}
	snap, err := session.Snapshot(ctx, belljar.SnapshotCatalogInput{IncludeProvenance: belljar.Ptr(true)})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(snap["tree"])

	// Tabs and screenshots
	tab2, err := session.OpenTab(ctx, "https://example.com/about")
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

For an explicit daemon or routed fleet endpoint (with profiles, files, handoff, live view, and CDP grants):

```go
browser := belljar.CreateBrowser(belljar.Options{
	Endpoint: "http://127.0.0.1:8787",
	APIKey:   "...",
})
defer browser.Close()

session, err := browser.Open(ctx, belljar.OpenOptions{
	Allow: []string{"https://example.com"},
	Profile: &belljar.ProfileOptions{
		ProfileID:      "acct",
		AllowedOrigins: []string{"https://example.com"},
	},
})
if err != nil {
	log.Fatal(err)
}
defer session.Close(ctx, "client_ended")

_, _ = session.Upload(ctx, "hello.txt", []byte("hello"))
_, _ = session.SaveProfile(ctx, belljar.SaveProfileOptions{
	ProfileID:      "acct",
	AllowedOrigins: []string{"https://example.com"},
})
live, _ := session.CreateLiveViewGrant(ctx, belljar.LiveViewGrantOptions{Mode: "watch", TTLMs: 30_000})
_, _ = session.FetchLiveFrame(ctx, live.Token)
cdp, _ := session.CreateCdpGrant(ctx, belljar.CdpGrantOptions{Scope: "cdp_owner", TTLMs: 30_000})
fmt.Println(cdp.DiscoveryURL, cdp.WSURL)
_, _ = session.PauseHandoff(ctx, "manual")
_, _ = session.ResumeHandoff(ctx, belljar.HandoffResumeOptions{Reviewed: true})
```

## When the connection breaks

A session is yours until the server says it is gone. `Open` and `Close` ask again, under the same key, when an answer is lost. `browser.Close()` ends every session it opened and returns `*SessionsLeftOpenError` if one may still be open; call it again to try again. A session is ended even if its context is over.

When the context of an action ends, or its answer is lost, the client asks the server whether it had begun. If not, it never will, and you get the context's error or a retryable `network_error`. If it had begun, or nobody can say, you get an `*HTTPError` with code `action_unknown_after_dispatch`: look at the page before you repeat it. `session.ProfileVersion` is the version of the saved profile it was opened with.
