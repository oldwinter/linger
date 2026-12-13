package updater

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

// Options configures a Manager instance.
type Options struct {
	Platform          Platform
	HTTPClient        *http.Client
	EndpointURL       string
	AllowInsecureHTTP bool
	Cooldown          time.Duration
	MaxAPKBytes       int64
	CacheDir          string
	Now               func() time.Time
	LoadPrefs         func() config.UpdatePreferences
	SavePrefs         func(config.UpdatePreferences) error
	OnChange          func(Snapshot)
}

type persistedReleaseCache struct {
	EndpointURL  string       `json:"endpoint_url"`
	ETag         string       `json:"etag"`
	PrimaryABI   string       `json:"primary_abi"`
	BuildProfile string       `json:"build_profile,omitempty"`
	Release      *ReleaseInfo `json:"release"`
}

// Manager coordinates update checks, caching, verified APK downloads,
// Android unknown-sources permission handoff, and state snapshots.
type Manager struct {
	platform    Platform
	httpClient  *http.Client
	endpointURL string
	allowHTTP   bool
	cooldown    time.Duration
	maxAPKBytes int64
	now         func() time.Time
	loadPrefs   func() config.UpdatePreferences
	savePrefs   func(config.UpdatePreferences) error
	onChange    func(Snapshot)

	prefsMu                sync.Mutex
	mu                     sync.Mutex
	appInfoLoaded          bool
	checking               bool
	installing             bool
	opGen                  uint64
	cacheDirOverride       string
	cacheDir               string
	status                 Status
	currentVersion         string
	currentVersionCode     int64
	primaryABI             string
	supportedABIs          []string
	voiceNativeLibsBundled bool
	buildProfile           string
	canSelfInstall         bool
	canInstallPackages     bool
	autoCheckEnabled       bool
	skippedVersion         string
	lastCheckedAt          time.Time
	etag                   string
	cachedRelease          *ReleaseInfo
	release                *ReleaseInfo
	progress               DownloadProgress
	downloadedAPKPath      string
	verifiedSHA256         string
	errorCode              ErrorCode
	errorMessage           string
	bannerDismissed        bool
	autoInstallPending     bool
	downloadCancel         context.CancelFunc
}

// NewManager creates an idle Manager without making network or native plugin calls.
// Call RefreshAppInfo / CheckBackground once the application runtime is ready.
func NewManager(opts Options) *Manager {
	plat := opts.Platform
	if plat == nil {
		plat = NewDefaultPlatform()
	}
	endpoint := strings.TrimSpace(opts.EndpointURL)
	if endpoint == "" {
		endpoint = strings.TrimSpace(os.Getenv(EnvUpdateURL))
	}
	if endpoint == "" {
		endpoint = DefaultLatestReleaseURL
	}
	allowHTTP := opts.AllowInsecureHTTP
	if !allowHTTP {
		allowHTTP = parseEnvBool(os.Getenv(EnvAllowInsecureHTTP))
	}
	cooldown := opts.Cooldown
	if cooldown <= 0 {
		cooldown = DefaultCheckCooldown
	}
	maxBytes := opts.MaxAPKBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxAPKBytes
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	var prefs config.UpdatePreferences
	if opts.LoadPrefs != nil {
		prefs = config.NormalizeUpdatePreferences(opts.LoadPrefs())
	}
	var lastChecked time.Time
	if prefs.LastCheckedAtUnix > 0 {
		lastChecked = time.Unix(prefs.LastCheckedAtUnix, 0).UTC()
	}

	m := &Manager{
		platform:         plat,
		httpClient:       opts.HTTPClient,
		endpointURL:      endpoint,
		allowHTTP:        allowHTTP,
		cooldown:         cooldown,
		maxAPKBytes:      maxBytes,
		now:              nowFn,
		loadPrefs:        opts.LoadPrefs,
		savePrefs:        opts.SavePrefs,
		onChange:         opts.OnChange,
		cacheDirOverride: strings.TrimSpace(opts.CacheDir),
		cacheDir:         strings.TrimSpace(opts.CacheDir),
		status:           StatusIdle,
		currentVersion:   fallbackAppVersion(),
		buildProfile:     BuildProfileSlim,
		canSelfInstall:   runtime.GOOS == "android",
		autoCheckEnabled: prefs.AutoCheckEnabled(),
		skippedVersion:   prefs.SkippedVersion,
		lastCheckedAt:    lastChecked,
		etag:             prefs.ETag,
	}
	return m
}

