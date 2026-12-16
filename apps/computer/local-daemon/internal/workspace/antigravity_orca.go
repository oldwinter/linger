package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	antigravityOrcaCommandTimeout   = 2 * time.Second
	antigravityOrcaPositiveCacheTTL = 10 * time.Second
	antigravityOrcaNegativeCacheTTL = 30 * time.Second
	antigravityOrcaBackoffInitial   = 2 * time.Second
	antigravityOrcaBackoffMax       = 8 * time.Second
	antigravityOrcaMaxOutputBytes   = 1 << 20 // 1 MiB safety bound
	antigravityOrcaMaxStderrBytes   = 64 << 10
	antigravityOrcaTermGrace        = 50 * time.Millisecond
	antigravityOrcaPipeCleanupDelay = 250 * time.Millisecond
)

var errAntigravityOrcaOutputLimit = errors.New("orca account list output exceeded safety limit")

type antigravityOrcaIdentityStatus int

const (
	antigravityOrcaIdentityUnavailable antigravityOrcaIdentityStatus = iota
	antigravityOrcaIdentityFound
	antigravityOrcaIdentitySignedOut
	antigravityOrcaIdentityInconclusive
)

type antigravityOrcaIdentityCacheEntry struct {
	gen                 uint64
	executable          string
	keychainFingerprint string
	identity            AntigravityPublicIdentity
	status              antigravityOrcaIdentityStatus
	expiresAt           time.Time
	everSucceeded       bool
}

type antigravityOrcaBackoffState struct {
	executable          string
	consecutiveFailures int
	until               time.Time
}

type orcaFlightKey struct {
	gen                 uint64
	executable          string
	keychainFingerprint string
}

type orcaInFlightCall struct {
	done     chan struct{}
	cancel   context.CancelFunc
	waiters  int
	identity AntigravityPublicIdentity
	status   antigravityOrcaIdentityStatus
	resGen   uint64
}

var (
	antigravityOrcaCacheMu  sync.Mutex
	antigravityOrcaCacheGen uint64
	antigravityOrcaCache    antigravityOrcaIdentityCacheEntry
	antigravityOrcaBackoff  antigravityOrcaBackoffState
	antigravityOrcaInFlight map[orcaFlightKey]*orcaInFlightCall

	antigravityOrcaResolveExecFn = resolveAntigravityOrcaExecutable
	antigravityOrcaRunFn         = defaultRunAntigravityOrcaAccountList
	antigravityOrcaNowFn         = time.Now
)

// InvalidateAntigravityOrcaIdentityCache expires any cached Orca active
// Antigravity account observation and advances the cache generation so late
// responses from prior generations cannot overwrite newer observations.
func InvalidateAntigravityOrcaIdentityCache() {
	antigravityOrcaCacheMu.Lock()
	antigravityOrcaCacheGen++
	antigravityOrcaCache.expiresAt = time.Time{}
	antigravityOrcaCache.keychainFingerprint = ""
	antigravityOrcaCacheMu.Unlock()
}

func resetAntigravityOrcaIdentityCache() {
	antigravityOrcaCacheMu.Lock()
	antigravityOrcaCacheGen++
	antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{}
	antigravityOrcaBackoff = antigravityOrcaBackoffState{}
	antigravityOrcaInFlight = nil
	antigravityOrcaCacheMu.Unlock()
	resetAntigravityConfirmedKeychainSegments()
}

func antigravityOrcaBackoffDuration(failures int) time.Duration {
	if failures <= 0 {
		return 0
	}
	delay := antigravityOrcaBackoffInitial
	for i := 1; i < failures && delay < antigravityOrcaBackoffMax; i++ {
		delay *= 2
		if delay > antigravityOrcaBackoffMax {
			delay = antigravityOrcaBackoffMax
		}
	}
	return delay
}

func currentAntigravityOrcaCacheGen() uint64 {
	antigravityOrcaCacheMu.Lock()
	gen := antigravityOrcaCacheGen
	antigravityOrcaCacheMu.Unlock()
	return gen
}

func resolveAntigravityOrcaActiveIdentity(
	environment map[string]string,
	keychainFingerprint string,
) (AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	id, status, _ := resolveAntigravityOrcaActiveIdentityContextWithGen(context.Background(), environment, keychainFingerprint)
	return id, status
}

func resolveAntigravityOrcaActiveIdentityContext(
	ctx context.Context,
	environment map[string]string,
	keychainFingerprint string,
) (AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	id, status, _ := resolveAntigravityOrcaActiveIdentityContextWithGen(ctx, environment, keychainFingerprint)
	return id, status
}

