package native

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	privfs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	procsandbox "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	daemonws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	antigravitySweepSeedMaxBytes        = 4 << 20
	antigravityStartupStderrMaxRune     = 500
	antigravitySweepPrefix              = "antigravity-sweep-"
	antigravitySweepFallbackPrefix      = "linger-agy-sweep-"
	antigravityForceFileTokenStorageEnv = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" //nolint:gosec // environment variable name, not a credential
)

// Protect every login path even when Keychain prevents staging the files.
var (
	antigravityConfigFiles    = []string{daemonws.AntigravitySettingsFile, daemonws.AntigravityInstallationIDFile}
	antigravityBootstrapFiles = slices.Concat(antigravityConfigFiles, daemonws.AntigravityOAuthFilesAndMarkers())
)

var (
	antigravityURLPattern           = regexp.MustCompile(`https?://[^\s"'<>)\]]+`)
	antigravityGoogleAccessPattern  = regexp.MustCompile(`\bya29\.[A-Za-z0-9._-]{8,}`)
	antigravityGoogleRefreshPattern = regexp.MustCompile(`\b1//[A-Za-z0-9._-]{12,}`)
	antigravityGoogleCodePattern    = regexp.MustCompile(`\b4/0[A-Za-z0-9._/-]{8,}`)
	antigravityOAuthNamedParam      = regexp.MustCompile(`(?i)\b(authorization_code|auth_code|code_verifier|code_challenge|oauth_token|session_token|bearer_token|id_token|access_token|refresh_token|client_secret)\s*([:=])\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&,;)}\]]+)`)
	antigravityOAuthStateCodeParam  = regexp.MustCompile(`(?i)\b(state|code)\s*([:=])\s*("[^"\r\n]{16,}"|'[^'\r\n]{16,}'|[A-Za-z0-9._~+/=-]{16,})`)
)

// antigravityLaunchEnv holds the effective runtime home, app data store root,
// launch arguments, sandbox policy, child-only storage override flag, and
// cleanup callback resolved for one `agy acp` launch.
type antigravityLaunchEnv struct {
	runtimeHome         string
	storeRoot           string
	launchArgs          []string
	sandboxPolicy       *procsandbox.Policy
	forceFileTokenStore bool
	cleanup             func() error
}

// antigravityInvocation constructs the child Invocation for one `agy acp`
// process. When host-Keychain projection is active, it injects
// AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 strictly into the child process
// environment slice without mutating profile.Env or host environment maps.
func antigravityInvocation(program string, profile Profile, launchEnv antigravityLaunchEnv) Invocation {
	inv := profileInvocation(program, nil, profile.Env)
	if launchEnv.forceFileTokenStore {
		inv.Env = setAntigravityChildEnvVar(inv.Env, antigravityForceFileTokenStorageEnv, "1")
	}
	return inv.WithSandbox(launchEnv.sandboxPolicy, profile.SandboxApplyOptions, profile.OnSandboxCleanup)
}

func setAntigravityChildEnvVar(entries []string, key, value string) []string {
	out := make([]string, 0, len(entries)+1)
	for _, entry := range entries {
		if existingKey, _, ok := strings.Cut(entry, "="); ok && strings.EqualFold(existingKey, key) {
			continue
		}
		out = append(out, entry)
	}
	return append(out, key+"="+value)
}

func antigravitySandboxReadOnlySweep(profile Profile) bool {
	return profile.SandboxPolicy != nil && profile.SandboxPolicy.ReadOnlySweep
}

func antigravityCanReuseResident(readOnlySweep bool, profile Profile, key string) bool {
	return !readOnlySweep && !antigravitySandboxReadOnlySweep(profile) && key != "" && antigravityResidents.enabled()
}

func applyAntigravityExitDiagnostics(outcome *Outcome, proc *acpProcess, exitedBeforeStop, earlyExit bool) {
	if outcome.Status != statusFailed || !exitedBeforeStop {
		return
	}
	if !proc.signaled.Load() && proc.cmd != nil && proc.cmd.ProcessState != nil {
		mergeProcessExitDiagnostics(&outcome.Diagnostics, proc.cmd.ProcessState)
	}
	outcome.Error = finalizeAntigravityExitError(outcome.Error, earlyExit, outcome.Diagnostics, proc.sanitizedStderr())
}