// SetCacheDir updates the fallback cache directory (for preview --data-dir or runtime init).
func (m *Manager) SetCacheDir(dir string) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return
	}
	m.mu.Lock()
	if m.cacheDirOverride == "" {
		m.cacheDirOverride = dir
	}
	if m.cacheDir == "" {
		m.cacheDir = dir
	}
	m.mu.Unlock()
}

// Close cancels any in-flight APK download cleanly.
func (m *Manager) Close() {
	m.CancelDownload()
}

// Snapshot returns a thread-safe immutable snapshot of the updater state.
func (m *Manager) Snapshot() Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snapshotLocked()
}

func (m *Manager) snapshotLocked() Snapshot {
	return Snapshot{
		Status:             m.status,
		CurrentVersion:     m.currentVersion,
		CurrentVersionCode: m.currentVersionCode,
		PrimaryABI:         m.primaryABI,
		BuildProfile:       m.buildProfile,
		CanSelfInstall:     m.canSelfInstall,
		CanInstallPackages: m.canInstallPackages,
		AutoCheckEnabled:   m.autoCheckEnabled,
		SkippedVersion:     m.skippedVersion,
		LastCheckedAt:      m.lastCheckedAt,
		Release:            m.release.Clone(),
		Progress:           m.progress,
		DownloadedAPKPath:  m.downloadedAPKPath,
		VerifiedSHA256:     m.verifiedSHA256,
		ErrorCode:          m.errorCode,
		ErrorMessage:       m.errorMessage,
		BannerDismissed:    m.bannerDismissed,
	}
}

func (m *Manager) notify() {
	if m.onChange != nil {
		m.onChange(m.Snapshot())
	}
}

// RefreshAppInfo queries the native platform for accurate version, ABI,
// install permission state, and cache path.
func (m *Manager) RefreshAppInfo(ctx context.Context) AppInfo {
	info, _ := m.platform.AppInfo(ctx)
	m.mu.Lock()
	prevVersion := m.currentVersion
	prevVersionCode := m.currentVersionCode
	prevABI := m.primaryABI
	prevBuildProfile := m.buildProfile
	prevCanSelfInstall := m.canSelfInstall
	prevCanInstall := m.canInstallPackages
	prevStatus := m.status

	m.appInfoLoaded = true
	if v := NormalizeVersion(info.VersionName); v != "" {
		m.currentVersion = v
	}
	if info.VersionCode > 0 {
		m.currentVersionCode = info.VersionCode
	}
	if abi := strings.TrimSpace(info.PrimaryABI); abi != "" {
		m.primaryABI = abi
	}
	if len(info.SupportedABIs) > 0 {
		m.supportedABIs = slices.Clone(info.SupportedABIs)
	} else if m.primaryABI != "" {
		m.supportedABIs = []string{m.primaryABI}
	}
	m.voiceNativeLibsBundled = info.PreferOfflineFullAPK()
	m.buildProfile = info.EffectiveBuildProfile()
	if m.buildProfile != prevBuildProfile {
		m.cachedRelease = nil
		m.etag = ""
	}
	m.canSelfInstall = info.CanSelfInstall
	m.canInstallPackages = info.CanInstallPackages
	if m.cacheDirOverride != "" {
		m.cacheDir = m.cacheDirOverride
	} else if strings.TrimSpace(info.CacheDir) != "" {
		m.cacheDir = strings.TrimSpace(info.CacheDir)
	}
	cacheDir := m.cacheDir
	currentVer := m.currentVersion
	skipped := m.skippedVersion
	if m.status == StatusPermissionNeeded && m.canInstallPackages && m.downloadedAPKPath != "" {
		m.status = StatusReadyToInstall
	}
	changed := m.currentVersion != prevVersion ||
		m.currentVersionCode != prevVersionCode ||
		m.primaryABI != prevABI ||
		m.buildProfile != prevBuildProfile ||
		m.canSelfInstall != prevCanSelfInstall ||
		m.canInstallPackages != prevCanInstall ||
		m.status != prevStatus
	outInfo := AppInfo{
		VersionName:            m.currentVersion,
		VersionCode:            m.currentVersionCode,
		PrimaryABI:             m.primaryABI,
		SupportedABIs:          slices.Clone(m.supportedABIs),
		CacheDir:               m.cacheDir,
		CanInstallPackages:     m.canInstallPackages,
		CanSelfInstall:         m.canSelfInstall,
		VoiceNativeLibsBundled: m.voiceNativeLibsBundled,
		BuildProfile:           m.buildProfile,
	}
	m.mu.Unlock()

	// Clear an obsolete skipped version once the user has upgraded to or past it.
	if skipped != "" {
		if newer, err := IsNewer(skipped, currentVer); err == nil && !newer {
			_ = m.updatePrefs(func(p *config.UpdatePreferences) {
				p.SkippedVersion = ""
			})
			changed = true
		}
	}
	if cacheDir != "" {
		cleanupTempParts(cacheDir)
	}
	if changed {
		m.notify()
	}
	return outInfo
}

