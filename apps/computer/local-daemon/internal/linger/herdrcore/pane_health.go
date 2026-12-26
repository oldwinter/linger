package herdrcore

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// FeatureHerdrCorePaneHealthV1 is advertised in GET .../herdr-core/status
// features[] when dual-channel pane health evaluation is active.
const FeatureHerdrCorePaneHealthV1 = "herdr_core_pane_health_v1"

// PaneHealth kind values matching contracts/openapi/components/herdr-core.yaml.
const (
	PaneHealthOK           = "ok"
	PaneHealthDisconnected = "disconnected"
	PaneHealthUsageLimit   = "usage_limit"
)

// PaneHealth window_kind values matching contracts/openapi/components/herdr-core.yaml.
const (
	PaneHealthWindowSession = "session"
	PaneHealthWindow5H      = "5h"
	PaneHealthWindowDaily   = "daily"
	PaneHealthWindowWeekly  = "weekly"
	PaneHealthWindowMonthly = "monthly"
)

const (
	paneHealthTranscriptTailBytes  = 64 << 10 // Channel A: bounded 64 KiB tail.
	paneHealthScreenInterval       = 4 * time.Second
	paneHealthDefaultMaxCache      = 512
	paneHealthScreenReadLines      = 60
	paneHealthDefaultScreenIdleTTL = 2 * time.Minute
	paneHealthDefaultEntryIdleTTL  = 10 * time.Minute
)

// PaneHealth summarizes the dual-channel health evaluation for one terminal.
type PaneHealth struct {
	Kind       string `json:"kind"`
	ResetAt    string `json:"reset_at,omitempty"`
	WindowKind string `json:"window_kind,omitempty"`
	ResumeCmd  string `json:"resume_cmd,omitempty"`
	Message    string `json:"message,omitempty"`
}

// PaneHealthEvaluation pairs the derived health record with whether a stale
// OSC 7501 blocked status was cleared by dual-channel bare-shell verification
// and the fresh screen text observed for this terminal revision (if any).
type PaneHealthEvaluation struct {
	Health          PaneHealth
	ClearedBlocked  bool
	FreshScreenText string
}

// PaneScreenReader reads bounded screen text for Channel B without forking any
// subprocess.
type PaneScreenReader func(ctx context.Context, address string, lines uint) (string, error)

// PaneHealthEvaluator performs dual-channel health checks:
//   - Channel A: bounded 64 KiB read of a locally resolvable agent transcript tail (no lsof/ps/pgrep fork).
//   - Channel B: 4s rate-limited screen text inspection using herdr-core's read path.
//
// Cache entries are keyed by terminal address and validated against the full
// terminal revision (created_ms, turn, status_ms, status.state, foreground),
// pruned only by authoritative full live sets or explicit per-terminal removal,
// and bounded by single-entry LRU eviction (never cliff-cleared).
type PaneHealthEvaluator struct {
	mu             sync.Mutex
	now            func() time.Time
	homeDir        string
	screenInterval time.Duration
	maxCache       int
	cache          map[string]*paneHealthCacheEntry
}

type paneHealthRevision struct {
	createdMS   uint64
	turn        uint64
	statusMS    uint64
	statusState string
	fgPID       int32
	fgName      string
}

type paneHealthCacheEntry struct {
	revision        paneHealthRevision
	lastScreenCheck time.Time
	lastAccess      time.Time
	screenText      string
	hasScreen       bool
	health          PaneHealth
	clearedBlocked  bool
	hasEval         bool
}

func terminalRevision(term Terminal) paneHealthRevision {
	var statusMS uint64
	if term.StatusMS != nil {
		statusMS = *term.StatusMS
	}
	var statusState string
	if term.Status != nil {
		statusState = term.Status.State
	}
	var fgPID int32
	var fgName string
	if term.Foreground != nil {
		fgPID = term.Foreground.PID
		fgName = strings.TrimSpace(term.Foreground.Name)
	}
	return paneHealthRevision{
		createdMS:   term.CreatedMS,
		turn:        term.Turn,
		statusMS:    statusMS,
		statusState: statusState,
		fgPID:       fgPID,
		fgName:      fgName,
	}
}