func resolveAntigravityOrcaActiveIdentityContextWithGen(
	ctx context.Context,
	environment map[string]string,
	keychainFingerprint string,
) (AntigravityPublicIdentity, antigravityOrcaIdentityStatus, uint64) {
	if ctx == nil {
		ctx = context.Background()
	}
	goos := currentAntigravityGOOS()
	antigravityKeychainHooksMu.RLock()
	resolveExec := antigravityOrcaResolveExecFn
	runOrca := antigravityOrcaRunFn
	nowFn := antigravityOrcaNowFn
	antigravityKeychainHooksMu.RUnlock()

	if resolveExec == nil || runOrca == nil {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable, currentAntigravityOrcaCacheGen()
	}
	if nowFn == nil {
		nowFn = time.Now
	}

	executable := strings.TrimSpace(resolveExec(goos, environment))
	if executable == "" {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable, currentAntigravityOrcaCacheGen()
	}

	now := nowFn()
	antigravityOrcaCacheMu.Lock()
	gen := antigravityOrcaCacheGen
	cached := antigravityOrcaCache
	if cached.gen == gen &&
		cached.executable == executable &&
		cached.keychainFingerprint == keychainFingerprint &&
		!cached.expiresAt.IsZero() &&
		now.Before(cached.expiresAt) {
		antigravityOrcaCacheMu.Unlock()
		return cached.identity, cached.status, cached.gen
	}
	hadPriorOrca := cached.executable == executable && cached.everSucceeded
	sameKeychainFP := cached.executable == executable &&
		keychainFingerprint != "" &&
		cached.keychainFingerprint == keychainFingerprint &&
		(cached.status == antigravityOrcaIdentityFound || cached.status == antigravityOrcaIdentitySignedOut)
	if antigravityOrcaBackoff.executable == executable &&
		!antigravityOrcaBackoff.until.IsZero() &&
		now.Before(antigravityOrcaBackoff.until) {
		antigravityOrcaCacheMu.Unlock()
		if sameKeychainFP {
			return cached.identity, cached.status, cached.gen
		}
		if hadPriorOrca {
			return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive, gen
		}
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable, gen
	}
	if ctx.Err() != nil {
		antigravityOrcaCacheMu.Unlock()
		if sameKeychainFP {
			return cached.identity, cached.status, cached.gen
		}
		if hadPriorOrca {
			return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive, gen
		}
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable, gen
	}

	flightKey := orcaFlightKey{
		gen:                 gen,
		executable:          executable,
		keychainFingerprint: keychainFingerprint,
	}
	flight := antigravityOrcaInFlight[flightKey]
	if flight != nil {
		flight.waiters++
		antigravityOrcaCacheMu.Unlock()
	} else {
		flightCtx, flightCancel := context.WithTimeout(context.Background(), antigravityOrcaCommandTimeout)
		flight = &orcaInFlightCall{
			done:    make(chan struct{}),
			cancel:  flightCancel,
			waiters: 1,
		}
		if antigravityOrcaInFlight == nil {
			antigravityOrcaInFlight = make(map[orcaFlightKey]*orcaInFlightCall)
		}
		antigravityOrcaInFlight[flightKey] = flight
		antigravityOrcaCacheMu.Unlock()

		go func() {
			raw, err := runOrca(flightCtx, executable, environment)
			// Read cmd context error BEFORE canceling so ordinary command
			// failures are never misclassified as context timeouts.
			cmdCtxErr := flightCtx.Err()
			flightCancel()

			var (
				resID     AntigravityPublicIdentity
				resStatus antigravityOrcaIdentityStatus
			)

			antigravityOrcaCacheMu.Lock()
			if antigravityOrcaInFlight[flightKey] == flight {
				delete(antigravityOrcaInFlight, flightKey)
			}
			sameGen := antigravityOrcaCacheGen == gen
			latestHadPrior := hadPriorOrca || (antigravityOrcaCache.executable == executable && antigravityOrcaCache.everSucceeded)
			finishTime := nowFn()

			recordFailureBackoff := func(minFailuresForDelay int) {
				if antigravityOrcaBackoff.executable != executable {
					antigravityOrcaBackoff = antigravityOrcaBackoffState{executable: executable}
				}
				antigravityOrcaBackoff.consecutiveFailures++
				if antigravityOrcaBackoff.consecutiveFailures >= minFailuresForDelay {
					delayStep := antigravityOrcaBackoff.consecutiveFailures - minFailuresForDelay + 1
					antigravityOrcaBackoff.until = finishTime.Add(antigravityOrcaBackoffDuration(delayStep))
				}
			}

			if err != nil {
				timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(cmdCtxErr, context.DeadlineExceeded)
				canceled := !timedOut && (errors.Is(err, context.Canceled) || errors.Is(cmdCtxErr, context.Canceled))
				switch {
				case canceled:
					// All callers canceled their parent contexts; do not pollute
					// cache or advance failure backoff.
					if sameKeychainFP {
						resID, resStatus = cached.identity, cached.status
					} else if latestHadPrior {
						resStatus = antigravityOrcaIdentityInconclusive
					} else {
						resStatus = antigravityOrcaIdentityUnavailable
					}
				case timedOut:
					if latestHadPrior {
						// Allow one immediate retry after a single transient timeout,
						// then apply bounded exponential backoff on consecutive failures.
						recordFailureBackoff(2)
						if sameKeychainFP {
							resID, resStatus = cached.identity, cached.status
						} else {
							resStatus = antigravityOrcaIdentityInconclusive
						}
					} else {
						if sameGen {
							antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
								gen:                 gen,
								executable:          executable,
								keychainFingerprint: keychainFingerprint,
								status:              antigravityOrcaIdentityUnavailable,
								expiresAt:           finishTime.Add(antigravityOrcaNegativeCacheTTL),
								everSucceeded:       false,
							}
						}
						resStatus = antigravityOrcaIdentityUnavailable
					}
				default:
					// Ordinary non-timeout failure (e.g. non-zero exit, IPC error,
					// or output limit exceeded): back off immediately if Orca had
					// previously succeeded, or negative-cache if never reachable.
					if latestHadPrior {
						recordFailureBackoff(1)
						if sameKeychainFP {
							resID, resStatus = cached.identity, cached.status
						} else {
							resStatus = antigravityOrcaIdentityInconclusive
						}
					} else {
						if sameGen {
							antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
								gen:                 gen,
								executable:          executable,
								keychainFingerprint: keychainFingerprint,
								status:              antigravityOrcaIdentityUnavailable,
								expiresAt:           finishTime.Add(antigravityOrcaNegativeCacheTTL),
								everSucceeded:       false,
							}
						}
						resStatus = antigravityOrcaIdentityUnavailable
					}
				}
			} else {
				identity, status := parseOrcaAntigravityActiveIdentity(raw)
				switch status {
				case antigravityOrcaIdentityFound, antigravityOrcaIdentitySignedOut:
					if sameGen {
						if antigravityOrcaBackoff.executable == executable {
							antigravityOrcaBackoff = antigravityOrcaBackoffState{}
						}
						antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
							gen:                 gen,
							executable:          executable,
							keychainFingerprint: keychainFingerprint,
							identity:            identity,
							status:              status,
							expiresAt:           finishTime.Add(antigravityOrcaPositiveCacheTTL),
							everSucceeded:       true,
						}
						resID, resStatus = identity, status
					} else {
						if antigravityOrcaCache.executable == "" || antigravityOrcaCache.executable == executable {
							antigravityOrcaCache.everSucceeded = true
						}
						// A newer generation invalidated this flight while it was
						// running: never return stale gen-A identity; prefer a
						// confirmed newer generation entry if already cached,
						// otherwise report inconclusive.
						if antigravityOrcaCache.gen > gen &&
							antigravityOrcaCache.executable == executable &&
							(antigravityOrcaCache.status == antigravityOrcaIdentityFound || antigravityOrcaCache.status == antigravityOrcaIdentitySignedOut) {
							resID, resStatus = antigravityOrcaCache.identity, antigravityOrcaCache.status
						} else {
							resStatus = antigravityOrcaIdentityInconclusive
						}
					}
				case antigravityOrcaIdentityInconclusive:
					recordFailureBackoff(2)
					if sameKeychainFP {
						resID, resStatus = cached.identity, cached.status
					} else {
						resStatus = antigravityOrcaIdentityInconclusive
					}
				default:
					if sameKeychainFP {
						resID, resStatus = cached.identity, cached.status
					} else if latestHadPrior {
						recordFailureBackoff(1)
						resStatus = antigravityOrcaIdentityInconclusive
					} else {
						if sameGen {
							antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
								gen:                 gen,
								executable:          executable,
								keychainFingerprint: keychainFingerprint,
								status:              antigravityOrcaIdentityUnavailable,
								expiresAt:           finishTime.Add(antigravityOrcaNegativeCacheTTL),
								everSucceeded:       false,
							}
						}
						resStatus = antigravityOrcaIdentityUnavailable
					}
				}
			}

			flight.identity = resID
			flight.status = resStatus
			if sameGen {
				flight.resGen = gen
			} else if antigravityOrcaCache.gen > gen &&
				antigravityOrcaCache.executable == executable &&
				(antigravityOrcaCache.status == antigravityOrcaIdentityFound || antigravityOrcaCache.status == antigravityOrcaIdentitySignedOut) {
				flight.resGen = antigravityOrcaCache.gen
			} else {
				flight.resGen = antigravityOrcaCacheGen
			}
			close(flight.done)
			antigravityOrcaCacheMu.Unlock()
		}()
	}

	select {
	case <-flight.done:
		antigravityOrcaCacheMu.Lock()
		latestGen := antigravityOrcaCacheGen
		latestCache := antigravityOrcaCache
		resID, resStatus, resGen := flight.identity, flight.status, flight.resGen
		antigravityOrcaCacheMu.Unlock()
		if latestGen > resGen {
			if latestCache.gen > resGen &&
				latestCache.executable == executable &&
				(latestCache.status == antigravityOrcaIdentityFound || latestCache.status == antigravityOrcaIdentitySignedOut) {
				return latestCache.identity, latestCache.status, latestCache.gen
			}
			if resStatus == antigravityOrcaIdentityFound || resStatus == antigravityOrcaIdentitySignedOut {
				return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive, latestGen
			}
			resGen = latestGen
		}
		return resID, resStatus, resGen
	case <-ctx.Done():
		antigravityOrcaCacheMu.Lock()
		flight.waiters--
		shouldCancel := flight.waiters <= 0
		cancelFn := flight.cancel
		latestGen := antigravityOrcaCacheGen
		latestCache := antigravityOrcaCache
		antigravityOrcaCacheMu.Unlock()
		if shouldCancel && cancelFn != nil {
			cancelFn()
		}
		if sameKeychainFP && latestGen == gen {
			return cached.identity, cached.status, cached.gen
		}
		if latestCache.gen > gen &&
			latestCache.executable == executable &&
			(latestCache.status == antigravityOrcaIdentityFound || latestCache.status == antigravityOrcaIdentitySignedOut) {
			return latestCache.identity, latestCache.status, latestCache.gen
		}
		if hadPriorOrca {
			return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive, latestGen
		}
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable, latestGen
	}
}

