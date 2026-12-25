package provider

import (
	"context"
	"os"
	"path/filepath"
	"time"
)

const (
	defaultAntigravityCredentialWatchInterval = time.Second
	defaultAntigravityKeychainDBWatchDebounce = 2 * time.Second
)

type antigravityWatchFileStat struct {
	exists  bool
	isDir   bool
	size    int64
	modTime int64
}

type antigravityAppDataWatchSnapshot struct {
	sourceDir     string
	dirStat       antigravityWatchFileStat
	tokenStat     antigravityWatchFileStat
	unifiedStat   antigravityWatchFileStat
	switchLock    antigravityWatchFileStat
	keyringMarker antigravityWatchFileStat
}

type antigravityKeychainDBWatchSnapshot struct {
	path string
	stat antigravityWatchFileStat
}

func statAntigravityWatchPath(path string) antigravityWatchFileStat {
	if path == "" {
		return antigravityWatchFileStat{}
	}
	info, err := os.Stat(path)
	if err != nil {
		return antigravityWatchFileStat{}
	}
	return antigravityWatchFileStat{
		exists:  true,
		isDir:   info.IsDir(),
		size:    info.Size(),
		modTime: info.ModTime().UnixNano(),
	}
}

func snapshotAntigravityAppDataWatch(env map[string]string) antigravityAppDataWatchSnapshot {
	sourceDir, keyringMarkerFile, _ := antigravityWatchPaths(env)
	if sourceDir == "" {
		return antigravityAppDataWatchSnapshot{}
	}
	return antigravityAppDataWatchSnapshot{
		sourceDir:     sourceDir,
		dirStat:       statAntigravityWatchPath(sourceDir),
		tokenStat:     statAntigravityWatchPath(filepath.Join(sourceDir, "antigravity-oauth-token")),
		unifiedStat:   statAntigravityWatchPath(filepath.Join(sourceDir, "antigravity-oauth-token-unified")),
		switchLock:    statAntigravityWatchPath(filepath.Join(sourceDir, ".orca-credential-switch")),
		keyringMarker: statAntigravityWatchPath(filepath.Join(sourceDir, "cache", keyringMarkerFile)),
	}
}

func snapshotAntigravityKeychainDBWatch(env map[string]string) antigravityKeychainDBWatchSnapshot {
	_, _, path := antigravityWatchPaths(env)
	if path == "" {
		return antigravityKeychainDBWatchSnapshot{}
	}
	return antigravityKeychainDBWatchSnapshot{
		path: path,
		stat: statAntigravityWatchPath(path),
	}
}

// StartAntigravityCredentialWatcher polls lightweight filesystem metadata for
// Antigravity credential stores (the app-data directory, OAuth token file,
// Orca switch lock directory, keyring-unavailable marker, and on macOS the
// login Keychain database file). Idle ticks perform only os.Stat calls and
// spawn zero subprocesses; when any watched stat changes, it invalidates the
// cached Orca identity lookup and invokes onChanged so MonitorRuntimeDiagnostics
// can verify whether the active Antigravity account actually switched.
func StartAntigravityCredentialWatcher(
	ctx context.Context,
	resolveEnv func() map[string]string,
	interval time.Duration,
	onChanged func(),
) {
	if onChanged == nil {
		return
	}
	if interval <= 0 {
		interval = defaultAntigravityCredentialWatchInterval
	}
	currentEnv := func() map[string]string {
		if resolveEnv == nil {
			return nil
		}
		return resolveEnv()
	}

	env := currentEnv()
	lastApp := snapshotAntigravityAppDataWatch(env)
	lastKeychain := snapshotAntigravityKeychainDBWatch(env)
	var lastKeychainNotify time.Time
	keychainPending := false

	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				env := currentEnv()
				nextApp := snapshotAntigravityAppDataWatch(env)
				nextKeychain := snapshotAntigravityKeychainDBWatch(env)

				appChanged := nextApp != lastApp
				keychainChanged := nextKeychain != lastKeychain
				lastApp = nextApp
				lastKeychain = nextKeychain

				if appChanged {
					keychainPending = false
					lastKeychainNotify = now
					invalidateAntigravityOrcaCache()
					onChanged()
					continue
				}
				if keychainChanged {
					keychainPending = true
				}
				if keychainPending && (lastKeychainNotify.IsZero() || now.Sub(lastKeychainNotify) >= defaultAntigravityKeychainDBWatchDebounce) {
					keychainPending = false
					lastKeychainNotify = now
					invalidateAntigravityOrcaCache()
					onChanged()
				}
			}
		}
	}()
}

func shouldSkipCredentialsOnlyMonitorWake(
	checkCredentialsOnly, requested, envChanged, executablesChanged, antigravityCredChanged bool,
	requestedRuntimes map[string]bool,
) bool {
	return checkCredentialsOnly && !requested && !envChanged && !executablesChanged && !antigravityCredChanged && len(requestedRuntimes) == 0
}

func shouldSkipAuthDiagnosticRefresh(diagnostic RuntimeDiagnostic, retryFailed, isUrgent bool) bool {
	urgentAntigravityCatalogRecovery := isUrgent && diagnostic.Type == "antigravity"
	if !urgentAntigravityCatalogRecovery && (diagnostic.Type == "codex" || diagnostic.Type == "pi" || diagnostic.Type == "antigravity") && diagnostic.Status == "error" && diagnostic.ModelCatalogError != "" {
		return true
	}
	if diagnostic.ExecutablePath == "" {
		return true
	}
	switch diagnostic.Status {
	case "ready", "authentication_required":
		return false
	case "error":
		if diagnostic.Version == "" {
			return true
		}
		if retryFailed && diagnostic.authProbeFailed && diagnostic.Error != nil && diagnostic.Error.Code == "RUNTIME_DIAGNOSTIC_FAILED" {
			return false
		}
		return !(urgentAntigravityCatalogRecovery && diagnostic.ModelCatalogError != "")
	default:
		return true
	}
}

func shouldSkipAntigravityContextWindowSweep(diagnostic RuntimeDiagnostic, urgent bool) bool {
	return !urgent &&
		diagnostic.Type == "antigravity" &&
		diagnostic.Status == "ready" &&
		hasResolvedModelLinks(diagnostic.Models)
}
