package native

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// AntigravityHookTimeout bounds one managed Antigravity hook invocation in
// hooks.json and in the forwarding subcommand.
const AntigravityHookTimeout = 15 * time.Second

// antigravityHookProcessEnv identifies the ACP process to its hook subprocesses.
const antigravityHookProcessEnv = "LINGER_ANTIGRAVITY_HOOK_PROCESS"

const hookProcessHeader = "X-Linger-Antigravity-Process"

const (
	maxAntigravityHookBytes                   = 1 << 20
	antigravityHookDenyToolsArg               = "--deny-tools"
	antigravityHookDenyToolsAllowFinishArg    = "--deny-tools-allow-finish"
	antigravityDefaultPreToolUseMatcher       = "run_command"
	antigravityReadOnlyPreToolUseMatcher      = "*"
	antigravityHookRecentEndedTTL             = 5 * time.Minute
	antigravityHookMaxRecentEnded             = 256
	antigravityHookUnmatchedTTL               = 10 * time.Minute
	antigravityHookMaxUnmatched               = 512
	antigravityHookUnmatchedWarnWindow        = 60 * time.Second
	antigravityHookUnmatchedWarnBurst         = 5
	antigravityHookUnmatchedPreToolUseMaxWarn = 20
)

// antigravityHookClientTimeout bounds the HTTP forwarding call made by
// AntigravityRunHook. Tests lower it to verify fail-closed timeout behavior.
var antigravityHookClientTimeout = AntigravityHookTimeout - 2*time.Second

// AntigravityHookToolCall holds the tool call details Antigravity passes to
// PreToolUse hooks.
type AntigravityHookToolCall struct {
	ID   string         `json:"id,omitempty"`
	Name string         `json:"name,omitempty"`
	Args map[string]any `json:"args,omitempty"`
}

// AntigravityHookRequest holds the fields Antigravity passes on stdin to
// PreInvocation, PreToolUse, and Stop hooks that the Daemon consumes.
type AntigravityHookRequest struct {
	HookEventName         string                   `json:"hookEventName"`
	ConversationID        string                   `json:"conversationId"`
	ParentConversationID  string                   `json:"parentConversationId,omitempty"`
	RootConversationID    string                   `json:"rootConversationId,omitempty"`
	InvocationNum         int                      `json:"invocationNum"`
	ExecutionNum          int                      `json:"executionNum"`
	FullyIdle             *bool                    `json:"fullyIdle,omitempty"`
	TranscriptPath        string                   `json:"transcriptPath,omitempty"`
	ArtifactDirectoryPath string                   `json:"artifactDirectoryPath,omitempty"`
	CWD                   string                   `json:"cwd,omitempty"`
	WorkspacePaths        []string                 `json:"workspacePaths,omitempty"`
	InitialNumSteps       *int                     `json:"initialNumSteps,omitempty"`
	TerminationReason     string                   `json:"terminationReason,omitempty"`
	Error                 string                   `json:"error,omitempty"`
	ContinuationActive    bool                     `json:"continuationActive,omitempty"`
	ToolCall              *AntigravityHookToolCall `json:"toolCall,omitempty"`
}

// AntigravityInjectStep injects one step before Antigravity's next model
// invocation.
type AntigravityInjectStep struct {
	UserMessage string `json:"userMessage,omitempty"`
}

// AntigravityHookResponse is the JSON payload returned to Antigravity on stdout.
type AntigravityHookResponse struct {
	Decision    string                  `json:"decision,omitempty"`
	Reason      string                  `json:"reason,omitempty"`
	Overwrite   map[string]string       `json:"overwrite,omitempty"`
	InjectSteps []AntigravityInjectStep `json:"injectSteps,omitempty"`
}

// AntigravityHookHandler handles one hook callback for a registered ACP session.
type AntigravityHookHandler func(context.Context, AntigravityHookRequest) AntigravityHookResponse

// AntigravityHookEndpoint hosts the Daemon-wide loopback callback server and
// managed .agents/hooks.json directory passed to `agy acp --add-dir`.
type AntigravityHookEndpoint struct {
	dir                   string
	canonicalDir          string
	removeRoot            func() error
	url                   string
	listener              net.Listener
	server                *http.Server
	now                   func() time.Time
	mu                    sync.Mutex
	handlers              map[string]*antigravityHookRegistration
	childBindings         map[string]*antigravityHookRegistration
	recentEnded           map[string]time.Time
	recentEndedStoreRoots map[string]time.Time
	unmatchedSeen         map[antigravityHookUnmatchedKey]*antigravityHookUnmatchedRecord
	unmatchedWarnBudget   antigravityHookWarnBudget
	unmatchedToolBudget   antigravityHookWarnBudget
}

type antigravityHookScope struct {
	processID         string
	isolatedStoreRoot string
	workspaceDir      string
	childHandler      AntigravityHookHandler
}

type antigravityHookRegistration struct {
	sessionID         string
	normSessionID     string
	processID         string
	handler           AntigravityHookHandler
	childHandler      AntigravityHookHandler
	isolatedStoreRoot string
	workspaceDir      string
	matchedOnce       bool
	children          []string
}

type antigravityHookUnmatchedKey struct {
	convID     string
	preToolUse bool
}

type antigravityHookUnmatchedRecord struct {
	lastSeen   time.Time
	suppressed int
}

type antigravityHookWarnBudget struct {
	windowStart time.Time
	emitted     int
	suppressed  int
}

type antigravityHookUnmatchedDecision struct {
	warn                 bool
	suppressed           int
	prevWindowSuppressed int
	rateLimited          bool
}