func isAntigravityHostUserHome(environment map[string]string) bool {
	envHome := strings.TrimSpace(EnvLookup(environment, "HOME"))
	if envHome == "" {
		envHome = strings.TrimSpace(EnvLookup(environment, "USERPROFILE"))
	}
	if envHome == "" {
		return true
	}
	hostHome, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(hostHome) == "" {
		return false
	}
	cleanEnv := filepath.Clean(envHome)
	cleanHost := filepath.Clean(hostHome)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(cleanEnv, cleanHost)
	}
	return cleanEnv == cleanHost
}

func probeAntigravityKeychainAndOrca(
	environment map[string]string,
) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	meta, status, orcaID, orcaStatus, _ := probeAntigravityKeychainAndOrcaContextWithGen(context.Background(), environment)
	return meta, status, orcaID, orcaStatus
}

func probeAntigravityKeychainAndOrcaContext(
	ctx context.Context,
	environment map[string]string,
) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	meta, status, orcaID, orcaStatus, _ := probeAntigravityKeychainAndOrcaContextWithGen(ctx, environment)
	return meta, status, orcaID, orcaStatus
}

func probeAntigravityKeychainAndOrcaContextWithGen(
	ctx context.Context,
	environment map[string]string,
) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, AntigravityPublicIdentity, antigravityOrcaIdentityStatus, uint64) {
	if ctx == nil {
		ctx = context.Background()
	}
	probeGen := currentAntigravityOrcaCacheGen()
	keychainCtx, cancel := context.WithTimeout(ctx, antigravityKeychainTimeout)
	meta, status, _ := probeAntigravityKeychainMetadata(keychainCtx)
	cancel()
	if status != AntigravityKeychainFound {
		return meta, status, AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable, probeGen
	}
	orcaID, orcaStatus, observedGen := resolveAntigravityOrcaActiveIdentityContextWithGen(ctx, environment, meta.Fingerprint())
	return meta, status, orcaID, orcaStatus, observedGen
}

