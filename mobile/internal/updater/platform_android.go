//go:build android && !corebridge

package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/egoist/mygo"
)

const pluginID = "linger_android_updater"

func init() {
	SetRuntimeVersionFunc(func() string { return mygo.App.Version() })
}

type androidPlatform struct{}

// NewDefaultPlatform returns the Android native updater bridge backed by
// AndroidUpdaterPlugin (FileProvider + ACTION_VIEW + REQUEST_INSTALL_PACKAGES).
func NewDefaultPlatform() Platform {
	return androidPlatform{}
}

func (androidPlatform) AppInfo(ctx context.Context) (AppInfo, error) {
	info := AppInfo{
		VersionName:    fallbackAppVersion(),
		PrimaryABI:     defaultAndroidABI(),
		SupportedABIs:  []string{defaultAndroidABI()},
		CanSelfInstall: true,
	}
	var nativeResp struct {
		VersionName        string   `json:"versionName"`
		VersionCode        int64    `json:"versionCode"`
		PrimaryABI         string   `json:"primaryAbi"`
		SupportedABIs      []string `json:"supportedAbis"`
		CanInstallPackages bool     `json:"canInstallPackages"`
		CacheDir           string   `json:"cacheDir"`
	}
	err := mygo.Native(pluginID).Call(ctx, "getAppInfo", nil, &nativeResp)
	if err == nil {
		if v := NormalizeVersion(nativeResp.VersionName); v != "" {
			info.VersionName = v
		}
		if nativeResp.VersionCode > 0 {
			info.VersionCode = nativeResp.VersionCode
		}
		if abi := strings.TrimSpace(nativeResp.PrimaryABI); abi != "" {
			info.PrimaryABI = abi
		}
		if len(nativeResp.SupportedABIs) > 0 {
			info.SupportedABIs = nativeResp.SupportedABIs
		}
		info.CanInstallPackages = nativeResp.CanInstallPackages
		info.CacheDir = strings.TrimSpace(nativeResp.CacheDir)
	}
	if info.CacheDir == "" {
		if dir, pErr := mygo.App.Path(mygo.PathCache); pErr == nil && strings.TrimSpace(dir) != "" {
			info.CacheDir = dir
		} else {
			info.CacheDir = filepath.Join(os.TempDir(), "lingerx-mobile")
		}
	}
	return info, err
}

func (androidPlatform) CanInstallPackages(ctx context.Context) (bool, error) {
	var resp struct {
		CanInstallPackages bool `json:"canInstallPackages"`
	}
	if err := mygo.Native(pluginID).Call(ctx, "canInstallPackages", nil, &resp); err != nil {
		return false, mapNativeError(err)
	}
	return resp.CanInstallPackages, nil
}

func (androidPlatform) OpenUnknownSourcesSettings(ctx context.Context) (bool, error) {
	var resp struct {
		CanInstallPackages bool `json:"canInstallPackages"`
	}
	if err := mygo.Native(pluginID).Call(ctx, "openUnknownSourcesSettings", nil, &resp); err != nil {
		return false, mapNativeError(err)
	}
	return resp.CanInstallPackages, nil
}

func (androidPlatform) InstallAPK(ctx context.Context, apkPath string) error {
	var resp struct {
		Launched bool `json:"launched"`
	}
	err := mygo.Native(pluginID).Call(ctx, "installApk", map[string]any{
		"path": apkPath,
	}, &resp)
	if err != nil {
		return mapNativeError(err)
	}
	return nil
}

func (androidPlatform) OpenURL(rawURL string) error {
	if err := ValidateURL(rawURL, false); err != nil {
		return err
	}
	return mygo.Shell.OpenExternal(rawURL)
}

func defaultAndroidABI() string {
	switch runtime.GOARCH {
	case "arm64":
		return "arm64-v8a"
	case "amd64":
		return "x86_64"
	case "arm":
		return "armeabi-v7a"
	case "386":
		return "x86"
	default:
		return runtime.GOARCH
	}
}

func mapNativeError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return newUpdateError(ErrCodeCanceled, "operation canceled", err)
	}
	var ne *mygo.NativeError
	if errors.As(err, &ne) {
		msg := strings.TrimSpace(ne.Message)
		switch ne.Code {
		case "PermissionRequired":
			return newUpdateError(ErrCodePermissionRequired, msg, err)
		case "SignatureConflict":
			return newUpdateError(ErrCodeSignatureConflict, msg, err)
		case "InvalidApk", "PackageMismatch", "InvalidPath", "FileNotFound", "NoInstaller", "InstallFailed", "SettingsUnavailable", "NoActivity":
			if msg == "" {
				msg = fmt.Sprintf("Android installer error (%s)", ne.Code)
			}
			return newUpdateError(ErrCodeInstallFailed, msg, err)
		case "Unsupported", "NoPlugin":
			return newUpdateError(ErrCodeUnsupported, msg, err)
		default:
			if msg == "" {
				msg = ne.Error()
			}
			return newUpdateError(ErrCodeInstallFailed, msg, err)
		}
	}
	return newUpdateError(ErrCodeInstallFailed, err.Error(), err)
}