var (
	antigravitySharedHookMu         sync.Mutex
	antigravitySharedHookInit       bool
	antigravitySharedHookEndpoint   *AntigravityHookEndpoint
	antigravitySharedHookErr        error
	antigravityReadOnlyHookInit     bool
	antigravityReadOnlyHookEndpoint *AntigravityHookEndpoint
	antigravityReadOnlyHookErr      error
	antigravityHookTempBase         string
)

// ConfigureAntigravityHookTempBase sets the private Daemon operation-tmp base
// directory used when creating the shared Antigravity hook endpoint directory.
func ConfigureAntigravityHookTempBase(baseDir string) {
	antigravitySharedHookMu.Lock()
	antigravityHookTempBase = baseDir
	antigravitySharedHookMu.Unlock()
}

// AntigravitySharedHookEndpoint starts the Daemon-wide Antigravity hook
// endpoint on first use: loopback only, on a random port under a secret path,
// paired with one stable managed hooks directory for resident `agy` reuse.
func AntigravitySharedHookEndpoint() (*AntigravityHookEndpoint, error) {
	antigravitySharedHookMu.Lock()
	defer antigravitySharedHookMu.Unlock()
	if !antigravitySharedHookInit {
		exe, err := os.Executable()
		if err != nil {
			antigravitySharedHookErr = fmt.Errorf("locate Daemon executable for Antigravity hooks: %w", err)
		} else {
			antigravitySharedHookEndpoint, antigravitySharedHookErr = newAntigravityHookEndpointWithMatcher(exe, antigravityHookTempBase, "")
		}
		antigravitySharedHookInit = true
	}
	return antigravitySharedHookEndpoint, antigravitySharedHookErr
}

// AntigravityReadOnlySweepHookEndpoint starts the Daemon-wide Antigravity hook
// endpoint dedicated to PolicyModeReadOnlySweep runs, matching all tools (`*`)
// across every platform including Windows.
func AntigravityReadOnlySweepHookEndpoint() (*AntigravityHookEndpoint, error) {
	antigravitySharedHookMu.Lock()
	defer antigravitySharedHookMu.Unlock()
	if !antigravityReadOnlyHookInit {
		exe, err := os.Executable()
		if err != nil {
			antigravityReadOnlyHookErr = fmt.Errorf("locate Daemon executable for Antigravity read-only sweep hooks: %w", err)
		} else {
			antigravityReadOnlyHookEndpoint, antigravityReadOnlyHookErr = newAntigravityHookEndpointWithMatcher(exe, antigravityHookTempBase, antigravityReadOnlyPreToolUseMatcher)
		}
		antigravityReadOnlyHookInit = true
	}
	return antigravityReadOnlyHookEndpoint, antigravityReadOnlyHookErr
}

// CloseAntigravitySharedHookEndpoint closes the Daemon-wide Antigravity hook
// servers (both default and read-only sweep) and removes their managed hooks
// directories so shutdown leaves no orphaned temp directory.
func CloseAntigravitySharedHookEndpoint() error {
	antigravitySharedHookMu.Lock()
	ep := antigravitySharedHookEndpoint
	antigravitySharedHookEndpoint = nil
	antigravitySharedHookErr = nil
	antigravitySharedHookInit = false
	roEP := antigravityReadOnlyHookEndpoint
	antigravityReadOnlyHookEndpoint = nil
	antigravityReadOnlyHookErr = nil
	antigravityReadOnlyHookInit = false
	antigravitySharedHookMu.Unlock()
	var err error
	if ep != nil {
		err = errors.Join(err, ep.Close())
	}
	if roEP != nil {
		err = errors.Join(err, roEP.Close())
	}
	return err
}

func newAntigravityHookEndpoint(daemonExecutable, baseDir string) (*AntigravityHookEndpoint, error) {
	return newAntigravityHookEndpointWithMatcher(daemonExecutable, baseDir, "")
}

func newAntigravityHookEndpointWithMatcher(daemonExecutable, baseDir, preToolUseMatcher string) (*AntigravityHookEndpoint, error) {
	if strings.TrimSpace(daemonExecutable) == "" {
		return nil, errors.New("Daemon executable path is required for Antigravity hooks")
	}
	var secret [24]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, err
	}
	root, removeRoot, err := localworkspace.PrivateTempRoot(baseDir, "linger-agy-hooks-")
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(root, "hooks")
	cleanupDir := func() {
		unlockAntigravityHookDir(dir)
		_ = removeRoot()
	}
	if err := privatefs.EnsureDir(dir); err != nil {
		cleanupDir()
		return nil, err
	}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil && resolved != "" {
		dir = resolved
	}
	agentsDir := filepath.Join(dir, ".agents")
	if err := privatefs.EnsureDir(agentsDir); err != nil {
		cleanupDir()
		return nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		cleanupDir()
		return nil, err
	}
	token := hex.EncodeToString(secret[:])
	path := "/antigravity-hook/" + token
	url := "http://" + listener.Addr().String() + path
	endpoint := &AntigravityHookEndpoint{
		dir:                   dir,
		canonicalDir:          canonicalAntigravityHookPath(dir),
		removeRoot:            removeRoot,
		url:                   url,
		listener:              listener,
		now:                   time.Now,
		handlers:              map[string]*antigravityHookRegistration{},
		childBindings:         map[string]*antigravityHookRegistration{},
		recentEnded:           map[string]time.Time{},
		recentEndedStoreRoots: map[string]time.Time{},
		unmatchedSeen:         map[antigravityHookUnmatchedKey]*antigravityHookUnmatchedRecord{},
	}
	hooksFile := filepath.Join(agentsDir, "hooks.json")
	if err := writeAntigravityHooksFile(hooksFile, daemonExecutable, url, preToolUseMatcher); err != nil {
		_ = listener.Close()
		cleanupDir()
		return nil, err
	}
	if err := sealAntigravityHookDir(dir, agentsDir, hooksFile); err != nil {
		_ = listener.Close()
		cleanupDir()
		return nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+path, endpoint.serve)
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	endpoint.server = server
	go func() { _ = server.Serve(listener) }()
	return endpoint, nil
}