// PaneHealthOptions configures PaneHealthEvaluator dependencies and limits.
type PaneHealthOptions struct {
	Now            func() time.Time
	HomeDir        string
	ScreenInterval time.Duration
	MaxCache       int
}

// NewPaneHealthEvaluator constructs a PaneHealthEvaluator with safe defaults.
func NewPaneHealthEvaluator(opts PaneHealthOptions) *PaneHealthEvaluator {
	clock := opts.Now
	if clock == nil {
		clock = time.Now
	}
	home := opts.HomeDir
	if home == "" {
		if resolved, err := os.UserHomeDir(); err == nil {
			home = resolved
		}
	}
	interval := opts.ScreenInterval
	if interval <= 0 {
		interval = paneHealthScreenInterval
	}
	maxCache := opts.MaxCache
	if maxCache <= 0 {
		maxCache = paneHealthDefaultMaxCache
	}
	return &PaneHealthEvaluator{
		now:            clock,
		homeDir:        home,
		screenInterval: interval,
		maxCache:       maxCache,
		cache:          make(map[string]*paneHealthCacheEntry),
	}
}

// Prune removes cached entries for terminals that are no longer in the
// authoritative unfiltered live set (including an empty live set).
func (e *PaneHealthEvaluator) Prune(liveAddresses map[string]struct{}) {
	if e == nil {
		return
	}
	e.mu.Lock()
	for addr := range e.cache {
		if _, alive := liveAddresses[addr]; !alive {
			delete(e.cache, addr)
		}
	}
	e.mu.Unlock()
}

// Remove evicts a single terminal's cached health state when it finishes or is
// removed.
func (e *PaneHealthEvaluator) Remove(address string) {
	if e == nil || address == "" {
		return
	}
	e.mu.Lock()
	delete(e.cache, address)
	e.mu.Unlock()
}

// CacheLen returns the current number of cached terminal entries.
func (e *PaneHealthEvaluator) CacheLen() int {
	if e == nil {
		return 0
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.cache)
}

// SweepIdle releases retained terminal screenText for entries idle for at least
// maxIdle (defaulting to 2 minutes) while preserving the lightweight computed
// PaneHealth summary, and removes completely orphaned entries idle for at least
// max(5*maxIdle, 10 minutes).
func (e *PaneHealthEvaluator) SweepIdle(maxIdle time.Duration) (screenCleared int, entriesRemoved int) {
	if e == nil {
		return 0, 0
	}
	if maxIdle <= 0 {
		maxIdle = paneHealthDefaultScreenIdleTTL
	}
	orphanTTL := max(5*maxIdle, paneHealthDefaultEntryIdleTTL)
	now := e.now()

	e.mu.Lock()
	defer e.mu.Unlock()
	for addr, entry := range e.cache {
		if entry == nil {
			delete(e.cache, addr)
			entriesRemoved++
			continue
		}
		idle := now.Sub(entry.lastAccess)
		if idle >= orphanTTL {
			delete(e.cache, addr)
			entriesRemoved++
			continue
		}
		if idle >= maxIdle && (entry.screenText != "" || entry.hasScreen) {
			entry.screenText = ""
			entry.hasScreen = false
			screenCleared++
		}
	}
	return screenCleared, entriesRemoved
}

// ApplyCached applies an already-evaluated cached health result (including any
// stale blocked clearing) to term when the cached revision matches exactly.
// It performs zero I/O and is safe on hot status-counting paths.
func (e *PaneHealthEvaluator) ApplyCached(term Terminal) Terminal {
	if e == nil || term.State != TerminalStateLive {
		return term
	}
	rev := terminalRevision(term)
	e.mu.Lock()
	entry := e.cache[term.Address]
	var eval PaneHealthEvaluation
	matched := false
	if entry != nil && entry.hasEval && entry.revision == rev {
		entry.lastAccess = e.now()
		eval = PaneHealthEvaluation{
			Health:         entry.health,
			ClearedBlocked: entry.clearedBlocked,
		}
		matched = true
	}
	e.mu.Unlock()
	if !matched {
		return term
	}
	if eval.ClearedBlocked && term.Status != nil && term.Status.State == StatusBlocked {
		cleared := *term.Status
		cleared.State = StatusIdle
		cleared.Kind = nil
		cleared.Msg = ""
		term.Status = &cleared
	}
	health := eval.Health
	term.Health = &health
	return term
}