func resolveAntigravityOrcaExecutable(goos string, env map[string]string) string {
	return ResolveAntigravityOrcaExecutable(goos, env, false)
}

func isAbsoluteOrcaPath(goos, path string) bool {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return false
	}
	if goos == "windows" {
		if runtime.GOOS == "windows" {
			return filepath.IsAbs(trimmed)
		}
		// Drive-letter absolute path (C:\... or C:/...) or UNC path (\\server\share).
		if len(trimmed) >= 3 &&
			((trimmed[0] >= 'A' && trimmed[0] <= 'Z') || (trimmed[0] >= 'a' && trimmed[0] <= 'z')) &&
			trimmed[1] == ':' &&
			(trimmed[2] == '\\' || trimmed[2] == '/') {
			return true
		}
		return strings.HasPrefix(trimmed, `\\`) && len(trimmed) > 2
	}
	return strings.HasPrefix(trimmed, "/") && filepath.IsAbs(trimmed)
}

func splitOrcaPathList(goos, pathEnv string) []string {
	if goos == "windows" && runtime.GOOS != "windows" {
		return strings.Split(pathEnv, ";")
	}
	if goos != "windows" && runtime.GOOS == "windows" {
		return strings.Split(pathEnv, ":")
	}
	return filepath.SplitList(pathEnv)
}

