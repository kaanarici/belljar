// SPDX-License-Identifier: Apache-2.0
// Code generated from scripts/catalog-gen-daemon.ts (CLI browse-state.ts protocol). DO NOT EDIT.

package belljar

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	daemonLockFile           = "daemon.lock"
	daemonLocatorFile        = "daemon.json"
	daemonKeyFile            = "daemon.key"
	daemonJournalFile        = "daemon-journal.sqlite"
	daemonOwnerDir           = "o"
	daemonHealthPath         = "/v1/health"
	daemonLockTimeout        = 20000 * time.Millisecond
	daemonLockRetry          = 30 * time.Millisecond
	daemonStaleEmptyLockAge  = 2000 * time.Millisecond
	daemonDefaultIdleMs      = 60000
	daemonStartupTimeout     = 15000 * time.Millisecond
	daemonStartupPoll        = 40 * time.Millisecond
	daemonStopGrace          = 13000 * time.Millisecond
	daemonStopCommandTimeout = 20000 * time.Millisecond
	daemonNoProxyValue       = "127.0.0.1,localhost"
	envRuntimeDir            = "BELLJAR_RUNTIME_DIR"
	envHome                  = "BELLJAR_HOME"
	envXdgRuntimeDir         = "XDG_RUNTIME_DIR"
	envBin                   = "BELLJAR_BIN"
	envAllowLoopbackEgress   = "BELLJAR_ALLOW_LOOPBACK_EGRESS"
	envIdleShutdownMs        = "BELLJAR_DAEMON_IDLE_MS"
	envSessionOwners         = "BELLJAR_SESSION_OWNERS"
)

type CLIDaemonStopResult struct {
	OK      bool `json:"ok"`
	Stopped bool `json:"stopped"`
	PID     int  `json:"pid,omitempty"`
	Forced  bool `json:"forced,omitempty"`
	Stale   bool `json:"stale"`
}

func IsProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	if err == nil || errors.Is(err, syscall.EPERM) {
		return true
	}
	return false
}

func withDaemonLock(ctx context.Context, runtimeDir string, timeout time.Duration, fn func() error) error {
	if err := os.MkdirAll(runtimeDir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(runtimeDir, 0o700)
	lockPath := filepath.Join(runtimeDir, daemonLockFile)
	if timeout <= 0 {
		timeout = daemonLockTimeout
	}
	deadline := time.Now().Add(timeout)
	var lockFile *os.File
	for time.Now().Before(deadline) {
		if err := ctx.Err(); err != nil {
			return err
		}
		f, err := os.OpenFile(lockPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			_, _ = f.WriteString(strconv.Itoa(os.Getpid()) + "\n")
			lockFile = f
			break
		}
		if !errors.Is(err, os.ErrExist) {
			return err
		}
		if rawBytes, readErr := os.ReadFile(lockPath); readErr == nil {
			raw := strings.TrimSpace(string(rawBytes))
			if raw != "" {
				if ownerPID, parseErr := strconv.Atoi(raw); parseErr == nil && ownerPID > 0 && !IsProcessAlive(ownerPID) {
					_ = os.Remove(lockPath)
					continue
				}
			} else if st, statErr := os.Stat(lockPath); statErr == nil && time.Since(st.ModTime()) >= daemonStaleEmptyLockAge {
				_ = os.Remove(lockPath)
				continue
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(daemonLockRetry):
		}
	}
	if lockFile == nil {
		return fmt.Errorf("timed out waiting for lock %s", lockPath)
	}
	defer func() {
		_ = lockFile.Close()
		_ = os.Remove(lockPath)
	}()
	return fn()
}

func cleanLocalDaemonEnv(baseEnv []string) []string {
	out := make([]string, 0, len(baseEnv)+2)
	for _, entry := range baseEnv {
		key, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		lower := strings.ToLower(key)
		if lower == "http_proxy" || lower == "https_proxy" || lower == "all_proxy" || lower == "no_proxy" {
			continue
		}
		out = append(out, entry)
	}
	out = append(out, "NO_PROXY="+daemonNoProxyValue, "no_proxy="+daemonNoProxyValue)
	return out
}

func buildDaemonStartArgs(idleMs int, keyPath, locatorPath, journalPath string, allowLoopback bool) []string {
	args := []string{
		"daemon", "--host", "127.0.0.1", "--port", "0", "--backend", "local", "--warm-pool", "0",
		"--idle-shutdown-ms", strconv.Itoa(idleMs),
		"--api-key-file", keyPath,
		"--locator-file", locatorPath,
		"--journal-db", journalPath,
	}
	if allowLoopback {
		args = append(args, "--allow-loopback-egress")
	}
	if os.Getenv(envSessionOwners) == "1" {
		args = append(args, "--owner-dir", filepath.Join(filepath.Dir(locatorPath), daemonOwnerDir))
	}
	return args
}

func runCLIDaemonStop(ctx context.Context, binary, runtimeDir string, baseEnv []string, timeout time.Duration) (CLIDaemonStopResult, error) {
	if timeout <= 0 {
		timeout = daemonStopCommandTimeout
	}
	stopCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(stopCtx, binary, "daemon", "stop", "--json")
	cleaned := cleanLocalDaemonEnv(baseEnv)
	env := make([]string, 0, len(cleaned)+1)
	prefix := envRuntimeDir + "="
	for _, entry := range cleaned {
		if strings.HasPrefix(entry, prefix) {
			continue
		}
		env = append(env, entry)
	}
	env = append(env, prefix+runtimeDir)
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = strings.TrimSpace(stdout.String())
		}
		return CLIDaemonStopResult{}, fmt.Errorf("belljar daemon stop failed: %w: %s", err, detail)
	}
	var res CLIDaemonStopResult
	raw := strings.TrimSpace(stdout.String())
	if raw == "" {
		return CLIDaemonStopResult{OK: true}, nil
	}
	if err := json.Unmarshal([]byte(raw), &res); err != nil {
		return CLIDaemonStopResult{}, err
	}
	return res, nil
}