// Dir returns the managed directory containing `.agents/hooks.json`.
func (e *AntigravityHookEndpoint) Dir() string {
	return e.dir
}

// URL returns the loopback HTTP callback URL for hook tests and config.
func (e *AntigravityHookEndpoint) URL() string {
	return e.url
}

// Close shuts down the HTTP server and removes the managed hooks directory.
func (e *AntigravityHookEndpoint) Close() error {
	var err error
	if e.server != nil {
		err = e.server.Close()
	}
	if e.dir != "" {
		unlockAntigravityHookDir(e.dir)
		if e.removeRoot != nil {
			err = errors.Join(err, e.removeRoot())
		} else {
			err = errors.Join(err, os.RemoveAll(e.dir))
		}
	}
	return err
}

// Register routes session hooks and, when processID is set, that process's
// child file checks to handler until the returned unregister function runs.
func (e *AntigravityHookEndpoint) Register(sessionID, processID string, handler AntigravityHookHandler) func() {
	return e.RegisterWithScope(sessionID, handler, antigravityHookScope{processID: processID})
}

// RegisterWithScope routes hooks carrying sessionID to handler and also
// associates child/subagent conversations spawned inside the same Antigravity
// process (matched via parentConversationId, processID, isolated runtime-home
// store root, or unique workspace directory) to scope.childHandler until the
// returned unregister function runs.
func (e *AntigravityHookEndpoint) RegisterWithScope(sessionID string, handler AntigravityHookHandler, scope antigravityHookScope) func() {
	normID := normalizeAntigravityConversationID(sessionID)
	if e == nil || normID == "" || handler == nil {
		return func() {}
	}
	childHandler := scope.childHandler
	if childHandler == nil {
		childHandler = handler
	}
	entry := &antigravityHookRegistration{
		sessionID:         strings.TrimSpace(sessionID),
		normSessionID:     normID,
		processID:         scope.processID,
		handler:           handler,
		childHandler:      childHandler,
		isolatedStoreRoot: canonicalAntigravityHookPath(scope.isolatedStoreRoot),
		workspaceDir:      canonicalAntigravityHookPath(scope.workspaceDir),
	}
	e.mu.Lock()
	e.ensureMapsLocked()
	if prev := e.handlers[normID]; prev != nil {
		e.detachChildrenLocked(prev, e.nowTime(), false)
	}
	e.handlers[normID] = entry
	delete(e.recentEnded, normID)
	e.clearUnmatchedLocked(normID)
	e.mu.Unlock()
	return func() {
		now := e.nowTime()
		e.mu.Lock()
		if e.handlers[normID] == entry {
			delete(e.handlers, normID)
			e.recordRecentEndedLocked(normID, now)
			e.recordRecentEndedStoreRootLocked(entry.isolatedStoreRoot, now)
			e.detachChildrenLocked(entry, now, true)
		}
		e.mu.Unlock()
	}
}

func (e *AntigravityHookEndpoint) nowTime() time.Time {
	if e != nil && e.now != nil {
		return e.now()
	}
	return time.Now()
}

func (e *AntigravityHookEndpoint) ensureMapsLocked() {
	if e.handlers == nil {
		e.handlers = map[string]*antigravityHookRegistration{}
	}
	if e.childBindings == nil {
		e.childBindings = map[string]*antigravityHookRegistration{}
	}
	if e.recentEnded == nil {
		e.recentEnded = map[string]time.Time{}
	}
	if e.recentEndedStoreRoots == nil {
		e.recentEndedStoreRoots = map[string]time.Time{}
	}
	if e.unmatchedSeen == nil {
		e.unmatchedSeen = map[antigravityHookUnmatchedKey]*antigravityHookUnmatchedRecord{}
	}
}

func (e *AntigravityHookEndpoint) clearUnmatchedLocked(normID string) {
	delete(e.unmatchedSeen, antigravityHookUnmatchedKey{convID: normID, preToolUse: false})
	delete(e.unmatchedSeen, antigravityHookUnmatchedKey{convID: normID, preToolUse: true})
}

func (e *AntigravityHookEndpoint) detachChildrenLocked(entry *antigravityHookRegistration, now time.Time, markRecent bool) {
	for _, childID := range entry.children {
		if e.childBindings[childID] == entry {
			delete(e.childBindings, childID)
			if markRecent {
				e.recordRecentEndedLocked(childID, now)
			}
		}
	}
	entry.children = nil
}

func (e *AntigravityHookEndpoint) recordRecentEndedLocked(normID string, now time.Time) {
	if normID == "" {
		return
	}
	e.pruneRecentEndedLocked(now)
	e.recentEnded[normID] = now
	if len(e.recentEnded) > antigravityHookMaxRecentEnded {
		pruneOldestTimestampEntry(e.recentEnded)
	}
}