// Evaluate computes the dual-channel health state for term. It never forks
// subprocesses (no ps/pgrep/lsof), rate-limits screen reads to 4s per unchanged
// terminal revision, and never uses stale cached screen text from an earlier
// turn/status or a failed screen read to clear a live blocked status.
func (e *PaneHealthEvaluator) Evaluate(
	ctx context.Context,
	term Terminal,
	readScreen PaneScreenReader,
) PaneHealthEvaluation {
	if e == nil || term.State != TerminalStateLive {
		return PaneHealthEvaluation{Health: PaneHealth{Kind: PaneHealthOK}}
	}

	agent, sessionID := terminalAgent(term)
	resumeCmd := buildResumeCommand(agent, sessionID)

	// Channel A: bounded 64 KiB transcript tail (pure filesystem, zero subprocess forks).
	var transcriptTail string
	if e.homeDir != "" && !strings.Contains(term.Address, "/") && filepath.IsAbs(term.Cwd) {
		transcriptTail = readBoundedTranscriptTail(e.homeDir, term, agent, sessionID)
	}
	transcriptHealth := classifyHealthText(transcriptTail, resumeCmd)

	// Channel B: revision-aware, 4s rate-limited screen text inspection.
	screenText, freshForRevision := e.readRateLimitedScreen(ctx, term, readScreen)
	screenHealth := classifyHealthText(screenText, resumeCmd)

	// Prefer usage_limit over disconnected over ok; Channel B reflects live
	// screen banners while Channel A captures structured transcript errors.
	health := mergePaneHealth(screenHealth, transcriptHealth)

	// Stale blocked clearing: require a fresh screen read for THIS exact
	// (created_ms, turn, status_ms, status.state, foreground) revision before
	// clearing blocked so a cached prompt from a prior idle shell turn or a
	// failed refresh can never hide a real approval prompt.
	clearedBlocked := false
	if freshForRevision && term.Status != nil && term.Status.State == StatusBlocked {
		if isBareShellConfirm(term, screenText, transcriptTail) {
			clearedBlocked = true
		}
	}

	e.recordEvaluation(term, health, clearedBlocked)

	freshScreen := ""
	if freshForRevision {
		freshScreen = screenText
	}
	return PaneHealthEvaluation{
		Health:          health,
		ClearedBlocked:  clearedBlocked,
		FreshScreenText: freshScreen,
	}
}

func (e *PaneHealthEvaluator) recordEvaluation(term Terminal, health PaneHealth, clearedBlocked bool) {
	rev := terminalRevision(term)
	now := e.now()
	e.mu.Lock()
	defer e.mu.Unlock()
	entry, ok := e.cache[term.Address]
	if !ok {
		e.evictOneLRULocked()
		entry = &paneHealthCacheEntry{revision: rev}
		e.cache[term.Address] = entry
	}
	if entry.revision == rev {
		entry.lastAccess = now
		entry.health = health
		entry.clearedBlocked = clearedBlocked
		entry.hasEval = true
	}
}

func (e *PaneHealthEvaluator) readRateLimitedScreen(
	ctx context.Context,
	term Terminal,
	readScreen PaneScreenReader,
) (string, bool) {
	now := e.now()
	rev := terminalRevision(term)

	e.mu.Lock()
	entry := e.cache[term.Address]
	if entry != nil && entry.revision == rev {
		entry.lastAccess = now
		if entry.hasScreen && now.Sub(entry.lastScreenCheck) < e.screenInterval {
			cached := entry.screenText
			e.mu.Unlock()
			return cached, true
		}
	}
	e.mu.Unlock()

	screenText := term.Screen
	fetched := screenText != ""
	if !fetched && readScreen != nil && ctx.Err() == nil {
		readCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		text, err := readScreen(readCtx, term.Address, paneHealthScreenReadLines)
		cancel()
		if err == nil {
			screenText = text
			fetched = true
		}
	}

	e.mu.Lock()
	defer e.mu.Unlock()
	if existing, ok := e.cache[term.Address]; ok {
		sameRev := existing.revision == rev
		existing.lastAccess = now
		if fetched {
			existing.revision = rev
			existing.lastScreenCheck = now
			existing.screenText = screenText
			existing.hasScreen = true
			return screenText, true
		}
		if !sameRev {
			// Revision changed (new turn/status/foreground) and refresh failed:
			// invalidate stale screen text so it can never be reused for the new turn.
			existing.revision = rev
			existing.screenText = ""
			existing.hasScreen = false
			existing.hasEval = false
			existing.clearedBlocked = false
			return "", false
		}
		// Same revision refresh failed after interval elapsed: never mark fresh
		// for blocked clearing and do not fabricate an updated check.
		return "", false
	}

	e.evictOneLRULocked()
	newEntry := &paneHealthCacheEntry{
		revision:   rev,
		lastAccess: now,
	}
	if fetched {
		newEntry.lastScreenCheck = now
		newEntry.screenText = screenText
		newEntry.hasScreen = true
	}
	e.cache[term.Address] = newEntry
	if !fetched {
		return "", false
	}
	return screenText, true
}