// ResolveAntigravityOrcaExecutable locates the Orca CLI binary safely without
// ever running bare `orca` on Linux (where /usr/bin/orca is the GNOME screen
// reader) or resolving relative executable paths against CWD. When
// allowHostFallback is false, default PATH and macOS app bundle discovery runs
// only when env targets the current OS user's home directory, preventing
// isolated unit tests with temporary HOMEs from shelling out to a developer's
// installed Orca desktop app.
func ResolveAntigravityOrcaExecutable(goos string, env map[string]string, allowHostFallback bool) string {
	pathVal := EnvLookup(env, "PATH")
	if explicit := strings.TrimSpace(EnvLookup(env, "ORCA_CLI_COMMAND")); explicit != "" {
		if strings.ContainsAny(explicit, `/\`) {
			if isAbsoluteOrcaPath(goos, explicit) && isOrcaExecutableFile(explicit) {
				return filepath.Clean(explicit)
			}
			if !allowHostFallback {
				return ""
			}
		} else {
			if found := lookPathOrcaInEnv(goos, explicit, pathVal, allowHostFallback); found != "" {
				return found
			}
			if !allowHostFallback {
				return ""
			}
		}
	}
	if !allowHostFallback && !isAntigravityHostUserHome(env) {
		return ""
	}

	switch goos {
	case "linux":
		return lookPathOrcaInEnv(goos, "orca-ide", pathVal, allowHostFallback)
	case "darwin":
		if found := lookPathOrcaInEnv(goos, "orca", pathVal, allowHostFallback); found != "" {
			return found
		}
		candidates := []string{"/Applications/Orca.app/Contents/Resources/bin/orca"}
		if home := strings.TrimSpace(EnvLookup(env, "HOME")); isAbsoluteOrcaPath(goos, home) {
			candidates = append(candidates, filepath.Join(home, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"))
		}
		for _, candidate := range candidates {
			if isAbsoluteOrcaPath(goos, candidate) && isOrcaExecutableFile(candidate) {
				return filepath.Clean(candidate)
			}
		}
		return ""
	default:
		return lookPathOrcaInEnv(goos, "orca", pathVal, allowHostFallback)
	}
}

func lookPathOrcaInEnv(goos, name, pathEnv string, allowProcessPathFallback bool) string {
	if strings.TrimSpace(name) == "" || strings.ContainsAny(name, `/\`) {
		return ""
	}
	trimmedPath := strings.TrimSpace(pathEnv)
	if trimmedPath != "" {
		for _, rawDir := range splitOrcaPathList(goos, trimmedPath) {
			dir := strings.TrimSpace(rawDir)
			if goos == "windows" {
				dir = strings.Trim(dir, `"`)
			}
			if !isAbsoluteOrcaPath(goos, dir) {
				continue
			}
			candidate := filepath.Join(dir, name)
			if isAbsoluteOrcaPath(goos, candidate) && isOrcaExecutableFile(candidate) {
				return filepath.Clean(candidate)
			}
			if (goos == "windows" || runtime.GOOS == "windows") && !strings.HasSuffix(strings.ToLower(name), ".exe") {
				exeCandidate := candidate + ".exe"
				if isAbsoluteOrcaPath(goos, exeCandidate) && isOrcaExecutableFile(exeCandidate) {
					return filepath.Clean(exeCandidate)
				}
			}
		}
		if !allowProcessPathFallback {
			return ""
		}
	}
	if found, err := exec.LookPath(name); err == nil && isAbsoluteOrcaPath(goos, found) && isOrcaExecutableFile(found) {
		return filepath.Clean(found)
	}
	return ""
}

func isOrcaExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return info.Mode().IsRegular()
	}
	return info.Mode().IsRegular() && info.Mode()&0o111 != 0
}

type boundedOutputWriter struct {
	mu       sync.Mutex
	buf      bytes.Buffer
	limit    int
	exceeded atomic.Bool
	onLimit  func()
}

func (w *boundedOutputWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	remaining := w.limit - w.buf.Len()
	if remaining > 0 {
		n := min(len(p), remaining)
		_, _ = w.buf.Write(p[:n])
	}
	overflow := len(p) > remaining
	w.mu.Unlock()
	if overflow && w.exceeded.CompareAndSwap(false, true) && w.onLimit != nil {
		w.onLimit()
	}
	return len(p), nil
}

func (w *boundedOutputWriter) Bytes() []byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]byte(nil), w.buf.Bytes()...)
}

// orcaSubprocessEnvAllowlist enumerates the minimal non-secret OS, locale,
// temp/XDG, and Orca local-IPC environment variables permitted when spawning
// the external `orca` CLI subprocess. Provider API keys, runtime tokens, and
// Linger control-plane variables are strictly excluded.
var orcaSubprocessEnvAllowlist = map[string]struct{}{
	"PATH":             {},
	"PATHEXT":          {},
	"LANG":             {},
	"TZ":               {},
	"NO_COLOR":         {},
	"TERM":             {},
	"HOME":             {},
	"USER":             {},
	"LOGNAME":          {},
	"USERNAME":         {},
	"USERPROFILE":      {},
	"HOMEDRIVE":        {},
	"HOMEPATH":         {},
	"TMPDIR":           {},
	"TMP":              {},
	"TEMP":             {},
	"XDG_CONFIG_HOME":  {},
	"XDG_DATA_HOME":    {},
	"XDG_STATE_HOME":   {},
	"XDG_CACHE_HOME":   {},
	"XDG_RUNTIME_DIR":  {},
	"APPDATA":          {},
	"LOCALAPPDATA":     {},
	"SYSTEMROOT":       {},
	"WINDIR":           {},
	"SYSTEMDRIVE":      {},
	"COMSPEC":          {},
	"OS":               {},
	"ORCA_CLI_COMMAND": {},
}