func (e *AntigravityHookEndpoint) recordRecentEndedStoreRootLocked(storeRoot string, now time.Time) {
	if storeRoot == "" {
		return
	}
	e.pruneRecentEndedLocked(now)
	e.recentEndedStoreRoots[storeRoot] = now
	if len(e.recentEndedStoreRoots) > antigravityHookMaxRecentEnded {
		pruneOldestTimestampEntry(e.recentEndedStoreRoots)
	}
}

func pruneOldestTimestampEntry(entries map[string]time.Time) {
	var oldestKey string
	var oldestAt time.Time
	for key, at := range entries {
		if oldestKey == "" || at.Before(oldestAt) {
			oldestKey, oldestAt = key, at
		}
	}
	if oldestKey != "" {
		delete(entries, oldestKey)
	}
}

func (e *AntigravityHookEndpoint) pruneRecentEndedLocked(now time.Time) {
	cutoff := now.Add(-antigravityHookRecentEndedTTL)
	for key, at := range e.recentEnded {
		if at.Before(cutoff) {
			delete(e.recentEnded, key)
		}
	}
	for key, at := range e.recentEndedStoreRoots {
		if at.Before(cutoff) {
			delete(e.recentEndedStoreRoots, key)
		}
	}
}

func (e *AntigravityHookEndpoint) isRecentEndedLocked(normID, parentNorm string, storeCandidates []string) bool {
	if _, ok := e.recentEnded[normID]; ok {
		return true
	}
	if parentNorm != "" {
		if _, ok := e.recentEnded[parentNorm]; ok {
			return true
		}
	}
	if len(storeCandidates) > 0 && len(e.recentEndedStoreRoots) > 0 {
		for storeRoot := range e.recentEndedStoreRoots {
			for _, candidate := range storeCandidates {
				if antigravityPathWithinDir(candidate, storeRoot) {
					return true
				}
			}
		}
	}
	return false
}

func (e *AntigravityHookEndpoint) recordUnmatchedLocked(normID string, preToolUse bool, now time.Time) antigravityHookUnmatchedDecision {
	cutoff := now.Add(-antigravityHookUnmatchedTTL)
	for key, rec := range e.unmatchedSeen {
		if rec.lastSeen.Before(cutoff) {
			delete(e.unmatchedSeen, key)
		}
	}
	budget := &e.unmatchedWarnBudget
	burstLimit := antigravityHookUnmatchedWarnBurst
	if preToolUse {
		budget = &e.unmatchedToolBudget
		burstLimit = antigravityHookUnmatchedPreToolUseMaxWarn
	}
	key := antigravityHookUnmatchedKey{convID: normID, preToolUse: preToolUse}
	if rec, ok := e.unmatchedSeen[key]; ok {
		rec.lastSeen = now
		rec.suppressed++
		budget.suppressed++
		return antigravityHookUnmatchedDecision{
			warn:       false,
			suppressed: rec.suppressed,
		}
	}
	if len(e.unmatchedSeen) >= antigravityHookMaxUnmatched {
		var oldestKey antigravityHookUnmatchedKey
		var oldestAt time.Time
		hasOldest := false
		for k, rec := range e.unmatchedSeen {
			if !hasOldest || rec.lastSeen.Before(oldestAt) {
				oldestKey, oldestAt, hasOldest = k, rec.lastSeen, true
			}
		}
		if hasOldest {
			delete(e.unmatchedSeen, oldestKey)
		}
	}
	e.unmatchedSeen[key] = &antigravityHookUnmatchedRecord{lastSeen: now}
	if budget.windowStart.IsZero() || now.Sub(budget.windowStart) >= antigravityHookUnmatchedWarnWindow {
		prevSuppressed := budget.suppressed
		budget.windowStart = now
		budget.emitted = 1
		budget.suppressed = 0
		return antigravityHookUnmatchedDecision{
			warn:                 true,
			prevWindowSuppressed: prevSuppressed,
		}
	}
	if budget.emitted < burstLimit {
		budget.emitted++
		return antigravityHookUnmatchedDecision{warn: true}
	}
	budget.suppressed++
	return antigravityHookUnmatchedDecision{
		warn:        false,
		suppressed:  budget.suppressed,
		rateLimited: true,
	}
}

type canonicalAntigravityHookPaths struct {
	storeCandidates     []string
	workspaceCandidates []string
}

func (e *AntigravityHookEndpoint) canonicalizeStorePaths(req AntigravityHookRequest) canonicalAntigravityHookPaths {
	var paths canonicalAntigravityHookPaths
	if p := canonicalAntigravityHookPath(req.TranscriptPath); p != "" {
		paths.storeCandidates = append(paths.storeCandidates, p)
	}
	if p := canonicalAntigravityHookPath(req.ArtifactDirectoryPath); p != "" {
		paths.storeCandidates = append(paths.storeCandidates, p)
	}
	return paths
}

func (e *AntigravityHookEndpoint) canonicalizeRequestPaths(req AntigravityHookRequest) canonicalAntigravityHookPaths {
	paths := e.canonicalizeStorePaths(req)
	if p := canonicalAntigravityHookPath(req.CWD); p != "" && !antigravityPathWithinDir(p, e.canonicalDir) {
		paths.workspaceCandidates = append(paths.workspaceCandidates, p)
	}
	for _, raw := range req.WorkspacePaths {
		if p := canonicalAntigravityHookPath(raw); p != "" && !antigravityPathWithinDir(p, e.canonicalDir) {
			paths.workspaceCandidates = append(paths.workspaceCandidates, p)
		}
	}
	return paths
}