// CheckBackground runs a silent startup update check on Android when automatic
// checks are enabled and the cooldown window since the last check has elapsed.
// On non-Android platforms (including iOS), it returns immediately without any network call.
func (m *Manager) CheckBackground(ctx context.Context) Snapshot {
	m.syncPrefsFromStore()
	m.mu.Lock()
	appLoaded := m.appInfoLoaded
	canSelfInstall := m.canSelfInstall
	autoOn := m.autoCheckEnabled
	lastChecked := m.lastCheckedAt
	m.mu.Unlock()

	if !appLoaded {
		info := m.RefreshAppInfo(ctx)
		canSelfInstall = info.CanSelfInstall
	}
	if !canSelfInstall || !autoOn {
		return m.Snapshot()
	}
	if !lastChecked.IsZero() && m.now().UTC().Sub(lastChecked) < m.cooldown {
		return m.Snapshot()
	}
	return m.check(ctx, false)
}

// CheckNow runs a user-initiated update check on Android, bypassing the background cooldown.
// On non-Android platforms (including iOS), it returns immediately without any network call.
func (m *Manager) CheckNow(ctx context.Context) Snapshot {
	m.syncPrefsFromStore()
	m.mu.Lock()
	appLoaded := m.appInfoLoaded
	canSelfInstall := m.canSelfInstall
	m.mu.Unlock()
	if !appLoaded {
		info := m.RefreshAppInfo(ctx)
		canSelfInstall = info.CanSelfInstall
	}
	if !canSelfInstall {
		return m.Snapshot()
	}
	return m.check(ctx, true)
}

