package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// Test seams never read or change the developer's login.
var claudeKeychainRead = readClaudeKeychain
var claudeKeychainRemove = removeClaudeKeychain
var claudeProbeTempRoot = PrivateTempRoot

type claudeKeychainHookOverride struct {
	id       uint64
	readFn   func(context.Context, string) ([]byte, error)
	removeFn func(context.Context, string) error
}

var (
	claudeKeychainHooksMu       sync.RWMutex
	claudeKeychainNextHookID    uint64
	claudeKeychainHookOverrides []claudeKeychainHookOverride
)

func snapshotClaudeKeychainHooks() (func(context.Context, string) ([]byte, error), func(context.Context, string) error) {
	claudeKeychainHooksMu.RLock()
	defer claudeKeychainHooksMu.RUnlock()
	readFn := claudeKeychainRead
	removeFn := claudeKeychainRemove
	for _, entry := range claudeKeychainHookOverrides {
		if entry.readFn != nil {
			readFn = entry.readFn
		}
		if entry.removeFn != nil {
			removeFn = entry.removeFn
		}
	}
	return readFn, removeFn
}

// Reconcile both stores Claude actually reads. A scoped Keychain entry on
// macOS shadows .credentials.json, including when its OAuth tokens are empty.
// retireResident stops a parked Claude process on configRoot before any store
// changes; nil means no process can be using configRoot.
func configureClaudeCredentials(ctx context.Context, configRoot string, environment map[string]string, retireResident func() error) error {
	readFn, removeFn := snapshotClaudeKeychainHooks()
	return configureClaudeCredentialsWithHooks(ctx, configRoot, environment, retireResident, readFn, removeFn)
}