// prepareAntigravityLaunchEnv prepares the launch paths and OS sandbox policy
// for one `agy acp` process. Under ReadOnlySweep, it stages an ephemeral
// `--gemini-dir` and `acp.log` inside an already-writable operation temp root
// with seeded bootstrap files so `agy` can initialize its runtime state while
// keeping the workspace, hook directory, and real RuntimeHome strictly
// read-only on both macOS Seatbelt and Linux Landlock.
func prepareAntigravityLaunchEnv(ctx context.Context, profile Profile, spec RunSpec, hookDir string, hookArgs []string) (antigravityLaunchEnv, error) {
	cleanHome := cleanAntigravityRuntimeHome(spec.RuntimeHome)
	if cleanHome != "" && !filepath.IsAbs(cleanHome) {
		return antigravityLaunchEnv{}, errors.New("Antigravity Runtime home must be absolute")
	}
	if profile.SandboxPolicy == nil {
		launchArgs, err := antigravityLaunchArgs(cleanHome, hookArgs)
		if err != nil {
			return antigravityLaunchEnv{}, err
		}
		return antigravityLaunchEnv{
			runtimeHome:         cleanHome,
			storeRoot:           antigravityAppDataDir(cleanHome, profile.Env),
			launchArgs:          launchArgs,
			forceFileTokenStore: cleanHome != "" && daemonws.AntigravityRuntimeHomeKeychainProjected(cleanHome),
		}, nil
	}
	if !profile.SandboxPolicy.ReadOnlySweep {
		launchArgs, err := antigravityLaunchArgs(cleanHome, hookArgs)
		if err != nil {
			return antigravityLaunchEnv{}, err
		}
		policy := buildAntigravityNormalPolicyForOS(
			runtime.GOOS,
			*profile.SandboxPolicy,
			cleanHome,
			hookDir,
			profile.Env,
		)
		return antigravityLaunchEnv{
			runtimeHome:         cleanHome,
			storeRoot:           antigravityAppDataDir(cleanHome, profile.Env),
			launchArgs:          launchArgs,
			sandboxPolicy:       &policy,
			forceFileTokenStore: cleanHome != "" && daemonws.AntigravityRuntimeHomeKeychainProjected(cleanHome),
		}, nil
	}

	protected := collectAntigravityProtectedPaths(spec.Dir, hookDir, cleanHome)
	sweepHome, addSweepWritable, cleanup, err := allocateAntigravitySweepHome(profile.SandboxPolicy.WritablePaths, profile.TempBase, protected)
	if err != nil {
		return antigravityLaunchEnv{}, fmt.Errorf("prepare Antigravity read_only_sweep home: %w", err)
	}
	sweepAppData, keychainProjected, err := stageAntigravitySweepHomeWithMode(ctx, sweepHome, cleanHome, profile)
	if err != nil {
		if cleanup != nil {
			_ = cleanup()
		}
		return antigravityLaunchEnv{}, fmt.Errorf("stage Antigravity read_only_sweep home: %w", err)
	}
	launchArgs, err := antigravityLaunchArgs(sweepHome, hookArgs)
	if err != nil {
		if cleanup != nil {
			_ = cleanup()
		}
		return antigravityLaunchEnv{}, err
	}
	denyRealRuntimeHome := keychainProjected || (profile.AntigravityUseHostKeychain != nil && *profile.AntigravityUseHostKeychain)
	if denyRealRuntimeHome && cleanHome != "" && antigravityPathsOverlap(sweepHome, cleanHome) {
		if cleanup != nil {
			_ = cleanup()
		}
		return antigravityLaunchEnv{}, errors.New("Antigravity read_only_sweep home overlaps real Runtime home")
	}
	policy := buildAntigravityReadOnlySweepPolicyForOS(
		runtime.GOOS,
		*profile.SandboxPolicy,
		spec.Dir,
		hookDir,
		cleanHome,
		sweepHome,
		addSweepWritable,
		denyRealRuntimeHome,
		profile.Env,
	)
	return antigravityLaunchEnv{
		runtimeHome:         sweepHome,
		storeRoot:           sweepAppData,
		launchArgs:          launchArgs,
		sandboxPolicy:       &policy,
		forceFileTokenStore: keychainProjected,
		cleanup:             cleanup,
	}, nil
}

