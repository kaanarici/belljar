//go:build ignore

// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"

	belljar "github.com/kaanarici/belljar/sdks/go"
	"github.com/kaanarici/belljar/sdks/go/v1_0"
)

func mustInt(v any, label string) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		panic(fmt.Sprintf("expected numeric %s, got %T (%v)", label, v, v))
	}
}

func probePage(ctx context.Context, browser *belljar.Belljar, origin, pagePath, buttonLabel, expectedAfter string) map[string]any {
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{origin}, TTLMs: 60_000})
	if err != nil {
		panic(fmt.Sprintf("open failed: %v", err))
	}
	defer func() { _ = session.Close(ctx, "client_ended") }()

	if _, err := session.Goto(ctx, origin+pagePath, nil); err != nil {
		panic(fmt.Sprintf("goto %s failed: %v", pagePath, err))
	}
	snap, err := session.Snapshot(ctx, belljar.SnapshotCatalogInput{IncludeProvenance: belljar.Ptr(true)})
	if err != nil {
		panic(fmt.Sprintf("snapshot failed: %v", err))
	}
	ownerSnapID := mustInt(snap["snapshotId"], "snapshotId")

	w0, err := session.WatchPoll(ctx, belljar.WatchCatalogInput{After: belljar.Ptr(0), WaitMs: belljar.Ptr(0)})
	if err != nil {
		panic(fmt.Sprintf("watchPoll initial failed: %v", err))
	}
	events0, _ := w0["events"].([]any)
	if len(events0) == 0 {
		panic(fmt.Sprintf("expected initial watch event, got %v", w0))
	}
	initEv, _ := events0[0].(map[string]any)
	if initEv["kind"] != "initial" {
		panic(fmt.Sprintf("expected initial watch event, got %v", initEv))
	}
	initTree, _ := initEv["tree"].(string)
	if !strings.Contains(initTree, "@w") {
		panic(fmt.Sprintf("expected @w refs in watch initial tree: %v", initEv))
	}

	var btnRef string
	nodes, _ := snap["nodes"].(map[string]any)
	for _, rawNode := range nodes {
		node, _ := rawNode.(map[string]any)
		if name, _ := node["name"].(string); name == buttonLabel {
			btnRef, _ = node["ref"].(string)
			break
		}
	}
	if btnRef == "" {
		panic(fmt.Sprintf("button %q not found in snapshot nodes", buttonLabel))
	}

	if _, err := session.Act(ctx, map[string]any{"op": "click", "target": btnRef}, nil); err != nil {
		panic(fmt.Sprintf("click %s failed: %v", buttonLabel, err))
	}
	cursor0 := mustInt(w0["cursor"], "w0.cursor")
	w1, err := session.WatchPoll(ctx, belljar.WatchCatalogInput{
		After:          belljar.Ptr(cursor0),
		WaitMs:         belljar.Ptr(1500),
		PollIntervalMs: belljar.Ptr(25),
		DebounceMs:     belljar.Ptr(0),
	})
	if err != nil {
		panic(fmt.Sprintf("watchPoll diff failed: %v", err))
	}
	var diffs []string
	if events1, ok := w1["events"].([]any); ok {
		for _, raw := range events1 {
			ev, _ := raw.(map[string]any)
			if ev["kind"] == "diff" {
				if d, ok := ev["diff"].(string); ok {
					diffs = append(diffs, d)
				}
			}
		}
	}
	watchDiff := strings.Join(diffs, "\n")
	if !strings.Contains(watchDiff, expectedAfter) {
		panic(fmt.Sprintf("expected %q in watch diff, got %v", expectedAfter, w1))
	}

	snapAfter, err := session.Snapshot(ctx, belljar.SnapshotCatalogInput{Diff: belljar.Ptr(false)})
	if err != nil {
		panic(fmt.Sprintf("snapshot after failed: %v", err))
	}
	afterSnapID := mustInt(snapAfter["snapshotId"], "snapAfter.snapshotId")
	if afterSnapID < ownerSnapID+1 {
		panic(fmt.Sprintf("expected snapshotId >= %d, got %d", ownerSnapID+1, afterSnapID))
	}

	return map[string]any{
		"tree":               snap["tree"],
		"provenance":         snap["provenance"],
		"watchInitialKind":   initEv["kind"],
		"watchInitialCursor": w0["cursor"],
		"watchDiff":          watchDiff,
		"watchDiffCursor":    w1["cursor"],
		"ownerSnapshotId":    ownerSnapID,
		"afterSnapshotId":    afterSnapID,
	}
}

