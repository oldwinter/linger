//go:build darwin

package computemesh

import (
	"context"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	foregroundProbeTimeout  = 400 * time.Millisecond
	foregroundASNCacheTTL   = 60 * time.Second
	foregroundASNCacheLimit = 64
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
	if cached, found := foregroundASNCache[asn]; found && now.Sub(cached.cachedAt) < foregroundASNCacheTTL {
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
	foregroundASNCacheMu.Lock()
	if len(foregroundASNCache) >= foregroundASNCacheLimit {
		clear(foregroundASNCache)
	}
	foregroundASNCache[asn] = cachedForegroundASN{
		appName:  appName,
		bundleID: bundleID,
		cachedAt: now,
	}
	foregroundASNCacheMu.Unlock()
	return ForegroundContext{
		ProcessName:  appName,
		IsFullscreen: IsHeavyGPUWorkloadApp(appName, bundleID),
	}
}

func runForegroundCmd(parent context.Context, name string, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(parent, foregroundProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	process.Prepare(cmd)
	out, err := cmd.Output()
	if err != nil {
		return "", false
	}
	return string(out), true
}