// buildAntigravityNormalPolicyForOS constructs the OS sandbox Policy for a
// standard (non-read_only_sweep) `agy acp` process targeting goos.
//
// Security invariants across platforms:
//   - hookDir (holding managed .agents/hooks.json in a private temp root
//     outside RuntimeHome and WorkingDirectory) is always locked in
//     ReadOnlyPaths on every platform.
//   - On macOS Seatbelt and Windows NTFS DACL, an existing projected
//     <runtimeHome>/gemini/antigravity-cli/settings.json is additionally locked
//     in ReadOnlyPaths while keeping <runtimeHome>, <runtimeHome>/gemini, and
//     <runtimeHome>/gemini/antigravity-cli writable for acp.log, sessions, and
//     installation_id.
//   - On Linux Landlock, per-file settings.json sealing inside writable
//     RuntimeHome is omitted in normal mode because Landlock's addAllowedTree
//     omits every strict ancestor of any excluded ReadOnlyPaths entry, which
//     strips writeDir | readDir from <runtimeHome>, <runtimeHome>/gemini, and
//     <runtimeHome>/gemini/antigravity-cli. Read-only sweeps continue to seal
//     the entire realRuntimeHome.
func buildAntigravityNormalPolicyForOS(
	goos string,
	base procsandbox.Policy,
	cleanHome, hookDir string,
	env map[string]string,
) procsandbox.Policy {
	cloned := base
	readOnlyPaths := slices.Clone(base.ReadOnlyPaths)
	writablePaths := slices.Clone(base.WritablePaths)
	if hookDir != "" && filepath.IsAbs(hookDir) {
		readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, hookDir)
	}
	if cleanHome != "" {
		if goos != "linux" {
			settingsPath := filepath.Join(antigravityAppDataDir(cleanHome, env), daemonws.AntigravitySettingsFile)
			if filepath.IsAbs(settingsPath) {
				if _, statErr := os.Lstat(settingsPath); statErr == nil {
					readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, settingsPath)
				}
			}
		}
		logPath := daemonws.AntigravityACPLogPath(cleanHome)
		if filepath.IsAbs(logPath) {
			writablePaths = appendUniqueAbsPath(writablePaths, logPath)
		}
	}
	cloned.ReadOnlyPaths = readOnlyPaths
	cloned.WritablePaths = writablePaths
	return cloned
}

// buildAntigravityReadOnlySweepPolicyForOS constructs the OS sandbox Policy for
// a read_only_sweep `agy acp` process targeting goos.
//
// Security invariants across platforms:
//   - Workspace, hookDir, and realRuntimeHome (holding the real settings.json,
//     OAuth files, source markers, and installation_id)
//     are always locked in ReadOnlyPaths and never placed in WritablePaths.
//   - When denyRealRuntimeHome is true (host-Keychain projection under
//     read_only_sweep), realRuntimeHome is additionally added to DeniedPaths so
//     macOS Seatbelt emits `(deny file-read* file-write* ...)` last and Linux
//     Landlock/bwrap deny both reads and writes to the persistent RuntimeHome
//     while the child uses only its ephemeral sweepHome token copy.
//   - On macOS Seatbelt (last-match-wins), the staged bootstrap files inside
//     sweepHome are additionally locked in ReadOnlyPaths so Seatbelt emits
//     `(deny file-write* ...)` after `(allow file-write* ...)` for WritablePaths.
//   - On Linux Landlock (strictly additive), ReadOnlyPaths must not sit inside
//     WritablePaths because excluding a leaf prevents Landlock from granting
//     directory-create rights on its ancestor; realRuntimeHome sits outside
//     WritablePaths so real credentials and settings stay kernel-immutable while
//     the ephemeral sweepHome stays writable for `agy` runtime state and is
//     deleted on process exit.
func buildAntigravityReadOnlySweepPolicyForOS(
	goos string,
	base procsandbox.Policy,
	workspaceDir, hookDir, realRuntimeHome, sweepHome string,
	addSweepWritable, denyRealRuntimeHome bool,
	env map[string]string,
) procsandbox.Policy {
	cloned := base
	cloned.ReadOnlySweep = true
	readOnlyPaths := slices.Clone(base.ReadOnlyPaths)
	writablePaths := slices.Clone(base.WritablePaths)
	deniedPaths := slices.Clone(base.DeniedPaths)

	if addSweepWritable && sweepHome != "" && filepath.IsAbs(sweepHome) {
		writablePaths = appendUniqueAbsPath(writablePaths, sweepHome)
	}
	readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, workspaceDir)
	readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, hookDir)
	if realRuntimeHome != "" && filepath.IsAbs(realRuntimeHome) {
		readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, realRuntimeHome)
		if denyRealRuntimeHome {
			deniedPaths = appendUniqueAbsPath(deniedPaths, realRuntimeHome)
		}
	} else if userAppData := daemonws.AntigravityUserAppDataDir(env); userAppData != "" && filepath.IsAbs(userAppData) {
		for _, name := range antigravityBootstrapFiles {
			candidate := filepath.Join(userAppData, name)
			if _, err := os.Lstat(candidate); err == nil {
				readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, candidate)
			}
		}
		if denyRealRuntimeHome {
			for _, name := range daemonws.AntigravityOAuthFileNames() {
				candidate := filepath.Join(userAppData, name)
				if sweepHome == "" || !antigravityPathsOverlap(candidate, sweepHome) {
					deniedPaths = appendUniqueAbsPath(deniedPaths, candidate)
				}
			}
		}
	}
	if goos == "darwin" && sweepHome != "" && filepath.IsAbs(sweepHome) {
		sweepAppData := daemonws.AntigravityAppDataDir(sweepHome)
		for _, name := range antigravityBootstrapFiles {
			readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, filepath.Join(sweepAppData, name))
		}
		readOnlyPaths = appendUniqueAbsPath(readOnlyPaths, filepath.Join(
			sweepAppData,
			daemonws.AntigravityCacheDir,
			daemonws.AntigravityKeyringUnavailableFile,
		))
	}
	cloned.ReadOnlyPaths = readOnlyPaths
	cloned.WritablePaths = writablePaths
	cloned.DeniedPaths = deniedPaths
	return cloned
}