func isSensitiveOrcaEnvKey(upperKey string) bool {
	if strings.HasPrefix(upperKey, "LINGER_") ||
		strings.HasPrefix(upperKey, "RUNNER_GATEWAY_") ||
		strings.HasPrefix(upperKey, "MIRROR_") ||
		strings.HasPrefix(upperKey, "TEAMHUB_") {
		return true
	}
	for _, marker := range []string{
		"KEY",
		"TOKEN",
		"SECRET",
		"PASSWORD",
		"PASSWD",
		"CREDENTIAL",
		"AUTH",
		"COOKIE",
		"BEARER",
		"PRIVATE",
	} {
		if strings.Contains(upperKey, marker) {
			return true
		}
	}
	return false
}

func isAllowedOrcaEnvKey(key string) bool {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if upper == "" || isSensitiveOrcaEnvKey(upper) {
		return false
	}
	if _, ok := orcaSubprocessEnvAllowlist[upper]; ok {
		return true
	}
	if strings.HasPrefix(upper, "LC_") || strings.HasPrefix(upper, "ORCA_SOCKET") {
		return true
	}
	return false
}

func buildOrcaSubprocessEnv(env map[string]string) []string {
	if len(env) > 0 {
		cmdEnv := make([]string, 0, len(env))
		for k, v := range env {
			if isAllowedOrcaEnvKey(k) {
				cmdEnv = append(cmdEnv, k+"="+v)
			}
		}
		return cmdEnv
	}
	raw := os.Environ()
	cmdEnv := make([]string, 0, len(raw))
	for _, entry := range raw {
		if idx := strings.IndexByte(entry, '='); idx > 0 {
			if isAllowedOrcaEnvKey(entry[:idx]) {
				cmdEnv = append(cmdEnv, entry)
			}
		}
	}
	return cmdEnv
}

func defaultRunAntigravityOrcaAccountList(ctx context.Context, executable string, env map[string]string) ([]byte, error) {
	// Strictly query the antigravity agent subset so Orca returns local IPC
	// account state (~100ms) without polling remote rate-limit APIs across
	// other agents or prompting OS Keychain.
	return RunBoundedOrcaCommand(ctx, executable, []string{"account", "list", "--agent", "antigravity", "--json"}, env)
}

// RunBoundedOrcaCommand runs an Orca CLI subprocess with a strict minimal
// non-secret environment allowlist, process-group isolation, streaming
// stdout/stderr caps, SIGTERM -> SIGKILL teardown, and bounded pipe cleanup.
func RunBoundedOrcaCommand(ctx context.Context, executable string, args []string, env map[string]string) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()

	cmd := exec.Command(executable, args...)
	cmd.WaitDelay = antigravityOrcaPipeCleanupDelay
	cmd.Env = buildOrcaSubprocessEnv(env)
	stdout := &boundedOutputWriter{
		limit:   antigravityOrcaMaxOutputBytes,
		onLimit: cancelRun,
	}
	stderr := &boundedOutputWriter{
		limit: antigravityOrcaMaxStderrBytes,
	}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	if err := process.Start(cmd); err != nil {
		return nil, err
	}
	defer process.Release(cmd)

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()

	var waitErr error
	select {
	case waitErr = <-waitCh:
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, antigravityOrcaPipeCleanupDelay)
		if stdout.exceeded.Load() {
			return nil, errAntigravityOrcaOutputLimit
		}
		if waitErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return nil, ctxErr
			}
			return nil, waitErr
		}
		return stdout.Bytes(), nil
	case <-runCtx.Done():
		_ = process.Signal(cmd, syscall.SIGTERM)
		grace := time.NewTimer(antigravityOrcaTermGrace)
		select {
		case <-waitCh:
			grace.Stop()
		case <-grace.C:
			_ = process.Signal(cmd, syscall.SIGKILL)
			pipeTimer := time.NewTimer(antigravityOrcaPipeCleanupDelay * 2)
			select {
			case <-waitCh:
			case <-pipeTimer.C:
			}
			pipeTimer.Stop()
		}
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, antigravityOrcaPipeCleanupDelay)
		if stdout.exceeded.Load() {
			return nil, errAntigravityOrcaOutputLimit
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, runCtx.Err()
	}
}

type orcaAntigravityEnvelope struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
}

type orcaAntigravityPayload struct {
	Accounts          []orcaAntigravityAccountEntry  `json:"accounts"`
	ActiveAccountID   string                         `json:"activeAccountId"`
	SelectedAccountID string                         `json:"selectedAccountId"`
	ChatAgySignedOut  bool                           `json:"chatAgySignedOut"`
	CurrentAccount    *orcaAntigravityCurrentSection `json:"currentAccount"`
}

type orcaAntigravityAccountEntry struct {
	ID         string `json:"id"`
	Email      string `json:"email"`
	Subject    string `json:"subject"`
	AuthMethod string `json:"authMethod"`
}

