//go:build !android && !corebridge

package updater

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"
)

type nonAndroidPlatform struct{}

func init() {
	SetRuntimeVersionFunc(func() string { return mygo.App.Version() })
}

// NewDefaultPlatform returns a read-only release-checking platform on iOS and
// desktop preview builds, where users open the GitHub Release page instead of
// invoking Android APK installation.
func NewDefaultPlatform() Platform {
	return nonAndroidPlatform{}
}

func (nonAndroidPlatform) AppInfo(_ context.Context) (AppInfo, error) {
	var cacheDir string
	if dir, err := mygo.App.Path(mygo.PathCache); err == nil && strings.TrimSpace(dir) != "" {
		cacheDir = dir
	} else {
		cacheDir = filepath.Join(os.TempDir(), "lingerx-mobile")
	}
	return AppInfo{
		VersionName:        fallbackAppVersion(),
		VersionCode:        0,
		PrimaryABI:         "",
		SupportedABIs:      nil,
		CacheDir:           cacheDir,
		CanInstallPackages: false,
		CanSelfInstall:     false,
	}, nil
}

func (nonAndroidPlatform) CanInstallPackages(_ context.Context) (bool, error) {
	return false, nil
}

func (nonAndroidPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	return false, errors.ErrUnsupported
}

func (nonAndroidPlatform) InstallAPK(_ context.Context, _ string) error {
	return errors.ErrUnsupported
}

func (nonAndroidPlatform) OpenURL(rawURL string) error {
	if err := ValidateURL(rawURL, false); err != nil {
		return err
	}
	return mygo.Shell.OpenExternal(rawURL)
}