// evictOneLRULocked enforces bounded cache capacity by evicting only the single
// least-recently-used entry instead of cliff-clearing the entire map.
func (e *PaneHealthEvaluator) evictOneLRULocked() {
	if len(e.cache) < e.maxCache {
		return
	}
	var oldestKey string
	var oldestTime time.Time
	first := true
	for key, entry := range e.cache {
		if first || entry.lastAccess.Before(oldestTime) {
			oldestKey = key
			oldestTime = entry.lastAccess
			first = false
		}
	}
	if !first {
		delete(e.cache, oldestKey)
	}
}

func readBoundedTranscriptTail(home string, term Terminal, agent, sessionID string) string {
	cwd := term.Cwd
	if term.Foreground != nil && filepath.IsAbs(term.Foreground.Cwd) {
		cwd = term.Foreground.Cwd
	}
	var dir, project, name string
	switch agent {
	case "claude":
		dir = filepath.Join(".claude", "projects")
		project = claudeProjectUnsafe.ReplaceAllString(cwd, "-")
		if sessionID == "" && term.Foreground != nil && term.Foreground.PID > 0 {
			sessionID = claudeSession(home, term.Foreground.PID, cwd)
		}
		if !validSessionID(sessionID) {
			return ""
		}
		name = sessionID + ".jsonl"
	case "pi":
		if !validSessionID(sessionID) {
			return ""
		}
		dir = filepath.Join(".pi", "agent", "sessions")
		project = "--" + strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(strings.TrimLeft(cwd, "/\\")) + "--"
	default:
		// Codex rollout resolution requires inspecting open FDs (lsof on macOS),
		// which is forbidden in the pane_health hot path (zero fork storm).
		return ""
	}
	root := sessionRoot(home, dir)
	if root == nil {
		return ""
	}
	defer root.Close()
	if info, err := root.Lstat(project); err != nil || !info.IsDir() {
		return ""
	}
	if agent == "pi" {
		name = uniqueSessionFile(root, project, "_"+sessionID+".jsonl")
	}
	if name == "" {
		return ""
	}
	f := openSession(root, filepath.Join(project, name))
	if f == nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() == 0 {
		return ""
	}
	size := info.Size()
	start := max(int64(0), size-paneHealthTranscriptTailBytes)
	buf := make([]byte, size-start)
	if _, err := f.ReadAt(buf, start); err != nil {
		return ""
	}
	if start > 0 {
		if _, after, ok := bytes.Cut(buf, []byte{'\n'}); ok {
			buf = after
		}
	}
	return string(buf)
}

func mergePaneHealth(primary, secondary PaneHealth) PaneHealth {
	rank := func(kind string) int {
		switch kind {
		case PaneHealthUsageLimit:
			return 2
		case PaneHealthDisconnected:
			return 1
		default:
			return 0
		}
	}
	if rank(secondary.Kind) > rank(primary.Kind) {
		return secondary
	}
	if rank(primary.Kind) > 0 {
		// Enrich missing metadata from the secondary channel when both agree.
		if primary.Kind == secondary.Kind {
			if primary.ResetAt == "" {
				primary.ResetAt = secondary.ResetAt
			}
			if primary.WindowKind == "" {
				primary.WindowKind = secondary.WindowKind
			}
			if primary.ResumeCmd == "" {
				primary.ResumeCmd = secondary.ResumeCmd
			}
		}
		return primary
	}
	return PaneHealth{Kind: PaneHealthOK}
}