type orcaAntigravityCurrentSection struct {
	Email         string `json:"email"`
	Subject       string `json:"subject"`
	AuthMethod    string `json:"authMethod"`
	IdentityKnown bool   `json:"identityKnown"`
}

func hasRecognizedOrcaAntigravityField(fields map[string]json.RawMessage) bool {
	for _, key := range []string{"accounts", "activeAccountId", "selectedAccountId", "chatAgySignedOut", "currentAccount"} {
		if _, ok := fields[key]; ok {
			return true
		}
	}
	return false
}

// OrcaAntigravityParsedIdentity holds the strictly validated active-account
// identity resolved from an Orca `account list --json` payload (either
// `--agent antigravity` flat output or full nested `result.antigravity` output).
type OrcaAntigravityParsedIdentity struct {
	HasAntigravitySection bool
	AccountsPresent       bool
	AccountsValidArray    bool
	AccountID             string
	Identity              AntigravityPublicIdentity
	State                 AntigravityIdentityLookupState
	SignedOut             bool
}

// ParseOrcaAntigravityIdentity applies strict JSON structure validation and
// same-account consistency checks shared between lightweight identity probing
// (`antigravity_orca.go`) and full snapshot inspection (`antigravity_status.go`).
// Missing structure, `"accounts": null`, dangling active/selected IDs, and
// cross-account active-vs-current mismatches all return
// AntigravityIdentityInconclusive and never splice fields across accounts.
func ParseOrcaAntigravityIdentity(raw []byte) OrcaAntigravityParsedIdentity {
	var env orcaAntigravityEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || !env.OK || len(bytes.TrimSpace(env.Result)) == 0 {
		return OrcaAntigravityParsedIdentity{State: AntigravityIdentityInconclusive}
	}

	var resultFields map[string]json.RawMessage
	if err := json.Unmarshal(env.Result, &resultFields); err != nil || resultFields == nil {
		return OrcaAntigravityParsedIdentity{State: AntigravityIdentityInconclusive}
	}

	payloadBytes := env.Result
	payloadFields := resultFields
	hasNestedSection := false
	if nestedRaw, hasNested := resultFields["antigravity"]; hasNested {
		var nestedFields map[string]json.RawMessage
		if err := json.Unmarshal(nestedRaw, &nestedFields); err != nil || nestedFields == nil {
			return OrcaAntigravityParsedIdentity{State: AntigravityIdentityInconclusive}
		}
		payloadBytes = nestedRaw
		payloadFields = nestedFields
		hasNestedSection = true
	}
	if !hasRecognizedOrcaAntigravityField(payloadFields) {
		return OrcaAntigravityParsedIdentity{
			HasAntigravitySection: hasNestedSection,
			State:                 AntigravityIdentityInconclusive,
		}
	}

	rawAccounts, hasAccounts := payloadFields["accounts"]
	accountsValidArray := false
	if hasAccounts {
		trimmedAccounts := bytes.TrimSpace(rawAccounts)
		if len(trimmedAccounts) == 0 || trimmedAccounts[0] != '[' {
			// Treat `"accounts": null` or any non-array accounts value as
			// inconclusive rather than signed out or valid.
			return OrcaAntigravityParsedIdentity{
				HasAntigravitySection: hasNestedSection,
				AccountsPresent:       true,
				AccountsValidArray:    false,
				State:                 AntigravityIdentityInconclusive,
			}
		}
		accountsValidArray = true
	}

	var payload orcaAntigravityPayload
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return OrcaAntigravityParsedIdentity{
			HasAntigravitySection: hasNestedSection,
			AccountsPresent:       hasAccounts,
			AccountsValidArray:    false,
			State:                 AntigravityIdentityInconclusive,
		}
	}

	base := OrcaAntigravityParsedIdentity{
		HasAntigravitySection: hasNestedSection,
		AccountsPresent:       hasAccounts,
		AccountsValidArray:    accountsValidArray,
	}

	if payload.ChatAgySignedOut {
		base.State = AntigravityIdentityAbsent
		base.SignedOut = true
		return base
	}

	activeID := strings.TrimSpace(payload.ActiveAccountID)
	selectedID := strings.TrimSpace(payload.SelectedAccountID)
	var activeAcct, selectedAcct *orcaAntigravityAccountEntry
	for idx := range payload.Accounts {
		acct := &payload.Accounts[idx]
		id := strings.TrimSpace(acct.ID)
		if id == "" {
			continue
		}
		if activeID != "" && id == activeID {
			activeAcct = acct
		}
		if selectedID != "" && id == selectedID {
			selectedAcct = acct
		}
	}

	var currentEmail, currentSubject, currentAuthMethod string
	if payload.CurrentAccount != nil {
		currentEmail = strings.TrimSpace(payload.CurrentAccount.Email)
		currentSubject = strings.TrimSpace(payload.CurrentAccount.Subject)
		currentAuthMethod = strings.TrimSpace(payload.CurrentAccount.AuthMethod)
	}
	hasCurrentIdentity := currentSubject != "" || currentEmail != ""

	var (
		accountID  string
		email      string
		subject    string
		authMethod string
	)
	switch {
	case activeAcct != nil:
		if hasCurrentIdentity && !orcaCurrentMatchesAccountStrict(currentSubject, currentEmail, activeAcct) {
			// Active account entry and currentAccount section disagree or cannot
			// be confirmed to describe the same account (for example mid-switch);
			// never splice fields across accounts.
			base.State = AntigravityIdentityInconclusive
			return base
		}
		accountID = strings.TrimSpace(activeAcct.ID)
		email = strings.TrimSpace(activeAcct.Email)
		subject = strings.TrimSpace(activeAcct.Subject)
		if hasCurrentIdentity {
			email = firstNonEmptyString(email, currentEmail)
			subject = firstNonEmptyString(subject, currentSubject)
			authMethod = firstNonEmptyString(activeAcct.AuthMethod, currentAuthMethod, "oauth")
		} else {
			authMethod = firstNonEmptyString(activeAcct.AuthMethod, "oauth")
		}
	case activeID != "":
		// Dangling activeAccountId missing from accounts cannot be safely
		// reconciled against currentAccount.
		base.State = AntigravityIdentityInconclusive
		return base
	case selectedAcct != nil:
		if hasCurrentIdentity && !orcaCurrentMatchesAccountStrict(currentSubject, currentEmail, selectedAcct) {
			base.State = AntigravityIdentityInconclusive
			return base
		}
		accountID = strings.TrimSpace(selectedAcct.ID)
		email = strings.TrimSpace(selectedAcct.Email)
		subject = strings.TrimSpace(selectedAcct.Subject)
		if hasCurrentIdentity {
			email = firstNonEmptyString(email, currentEmail)
			subject = firstNonEmptyString(subject, currentSubject)
			authMethod = firstNonEmptyString(selectedAcct.AuthMethod, currentAuthMethod, "oauth")
		} else {
			authMethod = firstNonEmptyString(selectedAcct.AuthMethod, "oauth")
		}
	case selectedID != "":
		base.State = AntigravityIdentityInconclusive
		return base
	case hasCurrentIdentity:
		email = currentEmail
		subject = currentSubject
		authMethod = firstNonEmptyString(currentAuthMethod, "oauth")
	default:
		// Only classify as signed out when the payload explicitly reports an
		// empty JSON array `"accounts": []` with no active or current account;
		// `"accounts": null`, partial payloads, or non-empty vaults without an
		// active account stay inconclusive.
		if hasAccounts && accountsValidArray && payload.Accounts != nil && len(payload.Accounts) == 0 &&
			(payload.CurrentAccount == nil || !payload.CurrentAccount.IdentityKnown) {
			base.State = AntigravityIdentityAbsent
			base.SignedOut = true
			return base
		}
		base.State = AntigravityIdentityInconclusive
		return base
	}

	if subject == "" && email == "" && accountID == "" {
		base.State = AntigravityIdentityInconclusive
		return base
	}

	displayName := email
	if displayName == "" {
		displayName = accountID
	}

	base.AccountID = accountID
	base.State = AntigravityIdentityKnown
	base.Identity = AntigravityPublicIdentity{
		Email:          email,
		DisplayName:    displayName,
		Subject:        subject,
		AuthMethod:     authMethod,
		AccountKeyHash: computeAntigravityIdentityHash(subject, email, "", []byte("orca-account\x00"+accountID)),
	}
	return base
}