func (e *AntigravityHookEndpoint) lookupFastLocked(normID, parentNorm string) (entry *antigravityHookRegistration, handler AntigravityHookHandler, matchKind string, logInfo bool) {
	e.ensureMapsLocked()
	if direct := e.handlers[normID]; direct != nil {
		first := !direct.matchedOnce
		direct.matchedOnce = true
		return direct, direct.handler, "session_id", first
	}
	if bound := e.childBindings[normID]; bound != nil && e.handlers[bound.normSessionID] == bound {
		return bound, bound.childHandler, "child_cached", false
	}
	if parentNorm != "" {
		var parent *antigravityHookRegistration
		if candidate := e.handlers[parentNorm]; candidate != nil {
			parent = candidate
		} else if candidate := e.childBindings[parentNorm]; candidate != nil && e.handlers[candidate.normSessionID] == candidate {
			parent = candidate
		}
		if parent != nil {
			e.childBindings[normID] = parent
			parent.children = append(parent.children, normID)
			delete(e.recentEnded, normID)
			e.clearUnmatchedLocked(normID)
			return parent, parent.childHandler, "parent_id", true
		}
	}
	return nil, nil, "", false
}

func (e *AntigravityHookEndpoint) lookupByPathsLocked(normID string, paths canonicalAntigravityHookPaths) (entry *antigravityHookRegistration, handler AntigravityHookHandler, matchKind string, logInfo bool) {
	parent := e.uniqueStoreRootMatchLocked(paths.storeCandidates)
	kind := "store_root"
	if parent == nil {
		parent = e.uniqueWorkspaceMatchLocked(paths.workspaceCandidates)
		kind = "workspace"
	}
	if parent == nil {
		return nil, nil, "", false
	}
	e.childBindings[normID] = parent
	parent.children = append(parent.children, normID)
	delete(e.recentEnded, normID)
	e.clearUnmatchedLocked(normID)
	return parent, parent.childHandler, kind, true
}

func (e *AntigravityHookEndpoint) uniqueStoreRootMatchLocked(candidates []string) *antigravityHookRegistration {
	if len(candidates) == 0 {
		return nil
	}
	var matched *antigravityHookRegistration
	for _, entry := range e.handlers {
		if entry.isolatedStoreRoot == "" {
			continue
		}
		for _, candidate := range candidates {
			if antigravityPathWithinDir(candidate, entry.isolatedStoreRoot) {
				if matched != nil && matched != entry {
					return nil
				}
				matched = entry
				break
			}
		}
	}
	return matched
}

func (e *AntigravityHookEndpoint) uniqueWorkspaceMatchLocked(candidates []string) *antigravityHookRegistration {
	if len(candidates) == 0 {
		return nil
	}
	var matched *antigravityHookRegistration
	for _, entry := range e.handlers {
		if entry.workspaceDir == "" {
			continue
		}
		for _, candidate := range candidates {
			if antigravityPathWithinDir(candidate, entry.workspaceDir) {
				if matched != nil && matched != entry {
					return nil
				}
				matched = entry
				break
			}
		}
	}
	return matched
}

func normalizeAntigravityConversationID(id string) string {
	return strings.ToLower(strings.TrimSpace(id))
}

func canonicalAntigravityHookPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil && resolved != "" {
		cleaned = filepath.Clean(resolved)
	} else {
		// Transcript or artifact files may not exist yet on the first hook;
		// resolve the nearest existing ancestor so symlinked roots (for example
		// /var -> /private/var on macOS) compare cleanly.
		cur := cleaned
		var tail []string
		for range 8 {
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			tail = append(tail, filepath.Base(cur))
			cur = parent
			if resolved, parentErr := filepath.EvalSymlinks(cur); parentErr == nil && resolved != "" {
				parts := make([]string, 0, 1+len(tail))
				parts = append(parts, resolved)
				for i := len(tail) - 1; i >= 0; i-- {
					parts = append(parts, tail[i])
				}
				cleaned = filepath.Clean(filepath.Join(parts...))
				break
			}
		}
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(cleaned)
	}
	return cleaned
}

func antigravityPathWithinDir(candidate, root string) bool {
	if candidate == "" || root == "" {
		return false
	}
	if candidate == root {
		return true
	}
	sep := string(filepath.Separator)
	if strings.HasSuffix(root, sep) {
		return strings.HasPrefix(candidate, root)
	}
	return strings.HasPrefix(candidate, root+sep)
}

func (req AntigravityHookRequest) fileChange() bool {
	return req.HookEventName == "PreToolUse" && req.ToolCall != nil &&
		slices.Contains(antigravityFileTools, strings.ToLower(strings.TrimSpace(req.ToolCall.Name)))
}

// Older endpoints without a matcher retain the event-only fallback. A file
// matcher from hooks.json must still deny malformed or unrecognized payloads.
func (req AntigravityHookRequest) invalidFileHook(matcher string, err error) bool {
	return slices.Contains(antigravityFileTools, matcher) &&
		(err != nil || req.HookEventName != "PreToolUse" || req.ToolCall == nil || !strings.EqualFold(strings.TrimSpace(req.ToolCall.Name), matcher))
}

func denyUnverifiedWrite(w io.Writer) {
	_, _ = io.WriteString(w, `{"decision":"deny","reason":"Linger could not verify the file path. Retry the file operation."}`+"\n")
}