var (
	usageLimitPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(?:usage|rate|quota|session|weekly|daily|monthly|5-?hour|5h)\s+limit\s+(?:reached|exceeded|hit)\b`),
		regexp.MustCompile(`(?i)\byou['’]ve\s+hit\s+your\s+(?:limit|usage\s+limit|5-?hour\s+limit|weekly\s+limit|daily\s+limit)\b`),
		regexp.MustCompile(`(?i)\b(?:rate_limit_error|usage_limit_reached|quota_exceeded)\b`),
		regexp.MustCompile(`(?i)\b(?:hit|reached)\s+(?:your|the)\s+(?:claude|codex|api|plan)\s+(?:usage\s+)?limit\b`),
	}
	disconnectedPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(?:connection\s+lost|disconnected\s+from\s+(?:server|host|session|api)|api\s+connection\s+error|reconnection\s+failed|stream\s+disconnected|websocket\s+(?:closed|disconnected)|remote\s+host\s+closed\s+connection)\b`),
		regexp.MustCompile(`(?i)\b(?:ECONNRESET|EPIPE|ETIMEDOUT|session_disconnected)\b`),
	}
	resetJSONFieldPattern = regexp.MustCompile(`(?i)"(?:resets?_at|resetAt|retry_after)"\s*:\s*"([^"\r\n]{2,64})"`)
	resetPhraseISOPattern = regexp.MustCompile(`(?i)\bresets?\s+(?:at|in|on)\s+(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))`)
	resetTimePattern      = regexp.MustCompile(`(?i)\bresets?\s+(?:at|in|on)\s+([A-Za-z0-9:.,+\-/ ]{2,40})`)
	resumeCmdPattern      = regexp.MustCompile(`(?m)\b((?:claude|codex|pi)\s+(?:--resume|resume|--session)\s+[A-Za-z0-9._:-]+)\b`)
	bareShellPromptRe     = regexp.MustCompile(`^[^\n]{0,120}(?:[$%#❯➜>])\s*$`)
)

func classifyHealthText(raw, defaultResumeCmd string) PaneHealth {
	if strings.TrimSpace(raw) == "" {
		return PaneHealth{Kind: PaneHealthOK}
	}
	cleaned := stripANSI(raw)
	// Evaluate the most recent tail lines so historical output earlier in the
	// buffer does not mask the current state.
	tail := lastNonEmptyLines(cleaned, 30)
	if tail == "" {
		return PaneHealth{Kind: PaneHealthOK}
	}

	resumeCmd := extractResumeCommand(tail, defaultResumeCmd)

	for _, re := range usageLimitPatterns {
		if loc := re.FindStringIndex(tail); loc != nil {
			line := extractLineContaining(tail, loc[0])
			return PaneHealth{
				Kind:       PaneHealthUsageLimit,
				ResetAt:    extractResetAt(tail),
				WindowKind: extractWindowKind(tail),
				ResumeCmd:  resumeCmd,
				Message:    strings.Clone(clip(strings.TrimSpace(RedactSecrets(line)), 500)),
			}
		}
	}

	for _, re := range disconnectedPatterns {
		if loc := re.FindStringIndex(tail); loc != nil {
			line := extractLineContaining(tail, loc[0])
			return PaneHealth{
				Kind:      PaneHealthDisconnected,
				ResumeCmd: resumeCmd,
				Message:   strings.Clone(clip(strings.TrimSpace(RedactSecrets(line)), 500)),
			}
		}
	}

	return PaneHealth{Kind: PaneHealthOK}
}