func appendUniqueAbsPath(paths []string, raw string) []string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return paths
	}
	clean := filepath.Clean(trimmed)
	if slices.Contains(paths, clean) {
		return paths
	}
	return append(paths, clean)
}

func collectAntigravityProtectedPaths(workspaceDir, hookDir, realRuntimeHome string) []string {
	var protected []string
	protected = appendUniqueAbsPath(protected, workspaceDir)
	protected = appendUniqueAbsPath(protected, hookDir)
	protected = appendUniqueAbsPath(protected, realRuntimeHome)
	return protected
}

func canonicalAntigravityPath(path string) string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	// Resolve the deepest existing ancestor so ephemeral paths deleted during
	// cleanup still canonicalize platform symlink prefixes (e.g. /var -> /private/var).
	cursor := clean
	var tail []string
	for {
		parent := filepath.Dir(cursor)
		if parent == cursor {
			return clean
		}
		tail = append(tail, filepath.Base(cursor))
		cursor = parent
		if resolved, err := filepath.EvalSymlinks(cursor); err == nil && resolved != "" {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...))
		}
	}
}

func antigravityPathContains(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func antigravityPathsOverlap(a, b string) bool {
	ca, cb := canonicalAntigravityPath(a), canonicalAntigravityPath(b)
	return antigravityPathContains(ca, cb) || antigravityPathContains(cb, ca)
}

func antigravityPathOverlapsAny(candidate string, protected []string) bool {
	for _, p := range protected {
		if antigravityPathsOverlap(candidate, p) {
			return true
		}
	}
	return false
}

func allocateAntigravitySweepHome(writablePaths []string, tempBase string, protected []string) (sweepHome string, addWritable bool, cleanup func() error, err error) {
	for _, raw := range writablePaths {
		candidate := strings.TrimSpace(raw)
		if candidate == "" || !filepath.IsAbs(candidate) {
			continue
		}
		info, statErr := os.Stat(candidate)
		if statErr != nil || !info.IsDir() {
			continue
		}
		if antigravityPathOverlapsAny(candidate, protected) {
			continue
		}
		dir, mkErr := os.MkdirTemp(candidate, antigravitySweepPrefix)
		if mkErr != nil {
			return "", false, nil, mkErr
		}
		return dir, false, func() error { return os.RemoveAll(dir) }, nil
	}
	fallbackBase := strings.TrimSpace(tempBase)
	if fallbackBase != "" && antigravityPathOverlapsAny(fallbackBase, protected) {
		fallbackBase = ""
	}
	root, removeRoot, err := daemonws.PrivateTempRoot(fallbackBase, antigravitySweepFallbackPrefix)
	if err != nil {
		return "", false, nil, err
	}
	if antigravityPathOverlapsAny(root, protected) {
		if removeRoot != nil {
			_ = removeRoot()
		}
		return "", false, nil, errors.New("Antigravity read_only_sweep fallback temp overlaps protected path")
	}
	return root, true, removeRoot, nil
}

func stageAntigravitySweepHome(ctx context.Context, sweepHome, realRuntimeHome string, profile Profile) (string, error) {
	appData, _, err := stageAntigravitySweepHomeWithMode(ctx, sweepHome, realRuntimeHome, profile)
	return appData, err
}

func stageAntigravitySweepHomeWithMode(ctx context.Context, sweepHome, realRuntimeHome string, profile Profile) (string, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	geminiDir := daemonws.AntigravityGeminiDir(sweepHome)
	sweepAppData := daemonws.AntigravityAppDataDir(sweepHome)
	for _, dir := range []string{sweepHome, geminiDir, sweepAppData} {
		if err := privfs.EnsureDir(dir); err != nil {
			return "", false, err
		}
	}
	var seed daemonws.AntigravityRuntimeHomeOptions
	if profile.AntigravityUseHostKeychain != nil {
		seed.UseHostKeychain = *profile.AntigravityUseHostKeychain
	} else if realRuntimeHome == "" || runtime.GOOS == "darwin" && !profile.AntigravityFileWrapper {
		seed = *antigravityBackgroundSeed(ctx, profile.Env, profile.AntigravityFileWrapper, false, daemonws.AntigravityFileLogin{})
		if err := ctx.Err(); err != nil {
			return "", false, err
		}
	}
	if realRuntimeHome == "" {
		if err := daemonws.SeedAntigravityAppDataDirWithOptions(sweepAppData, profile.Env, seed); err != nil {
			return "", false, err
		}
		if seed.UseHostKeychain {
			projected, err := daemonws.ProjectAntigravityKeychainTokenIntoAppDataDir(ctx, sweepAppData, profile.Env)
			if err != nil {
				return "", false, err
			}
			return sweepAppData, projected, nil
		}
		return sweepAppData, false, nil
	}
	// A fresh sweep has no confirmed login to preserve during a store outage.
	if seed.PreserveLogin {
		return "", false, daemonws.ErrAntigravityLoginUnavailable
	}
	if err := copyAntigravityBootstrapFiles(realRuntimeHome, sweepAppData, seed.UseHostKeychain); err != nil {
		return "", false, err
	}
	if err := ensureAntigravitySweepInstallationID(sweepAppData); err != nil {
		return "", false, err
	}
	if seed.UseHostKeychain {
		projected, err := daemonws.ProjectAntigravityKeychainTokenIntoAppDataDir(ctx, sweepAppData, profile.Env)
		if err != nil {
			return "", false, err
		}
		return sweepAppData, projected, nil
	}
	return sweepAppData, false, nil
}

func copyAntigravityBootstrapFiles(realRuntimeHome, destAppData string, useHostKeychain bool) error {
	info, err := os.Lstat(realRuntimeHome)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("Antigravity Runtime home must be a real directory")
	}
	runtimeRoot, err := os.OpenRoot(realRuntimeHome)
	if err != nil {
		return err
	}
	defer runtimeRoot.Close()
	geminiRoot, err := runtimeRoot.OpenRoot("gemini")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("open Antigravity gemini directory: %w", err)
	}
	defer geminiRoot.Close()
	root, err := geminiRoot.OpenRoot("antigravity-cli")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("open Antigravity app data directory: %w", err)
	}
	defer root.Close()

	files := antigravityBootstrapFiles
	if useHostKeychain {
		// Copy only non-OAuth config from realRuntimeHome; Keychain-mode
		// sweeps project their OAuth token directly into ephemeral opTemp.
		files = antigravityConfigFiles
	}
	for _, name := range files {
		data, ok, readErr := readRegularFileFromRoot(root, name, antigravitySweepSeedMaxBytes)
		if readErr != nil {
			return readErr
		}
		if !ok {
			continue
		}
		if err := privfs.WriteFile(filepath.Join(destAppData, name), data, true); err != nil {
			return err
		}
	}
	cacheInfo, cacheErr := root.Lstat(daemonws.AntigravityCacheDir)
	if errors.Is(cacheErr, os.ErrNotExist) {
		return nil
	}
	if cacheErr != nil {
		return cacheErr
	}
	if cacheInfo.Mode()&os.ModeSymlink != 0 || !cacheInfo.IsDir() {
		return errors.New("Antigravity Runtime cache directory must be a real directory")
	}
	if useHostKeychain {
		// A stale keyring-unavailable marker would force agy back to file storage.
		return nil
	}
	markerRel := filepath.Join(daemonws.AntigravityCacheDir, daemonws.AntigravityKeyringUnavailableFile)
	markerInfo, markerErr := root.Lstat(markerRel)
	if errors.Is(markerErr, os.ErrNotExist) {
		return nil
	}
	if markerErr != nil {
		return markerErr
	}
	if markerInfo.Mode()&os.ModeSymlink != 0 || !markerInfo.Mode().IsRegular() {
		return fmt.Errorf("Antigravity keyring marker %s must be a regular file", markerRel)
	}
	destCache := filepath.Join(destAppData, daemonws.AntigravityCacheDir)
	if err := privfs.EnsureDir(destCache); err != nil {
		return err
	}
	if err := privfs.WriteFile(filepath.Join(destCache, daemonws.AntigravityKeyringUnavailableFile), []byte{}, true); err != nil {
		return err
	}
	return nil
}

