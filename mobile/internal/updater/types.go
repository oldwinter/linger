// Package updater implements GitHub Releases auto-update checking, SHA-256
// verified HTTPS APK downloading, and Android package installer handoff for
// LingerX Mobile.
package updater

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const (
	// DefaultRepoOwner is the GitHub owner hosting LingerX releases.
	DefaultRepoOwner = "oldwinter"
	// DefaultRepoName is the GitHub repository hosting LingerX releases.
	DefaultRepoName = "linger"
	// DefaultLatestReleaseURL is the GitHub API endpoint for the latest stable release.
	DefaultLatestReleaseURL = "https://api.github.com/repos/" + DefaultRepoOwner + "/" + DefaultRepoName + "/releases/latest"
	// DefaultReleasePageURL is the fallback browser page for releases.
	DefaultReleasePageURL = "https://github.com/" + DefaultRepoOwner + "/" + DefaultRepoName + "/releases/latest"
	// DefaultCheckCooldown throttles automatic startup update checks.
	DefaultCheckCooldown = 6 * time.Hour
	// DefaultMaxAPKBytes caps APK downloads to prevent unbounded disk exhaustion.
	DefaultMaxAPKBytes int64 = 512 * 1024 * 1024
	// DefaultMaxChecksumsBytes caps SHA256SUMS.txt downloads.
	DefaultMaxChecksumsBytes int64 = 1 * 1024 * 1024
	// FallbackAppVersion is used only when neither native package metadata nor mygo.App.Version is set.
	FallbackAppVersion = "0.1.0"

	// EnvUpdateURL overrides the GitHub Releases latest API URL for testing or mirrors.
	EnvUpdateURL = "LINGER_MOBILE_UPDATE_URL"
	// EnvAllowInsecureHTTP opts into plain HTTP endpoints in local tests only.
	EnvAllowInsecureHTTP = "LINGER_MOBILE_UPDATE_ALLOW_HTTP"

	// BuildProfileSlim identifies the default Android base APK without bundled LiveKit WebRTC libs.
	BuildProfileSlim = "slim"
	// BuildProfileOfflineFull identifies the self-contained Android APK with bundled LiveKit WebRTC libs.
	BuildProfileOfflineFull = "offline-full"
)

// BuildVersion may be injected at link time via:
// -ldflags "-X github.com/oldwinter/linger/mobile/internal/updater.BuildVersion=0.3.2"
var BuildVersion = FallbackAppVersion

// Status represents the updater state machine phase.
type Status string

const (
	StatusIdle             Status = "idle"
	StatusChecking         Status = "checking"
	StatusUpToDate         Status = "up_to_date"
	StatusAvailable        Status = "available"
	StatusDownloading      Status = "downloading"
	StatusVerifying        Status = "verifying"
	StatusPermissionNeeded Status = "permission_needed"
	StatusReadyToInstall   Status = "ready_to_install"
	StatusInstalling       Status = "installing"
	StatusError            Status = "error"
)

// ErrorCode categorizes updater failures for localized UI presentation and handling.
type ErrorCode string

const (
	ErrCodeNone               ErrorCode = ""
	ErrCodeNetwork            ErrorCode = "network"
	ErrCodeRateLimited        ErrorCode = "rate_limited"
	ErrCodeInvalidRelease     ErrorCode = "invalid_release"
	ErrCodeNoCompatibleAPK    ErrorCode = "no_compatible_apk"
	ErrCodeInsecureURL        ErrorCode = "insecure_url"
	ErrCodeFileTooLarge       ErrorCode = "file_too_large"
	ErrCodeChecksumMismatch   ErrorCode = "checksum_mismatch"
	ErrCodeChecksumFetch      ErrorCode = "checksum_fetch"
	ErrCodePermissionRequired ErrorCode = "permission_required"
	ErrCodeSignatureConflict  ErrorCode = "signature_conflict"
	ErrCodeInstallFailed      ErrorCode = "install_failed"
	ErrCodeUnsupported        ErrorCode = "unsupported"
	ErrCodeCanceled           ErrorCode = "canceled"
)