// extractResetAt extracts ONLY time values explicitly tied to reset semantics
// (structured reset_at/resets_at/retry_after fields or "resets at/in/on ..."
// phrases) so outer JSONL log timestamps are never mistaken for quota resets.
func extractResetAt(text string) string {
	if match := resetJSONFieldPattern.FindStringSubmatch(text); len(match) >= 2 {
		return strings.Clone(strings.TrimSpace(match[1]))
	}
	if match := resetPhraseISOPattern.FindStringSubmatch(text); len(match) >= 2 {
		return strings.Clone(strings.TrimSpace(match[1]))
	}
	if match := resetTimePattern.FindStringSubmatch(text); len(match) >= 2 {
		return strings.Clone(strings.TrimRight(strings.TrimSpace(match[1]), ".)];,"))
	}
	return ""
}

func extractWindowKind(text string) string {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "5-hour") || strings.Contains(lower, "5 hour") || strings.Contains(lower, "5h"):
		return PaneHealthWindow5H
	case strings.Contains(lower, "weekly") || strings.Contains(lower, "week"):
		return PaneHealthWindowWeekly
	case strings.Contains(lower, "monthly") || strings.Contains(lower, "month"):
		return PaneHealthWindowMonthly
	case strings.Contains(lower, "daily") || strings.Contains(lower, "24h") || strings.Contains(lower, "today"):
		return PaneHealthWindowDaily
	case strings.Contains(lower, "session"):
		return PaneHealthWindowSession
	default:
		return ""
	}
}

func extractResumeCommand(text, fallback string) string {
	if match := resumeCmdPattern.FindStringSubmatch(text); len(match) >= 2 {
		return strings.Clone(strings.TrimSpace(match[1]))
	}
	return strings.Clone(fallback)
}

func buildResumeCommand(agent, sessionID string) string {
	if !validSessionID(sessionID) {
		return ""
	}
	switch agent {
	case "claude":
		return fmt.Sprintf("claude --resume %s", sessionID)
	case "pi":
		return fmt.Sprintf("pi --session %s", sessionID)
	case "codex":
		return fmt.Sprintf("codex resume %s", sessionID)
	default:
		return ""
	}
}

var knownInteractiveShells = map[string]bool{
	"sh": true, "bash": true, "zsh": true, "fish": true,
	"dash": true, "ksh": true, "tcsh": true, "csh": true,
	"nu": true, "nushell": true, "pwsh": true, "powershell": true,
}

func isBareShellConfirm(term Terminal, screenText, transcriptTail string) bool {
	if term.Foreground == nil {
		return false
	}
	fgName := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(term.Foreground.Name)), ".exe"))
	if !knownInteractiveShells[fgName] {
		return false
	}
	if strings.TrimSpace(screenText) == "" {
		return false
	}
	cleaned := stripANSI(screenText)
	lines := nonEmptyLines(cleaned)
	if len(lines) == 0 {
		return false
	}
	lastLine := strings.TrimRight(lines[len(lines)-1], " \t\r")
	if !bareShellPromptRe.MatchString(lastLine) {
		return false
	}
	// Check the trailing window for active interactive agent permission/question prompts.
	recent := lastNonEmptyLines(cleaned, 6)
	lowerRecent := strings.ToLower(recent)
	if strings.Contains(lowerRecent, "allow once") ||
		strings.Contains(lowerRecent, "do you want to proceed") ||
		strings.Contains(lowerRecent, "esc to cancel") ||
		strings.Contains(lowerRecent, "enter to confirm") {
		return false
	}
	// Channel A guard: if transcript tail explicitly ends on an unresolved
	// approval/permission request, keep blocked until confirmed clear.
	if transcriptTail != "" {
		tailLines := strings.ToLower(lastNonEmptyLines(transcriptTail, 4))
		if strings.Contains(tailLines, `"approval_requested"`) || strings.Contains(tailLines, `"permission_required"`) {
			return false
		}
	}
	return true
}

func nonEmptyLines(text string) []string {
	var out []string
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) != "" {
			out = append(out, line)
		}
	}
	return out
}

func lastNonEmptyLines(text string, maxLines int) string {
	lines := nonEmptyLines(text)
	if len(lines) == 0 {
		return ""
	}
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n")
}

func extractLineContaining(text string, offset int) string {
	if offset < 0 || offset >= len(text) {
		return ""
	}
	start := strings.LastIndexByte(text[:offset], '\n') + 1
	end := strings.IndexByte(text[offset:], '\n')
	if end < 0 {
		end = len(text)
	} else {
		end += offset
	}
	return strings.Clone(text[start:end])
}
