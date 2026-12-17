# Belljar Go SDK

Generated Go client for Belljar's unified operation catalog (`snapshot` and `watch`).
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

	initial, err := session.WatchPoll(ctx, belljar.WatchCatalogInput{After: belljar.Ptr(0), WaitMs: belljar.Ptr(0)})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(initial["cursor"], len(initial["events"].([]any)))
}
```

For an explicit daemon or routed fleet endpoint:

```go
browser := belljar.CreateBrowser(belljar.Options{
	Endpoint: "http://127.0.0.1:8787",
	APIKey:   "...",
})
```