func (m *Manager) check(ctx context.Context, manual bool) Snapshot {
	m.mu.Lock()
	if m.checking || m.installing || m.status == StatusChecking || m.status == StatusDownloading || m.status == StatusVerifying || m.status == StatusInstalling {
		snap := m.snapshotLocked()
		m.mu.Unlock()
		return snap
	}
	m.checking = true
	appLoaded := m.appInfoLoaded
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		m.checking = false
		m.mu.Unlock()
	}()

	if !appLoaded {
		m.RefreshAppInfo(ctx)
	}

	m.mu.Lock()
	if m.installing || m.status == StatusChecking || m.status == StatusDownloading || m.status == StatusVerifying || m.status == StatusInstalling {
		snap := m.snapshotLocked()
		m.mu.Unlock()
		return snap
	}
	prevStatus := m.status
	prevRelease := m.release.Clone()
	if manual {
		m.status = StatusChecking
		m.errorCode = ErrCodeNone
		m.errorMessage = ""
	}
	currentVer := m.currentVersion
	etag := m.etag
	cachedRel := m.cachedRelease.Clone()
	cacheDir := m.cacheDir
	supportedABIs := slices.Clone(m.supportedABIs)
	primaryABI := m.primaryABI
	buildProfile := m.buildProfile
	if buildProfile == "" {
		buildProfile = BuildProfileSlim
	}
	preferOfflineFull := m.voiceNativeLibsBundled || buildProfile == BuildProfileOfflineFull
	canSelfInstall := m.canSelfInstall
	m.mu.Unlock()

	if manual {
		m.notify()
	}

	// Load disk-persisted release cache so cross-restart HTTP 304 responses stay self-contained.
	if cachedRel == nil && etag != "" && cacheDir != "" {
		if disk := loadReleaseCache(cacheDir, m.endpointURL, etag, primaryABI, buildProfile); disk != nil {
			cachedRel = disk
		}
	}
	if cachedRel == nil {
		etag = ""
	}

	res, err := FetchLatestReleaseForProfile(
		ctx,
		m.httpClient,
		m.endpointURL,
		currentVer,
		etag,
		cachedRel,
		supportedABIs,
		canSelfInstall,
		preferOfflineFull,
		m.allowHTTP,
	)
	if err != nil {
		m.mu.Lock()
		if manual {
			if m.status == StatusChecking {
				if errors.Is(err, context.Canceled) || CodeOf(err) == ErrCodeCanceled {
					m.status = prevStatus
					if m.status == StatusChecking {
						m.status = StatusIdle
					}
				} else {
					m.status = StatusError
					m.errorCode = CodeOf(err)
					m.errorMessage = err.Error()
				}
			}
		}
		// Background check failures stay silent and never clobber state mutated while
		// the check was in flight (such as SkipCurrentRelease or DownloadAndInstall).
		snap := m.snapshotLocked()
		m.mu.Unlock()
		if manual {
			m.notify()
		}
		return snap
	}

	nowUTC := m.now().UTC()
	newETag := res.ETag
	if newETag == "" {
		newETag = etag
	}
	if !res.NotModified && res.Release != nil && cacheDir != "" && newETag != "" {
		saveReleaseCache(cacheDir, persistedReleaseCache{
			EndpointURL:  m.endpointURL,
			ETag:         newETag,
			PrimaryABI:   primaryABI,
			BuildProfile: buildProfile,
			Release:      res.Release,
		})
	}
	_ = m.updatePrefs(func(p *config.UpdatePreferences) {
		p.LastCheckedAtUnix = nowUTC.Unix()
		if newETag != "" {
			p.ETag = newETag
		}
	})

	newer, verErr := IsNewer(res.Release.Version, currentVer)
	if verErr != nil {
		m.mu.Lock()
		if manual && m.status == StatusChecking {
			m.status = StatusError
			m.errorCode = ErrCodeInvalidRelease
			m.errorMessage = verErr.Error()
		}
		snap := m.snapshotLocked()
		m.mu.Unlock()
		if manual {
			m.notify()
		}
		return snap
	}

	// Check whether a verified regular APK (never following symlinks) for this
	// release is already cached on disk.
	var readyAPKPath, readySHA string
	if newer && canSelfInstall && res.Release.APKAsset != nil && cacheDir != "" {
		candidatePath := TargetAPKPath(cacheDir, res.Release.Version, res.Release.APKAsset.Name)
		if info, statErr := os.Lstat(candidatePath); statErr == nil && info.Mode().IsRegular() && info.Size() > 0 && info.Size() <= m.maxAPKBytes &&
			(res.Release.APKAsset.Size <= 0 || info.Size() == res.Release.APKAsset.Size) {
			if res.Release.ExpectedSHA256 != "" {
				if sum, hashErr := FileSHA256(candidatePath); hashErr == nil && sum == res.Release.ExpectedSHA256 {
					readyAPKPath = candidatePath
					readySHA = sum
				}
			}
		}
	}

	canInstallNow := false
	if readyAPKPath != "" && canSelfInstall {
		if ok, pErr := m.platform.CanInstallPackages(ctx); pErr == nil {
			canInstallNow = ok
		}
	}

	m.mu.Lock()
	m.lastCheckedAt = nowUTC
	if newETag != "" {
		m.etag = newETag
	}
	m.cachedRelease = res.Release.Clone()
	// Do not clobber an active download, verification, or installation started
	// concurrently while a silent background check was in flight.
	if m.installing || m.status == StatusDownloading || m.status == StatusVerifying || m.status == StatusInstalling {
		snap := m.snapshotLocked()
		m.mu.Unlock()
		return snap
	}
	m.errorCode = ErrCodeNone
	m.errorMessage = ""

	if !newer {
		m.status = StatusUpToDate
		m.release = nil
		m.downloadedAPKPath = ""
		m.verifiedSHA256 = ""
		m.progress = DownloadProgress{}
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}

	sameVersion := prevRelease != nil && NormalizeVersion(prevRelease.Version) == NormalizeVersion(res.Release.Version)
	m.release = res.Release.Clone()
	if manual {
		m.bannerDismissed = false
	} else if !sameVersion {
		m.bannerDismissed = false
	}

	if readyAPKPath != "" {
		m.downloadedAPKPath = readyAPKPath
		m.verifiedSHA256 = readySHA
		m.canInstallPackages = canInstallNow
		if canInstallNow {
			m.status = StatusReadyToInstall
		} else {
			m.status = StatusPermissionNeeded
		}
	} else {
		m.downloadedAPKPath = ""
		m.verifiedSHA256 = ""
		m.progress = DownloadProgress{}
		m.status = StatusAvailable
	}

	snap := m.snapshotLocked()
	m.mu.Unlock()
	m.notify()
	return snap
}

