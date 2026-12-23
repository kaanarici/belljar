# Belljar for Go

The [ten jobs](../../README.md#ten-jobs) in Go 1.22 or later, with nothing but the standard library. Steps are the same JSON as in [every other client](../../docs/STEPS.md), and [CI runs these samples](../../tests/readme-examples.test.ts), too.

```bash
go get github.com/kaanarici/belljar/sdks/go
```

The first session starts a private server that ends a minute after the last one. Built in a clone, that needs [Bun](https://bun.sh); elsewhere, the `belljar` program on `PATH` or in `BELLJAR_BIN`.

## 1. Read a page

Start the practice shop with `bun run shop` in another terminal.

```go
package main

import (
	"context"
	"fmt"
	"log"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func must[T any](value T, err error) T {
	if err != nil {
		log.Fatal(err)
	}
	return value
}

func main() {
	ctx, shop := context.Background(), "http://127.0.0.1:4000"
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()
	session := must(browser.Open(ctx, belljar.OpenOptions{Allow: []string{shop}}))
	defer session.Close(ctx, "")

	must(session.Goto(ctx, shop, nil))
	fmt.Println(must(session.Snapshot(ctx, belljar.SnapshotCatalogInput{}))["tree"])
}
```

```text
page "Practice shop" (http://127.0.0.1:4000/)
...
  text "[Desk lamp @e5 /item/lamp] $49"
...
```

**The other samples go below the `defer session.Close` line.** `must` ends the program at the first error, which is right for a sample.

## 2. Fill in a form

```go
must(session.Goto(ctx, shop+"/order", nil))
must(session.Act(ctx, map[string]any{"op": "fill", "target": map[string]any{"name": "Name"}, "value": "Ada"}, nil))
must(session.Act(ctx, map[string]any{"op": "click", "target": map[string]any{"name": "Send"}}, nil))
fmt.Println(must(session.Act(ctx, map[string]any{"op": "extract", "selector": "h1"}, nil))["value"]) // Thank you, Ada
```

## 3. and 4. Sign in without showing the password, and stay signed in

```go
mine := must(browser.Open(ctx, belljar.OpenOptions{Allow: []string{shop}, Profile: "acct"}))
must(mine.Goto(ctx, shop+"/account", nil))
if mine.Profile.IsNew() {
	must(mine.RegisterSecret(ctx, "pw", os.Getenv("PW"), belljar.SecretOptions{AllowedOrigins: []string{shop}}))
	for _, step := range []map[string]any{
		{"op": "fill", "target": map[string]any{"name": "User"}, "value": "ada"},
		{"op": "fill", "target": map[string]any{"name": "Password"}, "secret": "pw"},
		{"op": "click", "target": map[string]any{"role": "button", "name": "Sign in"}},
	} {
		must(mine.Act(ctx, step, nil))
	}
	must(mine.SaveProfile(ctx, belljar.SaveProfileOptions{}))
}
fmt.Println(must(mine.Act(ctx, map[string]any{"op": "extract", "selector": "h1"}, nil))["value"]) // Hello, ada
```

Run it with `PW="correct horse 9"`. [What is hidden, and where logins are kept](../../docs/LOGINS.md).

## 5. Upload and download

```go
if err := os.WriteFile("resume.txt", []byte("my resume"), 0o600); err != nil {
	log.Fatal(err)
}
must(session.Goto(ctx, shop+"/files", nil))
resume := must(session.UploadFile(ctx, "resume.txt"))
must(session.Act(ctx, map[string]any{"op": "upload", "target": map[string]any{"name": "Resume"}, "files": []string{resume.Path}}, nil))
must(session.Act(ctx, map[string]any{"op": "click", "target": map[string]any{"name": "Get CSV"}}, nil))
file := must(session.WaitForDownload(ctx, 0)) // each call returns the next one
fmt.Println(file.Filename, must(session.DownloadFile(ctx, file.Filename, "./report.csv", belljar.SaveOptions{Replace: true})).Bytes) // report.csv 17
```

`Upload` takes any `io.Reader`. Both directions stream, up to 100 MiB.

## 6. and 7. With your own model

Not in Go. Use [TypeScript, the shell or MCP](../../docs/AGENT-TOOLS.md#with-your-own-model). In a loop of your own, pass `map[string]any{"throwOnRefusal": false}` to `Act` and hand every receipt to your model.

## 8. Ask a person

```go
must(session.Goto(ctx, shop+"/pay", nil))
must(session.PauseHandoff(ctx, "manual"))
live := must(session.CreateLiveViewGrant(ctx, belljar.LiveViewGrantOptions{Mode: "interactive", TTLMs: 300_000}))
fmt.Println("Pay at", live.URL, "and press Enter here") // Pay at http://127.0.0.1:... and press Enter here
fmt.Scanln()
fmt.Println(must(session.ResumeHandoff(ctx, belljar.HandoffResumeOptions{Reviewed: true})).State) // resumed
```

## 9. Give the browser to another program

```go
cdp := must(session.CreateCdpGrant(ctx, belljar.CdpGrantOptions{Scope: "cdp_owner", TTLMs: 30_000}))
fmt.Println(cdp.WSURL) // ws://127.0.0.1:...
```

Any program that speaks Chrome's DevTools protocol can connect there. `Compatibility: "playwright"` is for Playwright.

## 10. Run it on a server

Set `BELLJAR_ENDPOINT` and `BELLJAR_API_KEY`. The program stays the same. [Start one](../../README.md#10-run-it-on-a-server).

## When a step is refused

```go
_, err := session.Goto(ctx, "https://example.com", nil)
var refused *belljar.ActionRefusalError
if errors.As(err, &refused) {
	fmt.Println(refused.Reason) // origin_not_allowed
}
```

The error says what to do next, and comes beside the receipt. A step that may have worked is no error: [every outcome](../../docs/STEPS.md#did-it-work). `browser.Close()` returns `*SessionsLeftOpenError` when a server doesn't say that a session has ended; call it again to try again. When a step gets no answer and may have begun, you get an `*HTTPError` with the code `action_unknown_after_dispatch`: look at the page before you repeat it. A session is ended even if its context is over.