// UpdateError wraps a categorized updater failure.
type UpdateError struct {
	Code    ErrorCode
	Message string
	Cause   error
}

func (e *UpdateError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	if e.Cause != nil {
		return e.Cause.Error()
	}
	return string(e.Code)
}

func (e *UpdateError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

func newUpdateError(code ErrorCode, msg string, cause error) *UpdateError {
	return &UpdateError{Code: code, Message: msg, Cause: cause}
}

// CodeOf extracts the ErrorCode from err, or ErrCodeNone if err is nil.
func CodeOf(err error) ErrorCode {
	if err == nil {
		return ErrCodeNone
	}
	var ue *UpdateError
	if errors.As(err, &ue) && ue.Code != "" {
		return ue.Code
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return ErrCodeUnsupported
	}
	return ErrCodeNetwork
}

// AppInfo describes the currently installed mobile app runtime and device capabilities.
type AppInfo struct {
	VersionName            string   `json:"versionName"`
	VersionCode            int64    `json:"versionCode"`
	PrimaryABI             string   `json:"primaryAbi"`
	SupportedABIs          []string `json:"supportedAbis"`
	CacheDir               string   `json:"cacheDir"`
	CanInstallPackages     bool     `json:"canInstallPackages"`
	CanSelfInstall         bool     `json:"canSelfInstall"`
	VoiceNativeLibsBundled bool     `json:"voiceNativeLibsBundled,omitempty"`
	BuildProfile           string   `json:"buildProfile,omitempty"`
}

// NormalizeBuildProfile canonicalizes a build variant identifier to
// BuildProfileOfflineFull, BuildProfileSlim, or empty when unknown.
func NormalizeBuildProfile(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "offline-full", "offline_full", "full":
		return BuildProfileOfflineFull
	case "slim", "standard":
		return BuildProfileSlim
	default:
		return ""
	}
}

// PreferOfflineFullAPK reports whether the running build bundles voice native
// libraries and should stay on the offline-full APK track when upgrading.
func (a AppInfo) PreferOfflineFullAPK() bool {
	return a.VoiceNativeLibsBundled || NormalizeBuildProfile(a.BuildProfile) == BuildProfileOfflineFull
}

// EffectiveBuildProfile returns the canonical build profile for the installed app.
func (a AppInfo) EffectiveBuildProfile() string {
	if a.PreferOfflineFullAPK() {
		return BuildProfileOfflineFull
	}
	if norm := NormalizeBuildProfile(a.BuildProfile); norm != "" {
		return norm
	}
	return BuildProfileSlim
}

// ReleaseAsset describes one downloadable artifact attached to a GitHub Release.
type ReleaseAsset struct {
	Name        string `json:"name"`
	DownloadURL string `json:"download_url"`
	Size        int64  `json:"size"`
	ContentType string `json:"content_type,omitempty"`
}

// ReleaseInfo describes a parsed GitHub Release with matched Android APK and checksum metadata.
type ReleaseInfo struct {
	TagName               string        `json:"tag_name"`
	Version               string        `json:"version"`
	Name                  string        `json:"name"`
	Body                  string        `json:"body"`
	HTMLURL               string        `json:"html_url"`
	PublishedAt           time.Time     `json:"published_at"`
	Prerelease            bool          `json:"prerelease,omitempty"`
	APKAsset              *ReleaseAsset `json:"apk_asset,omitempty"`
	APKVariant            string        `json:"apk_variant,omitempty"`
	VariantFallbackToSlim bool          `json:"variant_fallback_to_slim,omitempty"`
	ChecksumsURL          string        `json:"checksums_url,omitempty"`
	ExpectedSHA256        string        `json:"expected_sha256,omitempty"`
}

// Clone returns a deep copy of ReleaseInfo.
func (r *ReleaseInfo) Clone() *ReleaseInfo {
	if r == nil {
		return nil
	}
	cp := *r
	if r.APKAsset != nil {
		a := *r.APKAsset
		cp.APKAsset = &a
	}
	return &cp
}

// DownloadProgress tracks live streaming APK download progress.
type DownloadProgress struct {
	DownloadedBytes int64
	TotalBytes      int64
	Percent         int // 0..100, or -1 when total size is unknown
}

