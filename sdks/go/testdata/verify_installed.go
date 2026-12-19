//go:build ignore

// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"

	belljar "github.com/kaanarici/belljar/sdks/go"
	"github.com/kaanarici/belljar/sdks/go/v1_0"
)

func sha256File(path string) string {
	f, err := os.Open(path)
	if err != nil {
		panic(err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		panic(err)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func listDaemonsFor(tag string) []int {
	out, err := exec.Command("ps", "-axo", "pid,command").Output()
	if err != nil {
		return nil
	}
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, tag) && strings.Contains(line, "daemon") && !strings.Contains(line, "belljar-go-consumer") {
			fields := strings.Fields(line)
			if len(fields) > 0 {
				if p, err := strconv.Atoi(fields[0]); err == nil {
					pids = append(pids, p)
				}
			}
		}
	}
	return pids
}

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

func probeSharedDaemon(ctx context.Context, runtimeRoot, binaryPath string) map[string]any {
	// S1a: closing starter client keeps shared daemon alive and healthy for other clients
	rtShared := filepath.Join(runtimeRoot, "shared-kill")
	a := belljar.CreateBrowser(belljar.Options{BinaryPath: binaryPath, RuntimeDir: rtShared, AllowLoopbackEgress: true})
	b := belljar.CreateBrowser(belljar.Options{BinaryPath: binaryPath, RuntimeDir: rtShared, AllowLoopbackEgress: true})
	if _, err := a.Version(ctx); err != nil {
		panic(fmt.Sprintf("shared a.Version failed: %v", err))
	}
	pid := a.DaemonPID()
	if _, err := b.Version(ctx); err != nil {
		panic(fmt.Sprintf("shared b.Version failed: %v", err))
	}
	a.Close()
	_, errB := b.Version(ctx)
	bHealthyAfterAClose := errB == nil
	pidAliveAfterAClose := pid > 0 && belljar.IsProcessAlive(pid)
	b.Close()
	stopRes, err := belljar.StopLocalDaemon(ctx, belljar.LocalDaemonOptions{BinaryPath: binaryPath, RuntimeDir: rtShared})
	if err != nil {
		panic(fmt.Sprintf("StopLocalDaemon failed: %v", err))
	}
	time.Sleep(50 * time.Millisecond)
	pidAliveAfterStop := pid > 0 && belljar.IsProcessAlive(pid)

	// S1b: 5 concurrent dual-client starts -> 0 401s, 0 errors, 0 orphans
	runs401, runsErr, totalOrphans := 0, 0, 0
	for run := range 5 {
		rtConc := filepath.Join(runtimeRoot, fmt.Sprintf("concurrent-%d", run))
		func() {
			defer func() {
				_, _ = belljar.StopLocalDaemon(ctx, belljar.LocalDaemonOptions{BinaryPath: binaryPath, RuntimeDir: rtConc})
				time.Sleep(30 * time.Millisecond)
				if rem := listDaemonsFor(rtConc); len(rem) > 0 {
					totalOrphans += len(rem)
				}
			}()
			type outcome struct {
				status int
				pid    int
				err    error
			}
			outcomes := make([]outcome, 2)
			var wg sync.WaitGroup
			for i := range 2 {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					ep, err := belljar.ResolveOrStartLocalDaemon(ctx, belljar.LocalDaemonOptions{
						BinaryPath: binaryPath, RuntimeDir: rtConc, AllowLoopbackEgress: true,
					})
					if err != nil {
						outcomes[idx] = outcome{err: err}
						return
					}
					hc, err := belljar.NewHTTPClient(ep.Endpoint, true)
					if err != nil {
						outcomes[idx] = outcome{err: err}
						return
					}
					_, _, _, err = hc.RequestJSON(ctx, http.MethodGet, "/v1/leases/nonexistent-check", belljar.RequestOptions{
						Bearer: ep.APIKey, Timeout: 5 * time.Second,
					})
					if err == nil {
						outcomes[idx] = outcome{status: 200, pid: ep.DaemonPID}
						return
					}
					var he *belljar.HTTPError
					if errors.As(err, &he) {
						outcomes[idx] = outcome{status: he.Status, pid: ep.DaemonPID}
						return
					}
					outcomes[idx] = outcome{err: err}
				}(i)
			}
			wg.Wait()
			pidSet := map[int]bool{}
			has401, hasErr := false, false
			for _, o := range outcomes {
				if o.err != nil {
					hasErr = true
					continue
				}
				if o.status == 401 {
					has401 = true
				}
				if o.status != 200 && o.status != 404 {
					hasErr = true
				}
				if o.pid > 0 {
					pidSet[o.pid] = true
				}
			}
			if len(pidSet) != 1 {
				hasErr = true
			}
			if has401 {
				runs401++
			}
			if hasErr {
				runsErr++
			}
			if live := listDaemonsFor(rtConc); len(live) > 1 {
				totalOrphans += len(live) - 1
			}
		}()
	}

	// S1c: health-checked CLI stop never kills a reused/non-daemon PID
	rtReuse := filepath.Join(runtimeRoot, "pid-reuse")
	if err := os.MkdirAll(rtReuse, 0o700); err != nil {
		panic(err)
	}
	decoy := exec.Command("sleep", "30")
	if err := decoy.Start(); err != nil {
		panic(err)
	}
	decoyDone := make(chan error, 1)
	go func() { decoyDone <- decoy.Wait() }()
	locatorPath := filepath.Join(rtReuse, "daemon.json")
	locatorBody, _ := json.Marshal(map[string]any{
		"url": "http://127.0.0.1:1", "pid": decoy.Process.Pid, "nodeId": "fake", "bootId": "fake", "startedAtMs": 0,
	})
	if err := os.WriteFile(locatorPath, locatorBody, 0o600); err != nil {
		panic(err)
	}
	reuseRes, err := belljar.StopLocalDaemon(ctx, belljar.LocalDaemonOptions{BinaryPath: binaryPath, RuntimeDir: rtReuse})
	if err != nil {
		panic(fmt.Sprintf("reuse StopLocalDaemon failed: %v", err))
	}
	decoyAlive := belljar.IsProcessAlive(decoy.Process.Pid)
	_, statErr := os.Stat(locatorPath)
	staleRemoved := errors.Is(statErr, os.ErrNotExist)
	_ = decoy.Process.Kill()
	<-decoyDone

	return map[string]any{
		"bHealthyAfterAClose": bHealthyAfterAClose,
		"pidAliveAfterAClose": pidAliveAfterAClose,
		"stoppedByCli":        stopRes.Stopped,
		"pidAliveAfterStop":   pidAliveAfterStop,
		"concurrentRuns401":   runs401,
		"concurrentRunsErr":   runsErr,
		"concurrentOrphans":   totalOrphans,
		"reuseDecoyAlive":     decoyAlive,
		"reuseStaleRemoved":   staleRemoved,
		"reuseStopped":        reuseRes.Stopped,
	}
}

