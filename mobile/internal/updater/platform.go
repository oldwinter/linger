package updater

import (
	"context"
	"strings"
	"sync"
)

// Platform abstracts OS-specific app metadata, Android unknown-sources permission,
// APK installer handoff, and external browser URL launching.
type Platform interface {
	AppInfo(ctx context.Context) (AppInfo, error)
	CanInstallPackages(ctx context.Context) (bool, error)
	OpenUnknownSourcesSettings(ctx context.Context) (granted bool, err error)
	InstallAPK(ctx context.Context, apkPath string) error
	OpenURL(rawURL string) error
}

var (
	runtimeVersionMu sync.RWMutex
	runtimeVersionFn func() string
)

// SetRuntimeVersionFunc registers an optional runtime callback providing the host
// app version string (used when native Platform.AppInfo is unavailable).
func SetRuntimeVersionFunc(fn func() string) {
	runtimeVersionMu.Lock()
	runtimeVersionFn = fn
	runtimeVersionMu.Unlock()
}

// CurrentVersion returns the normalized running app version from the registered
// runtime provider or the compile-time BuildVersion fallback.
func CurrentVersion() string {
	return fallbackAppVersion()
}

func fallbackAppVersion() string {
	runtimeVersionMu.RLock()
	fn := runtimeVersionFn
	runtimeVersionMu.RUnlock()
	if fn != nil {
		if v := strings.TrimSpace(fn()); v != "" {
			return NormalizeVersion(v)
		}
	}
	return EffectiveBuildVersion()
}