// DownloadAndInstall downloads the matched APK for the available release, verifies
// its SHA-256 checksum when SHA256SUMS.txt is published, checks unknown-sources
// permission, and launches the Android package installer.
func (m *Manager) DownloadAndInstall(ctx context.Context) Snapshot {
	m.mu.Lock()
	if m.installing || m.status == StatusDownloading || m.status == StatusVerifying || m.status == StatusInstalling {
		snap := m.snapshotLocked()
		m.mu.Unlock()
		return snap
	}
	rel := m.release.Clone()
	if rel == nil {
		snap := m.snapshotLocked()
		m.mu.Unlock()
		return snap
	}
	if !m.canSelfInstall {
		m.status = StatusError
		m.errorCode = ErrCodeUnsupported
		m.errorMessage = "in-app APK installation is only supported on Android"
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}
	if rel.APKAsset == nil {
		m.status = StatusError
		m.errorCode = ErrCodeNoCompatibleAPK
		m.errorMessage = fmt.Sprintf("no compatible Android APK for ABI %q in release %s", m.primaryABI, rel.TagName)
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}
	cacheDir := m.cacheDir
	currentVer := m.currentVersion
	dlCtx, dlCancel := context.WithCancel(ctx)
	m.opGen++
	myGen := m.opGen
	m.downloadCancel = dlCancel
	m.status = StatusDownloading
	m.verifiedSHA256 = ""
	m.errorCode = ErrCodeNone
	m.errorMessage = ""
	m.progress = DownloadProgress{
		DownloadedBytes: 0,
		TotalBytes:      rel.APKAsset.Size,
		Percent:         0,
	}
	m.mu.Unlock()
	m.notify()

	// Clear any prior skip marker when the user explicitly requests installation.
	_ = m.updatePrefs(func(p *config.UpdatePreferences) {
		if NormalizeVersion(p.SkippedVersion) == NormalizeVersion(rel.Version) {
			p.SkippedVersion = ""
		}
	})

	defer func() {
		dlCancel()
		m.mu.Lock()
		if m.opGen == myGen {
			m.downloadCancel = nil
		}
		m.mu.Unlock()
	}()

	// Fail closed if the release publishes SHA256SUMS.txt and we have not yet fetched it.
	expectedSHA := strings.ToLower(strings.TrimSpace(rel.ExpectedSHA256))
	if expectedSHA == "" && rel.ChecksumsURL != "" {
		sum, sumErr := FetchExpectedSHA256(dlCtx, m.httpClient, rel.ChecksumsURL, rel.APKAsset.Name, currentVer, m.allowHTTP)
		if sumErr != nil {
			return m.handleDownloadError(sumErr)
		}
		expectedSHA = sum
		m.mu.Lock()
		if m.release != nil && m.release.Version == rel.Version {
			m.release.ExpectedSHA256 = expectedSHA
		}
		m.mu.Unlock()
	}

	res, err := DownloadAndVerifyAPK(dlCtx, DownloadOptions{
		Client:         m.httpClient,
		URL:            rel.APKAsset.DownloadURL,
		AssetName:      rel.APKAsset.Name,
		Version:        rel.Version,
		ExpectedSize:   rel.APKAsset.Size,
		ExpectedSHA256: expectedSHA,
		MaxBytes:       m.maxAPKBytes,
		CacheDir:       cacheDir,
		AppVersion:     currentVer,
		AllowHTTP:      m.allowHTTP,
		OnProgress: func(p DownloadProgress) {
			m.mu.Lock()
			if m.opGen == myGen && m.status == StatusDownloading {
				m.progress = p
			}
			m.mu.Unlock()
			m.notify()
		},
		OnVerifying: func() {
			m.mu.Lock()
			if m.opGen == myGen {
				m.status = StatusVerifying
			}
			m.mu.Unlock()
			m.notify()
		},
	})
	if err != nil {
		return m.handleDownloadError(err)
	}

	m.mu.Lock()
	m.downloadedAPKPath = res.FilePath
	m.verifiedSHA256 = res.SHA256
	m.progress = DownloadProgress{
		DownloadedBytes: res.Size,
		TotalBytes:      res.Size,
		Percent:         100,
	}
	m.mu.Unlock()

	return m.installDownloaded(dlCtx, true)
}