func configureClaudeCredentialsWithHooks(
	ctx context.Context,
	configRoot string,
	environment map[string]string,
	retireResident func() error,
	readFn func(context.Context, string) ([]byte, error),
	removeFn func(context.Context, string) error,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	source := environment["CLAUDE_CONFIG_DIR"]
	keychainRoot := source // Empty selects Claude's default, unsuffixed login.
	if source == "" {
		source = filepath.Join(environment["HOME"], ".claude")
	}
	if err := inheritClaudeAuthEnvironment(source, environment); err != nil {
		return err
	}
	if source != configRoot {
		if err := privatefs.EnsureDir(configRoot); err != nil {
			return err
		}
		var content []byte
		if !explicitClaudeAuthEnvironment(environment) {
			var err error
			content, err = readFn(ctx, keychainRoot)
			if err != nil {
				return err
			}
			if len(content) == 0 {
				content, err = os.ReadFile(filepath.Join(source, ".credentials.json"))
				if err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
			if len(content) != 0 && !json.Valid(content) {
				return errors.New("Claude credential is invalid")
			}
		}
		if err := adoptClaudeCredentialWithHooks(ctx, configRoot, content, retireResident, readFn, removeFn); err != nil {
			return err
		}
	}
	environment["CLAUDE_CONFIG_DIR"] = configRoot
	return nil
}

// Track source generation separately from expiry: a new login/account can
// have an equal/earlier expiry than a Context's refreshed token. If the source
// has not changed, keep Claude's newer native refresh.
func adoptClaudeCredentialWithHooks(
	ctx context.Context,
	configRoot string,
	source []byte,
	retireResident func() error,
	readFn func(context.Context, string) ([]byte, error),
	removeFn func(context.Context, string) error,
) error {
	destination := filepath.Join(configRoot, ".credentials.json")
	marker := filepath.Join(configRoot, ".linger-auth-source.sha256")
	fingerprint := sha256.Sum256(source)
	generation := hex.EncodeToString(fingerprint[:])
	previous, err := os.ReadFile(marker)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	sourceChanged := len(previous) > 0 && string(previous) != generation
	selected := source
	existing, err := os.ReadFile(destination)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	scoped, err := readFn(ctx, configRoot)
	if err != nil {
		return err
	}
	if len(source) > 0 && !sourceChanged {
		for _, candidate := range [][]byte{existing, scoped} {
			if claudeCredentialUsable(candidate) && claudeCredentialExpiry(candidate) > claudeCredentialExpiry(selected) {
				selected = candidate
			}
		}
	}
	removeDestination := len(selected) == 0 && existing != nil
	writeDestination := len(selected) != 0 && !bytes.Equal(existing, selected)
	// Only remove the managed directory's stale shadow. No token enters argv.
	removeScoped := len(scoped) > 0 && (sourceChanged || !claudeCredentialUsable(scoped) || (claudeCredentialExpiry(scoped) <= claudeCredentialExpiry(selected) && !bytes.Equal(scoped, selected)) || len(selected) == 0)
	writeMarker := string(previous) != generation
	if !removeDestination && !writeDestination && !removeScoped && !writeMarker {
		return protectClaudeCredentialFiles(destination, marker)
	}
	// A parked process caches the login it started with and may refresh it, so
	// it is stopped before either store changes under it. Mirroring its own
	// native refresh from the scoped Keychain into the shadowed file changes
	// nothing Claude reads.
	mirrorOnly := writeDestination && bytes.Equal(scoped, selected) && !removeScoped && !writeMarker
	if retireResident != nil && !mirrorOnly {
		if err := retireResident(); err != nil {
			return err
		}
	}
	if removeDestination {
		if err := os.Remove(destination); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else if writeDestination {
		if err := writePrivateRuntimeFile(destination, selected); err != nil {
			return err
		}
	} else if err := protectClaudeCredentialFiles(destination); err != nil {
		return err
	}
	if removeScoped {
		if err := removeFn(ctx, configRoot); err != nil {
			return err
		}
	}
	if !writeMarker {
		return protectClaudeCredentialFiles(marker)
	}
	return writePrivateRuntimeFile(marker, []byte(generation))
}

// protectClaudeCredentialFiles tightens permissions on existing managed
// credential files in place so legacy files written with inherited weak ACLs
// are repaired automatically even when their content has not changed.
func protectClaudeCredentialFiles(paths ...string) error {
	for _, path := range paths {
		if err := privatefs.ProtectFile(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func claudeCredentialUsable(content []byte) bool {
	var credential struct {
		ClaudeAiOauth struct {
			AccessToken string `json:"accessToken"`
			ExpiresAt   int64  `json:"expiresAt"`
		} `json:"claudeAiOauth"`
	}
	return json.Unmarshal(content, &credential) == nil && credential.ClaudeAiOauth.AccessToken != "" && credential.ClaudeAiOauth.ExpiresAt > time.Now().UnixMilli()
}

func claudeCredentialExpiry(content []byte) int64 {
	var credential struct {
		ClaudeAiOauth struct {
			ExpiresAt int64 `json:"expiresAt"`
		} `json:"claudeAiOauth"`
	}
	if json.Unmarshal(content, &credential) != nil {
		return 0
	}
	return credential.ClaudeAiOauth.ExpiresAt
}

func explicitClaudeAuthEnvironment(environment map[string]string) bool {
	for _, name := range []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"} {
		if environment[name] != "" {
			return true
		}
	}
	return false
}

const maxConcurrentClaudeProbeCleanupSlots = 8

var (
	claudeKeychainCleanupWG sync.WaitGroup
	claudeProbeCleanupSlots = make(chan struct{}, maxConcurrentClaudeProbeCleanupSlots)
)

// WaitForClaudeKeychainCleanup blocks until any detached macOS Keychain cleanup
// goroutines scheduled by canceled or timed-out ClaudeProbeEnvironment releases
// finish.
func WaitForClaudeKeychainCleanup() {
	claudeKeychainCleanupWG.Wait()
}

// SetClaudeKeychainHooksForTest pushes an override for the Claude Keychain read
// and remove hooks onto a mutex-guarded stack for deterministic tests and
// returns an idempotent, out-of-order-safe restore callback removing only its
// own registration.
func SetClaudeKeychainHooksForTest(
	readFn func(context.Context, string) ([]byte, error),
	removeFn func(context.Context, string) error,
) func() {
	claudeKeychainHooksMu.Lock()
	claudeKeychainNextHookID++
	id := claudeKeychainNextHookID
	claudeKeychainHookOverrides = append(claudeKeychainHookOverrides, claudeKeychainHookOverride{
		id:       id,
		readFn:   readFn,
		removeFn: removeFn,
	})
	claudeKeychainHooksMu.Unlock()

	var restoreOnce sync.Once
	return func() {
		restoreOnce.Do(func() {
			claudeKeychainHooksMu.Lock()
			for i, entry := range claudeKeychainHookOverrides {
				if entry.id == id {
					claudeKeychainHookOverrides = slices.Delete(claudeKeychainHookOverrides, i, i+1)
					break
				}
			}
			claudeKeychainHooksMu.Unlock()
		})
	}
}

const maxClaudeKeychainErrorWalkNodes = 1024

type claudeKeychainErrorClass struct {
	isTimeout          bool
	isDeadlineExceeded bool
	isCanceled         bool
	hasCycle           bool
	incomplete         bool
}

type uncomparableSliceKey struct {
	typ reflect.Type
	ptr uintptr
	len int
}

func isTypedNilError(err error) bool {
	if err == nil {
		return true
	}
	rv := reflect.ValueOf(err)
	switch rv.Kind() {
	case reflect.Ptr, reflect.Interface, reflect.Slice, reflect.Map, reflect.Func, reflect.Chan:
		return rv.IsNil()
	default:
		return false
	}
}

func errorVisitedKey(err error) (any, bool) {
	rt := reflect.TypeOf(err)
	if rt == nil {
		return nil, false
	}
	if rt.Comparable() {
		return err, true
	}
	rv := reflect.ValueOf(err)
	if rv.Kind() == reflect.Slice && rv.Len() > 0 {
		return uncomparableSliceKey{typ: rt, ptr: rv.Pointer(), len: rv.Len()}, true
	}
	return nil, false
}

func isErrorWrapperNode(err error) bool {
	if _, ok := err.(interface{ Unwrap() []error }); ok {
		return true
	}
	if _, ok := err.(interface{ Unwrap() error }); ok {
		return true
	}
	return false
}

func matchesErrorSentinelNode(err, target error) bool {
	if any(err) == any(target) {
		return true
	}
	matcher, ok := err.(interface{ Is(error) bool })
	return ok && matcher != nil && matcher.Is(target)
}

func classifyClaudeKeychainError(err error) claudeKeychainErrorClass {
	var class claudeKeychainErrorClass
	if err == nil {
		return class
	}
	visited := make(map[any]struct{}, 16)
	queue := make([]error, 0, 16)
	enqueued := 0

	tryEnqueue := func(node error) bool {
		if node == nil || isTypedNilError(node) {
			return true
		}
		key, hasKey := errorVisitedKey(node)
		if hasKey {
			if _, seen := visited[key]; seen {
				if isErrorWrapperNode(node) {
					class.hasCycle = true
				}
				return true
			}
		}
		if enqueued >= maxClaudeKeychainErrorWalkNodes {
			class.incomplete = true
			return false
		}
		if hasKey {
			visited[key] = struct{}{}
		}
		enqueued++
		queue = append(queue, node)
		return true
	}

	tryEnqueue(err)
	for head := 0; head < len(queue); head++ {
		node := queue[head]
		if matchesErrorSentinelNode(node, context.DeadlineExceeded) {
			class.isTimeout = true
			class.isDeadlineExceeded = true
		}
		if matchesErrorSentinelNode(node, os.ErrDeadlineExceeded) {
			class.isTimeout = true
		}
		if matchesErrorSentinelNode(node, context.Canceled) {
			class.isCanceled = true
		}
		if timeoutErr, ok := node.(interface{ Timeout() bool }); ok && timeoutErr != nil && timeoutErr.Timeout() {
			class.isTimeout = true
		}
		if multi, ok := node.(interface{ Unwrap() []error }); ok {
			for _, child := range multi.Unwrap() {
				if !tryEnqueue(child) {
					break
				}
			}
		}
		if single, ok := node.(interface{ Unwrap() error }); ok {
			tryEnqueue(single.Unwrap())
		}
	}
	return class
}

func isClaudeKeychainTimeoutError(err error) bool {
	class := classifyClaudeKeychainError(err)
	return class.isTimeout || class.incomplete
}

func normalizeClaudeKeychainCleanupError(err error) error {
	if err == nil {
		return nil
	}
	return normalizeClaudeKeychainCleanupErrorWithClass(err, classifyClaudeKeychainError(err))
}

func normalizeClaudeKeychainCleanupErrorWithClass(err error, class claudeKeychainErrorClass) error {
	if err == nil {
		return nil
	}
	if !class.hasCycle && !class.incomplete {
		if class.isTimeout && !class.isDeadlineExceeded {
			return errors.Join(err, context.DeadlineExceeded)
		}
		return err
	}
	// Never wrap raw cyclic or over-budget error chains or invoke err.Error();
	// emit a flat acyclic error joined only with clean context sentinels so
	// downstream errors.Is checks finish in O(1) without looping.
	var base error
	switch {
	case class.hasCycle && class.incomplete:
		base = errors.New("claude keychain cleanup failed: cyclic or over-budget error chain")
	case class.hasCycle:
		base = errors.New("claude keychain cleanup failed: cyclic error chain")
	default:
		base = errors.New("claude keychain cleanup failed: over-budget error chain")
	}
	parts := make([]error, 0, 3)
	parts = append(parts, base)
	if class.isTimeout || class.incomplete {
		parts = append(parts, context.DeadlineExceeded)
	}
	if class.isCanceled {
		parts = append(parts, context.Canceled)
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return errors.Join(parts...)
}

func removeProbeRootWithFallback(root string, removeRoot func() error) (err error) {
	completed := false
	defer func() {
		if !completed && root != "" {
			_ = os.RemoveAll(root)
		}
	}()
	if removeRoot != nil {
		err = removeRoot()
	}
	completed = true
	return err
}

func scheduleDetachedClaudeKeychainRemove(
	removeFn func(context.Context, string) error,
	capturedBinary, configRoot string,
	releaseSlot func(),
) bool {
	if removeFn == nil || configRoot == "" {
		return false
	}
	budget := claudeKeychainDetachedCleanupBudget()
	claudeKeychainCleanupWG.Add(1)
	go func() {
		defer claudeKeychainCleanupWG.Done()
		if releaseSlot != nil {
			defer releaseSlot()
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), budget)
		defer cancel()
		_ = removeFn(withClaudeKeychainBinary(cleanupCtx, capturedBinary), configRoot)
	}()
	return true
}

// ClaudeProbeEnvironment prepares an isolated temporary Claude configuration
// directory. When baseDir is non-empty, the directory is allocated inside
// baseDir via PrepareOperationTemp so it stays inside the Daemon's private
// state directory and abandoned directories are swept on restart. When empty,
// it falls back to the OS temp directory and hardens the created directory with
// privatefs before any credential is written.
func ClaudeProbeEnvironment(ctx context.Context, environment map[string]string, baseDir string) (map[string]string, func() error, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquireContextLock(ctx, claudeProbeCleanupSlots); err != nil {
		return nil, nil, err
	}
	var slotOnce sync.Once
	releaseSlot := func() {
		slotOnce.Do(func() {
			<-claudeProbeCleanupSlots
		})
	}
	handoff := false
	defer func() {
		if !handoff {
			releaseSlot()
		}
	}()

	prepared := make(map[string]string, len(environment)+1)
	for name, value := range environment {
		prepared[name] = value
	}
	readFn, removeFn := snapshotClaudeKeychainHooks()
	tempRootFn := claudeProbeTempRoot
	capturedBinary := captureClaudeKeychainBinary()
	root, removeRoot, err := tempRootFn(baseDir, "linger-claude-probe-")
	if err != nil {
		return nil, nil, err
	}
	// Separate inner defer: runs before outer releaseSlot defer so even if
	// removeRoot panics during setup rollback, root is removed via os.RemoveAll
	// and the outer defer still releases the semaphore slot.
	defer func() {
		if !handoff {
			_ = removeProbeRootWithFallback(root, removeRoot)
		}
	}()
	configRoot := filepath.Join(root, ".claude")
	var releaseOnce sync.Once
	var releaseErr error
	release := func() error {
		releaseOnce.Do(func() {
			detachedScheduled := false
			// Outer defer: runs LAST (LIFO), completely separate from root
			// removal so no panic in ctx.Err(), removeFn, or removeRoot can
			// ever leak the reserved semaphore slot.
			defer func() {
				if !detachedScheduled {
					releaseSlot()
				}
			}()
			removeCompleted := false
			// Inner defer: if an earlier panic skips removeRoot() or if
			// removeRoot() panics before returning, remove root idempotently
			// on disk without risking a secondary panic.
			defer func() {
				if !removeCompleted && root != "" {
					_ = os.RemoveAll(root)
				}
			}()
			keychainCleaned := false
			if ctxErr := ctx.Err(); ctxErr == nil {
				if err := removeFn(withClaudeKeychainBinary(ctx, capturedBinary), configRoot); err != nil {
					errClass := classifyClaudeKeychainError(err)
					releaseErr = normalizeClaudeKeychainCleanupErrorWithClass(err, errClass)
					if ctx.Err() != nil || errClass.isTimeout || errClass.incomplete {
						// Synchronous delete was aborted by caller cancellation,
						// hit a timeout, or produced an over-budget error chain;
						// preserve/normalize the error and schedule one bounded
						// detached retry on the already-reserved cleanup slot.
						detachedScheduled = scheduleDetachedClaudeKeychainRemove(removeFn, capturedBinary, configRoot, releaseSlot)
					}
				} else {
					keychainCleaned = true
				}
			} else {
				// Caller context already ended; report the cancellation/deadline
				// consistently and delete any synthetic scoped Keychain entry
				// asynchronously on the reserved cleanup slot.
				releaseErr = normalizeClaudeKeychainCleanupError(ctxErr)
				detachedScheduled = scheduleDetachedClaudeKeychainRemove(removeFn, capturedBinary, configRoot, releaseSlot)
			}
			if err := removeRoot(); err != nil {
				sanitizedRootErr := normalizeClaudeKeychainCleanupError(err)
				if releaseErr == nil {
					releaseErr = sanitizedRootErr
				} else {
					releaseErr = errors.Join(releaseErr, sanitizedRootErr)
				}
			}
			removeCompleted = true
			if ctxErr := ctx.Err(); ctxErr != nil {
				if !keychainCleaned && !detachedScheduled {
					detachedScheduled = scheduleDetachedClaudeKeychainRemove(removeFn, capturedBinary, configRoot, releaseSlot)
				}
				if releaseErr == nil {
					releaseErr = normalizeClaudeKeychainCleanupError(ctxErr)
				}
			}
		})
		return releaseErr
	}
	if err := privatefs.EnsureDir(configRoot); err != nil {
		return nil, nil, err
	}
	if err := configureClaudeCredentialsWithHooks(ctx, configRoot, prepared, nil, readFn, removeFn); err != nil {
		return nil, nil, err
	}
	handoff = true
	return prepared, release, nil
}

// claudeModelInvokeSem serializes credential reconciliation on the shared
// model invocation configuration root while remaining context-cancelable.
var claudeModelInvokeSem = make(chan struct{}, 1)

func acquireContextLock(ctx context.Context, sem chan struct{}) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case sem <- struct{}{}:
		acquired := true
		defer func() {
			if acquired {
				<-sem
			}
		}()
		if err := ctx.Err(); err != nil {
			return err
		}
		acquired = false
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ClaudeModelInvokeEnvironment points a model call at configRoot, a
// Daemon-owned Claude configuration root that outlives the call. Claude writes
// a refreshed OAuth login into its own configuration root, so a temporary root
// would discard a rotated refresh token and every later call would refresh
// from the stale Host login again. Like a Context Runtime home, the root keeps
// its newer native refresh until the Host login itself changes; the Host login
// is never written.
func ClaudeModelInvokeEnvironment(ctx context.Context, configRoot string, environment map[string]string) (map[string]string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(configRoot) {
		return nil, errors.New("Claude model invocation configuration root must be absolute")
	}
	prepared := make(map[string]string, len(environment)+1)
	for name, value := range environment {
		prepared[name] = value
	}
	if err := acquireContextLock(ctx, claudeModelInvokeSem); err != nil {
		return nil, err
	}
	defer func() { <-claudeModelInvokeSem }()
	if err := privatefs.EnsureDir(configRoot); err != nil {
		return nil, err
	}
	info, err := os.Lstat(configRoot)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("Claude configuration must be a managed directory")
	}
	if err := configureClaudeCredentials(ctx, configRoot, prepared, nil); err != nil {
		return nil, err
	}
	return prepared, nil
}