func writeAntigravityHookFallback(w io.Writer, req AntigravityHookRequest, reason string) {
	if req.fileChange() {
		denyUnverifiedWrite(w)
		return
	}
	// PreToolUse is a security enforcement gate and must always fail closed.
	if req.HookEventName == "PreToolUse" {
		if strings.TrimSpace(reason) == "" {
			reason = "PreToolUse hook failed closed"
		}
		encoded, err := json.Marshal(AntigravityHookResponse{
			Decision: "deny",
			Reason:   reason,
		})
		if err != nil {
			_, _ = io.WriteString(w, `{"decision":"deny","reason":"PreToolUse hook failed closed"}`+"\n")
			return
		}
		_, _ = w.Write(append(encoded, '\n'))
		return
	}
	_, _ = io.WriteString(w, "{}\n")
}

func (e *AntigravityHookEndpoint) lookupByProcessLocked(processID string) *antigravityHookRegistration {
	if processID == "" {
		return nil
	}
	var matched *antigravityHookRegistration
	// An ACP process owns at most one running turn. Never guess if ambiguous.
	for _, active := range e.handlers {
		if active.processID == processID {
			if matched != nil {
				return nil
			}
			matched = active
		}
	}
	return matched
}

func (e *AntigravityHookEndpoint) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	raw, readErr := io.ReadAll(io.LimitReader(r.Body, maxAntigravityHookBytes+1))
	var req AntigravityHookRequest
	var decodeErr error
	if readErr != nil || len(raw) > maxAntigravityHookBytes {
		decodeErr = errors.New("hook request body exceeds limit")
	} else {
		decodeErr = json.Unmarshal(raw, &req)
		if decodeErr != nil {
			var meta struct {
				HookEventName string `json:"hookEventName"`
			}
			_ = json.Unmarshal(raw, &meta)
			req.HookEventName = meta.HookEventName
		}
	}
	query := r.URL.Query()
	matcher := query.Get("tool")
	if req.HookEventName == "" {
		req.HookEventName = query.Get("event")
		if matcher != "" {
			req.HookEventName = "PreToolUse"
		}
	}
	if req.invalidFileHook(matcher, decodeErr) {
		denyUnverifiedWrite(w)
		return
	}
	normID := normalizeAntigravityConversationID(req.ConversationID)
	if decodeErr != nil || normID == "" {
		slog.Warn("antigravity.hook.invalid", "error", decodeErr, "has_conversation_id", normID != "")
		writeAntigravityHookFallback(w, req, "PreToolUse hook request is invalid or exceeds size limit")
		return
	}
	parentNorm := normalizeAntigravityConversationID(req.ParentConversationID)
	processID := r.Header.Get(hookProcessHeader)
	isPreToolUse := req.HookEventName == "PreToolUse"
	now := e.nowTime()
	e.mu.Lock()
	entry, handler, matchKind, logInfo := e.lookupFastLocked(normID, parentNorm)
	if entry != nil && processID != "" && req.fileChange() && entry.processID != "" && entry.processID != processID {
		entry = nil
		handler = nil
	} else if entry == nil && processID != "" && req.fileChange() {
		if matched := e.lookupByProcessLocked(processID); matched != nil {
			entry = matched
			handler = matched.childHandler
			matchKind = "process_id"
		}
	}
	hasActive := len(e.handlers) > 0
	hasRecentEndedStores := len(e.recentEndedStoreRoots) > 0
	var (
		endedRecently bool
		unmatched     antigravityHookUnmatchedDecision
		activeCount   int
		parentID      string
	)
	if entry != nil {
		parentID = entry.sessionID
	}
	e.mu.Unlock()
	if entry == nil {
		var paths canonicalAntigravityHookPaths
		hasStorePath := strings.TrimSpace(req.TranscriptPath) != "" || strings.TrimSpace(req.ArtifactDirectoryPath) != ""
		hasWorkspacePath := strings.TrimSpace(req.CWD) != "" || len(req.WorkspacePaths) > 0
		if hasActive && (hasStorePath || hasWorkspacePath) {
			paths = e.canonicalizeRequestPaths(req)
		} else if hasRecentEndedStores && hasStorePath {
			paths = e.canonicalizeStorePaths(req)
		}
		e.mu.Lock()
		entry, handler, matchKind, logInfo = e.lookupFastLocked(normID, parentNorm)
		if entry != nil && processID != "" && req.fileChange() && entry.processID != "" && entry.processID != processID {
			entry = nil
			handler = nil
		}
		if entry == nil && (len(paths.storeCandidates) > 0 || len(paths.workspaceCandidates) > 0) {
			entry, handler, matchKind, logInfo = e.lookupByPathsLocked(normID, paths)
			if entry != nil && processID != "" && req.fileChange() && entry.processID != "" && entry.processID != processID {
				entry = nil
				handler = nil
			}
		}
		if entry == nil {
			activeCount = len(e.handlers)
			e.pruneRecentEndedLocked(now)
			endedRecently = e.isRecentEndedLocked(normID, parentNorm, paths.storeCandidates)
			if !endedRecently {
				unmatched = e.recordUnmatchedLocked(normID, isPreToolUse, now)
			}
		} else {
			parentID = entry.sessionID
		}
		e.mu.Unlock()
	}
	if entry == nil {
		switch {
		case endedRecently:
			slog.Debug("antigravity.hook.unmatched_after_end",
				"hook_event_name", req.HookEventName,
				"conversation_id", req.ConversationID,
				"active_registrations", activeCount,
			)
		case unmatched.warn:
			attrs := []any{
				"hook_event_name", req.HookEventName,
				"conversation_id", req.ConversationID,
				"has_transcript_path", strings.TrimSpace(req.TranscriptPath) != "",
				"has_cwd", strings.TrimSpace(req.CWD) != "",
				"active_registrations", activeCount,
			}
			if isPreToolUse {
				attrs = append(attrs, "fail_closed", true)
			}
			if unmatched.prevWindowSuppressed > 0 {
				attrs = append(attrs, "suppressed_in_prev_window", unmatched.prevWindowSuppressed)
			}
			slog.Warn("antigravity.hook.unmatched", attrs...)
		default:
			slog.Debug("antigravity.hook.unmatched",
				"hook_event_name", req.HookEventName,
				"conversation_id", req.ConversationID,
				"suppressed_count", unmatched.suppressed,
				"rate_limited", unmatched.rateLimited,
				"active_registrations", activeCount,
			)
		}
		writeAntigravityHookFallback(w, req, "PreToolUse hook session is not registered")
		return
	}
	if req.fileChange() {
		// A process may be reused. Newer CLIs also identify the root turn.
		if req.RootConversationID != "" && normalizeAntigravityConversationID(req.RootConversationID) != entry.normSessionID {
			denyUnverifiedWrite(w)
			return
		}
		req.RootConversationID = entry.sessionID
	}
	if logInfo {
		attrs := []any{
			"hook_event_name", req.HookEventName,
			"conversation_id", req.ConversationID,
			"match_kind", matchKind,
		}
		if matchKind != "session_id" {
			attrs = append(attrs, "parent_session_id", parentID)
		}
		slog.Info("antigravity.hook.matched", attrs...)
	} else {
		slog.Debug("antigravity.hook.matched",
			"hook_event_name", req.HookEventName,
			"conversation_id", req.ConversationID,
			"match_kind", matchKind,
		)
	}
	resp := handler(r.Context(), req)
	if req.HookEventName == "PreToolUse" && resp.Decision != "allow" && resp.Decision != "deny" {
		resp.Decision = "deny"
		if strings.TrimSpace(resp.Reason) == "" {
			resp.Reason = "PreToolUse handler returned no explicit allow decision"
		}
	}
	encoded, err := json.Marshal(resp)
	if err != nil || len(encoded) == 0 {
		writeAntigravityHookFallback(w, req, "PreToolUse hook response encoding failed")
		return
	}
	_, _ = w.Write(encoded)
}