func readRegularFileFromRoot(root *os.Root, rel string, maxBytes int64) ([]byte, bool, error) {
	info, err := root.Lstat(rel)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, false, fmt.Errorf("Antigravity bootstrap file %s must be a regular file", rel)
	}
	if info.Size() > maxBytes {
		return nil, false, fmt.Errorf("Antigravity bootstrap file %s exceeds %d bytes", rel, maxBytes)
	}
	file, err := root.OpenFile(rel, daemonws.AntigravitySeedReadFlags(), 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	defer file.Close()
	openedInfo, err := file.Stat()
	if err != nil {
		return nil, false, err
	}
	if !openedInfo.Mode().IsRegular() {
		return nil, false, fmt.Errorf("Antigravity bootstrap file %s must be a regular file", rel)
	}
	if !os.SameFile(info, openedInfo) {
		return nil, false, fmt.Errorf("Antigravity bootstrap file %s changed during open", rel)
	}
	if openedInfo.Size() > maxBytes {
		return nil, false, fmt.Errorf("Antigravity bootstrap file %s exceeds %d bytes", rel, maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(data)) > maxBytes {
		return nil, false, fmt.Errorf("Antigravity bootstrap file %s exceeds %d bytes", rel, maxBytes)
	}
	return data, true, nil
}

func ensureAntigravitySweepInstallationID(appDataDir string) error {
	target := filepath.Join(appDataDir, daemonws.AntigravityInstallationIDFile)
	if info, err := os.Lstat(target); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
		return nil
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Errorf("generate Antigravity sweep installation_id: %w", err)
	}
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	id := fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", raw[0:4], raw[4:6], raw[6:8], raw[8:10], raw[10:16])
	return privfs.WriteFile(target, []byte(id), true)
}