func (m *Manager) handleDownloadError(err error) Snapshot {
	m.mu.Lock()
	if errors.Is(err, context.Canceled) || CodeOf(err) == ErrCodeCanceled {
		m.status = StatusAvailable
		m.errorCode = ErrCodeNone
		m.errorMessage = ""
		m.progress = DownloadProgress{}
	} else {
		m.status = StatusError
		m.verifiedSHA256 = ""
		m.downloadedAPKPath = ""
		m.errorCode = CodeOf(err)
		m.errorMessage = err.Error()
	}
	snap := m.snapshotLocked()
	m.mu.Unlock()
	m.notify()
	return snap
}

// CancelDownload aborts an active APK download and returns cleanly to StatusAvailable.
func (m *Manager) CancelDownload() {
	m.mu.Lock()
	cancel := m.downloadCancel
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// InstallDownloaded verifies the cached APK on disk, checks unknown-sources install
// permission, and launches Android's system package installer via FileProvider.
func (m *Manager) InstallDownloaded(ctx context.Context) Snapshot {
	return m.installDownloaded(ctx, false)
}

func (m *Manager) installDownloaded(ctx context.Context, fromDownload bool) Snapshot {
	m.mu.Lock()
	if m.installing || (!fromDownload && (m.status == StatusDownloading || m.status == StatusVerifying || m.status == StatusInstalling)) {
		snap := m.snapshotLocked()
		m.mu.Unlock()
		return snap
	}
	apkPath := m.downloadedAPKPath
	rel := m.release.Clone()
	canSelfInstall := m.canSelfInstall
	if !canSelfInstall {
		m.status = StatusError
		m.errorCode = ErrCodeUnsupported
		m.errorMessage = "in-app APK installation is only supported on Android"
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}
	if apkPath == "" {
		if fromDownload {
			m.status = StatusError
			m.errorCode = ErrCodeInstallFailed
			m.errorMessage = "downloaded APK path is empty"
			snap := m.snapshotLocked()
			m.mu.Unlock()
			m.notify()
			return snap
		}
		m.mu.Unlock()
		return m.DownloadAndInstall(ctx)
	}
	m.installing = true
	m.mu.Unlock()

	clearInstalling := func() {
		m.mu.Lock()
		m.installing = false
		m.mu.Unlock()
	}

	if info, err := os.Lstat(apkPath); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		m.mu.Lock()
		m.installing = false
		m.downloadedAPKPath = ""
		m.verifiedSHA256 = ""
		if fromDownload {
			m.status = StatusError
			m.errorCode = ErrCodeInstallFailed
			m.errorMessage = "downloaded APK file is missing or invalid"
			snap := m.snapshotLocked()
			m.mu.Unlock()
			m.notify()
			return snap
		}
		m.status = StatusAvailable
		m.mu.Unlock()
		return m.DownloadAndInstall(ctx)
	}
	defer clearInstalling()

	// Re-verify SHA-256 right before invoking the package installer when an expected hash exists.
	if rel != nil && strings.TrimSpace(rel.ExpectedSHA256) != "" {
		actual, hashErr := FileSHA256(apkPath)
		if hashErr != nil || actual != strings.ToLower(strings.TrimSpace(rel.ExpectedSHA256)) {
			_ = os.Remove(apkPath)
			m.mu.Lock()
			m.downloadedAPKPath = ""
			m.verifiedSHA256 = ""
			m.status = StatusError
			m.errorCode = ErrCodeChecksumMismatch
			m.errorMessage = "cached APK failed SHA-256 verification and was removed"
			snap := m.snapshotLocked()
			m.mu.Unlock()
			m.notify()
			return snap
		}
	}

	canInstall, permErr := m.platform.CanInstallPackages(ctx)
	if permErr != nil {
		m.mu.Lock()
		m.status = StatusError
		m.errorCode = CodeOf(permErr)
		m.errorMessage = permErr.Error()
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}

	if !canInstall {
		m.mu.Lock()
		m.canInstallPackages = false
		m.status = StatusPermissionNeeded
		m.errorCode = ErrCodeNone
		m.errorMessage = ""
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}

	m.mu.Lock()
	m.canInstallPackages = true
	m.autoInstallPending = false
	m.status = StatusInstalling
	m.errorCode = ErrCodeNone
	m.errorMessage = ""
	m.mu.Unlock()
	m.notify()

	if err := ctx.Err(); err != nil {
		return m.handleDownloadError(err)
	}
	if err := m.platform.InstallAPK(ctx, apkPath); err != nil {
		code := CodeOf(err)
		m.mu.Lock()
		if code == ErrCodePermissionRequired {
			m.canInstallPackages = false
			m.status = StatusPermissionNeeded
			m.errorCode = ErrCodeNone
			m.errorMessage = ""
		} else {
			m.status = StatusError
			m.errorCode = code
			m.errorMessage = err.Error()
		}
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}

	// Return to ReadyToInstall after handing off to the system installer so if the
	// user dismisses the Android confirmation sheet they can tap Install again cleanly.
	m.mu.Lock()
	m.status = StatusReadyToInstall
	m.errorCode = ErrCodeNone
	m.errorMessage = ""
	snap := m.snapshotLocked()
	m.mu.Unlock()
	m.notify()
	return snap
}

