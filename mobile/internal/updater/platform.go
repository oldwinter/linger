package updater

import (
	"context"
	"strings"

	"github.com/egoist/mygo"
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

// CurrentVersion returns the normalized running app version from mygo.App.Version
// or the compile-time BuildVersion fallback.
func CurrentVersion() string {
	return fallbackAppVersion()
}

func fallbackAppVersion() string {
	if v := strings.TrimSpace(mygo.App.Version()); v != "" {
		return NormalizeVersion(v)
	}
	return EffectiveBuildVersion()
}