func probeStateReplyGrowth(ctx context.Context, daemonOrigin, daemonKey, fixtureOrigin string) map[string]any {
	var mu sync.Mutex
	var actBytes []int
	sawStateKey := false

	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	hc := &http.Client{Transport: tr}
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		isAct := false
		if strings.HasSuffix(r.URL.Path, "/ops") && len(body) > 0 {
			var parsed map[string]any
			if json.Unmarshal(body, &parsed) == nil && parsed["op"] == "act" {
				isAct = true
			}
		}
		outReq, _ := http.NewRequestWithContext(r.Context(), r.Method, daemonOrigin+r.URL.RequestURI(), bytes.NewReader(body))
		for k, vals := range r.Header {
			for _, v := range vals {
				outReq.Header.Add(k, v)
			}
		}
		resp, err := hc.Do(outReq)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		defer resp.Body.Close()
		respBytes, _ := io.ReadAll(resp.Body)
		if isAct {
			mu.Lock()
			actBytes = append(actBytes, len(respBytes))
			var decoded map[string]any
			if json.Unmarshal(respBytes, &decoded) == nil {
				if _, ok := decoded["state"]; ok {
					sawStateKey = true
				}
			}
			mu.Unlock()
		}
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(respBytes)
	}))
	defer proxySrv.Close()

	browser := belljar.CreateBrowser(belljar.Options{Endpoint: proxySrv.URL, APIKey: daemonKey})
	defer browser.Close()
	sess, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{fixtureOrigin}, TTLMs: 120_000})
	if err != nil {
		panic(fmt.Sprintf("state growth open failed: %v", err))
	}
	defer func() { _ = sess.Close(ctx, "client_ended") }()
	if _, err := sess.Goto(ctx, fixtureOrigin+"/form", nil); err != nil {
		panic(err)
	}
	snap, err := sess.Snapshot(ctx, belljar.SnapshotCatalogInput{})
	if err != nil {
		panic(err)
	}
	var btnRef string
	for _, raw := range snap["nodes"].(map[string]any) {
		n := raw.(map[string]any)
		if n["name"] == "Increment" {
			btnRef = n["ref"].(string)
		}
	}
	for range 40 {
		if _, err := sess.Act(ctx, map[string]any{"op": "click", "target": btnRef}, nil); err != nil {
			panic(err)
		}
	}
	firstB, lastB := actBytes[0], actBytes[len(actBytes)-1]
	growthPct := math.Round((float64(lastB-firstB)/float64(firstB)*100.0)*10000) / 10000
	return map[string]any{
		"count":       len(actBytes),
		"firstBytes":  firstB,
		"lastBytes":   lastB,
		"growthPct":   growthPct,
		"sawStateKey": sawStateKey,
	}
}

