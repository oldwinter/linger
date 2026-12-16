package provider

import (
	"context"
	"os"
	"path/filepath"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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
	sourceDir := localworkspace.AntigravityUserAppDataDir(env)
	if sourceDir == "" {
		return antigravityAppDataWatchSnapshot{}
	}
	return antigravityAppDataWatchSnapshot{
		sourceDir:     sourceDir,
		dirStat:       statAntigravityWatchPath(sourceDir),
		tokenStat:     statAntigravityWatchPath(filepath.Join(sourceDir, "antigravity-oauth-token")),
		switchLock:    statAntigravityWatchPath(filepath.Join(sourceDir, ".orca-credential-switch")),
		keyringMarker: statAntigravityWatchPath(filepath.Join(sourceDir, "cache", localworkspace.AntigravityKeyringUnavailableFile)),
	}
}

func snapshotAntigravityKeychainDBWatch(env map[string]string) antigravityKeychainDBWatchSnapshot {
	path := localworkspace.AntigravityKeychainLoginDBPath(env)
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
					localworkspace.InvalidateAntigravityOrcaIdentityCache()
					onChanged()
					continue
				}
				if keychainChanged {
					keychainPending = true
				}
				if keychainPending && (lastKeychainNotify.IsZero() || now.Sub(lastKeychainNotify) >= defaultAntigravityKeychainDBWatchDebounce) {
					keychainPending = false
					lastKeychainNotify = now
					localworkspace.InvalidateAntigravityOrcaIdentityCache()
					onChanged()
				}
			}
		}
	}()
}
