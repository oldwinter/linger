//go:build corebridge

package updater

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

type fallbackPlatform struct{}

// NewDefaultPlatform returns a read-only placeholder Platform when the host
// shell does not inject a custom updater.Platform implementation.
func NewDefaultPlatform() Platform {
	return fallbackPlatform{}
}

func (fallbackPlatform) AppInfo(_ context.Context) (AppInfo, error) {
	return AppInfo{
		VersionName:        fallbackAppVersion(),
		CacheDir:           filepath.Join(os.TempDir(), "lingerx-mobile"),
		CanInstallPackages: false,
		CanSelfInstall:     false,
	}, nil
}

func (fallbackPlatform) CanInstallPackages(_ context.Context) (bool, error) {
	return false, nil
}

func (fallbackPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	return false, errors.ErrUnsupported
}

func (fallbackPlatform) InstallAPK(_ context.Context, _ string) error {
	return errors.ErrUnsupported
}

func (fallbackPlatform) OpenURL(rawURL string) error {
	if err := ValidateURL(rawURL, false); err != nil {
		return err
	}
	return errors.ErrUnsupported
}