func main() {
	fixtureOrigin := flag.String("fixture-origin", "", "")
	daemonOrigin := flag.String("daemon-origin", "", "")
	daemonKey := flag.String("daemon-key", "", "")
	routerOrigin := flag.String("router-origin", "", "")
	routerKey := flag.String("router-key", "", "")
	runtimeDir := flag.String("runtime-dir", "", "")
	binaryPath := flag.String("binary-path", "", "")
	expectedBinSha := flag.String("expected-binary-sha256", "", "")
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

	resolvedBin := *binaryPath
	if resolvedBin == "" {
		found, err := exec.LookPath("belljar")
		if err != nil {
			panic(err)
		}
		resolvedBin = found
	}
	if realBin, err := filepath.EvalSymlinks(resolvedBin); err == nil {
		resolvedBin = realBin
	}
	binSha := sha256File(resolvedBin)
	if *expectedBinSha != "" && binSha != *expectedBinSha {
		panic(fmt.Sprintf("pinned binary sha256 mismatch: got %s, expected %s", binSha, *expectedBinSha))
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
			opts.BinaryPath = resolvedBin
			opts.StopDaemonOnClose = belljar.Ptr(true)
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
		panic(fmt.Sprintf("local daemon PID %d still alive after StopDaemonOnClose=true", localDaemonPID))
	}

	report := map[string]any{
		"moduleVersion":         modVersion,
		"catalogVersion":        belljar.CatalogClientVersion,
		"pinnedBinaryPath":      resolvedBin,
		"pinnedBinarySha256":    binSha,
		"localDaemonPidStopped": localDaemonPID,
		"sharedDaemon":          probeSharedDaemon(ctx, *runtimeDir, resolvedBin),
		"stateGrowth":           probeStateReplyGrowth(ctx, *daemonOrigin, *daemonKey, *fixtureOrigin),
		"tiers":                 tiersOut,
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(report); err != nil {
		panic(err)
	}
}