func writeAntigravityHooksFile(path, daemonExecutable, endpointURL, preToolUseMatcher string) error {
	doc := antigravityHooksDocumentForMatcher(runtime.GOOS, daemonExecutable, endpointURL, preToolUseMatcher)
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return privatefs.WriteFile(path, append(encoded, '\n'), true)
}

func antigravityHooksDocument(goos, daemonExecutable, endpointURL string) map[string]any {
	return antigravityHooksDocumentForMatcher(goos, daemonExecutable, endpointURL, "")
}

func antigravityHooksDocumentForMatcher(goos, daemonExecutable, endpointURL, preToolUseMatcher string) map[string]any {
	cmd := antigravityHookCommandForOS(goos, daemonExecutable, endpointURL)
	timeoutSeconds := int(AntigravityHookTimeout / time.Second)
	handler := []any{map[string]any{
		"type":    "command",
		"command": cmd,
		"timeout": timeoutSeconds,
	}}
	group := map[string]any{
		"PreInvocation": handler,
		"Stop":          handler,
	}
	if trimmedMatcher := strings.TrimSpace(preToolUseMatcher); trimmedMatcher != "" {
		preToolUseCmd := antigravityHookCommandForOS(goos, daemonExecutable, endpointURL+"?event=PreToolUse")
		group["PreToolUse"] = []any{
			map[string]any{
				"matcher": trimmedMatcher,
				"hooks": []any{map[string]any{
					"type":    "command",
					"command": preToolUseCmd,
					"timeout": timeoutSeconds,
				}},
			},
		}
		return map[string]any{
			"linger-steer": group,
		}
	}
	tools := slices.Clone(antigravityFileTools)
	// Windows uses PowerShell, where the shell text check is inactive.
	if goos != "windows" {
		tools = append(tools, "run_command")
	}
	var hooks []any
	for _, tool := range tools {
		preToolUseCmd := antigravityHookCommandForOS(goos, daemonExecutable, endpointURL+"?tool="+tool)
		hooks = append(hooks, map[string]any{
			"matcher": tool,
			"hooks": []any{map[string]any{
				"type":    "command",
				"command": preToolUseCmd,
				"timeout": timeoutSeconds,
			}},
		})
	}
	group["PreToolUse"] = hooks
	return map[string]any{
		"linger-steer": group,
	}
}

func antigravityHookCommand(daemonExecutable, endpointURL string) string {
	return antigravityHookCommandForOS(runtime.GOOS, daemonExecutable, endpointURL)
}

func antigravityHookCommandForOS(goos, daemonExecutable, endpointURL string) string {
	if goos == "windows" {
		quotedExe := quoteAntigravityHookArgForOS(goos, daemonExecutable)
		if !strings.ContainsAny(daemonExecutable+endpointURL, "&<>()@^|") {
			// The loopback endpoint URL contains only safe characters, so leaving it
			// unquoted keeps a 2-quote command that both `cmd /c` and `cmd /d /s /c`
			// execute without stripping quotes around spaces in daemonExecutable.
			return quotedExe + " antigravity-hook " + endpointURL
		}
		// cmd /c strips the leading and trailing quotes when quoted text contains
		// special characters (&<>()@^|), so wrap the whole command in outer quotes.
		return `"` + quotedExe + " antigravity-hook " + quoteAntigravityHookArgForOS(goos, endpointURL) + `"`
	}
	return quoteAntigravityHookArgForOS(goos, daemonExecutable) + " antigravity-hook " + quoteAntigravityHookArgForOS(goos, endpointURL)
}