// Snapshot is an immutable view of the updater state for UI rendering.
type Snapshot struct {
	Status             Status
	CurrentVersion     string
	CurrentVersionCode int64
	PrimaryABI         string
	BuildProfile       string
	CanSelfInstall     bool
	CanInstallPackages bool
	AutoCheckEnabled   bool
	SkippedVersion     string
	LastCheckedAt      time.Time
	Release            *ReleaseInfo
	Progress           DownloadProgress
	DownloadedAPKPath  string
	VerifiedSHA256     string
	ErrorCode          ErrorCode
	ErrorMessage       string
	BannerDismissed    bool
}

// IsReleaseSkipped reports whether the currently known release matches SkippedVersion.
func (s Snapshot) IsReleaseSkipped() bool {
	if s.Release == nil || strings.TrimSpace(s.SkippedVersion) == "" {
		return false
	}
	return NormalizeVersion(s.Release.Version) == NormalizeVersion(s.SkippedVersion)
}

// HasPendingUpdate reports whether an unskipped newer release is known and actionable
// on a platform that supports in-app self-installation (Android).
func (s Snapshot) HasPendingUpdate() bool {
	if !s.CanSelfInstall || s.Release == nil || s.IsReleaseSkipped() {
		return false
	}
	switch s.Status {
	case StatusAvailable, StatusDownloading, StatusVerifying, StatusPermissionNeeded, StatusReadyToInstall, StatusInstalling:
		return true
	default:
		return false
	}
}

// HasBannerUpdate reports whether the non-intrusive top update bar should be displayed.
func (s Snapshot) HasBannerUpdate() bool {
	if !s.CanSelfInstall || !s.HasPendingUpdate() || s.BannerDismissed {
		return false
	}
	switch s.Status {
	case StatusAvailable, StatusPermissionNeeded, StatusReadyToInstall:
		return true
	default:
		return false
	}
}

// EffectiveBuildVersion returns the normalized compile-time fallback version.
func EffectiveBuildVersion() string {
	v := NormalizeVersion(BuildVersion)
	if v == "" {
		return FallbackAppVersion
	}
	return v
}

// SummarizeReleaseNotes trims markdown decorations and caps length for mobile cards.
func SummarizeReleaseNotes(body string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 280
	}
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	var kept []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		// Strip leading markdown heading markers while keeping concise bullet text.
		for strings.HasPrefix(trimmed, "#") {
			trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, "#"))
		}
		if trimmed == "" {
			continue
		}
		kept = append(kept, trimmed)
		if len(kept) >= 4 {
			break
		}
	}
	summary := strings.Join(kept, "\n")
	runes := []rune(summary)
	if len(runes) > maxRunes {
		return strings.TrimSpace(string(runes[:maxRunes-1])) + "\u2026"
	}
	return summary
}

// ValidateURL verifies that rawURL is well-formed, has a non-empty host without
// embedded credentials or control characters, and uses HTTPS (unless allowHTTP is true).
func ValidateURL(rawURL string, allowHTTP bool) error {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return newUpdateError(ErrCodeInsecureURL, "empty update URL", nil)
	}
	for i := 0; i < len(rawURL); i++ {
		if rawURL[i] <= 0x20 || rawURL[i] == 0x7f {
			return newUpdateError(ErrCodeInsecureURL, "update URL contains invalid control or whitespace characters", nil)
		}
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return newUpdateError(ErrCodeInsecureURL, fmt.Sprintf("invalid update URL: %v", err), err)
	}
	if u.User != nil {
		return newUpdateError(ErrCodeInsecureURL, "update URL must not contain embedded credentials", nil)
	}
	if u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
		return newUpdateError(ErrCodeInsecureURL, "update URL must specify a valid host", nil)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if allowHTTP {
			return nil
		}
		return newUpdateError(ErrCodeInsecureURL, fmt.Sprintf("update URL must use https:// (got %q)", rawURL), nil)
	default:
		return newUpdateError(ErrCodeInsecureURL, fmt.Sprintf("update URL must use https:// (got %q)", rawURL), nil)
	}
}
