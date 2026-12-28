//go:build darwin

package computemesh

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	foregroundProbeTimeout        = 400 * time.Millisecond
	foregroundProbeWaitDelay      = 200 * time.Millisecond
	foregroundProbeMaxOutputBytes = 64 << 10
	foregroundASNCacheTTL         = 60 * time.Second
	foregroundASNCacheLimit       = 64
)

type cachedForegroundASN struct {
	appName  string
	bundleID string
	cachedAt time.Time
}

var (
	foregroundASNCacheMu sync.Mutex
	foregroundASNCache   = make(map[string]cachedForegroundASN)
)

// ProbeForegroundContext inspects the active macOS foreground application via
// rootless CoreServices `lsappinfo` (no Accessibility or Screen Recording
// permissions required) and classifies heavy GPU / game workloads.
func ProbeForegroundContext(ctx context.Context) ForegroundContext {
	if ctx == nil || ctx.Err() != nil {
		return ForegroundContext{}
	}
	asnOut, ok := runForegroundCmd(ctx, "/usr/bin/lsappinfo", "front")
	if !ok {
		return ForegroundContext{}
	}
	asn := strings.TrimSpace(asnOut)
	if !strings.HasPrefix(asn, "ASN:") || strings.ContainsAny(asn, " \t\r\n") {
		return ForegroundContext{}
	}
	now := time.Now()
	foregroundASNCacheMu.Lock()
	if cached, found := foregroundASNCache[asn]; found && isForegroundCacheFresh(now, cached.cachedAt) {
		foregroundASNCacheMu.Unlock()
		return ForegroundContext{
			ProcessName:  cached.appName,
			IsFullscreen: IsHeavyGPUWorkloadApp(cached.appName, cached.bundleID),
		}
	}
	foregroundASNCacheMu.Unlock()

	infoOut, ok := runForegroundCmd(ctx, "/usr/bin/lsappinfo", "info", "-only", "name", "-only", "bundleID", asn)
	if !ok {
		return ForegroundContext{}
	}
	appName, bundleID := ParseLSAppInfoFront(infoOut)
	if appName == "" {
		return ForegroundContext{}
	}
	storedAt := time.Now()
	foregroundASNCacheMu.Lock()
	if len(foregroundASNCache) >= foregroundASNCacheLimit {
		clear(foregroundASNCache)
	}
	foregroundASNCache[asn] = cachedForegroundASN{
		appName:  appName,
		bundleID: bundleID,
		cachedAt: storedAt,
	}
	foregroundASNCacheMu.Unlock()
	return ForegroundContext{
		ProcessName:  appName,
		IsFullscreen: IsHeavyGPUWorkloadApp(appName, bundleID),
	}
}

func isForegroundCacheFresh(now, cachedAt time.Time) bool {
	age := now.Sub(cachedAt)
	return age >= 0 && age < foregroundASNCacheTTL
}

type limitedForegroundBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedForegroundBuffer) Write(p []byte) (int, error) {
	if rem := l.max - l.buf.Len(); rem > 0 {
		if len(p) > rem {
			_, _ = l.buf.Write(p[:rem])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}

func runForegroundCmd(parent context.Context, name string, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(parent, foregroundProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	process.Prepare(cmd)
	cmd.WaitDelay = foregroundProbeWaitDelay
	cmd.Cancel = func() error {
		if cmd.Process == nil || cmd.Process.Pid <= 1 {
			return nil
		}
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
			if errors.Is(err, syscall.ESRCH) {
				return os.ErrProcessDone
			}
			return cmd.Process.Kill()
		}
		return nil
	}
	out := &limitedForegroundBuffer{max: foregroundProbeMaxOutputBytes}
	cmd.Stdout = out
	if err := cmd.Run(); err != nil {
		return "", false
	}
	return out.buf.String(), true
}