// OpenInstallPermissionSettings opens Android's "Install unknown apps" settings page
// for LingerX and automatically resumes installation once granted.
func (m *Manager) OpenInstallPermissionSettings(ctx context.Context) Snapshot {
	m.mu.Lock()
	m.autoInstallPending = true
	m.errorCode = ErrCodeNone
	m.errorMessage = ""
	m.mu.Unlock()

	granted, err := m.platform.OpenUnknownSourcesSettings(ctx)
	if err != nil {
		m.mu.Lock()
		m.autoInstallPending = false
		m.status = StatusError
		m.errorCode = CodeOf(err)
		m.errorMessage = err.Error()
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.notify()
		return snap
	}

	m.mu.Lock()
	m.canInstallPackages = granted
	hasAPK := m.downloadedAPKPath != ""
	shouldInstall := granted && hasAPK && m.autoInstallPending
	if shouldInstall {
		m.autoInstallPending = false
	}
	if !granted {
		m.status = StatusPermissionNeeded
	}
	snap := m.snapshotLocked()
	m.mu.Unlock()

	if shouldInstall {
		return m.InstallDownloaded(ctx)
	}
	m.notify()
	return snap
}

// OnAppResumed rechecks unknown-sources permission when returning to the foreground
// and automatically continues installation if the user just granted it.
func (m *Manager) OnAppResumed(ctx context.Context) Snapshot {
	m.mu.Lock()
	waitingPerm := m.status == StatusPermissionNeeded
	autoPending := m.autoInstallPending
	hasAPK := m.downloadedAPKPath != ""
	canSelfInstall := m.canSelfInstall
	m.mu.Unlock()

	if !canSelfInstall || !waitingPerm {
		return m.Snapshot()
	}

	granted, err := m.platform.CanInstallPackages(ctx)
	if err != nil || !granted {
		return m.Snapshot()
	}

	m.mu.Lock()
	m.canInstallPackages = true
	shouldAutoInstall := autoPending && hasAPK && m.autoInstallPending
	if shouldAutoInstall {
		m.autoInstallPending = false
	}
	if !shouldAutoInstall {
		m.status = StatusReadyToInstall
	}
	m.mu.Unlock()

	if shouldAutoInstall {
		return m.InstallDownloaded(ctx)
	}
	m.notify()
	return m.Snapshot()
}

// SkipCurrentRelease persists the available release version as skipped and hides the banner.
func (m *Manager) SkipCurrentRelease() error {
	m.mu.Lock()
	rel := m.release.Clone()
	m.mu.Unlock()
	if rel == nil {
		return nil
	}
	norm := NormalizeVersion(rel.Version)
	err := m.updatePrefs(func(p *config.UpdatePreferences) {
		p.SkippedVersion = norm
	})
	m.mu.Lock()
	m.bannerDismissed = true
	m.mu.Unlock()
	m.notify()
	return err
}

// DismissBanner hides the non-intrusive top update banner for the rest of this session.
func (m *Manager) DismissBanner() {
	m.mu.Lock()
	m.bannerDismissed = true
	m.mu.Unlock()
	m.notify()
}