func quoteAntigravityHookArgForOS(goos, value string) string {
	if goos == "windows" {
		return `"` + strings.ReplaceAll(value, `"`, `\"`) + `"`
	}
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// AntigravityRunHook is the `antigravity-hook` subcommand invoked by `agy`: it
// forwards hook stdin to endpointURL and writes the JSON response to stdout,
// denies every tool call when invoked with `--deny-tools`, or allows only the
// structured-output `finish` tool while denying all others when invoked with
// `--deny-tools-allow-finish`. Any PreToolUse failure fails closed with
// `{"decision":"deny",...}\n`; file changes require a successful path check;
// non-tool lifecycle hooks (PreInvocation, Stop) fall back to `{}\n` with exit
// status 0 so turns are not wedged.
func AntigravityRunHook(stdin io.Reader, stdout io.Writer, endpointURL string, environment map[string]string) int {
	if endpointURL == antigravityHookDenyToolsArg {
		_, _ = io.Copy(io.Discard, io.LimitReader(stdin, maxAntigravityHookBytes))
		_, _ = io.WriteString(stdout, `{"decision":"deny","reason":"Tools are disabled for this model invocation. Do not call any tools; reply directly with your final answer."}`+"\n")
		return 0
	}
	// Preserve --deny-tools-allow-finish for in-place binary upgrade
	// compatibility with hooks.json files written by an older Daemon.
	if endpointURL == antigravityHookDenyToolsAllowFinishArg {
		input, readErr := io.ReadAll(io.LimitReader(stdin, maxAntigravityHookBytes+1))
		if readErr == nil && len(input) <= maxAntigravityHookBytes {
			var req AntigravityHookRequest
			if json.Unmarshal(input, &req) == nil && req.ToolCall != nil && strings.EqualFold(strings.TrimSpace(req.ToolCall.Name), "finish") {
				_, _ = io.WriteString(stdout, `{"decision":"allow"}`+"\n")
				return 0
			}
		}
		_, _ = io.WriteString(stdout, `{"decision":"deny","reason":"Tools are disabled for this model invocation."}`+"\n")
		return 0
	}
	var query url.Values
	if parsed, err := url.Parse(endpointURL); err == nil {
		query = parsed.Query()
	}
	matcher := query.Get("tool")
	preTool := matcher != "" || query.Get("event") == "PreToolUse"
	limit := maxAntigravityHookBytes
	if preTool {
		// The provider sends the entire file on stdin. Bound local decoding
		// like an ACP frame, independently of the loopback metadata limit.
		limit = frameLimit
	}
	input, readErr := io.ReadAll(io.LimitReader(stdin, int64(limit)+1))
	if preTool && (readErr != nil || len(input) > limit) {
		if slices.Contains(antigravityFileTools, matcher) {
			denyUnverifiedWrite(stdout)
		} else {
			writeAntigravityHookFallback(stdout, AntigravityHookRequest{HookEventName: "PreToolUse"}, "PreToolUse hook input unreadable or exceeds size limit")
		}
		return 0
	}
	var hook AntigravityHookRequest
	if preTool {
		readErr = json.Unmarshal(input, &hook)
		if hook.HookEventName == "" {
			hook.HookEventName = "PreToolUse"
		}
		if hook.invalidFileHook(matcher, readErr) {
			denyUnverifiedWrite(stdout)
			return 0
		}
		if readErr == nil && hook.fileChange() {
			paths := make(map[string]any)
			for _, key := range antigravityPathKeys {
				if value, ok := hook.ToolCall.Args[key]; ok {
					paths[key] = value
				}
			}
			hook.ToolCall.Args = paths
			input, readErr = json.Marshal(hook)
		}
	} else if readErr == nil && len(input) <= maxAntigravityHookBytes {
		_ = json.Unmarshal(input, &hook)
		if hook.HookEventName == "PreToolUse" {
			preTool = true
		}
	}
	fallback := func(reason string) int {
		if preTool && hook.HookEventName == "" {
			hook.HookEventName = "PreToolUse"
		}
		writeAntigravityHookFallback(stdout, hook, reason)
		return 0
	}
	if readErr != nil || len(input) > maxAntigravityHookBytes {
		return fallback("PreToolUse hook input unreadable or exceeds size limit")
	}
	if !strings.HasPrefix(endpointURL, "http://127.0.0.1:") {
		return fallback("PreToolUse hook endpoint must be loopback")
	}
	timeout := antigravityHookClientTimeout
	if timeout <= 0 {
		timeout = AntigravityHookTimeout - 2*time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(input))
	if err != nil {
		return fallback("PreToolUse hook request construction failed")
	}
	req.Header.Set("Content-Type", "application/json")
	if processID := localworkspace.EnvLookup(environment, antigravityHookProcessEnv); processID != "" && hook.fileChange() {
		req.Header.Set(hookProcessHeader, processID)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fallback("PreToolUse hook endpoint unreachable or timed out")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAntigravityHookBytes))
	if err != nil || resp.StatusCode != http.StatusOK || !json.Valid(bytes.TrimSpace(body)) {
		return fallback("PreToolUse hook endpoint returned non-OK or invalid JSON")
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return fallback("PreToolUse hook endpoint returned empty response")
	}
	if preTool {
		var parsed AntigravityHookResponse
		if json.Unmarshal(trimmed, &parsed) != nil || (parsed.Decision != "allow" && parsed.Decision != "deny") {
			return fallback("PreToolUse hook response lacked an explicit allow/deny decision")
		}
	}
	_, _ = stdout.Write(append(trimmed, '\n'))
	return 0
}