func chainAntigravityCleanup(first, second func() error) func() error {
	if first == nil {
		return second
	}
	if second == nil {
		return first
	}
	return func() error {
		return errors.Join(first(), second())
	}
}

// sanitizeAntigravityStderr strips control characters, applies standard secret
// redaction, and scrubs all HTTP(S) URLs (including OAuth login links and
// loopback hook URLs), Google OAuth tokens, and auth parameters before bounding
// the text to a single-line diagnostic hint.
func sanitizeAntigravityStderr(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	cleaned := sanitizeDiagnostic(trimmed)
	cleaned = antigravityURLPattern.ReplaceAllString(cleaned, "[REDACTED URL]")
	cleaned = antigravityGoogleAccessPattern.ReplaceAllString(cleaned, "[REDACTED OAUTH TOKEN]")
	cleaned = antigravityGoogleRefreshPattern.ReplaceAllString(cleaned, "[REDACTED OAUTH TOKEN]")
	cleaned = antigravityGoogleCodePattern.ReplaceAllString(cleaned, "[REDACTED AUTH CODE]")
	cleaned = antigravityOAuthNamedParam.ReplaceAllString(cleaned, "${1}${2}[REDACTED]")
	cleaned = antigravityOAuthStateCodeParam.ReplaceAllStringFunc(cleaned, redactLongStateOrCodeParam)
	normalized := collapseAntigravityWhitespace(cleaned)
	return boundAntigravityRunes(normalized, antigravityStartupStderrMaxRune)
}