func probeNegotiation(ctx context.Context, browser *belljar.Belljar, origin string) map[string]any {
	ver, err := browser.Version(ctx)
	if err != nil {
		panic(fmt.Sprintf("version failed: %v", err))
	}
	out := map[string]any{"version": ver}

	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{origin}, TTLMs: 60_000})
	if err != nil {
		panic(fmt.Sprintf("open negotiation failed: %v", err))
	}
	defer func() { _ = session.Close(ctx, "client_ended") }()

	if _, err := session.Goto(ctx, origin+"/form", nil); err != nil {
		panic(fmt.Sprintf("goto /form failed: %v", err))
	}

	snapV10, err := session.CatalogV10.Snapshot(ctx, v1_0.SnapshotCatalogInput{Interactive: belljar.Ptr(true)})
	if err != nil {
		panic(fmt.Sprintf("v1.0 snapshot failed: %v", err))
	}
	w0V10, err := session.CatalogV10.Watch(ctx, v1_0.WatchCatalogInput{After: belljar.Ptr(0), WaitMs: belljar.Ptr(0)})
	if err != nil {
		panic(fmt.Sprintf("v1.0 watch failed: %v", err))
	}
	treeV10, _ := snapV10["tree"].(string)
	eventsV10, _ := w0V10["events"].([]any)
	out["v10SnapshotOk"] = treeV10 != ""
	out["v10WatchOk"] = len(eventsV10) > 0

	unsupported := make(map[string]int)
	for _, badVer := range []string{"0.9", "1.2", "2.0", ""} {
		_, err := session.Transport.CallOp(ctx, "snapshot", map[string]any{}, &belljar.CallOpOptions{
			CatalogVersion: belljar.Ptr(badVer),
		})
		if err == nil {
			unsupported[badVer] = 200
			continue
		}
		var catErr *belljar.CatalogOpError
		if !errors.As(err, &catErr) {
			panic(fmt.Sprintf("expected CatalogOpError for version %q, got %T: %v", badVer, err, err))
		}
		if catErr.Code != "version_unsupported" || catErr.Retryable {
			panic(fmt.Sprintf("bad error for version %q: code=%s retryable=%v", badVer, catErr.Code, catErr.Retryable))
		}
		unsupported[badVer] = catErr.Status
	}
	out["unsupportedStatuses"] = unsupported

	_, err = session.Transport.CallOp(ctx, "snapshot", map[string]any{"includeProvenance": true}, &belljar.CallOpOptions{
		CatalogVersion: belljar.Ptr("1.0"),
	})
	if err == nil {
		out["v11FieldUnderV10Status"] = 200
	} else {
		var catErr *belljar.CatalogOpError
		if !errors.As(err, &catErr) {
			panic(fmt.Sprintf("expected CatalogOpError for includeProvenance under 1.0, got %v", err))
		}
		out["v11FieldUnderV10Status"] = catErr.Status
		out["v11FieldUnderV10Code"] = catErr.Code
	}

	_, err = session.Transport.CallOp(ctx, "watch", map[string]any{"cursor": 0}, &belljar.CallOpOptions{
		CatalogVersion: belljar.Ptr("1.1"),
	})
	if err == nil {
		out["unknownFieldStatus"] = 200
	} else {
		var catErr *belljar.CatalogOpError
		if !errors.As(err, &catErr) {
			panic(fmt.Sprintf("expected CatalogOpError for watch.cursor, got %v", err))
		}
		out["unknownFieldStatus"] = catErr.Status
		out["unknownFieldCode"] = catErr.Code
	}
	return out
}

func main() {
	fixtureOrigin := flag.String("fixture-origin", "", "")
	daemonOrigin := flag.String("daemon-origin", "", "")
	daemonKey := flag.String("daemon-key", "", "")
	routerOrigin := flag.String("router-origin", "", "")
	routerKey := flag.String("router-key", "", "")
	runtimeDir := flag.String("runtime-dir", "", "")
	binaryPath := flag.String("binary-path", "", "")
	flag.Parse()

	ctx := context.Background()
	modVersion := ""
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range info.Deps {
			if dep.Path == "github.com/kaanarici/belljar/sdks/go" {
				modVersion = dep.Version
			}
		}
	}

	tiersOut := make(map[string]any)
	var localDaemonPID int

	type tierSpec struct {
		name     string
		endpoint string
		apiKey   string
	}
	tiers := []tierSpec{
		{name: "local"},
		{name: "daemon", endpoint: *daemonOrigin, apiKey: *daemonKey},
		{name: "routed", endpoint: *routerOrigin, apiKey: *routerKey},
	}

	for _, tier := range tiers {
		var opts belljar.Options
		if tier.endpoint == "" {
			opts.RuntimeDir = filepath.Join(*runtimeDir, "local-rt")
			opts.AllowLoopbackEgress = true
			opts.BinaryPath = *binaryPath
		} else {
			opts.Endpoint = tier.endpoint
			opts.APIKey = tier.apiKey
		}
		func() {
			browser := belljar.CreateBrowser(opts)
			defer browser.Close()
			form := probePage(ctx, browser, *fixtureOrigin, "/form", "Increment", "count=1")
			changed := probePage(ctx, browser, *fixtureOrigin, "/changed", "Mutate", "rev=1")
			tierRes := map[string]any{"form": form, "changed": changed}
			if tier.name == "daemon" || tier.name == "routed" {
				tierRes["negotiation"] = probeNegotiation(ctx, browser, *fixtureOrigin)
			}
			if tier.name == "local" {
				localDaemonPID = browser.DaemonPID()
			}
			tiersOut[tier.name] = tierRes
		}()
	}

	if localDaemonPID > 0 && belljar.IsProcessAlive(localDaemonPID) {
		panic(fmt.Sprintf("local daemon PID %d still alive after browser.Close()", localDaemonPID))
	}

	report := map[string]any{
		"moduleVersion":         modVersion,
		"catalogVersion":        belljar.CatalogClientVersion,
		"localDaemonPidStopped": localDaemonPID,
		"tiers":                 tiersOut,
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(report); err != nil {
		panic(err)
	}
}