func parseOrcaAntigravityActiveIdentity(raw []byte) (AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	parsed := ParseOrcaAntigravityIdentity(raw)
	switch parsed.State {
	case AntigravityIdentityKnown:
		return parsed.Identity, antigravityOrcaIdentityFound
	case AntigravityIdentityAbsent:
		if parsed.SignedOut {
			return AntigravityPublicIdentity{}, antigravityOrcaIdentitySignedOut
		}
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive
	default:
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive
	}
}

func orcaAccountsConflict(leftSubject, leftEmail, rightSubject, rightEmail string) bool {
	ls, rs := strings.TrimSpace(leftSubject), strings.TrimSpace(rightSubject)
	if ls != "" && rs != "" && ls != rs {
		return true
	}
	le, re := strings.TrimSpace(leftEmail), strings.TrimSpace(rightEmail)
	if le != "" && re != "" && !strings.EqualFold(le, re) {
		return true
	}
	return false
}

func orcaCurrentMatchesAccountStrict(subject, email string, acct *orcaAntigravityAccountEntry) bool {
	if acct == nil {
		return false
	}
	acctSub := strings.TrimSpace(acct.Subject)
	acctEmail := strings.TrimSpace(acct.Email)
	curSub := strings.TrimSpace(subject)
	curEmail := strings.TrimSpace(email)
	if orcaAccountsConflict(curSub, curEmail, acctSub, acctEmail) {
		return false
	}
	if curSub != "" && acctSub != "" {
		return curSub == acctSub
	}
	if curEmail != "" && acctEmail != "" {
		return strings.EqualFold(curEmail, acctEmail)
	}
	return false
}