func redactLongStateOrCodeParam(match string) string {
	sepIdx := strings.IndexAny(match, ":=")
	if sepIdx < 0 || sepIdx+1 >= len(match) {
		return match
	}
	prefix := match[:sepIdx+1]
	rawVal := strings.TrimSpace(match[sepIdx+1:])
	unquoted := strings.Trim(rawVal, `"'`)
	if isAntigravityUpperErrorEnum(unquoted) {
		return match
	}
	return prefix + "[REDACTED]"
}

func isAntigravityUpperErrorEnum(val string) bool {
	if val == "" || !strings.ContainsRune(val, '_') {
		return false
	}
	for _, r := range val {
		if (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' {
			return false
		}
	}
	return true
}

func collapseAntigravityWhitespace(s string) string {
	var out strings.Builder
	out.Grow(len(s))
	pendingSpace := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			if out.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		if pendingSpace {
			out.WriteByte(' ')
			pendingSpace = false
		}
		out.WriteRune(r)
	}
	return out.String()
}

func boundAntigravityRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return strings.TrimRight(string(runes[:maxRunes-3]), " ") + "..."
}

func appendAntigravityStderr(message, sanitizedStderr string) string {
	if sanitizedStderr == "" {
		return message
	}
	return message + "; antigravity stderr: " + sanitizedStderr
}

// classifyAntigravityInitializeFailure distinguishes genuine ACP protocol
// version or JSON-RPC handshake schema mismatches from early subprocess exits
// or transport closures before the ACP handshake completes.
func classifyAntigravityInitializeFailure(err error) (failureCode, internalMsg, publicDetail string, diag RuntimeFailureDiagnostics, earlyExit bool) {
	if errors.Is(err, errACPProtocolIncompatible) {
		msg := "Antigravity ACP handshake failed: " + err.Error()
		return "protocol_incompatible", msg, msg, RuntimeFailureDiagnostics{}, false
	}
	var rpc *acpError
	if errors.As(err, &rpc) {
		if code, rpcDiag := acpErrorFailure(err); code != "" {
			return code, "Antigravity ACP handshake failed: " + err.Error(), acpPublicErrorMessage("Antigravity ACP handshake failed", err), rpcDiag, false
		}
		switch rpc.Code {
		case -32600, -32601, acpInvalidParams:
			msg := "Antigravity ACP handshake failed: " + err.Error()
			return "protocol_incompatible", msg, msg, RuntimeFailureDiagnostics{}, false
		default:
			return "", "Antigravity ACP handshake failed: " + err.Error(), acpPublicErrorMessage("Antigravity could not initialize", err), RuntimeFailureDiagnostics{}, false
		}
	}
	switch {
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		msg := "Antigravity ACP handshake failed: " + err.Error()
		return "", msg, msg, RuntimeFailureDiagnostics{}, false
	case errors.Is(err, errACPClosed):
		const msg = "Antigravity exited before ACP handshake completed"
		return "", msg, msg, RuntimeFailureDiagnostics{}, true
	}
	return "", "Antigravity ACP startup failed: " + err.Error(), "Antigravity exited before ACP handshake completed", RuntimeFailureDiagnostics{}, true
}

func (t *antigravityTurn) initializeFailed(started time.Time, err error) Outcome {
	code, internalMsg, publicDetail, diag, earlyExit := classifyAntigravityInitializeFailure(err)
	t.earlyExit = earlyExit
	return Outcome{
		Status:       statusFailed,
		FailureCode:  code,
		Error:        internalMsg,
		PublicDetail: publicDetail,
		Diagnostics:  diag,
		ElapsedMs:    time.Since(started).Milliseconds(),
	}
}

func finalizeAntigravityExitError(message string, earlyExit bool, diag RuntimeFailureDiagnostics, sanitizedStderr string) string {
	out := message
	if earlyExit {
		switch {
		case diag.Signal != "" && !strings.Contains(out, diag.Signal):
			out += fmt.Sprintf(" (signal %s)", diag.Signal)
		case diag.ExitCode != nil && *diag.ExitCode != 0:
			exitText := fmt.Sprintf("exit code %d", *diag.ExitCode)
			if !strings.Contains(out, exitText) {
				out += " (" + exitText + ")"
			}
		}
	}
	return appendAntigravityStderr(out, sanitizedStderr)
}