// SetAutoCheckEnabled enables or disables automatic launch update checks.
func (m *Manager) SetAutoCheckEnabled(enabled bool) error {
	err := m.updatePrefs(func(p *config.UpdatePreferences) {
		p.AutoCheckDisabled = !enabled
	})
	m.notify()
	return err
}

// OpenReleasePage opens the current release's GitHub HTML URL (or releases/latest) in the browser.
func (m *Manager) OpenReleasePage() error {
	m.mu.Lock()
	url := DefaultReleasePageURL
	if m.release != nil && strings.TrimSpace(m.release.HTMLURL) != "" {
		url = strings.TrimSpace(m.release.HTMLURL)
	}
	m.mu.Unlock()
	return m.platform.OpenURL(url)
}

func (m *Manager) syncPrefsFromStore() {
	if m.loadPrefs == nil {
		return
	}
	m.prefsMu.Lock()
	defer m.prefsMu.Unlock()
	prefs := config.NormalizeUpdatePreferences(m.loadPrefs())
	m.mu.Lock()
	m.autoCheckEnabled = prefs.AutoCheckEnabled()
	m.skippedVersion = prefs.SkippedVersion
	if prefs.LastCheckedAtUnix > 0 {
		m.lastCheckedAt = time.Unix(prefs.LastCheckedAtUnix, 0).UTC()
	}
	if prefs.ETag != "" && m.etag == "" {
		m.etag = prefs.ETag
	}
	m.mu.Unlock()
}

func (m *Manager) updatePrefs(mutate func(*config.UpdatePreferences)) error {
	m.prefsMu.Lock()
	defer m.prefsMu.Unlock()
	var prefs config.UpdatePreferences
	if m.loadPrefs != nil {
		prefs = config.NormalizeUpdatePreferences(m.loadPrefs())
	} else {
		m.mu.Lock()
		prefs = config.UpdatePreferences{
			AutoCheckDisabled: !m.autoCheckEnabled,
			SkippedVersion:    m.skippedVersion,
			ETag:              m.etag,
		}
		if !m.lastCheckedAt.IsZero() {
			prefs.LastCheckedAtUnix = m.lastCheckedAt.Unix()
		}
		m.mu.Unlock()
	}
	mutate(&prefs)
	prefs = config.NormalizeUpdatePreferences(prefs)
	m.mu.Lock()
	m.autoCheckEnabled = prefs.AutoCheckEnabled()
	m.skippedVersion = prefs.SkippedVersion
	m.etag = prefs.ETag
	if prefs.LastCheckedAtUnix > 0 {
		m.lastCheckedAt = time.Unix(prefs.LastCheckedAtUnix, 0).UTC()
	}
	m.mu.Unlock()
	if m.savePrefs != nil {
		return m.savePrefs(prefs)
	}
	return nil
}

func loadReleaseCache(cacheDir, endpointURL, etag, primaryABI, buildProfile string) *ReleaseInfo {
	data, err := os.ReadFile(filepath.Join(UpdatesDir(cacheDir), releaseCacheFile))
	if err != nil {
		return nil
	}
	var cached persistedReleaseCache
	if err := json.Unmarshal(data, &cached); err != nil {
		return nil
	}
	cachedProfile := NormalizeBuildProfile(cached.BuildProfile)
	if cachedProfile == "" {
		cachedProfile = BuildProfileSlim
	}
	wantProfile := NormalizeBuildProfile(buildProfile)
	if wantProfile == "" {
		wantProfile = BuildProfileSlim
	}
	if cached.Release == nil ||
		cached.EndpointURL != endpointURL ||
		cached.ETag != etag ||
		cached.PrimaryABI != primaryABI ||
		cachedProfile != wantProfile {
		return nil
	}
	return cached.Release
}

func saveReleaseCache(cacheDir string, cache persistedReleaseCache) {
	dir := UpdatesDir(cacheDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	data, err := json.Marshal(cache)
	if err != nil {
		return
	}
	tmpFile, err := os.CreateTemp(dir, releaseCacheFile+".*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmpFile.Name()
	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
	target := filepath.Join(dir, releaseCacheFile)
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
	}
}

func cleanupTempParts(cacheDir string) {
	dir := UpdatesDir(cacheDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if strings.HasSuffix(strings.ToLower(entry.Name()), ".part") {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}

func parseEnvBool(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
