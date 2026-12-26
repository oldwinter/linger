package transcript

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxArgvProbeTokens = 6
	maxClaimsEntries   = 512
)

var (
	claudeProjectUnsafeRe = regexp.MustCompile(`[^a-zA-Z0-9]`)
	safeSessionIDRe       = regexp.MustCompile(`^[A-Za-z0-9._-]{4,128}$`)
	nodeModulesPkgRe      = regexp.MustCompile(`node_modules/(?:(@[^/]+/[^/]+)|([^/]+))`)
)

// SessionRef describes a discovered transcript source for one terminal.
type SessionRef struct {
	Agent          string
	SessionID      string
	RootDir        string
	RelPath        string
	FullPath       string
	AuxFullPath    string // e.g., agy transcript_full.jsonl
	SQLiteMetaPath string // e.g., agy SQLite/Protobuf state DB
	IsSQLite       bool
	Remote         bool
	Machine        string
}

// LaunchRegistry remembers launched session metadata (essential for pi, which
// rewrites process.title and hides --session-id from OS process tables).
type LaunchRegistry struct {
	mu         sync.Mutex
	maxEntries int
	byAddress  map[string]LaunchMetadata
}

// NewLaunchRegistry constructs a bounded LaunchRegistry (no cliff-clearing).
func NewLaunchRegistry(maxEntries int) *LaunchRegistry {
	if maxEntries <= 0 {
		maxEntries = maxClaimsEntries
	}
	return &LaunchRegistry{
		maxEntries: maxEntries,
		byAddress:  make(map[string]LaunchMetadata),
	}
}

// Record stores launch-time metadata for a terminal address.
func (r *LaunchRegistry) Record(meta LaunchMetadata) {
	if r == nil || strings.TrimSpace(meta.Address) == "" {
		return
	}
	if meta.RecordedAt.IsZero() {
		meta.RecordedAt = time.Now()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists := r.byAddress[meta.Address]; !exists && len(r.byAddress) >= r.maxEntries {
		var oldestKey string
		var oldestTime time.Time
		first := true
		for k, v := range r.byAddress {
			if first || v.RecordedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.RecordedAt
				first = false
			}
		}
		if !first {
			delete(r.byAddress, oldestKey)
		}
	}
	r.byAddress[meta.Address] = meta
}

// Lookup returns recorded launch metadata matching address (and createdMS if non-zero).
func (r *LaunchRegistry) Lookup(address string, createdMS uint64) (LaunchMetadata, bool) {
	if r == nil || address == "" {
		return LaunchMetadata{}, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	meta, ok := r.byAddress[address]
	if !ok {
		return LaunchMetadata{}, false
	}
	if createdMS > 0 && meta.CreatedMS > 0 && meta.CreatedMS != createdMS {
		return LaunchMetadata{}, false
	}
	return meta, true
}

// Prune removes entries whose addresses are no longer live.
func (r *LaunchRegistry) Prune(liveAddresses map[string]struct{}) {
	if r == nil {
		return
	}
	r.mu.Lock()
	for addr := range r.byAddress {
		if _, alive := liveAddresses[addr]; !alive {
			delete(r.byAddress, addr)
		}
	}
	r.mu.Unlock()
}

// ClaimRegistry disambiguates multiple concurrent agent instances running in
// the same working directory by binding each terminal identity to one file.
type ClaimRegistry struct {
	mu           sync.Mutex
	maxEntries   int
	pathByTerm   map[string]claimEntry
	termByPath   map[string]string
	lastAccessed map[string]time.Time
}

type claimEntry struct {
	path      string
	createdMS uint64
}

// NewClaimRegistry creates a bounded multi-instance file claim registry.
func NewClaimRegistry(maxEntries int) *ClaimRegistry {
	if maxEntries <= 0 {
		maxEntries = maxClaimsEntries
	}
	return &ClaimRegistry{
		maxEntries:   maxEntries,
		pathByTerm:   make(map[string]claimEntry),
		termByPath:   make(map[string]string),
		lastAccessed: make(map[string]time.Time),
	}
}

// Bind associates terminal address with filePath, returning false if another
// live terminal already owns filePath.
func (c *ClaimRegistry) Bind(address string, createdMS uint64, filePath string) bool {
	if c == nil || address == "" || filePath == "" {
		return true
	}
	clean := filepath.Clean(filePath)
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	if owner, taken := c.termByPath[clean]; taken && owner != address {
		return false
	}
	if prev, ok := c.pathByTerm[address]; ok && prev.path != clean {
		if c.termByPath[prev.path] == address {
			delete(c.termByPath, prev.path)
		}
	}
	if _, exists := c.pathByTerm[address]; !exists && len(c.pathByTerm) >= c.maxEntries {
		c.evictOneLRULocked()
	}
	c.pathByTerm[address] = claimEntry{path: clean, createdMS: createdMS}
	c.termByPath[clean] = address
	c.lastAccessed[address] = now
	return true
}

// BoundPath returns the currently bound path for address/createdMS if any.
func (c *ClaimRegistry) BoundPath(address string, createdMS uint64) (string, bool) {
	if c == nil || address == "" {
		return "", false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.pathByTerm[address]
	if !ok {
		return "", false
	}
	if createdMS > 0 && entry.createdMS > 0 && entry.createdMS != createdMS {
		return "", false
	}
	c.lastAccessed[address] = time.Now()
	return entry.path, true
}

// IsClaimedByOther reports whether filePath is bound to a different terminal.
func (c *ClaimRegistry) IsClaimedByOther(address, filePath string) bool {
	if c == nil || filePath == "" {
		return false
	}
	clean := filepath.Clean(filePath)
	c.mu.Lock()
	defer c.mu.Unlock()
	owner, taken := c.termByPath[clean]
	return taken && owner != address
}

// Prune removes claims for terminals no longer in liveAddresses.
func (c *ClaimRegistry) Prune(liveAddresses map[string]struct{}) {
	if c == nil {
		return
	}
	c.mu.Lock()
	for addr, entry := range c.pathByTerm {
		if _, alive := liveAddresses[addr]; !alive {
			delete(c.pathByTerm, addr)
			delete(c.lastAccessed, addr)
			if c.termByPath[entry.path] == addr {
				delete(c.termByPath, entry.path)
			}
		}
	}
	c.mu.Unlock()
}

// LivePaths returns a snapshot of all currently claimed transcript file paths.
func (c *ClaimRegistry) LivePaths() []string {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]string, 0, len(c.pathByTerm))
	for _, entry := range c.pathByTerm {
		if entry.path != "" {
			out = append(out, filepath.Clean(entry.path))
		}
	}
	return out
}

func (c *ClaimRegistry) evictOneLRULocked() {
	var oldestKey string
	var oldestTime time.Time
	first := true
	for addr, ts := range c.lastAccessed {
		if first || ts.Before(oldestTime) {
			oldestKey = addr
			oldestTime = ts
			first = false
		}
	}
	if !first {
		if entry, ok := c.pathByTerm[oldestKey]; ok {
			if c.termByPath[entry.path] == oldestKey {
				delete(c.termByPath, entry.path)
			}
		}
		delete(c.pathByTerm, oldestKey)
		delete(c.lastAccessed, oldestKey)
	}
}

// DetectAgent identifies one of the 7 supported coding-assistant engines and
// any explicit session ID by inspecting status app, launch metadata, foreground
// process, and up to 6 argv tokens penetrating wrappers (npx, bunx, pnpm, yarn,
// node, bun, env, sh -c) and node_modules/<scope>/<pkg> paths (Invariant I7).
func DetectAgent(term TerminalContext, launches *LaunchRegistry) (agent string, sessionID string) {
	if meta, ok := launches.Lookup(term.Address, term.CreatedMS); ok {
		if normalized := normalizeAgentName(meta.Agent); normalized != "" {
			agent = normalized
		}
		if validLooseSessionID(meta.SessionID) {
			sessionID = meta.SessionID
		}
	}

	if app := normalizeAgentName(term.StatusApp); app != "" {
		agent = app
	}

	// Scan foreground argv first (most current), then launch argv (only when
	// the foreground process is not an unrelated program replacing the launch).
	fgTokens := unwrapCommandTokens(term.ForegroundArg)
	launchTokens := unwrapCommandTokens(term.Argv)

	fgReplaced := false
	if fgAgent := detectAgentFromTokens(fgTokens); fgAgent != "" {
		agent = fgAgent
	} else if fgCmdAgent := normalizeAgentName(term.ForegroundCmd); fgCmdAgent != "" {
		agent = fgCmdAgent
	} else if term.ForegroundCmd != "" {
		fgBase := strings.ToLower(strings.TrimSuffix(filepath.Base(term.ForegroundCmd), ".exe"))
		differentPID := term.PID > 0 && term.ForegroundPID > 0 && uint32(term.ForegroundPID) != term.PID
		isRuntimeHost := fgBase == "node" || fgBase == "bun" || fgBase == "deno" || fgBase == "python" || fgBase == "python3"
		if (differentPID || isShellExecutable(fgBase)) && !isRuntimeHost && normalizeAgentName(term.StatusApp) == "" {
			fgReplaced = true
			agent = ""
			sessionID = ""
		}
	}
	if !fgReplaced && agent == "" {
		if launchAgent := detectAgentFromTokens(launchTokens); launchAgent != "" {
			agent = launchAgent
		}
	}

	// Extract session ID flags from foreground argv, then launch argv, then labels.
	if sessionID == "" {
		sessionID = extractSessionIDFromArgv(agent, fgTokens)
	}
	if sessionID == "" {
		sessionID = extractSessionIDFromArgv(agent, launchTokens)
	}
	if sessionID == "" && term.Labels != nil {
		for _, key := range []string{"herdr.session_id", "linger.session_id", "session_id"} {
			if candidate := strings.TrimSpace(term.Labels[key]); validLooseSessionID(candidate) {
				sessionID = candidate
				break
			}
		}
	}

	return agent, sessionID
}

// unwrapCommandTokens flattens shell launchers (sh -c "...") into tokens.
func unwrapCommandTokens(argv []string) []string {
	if len(argv) == 0 {
		return nil
	}
	if len(argv) >= 3 && isShellExecutable(argv[0]) && (argv[1] == "-c" || argv[1] == "-lc") {
		return strings.Fields(argv[2])
	}
	return argv
}

func isShellExecutable(arg0 string) bool {
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(arg0), ".exe"))
	switch base {
	case "sh", "bash", "zsh", "fish", "dash", "ksh", "pwsh", "powershell", "cmd":
		return true
	default:
		return false
	}
}

// detectAgentFromTokens scans up to maxArgvProbeTokens (6) non-flag tokens
// penetrating npx/bunx/pnpm/yarn/node/bun/env wrappers and node_modules paths.
func detectAgentFromTokens(argv []string) string {
	scanned := 0
	for i := 0; i < len(argv) && scanned < maxArgvProbeTokens; i++ {
		tok := strings.TrimSpace(argv[i])
		if tok == "" {
			continue
		}
		if strings.HasPrefix(tok, "-") {
			// Skip wrapper flags like `npx -y`, `pnpm dlx`, `env -i`, `node --no-warnings`.
			if tok == "-p" || tok == "--package" || tok == "-C" || tok == "--dir" {
				i++
			}
			continue
		}
		// Skip env assignments like `FOO=bar`.
		if strings.Contains(tok, "=") && !strings.HasPrefix(tok, "/") && !strings.HasPrefix(tok, ".") {
			continue
		}
		scanned++

		if agent := matchTokenToAgent(tok); agent != "" {
			return agent
		}
		base := strings.ToLower(strings.TrimSuffix(filepath.Base(tok), ".exe"))
		switch base {
		case "env", "npx", "bunx", "pnpm", "pnpx", "yarn", "npm", "dlx", "exec", "run",
			"node", "bun", "deno", "tsx", "ts-node", "uvx", "python", "python3":
			continue
		}
	}
	return ""
}

func matchTokenToAgent(tok string) string {
	slash := filepath.ToSlash(tok)
	// Match node_modules/<scope>/<pkg> or node_modules/<pkg> paths (Invariant I7).
	if m := nodeModulesPkgRe.FindStringSubmatch(slash); len(m) >= 3 {
		pkg := m[1]
		if pkg == "" {
			pkg = m[2]
		}
		if agent := normalizeAgentName(pkg); agent != "" {
			return agent
		}
	}
	// Strip npm version specifiers like `@mariozechner/pi-coding-agent@0.5.0`.
	cleaned := tok
	if strings.HasPrefix(cleaned, "@") {
		if idx := strings.LastIndex(cleaned, "@"); idx > 0 {
			cleaned = cleaned[:idx]
		}
	} else if idx := strings.Index(cleaned, "@"); idx > 0 {
		cleaned = cleaned[:idx]
	}
	if agent := normalizeAgentName(cleaned); agent != "" {
		return agent
	}
	base := strings.TrimSuffix(filepath.Base(cleaned), ".exe")
	return normalizeAgentName(base)
}

func normalizeAgentName(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	lower = strings.TrimSuffix(lower, ".exe")
	lower = strings.TrimSuffix(lower, ".js")
	lower = strings.TrimSuffix(lower, ".mjs")
	lower = strings.TrimSuffix(lower, ".cjs")
	switch lower {
	case "claude", "claude-code", "claude code", "@anthropic-ai/claude-code":
		return AgentClaude
	case "codex", "codex-cli", "@openai/codex":
		return AgentCodex
	case "pi", "pi-coding-agent", "@mariozechner/pi-coding-agent":
		return AgentPi
	case "omp", "oh-my-pi", "@oh-my-pi/omp", "@oh-my-pi/pi-coding-agent":
		return AgentOMP
	case "agy", "antigravity", "antigravity-cli", "google-antigravity":
		return AgentAgy
	case "opencode", "open-code", "opencode-ai":
		return AgentOpenCode
	case "grok", "grok-cli", "grok-code", "@xai/grok-cli":
		return AgentGrok
	}
	if strings.Contains(lower, "claude-code") {
		return AgentClaude
	}
	if strings.Contains(lower, "pi-coding-agent") {
		if strings.Contains(lower, "oh-my-pi") {
			return AgentOMP
		}
		return AgentPi
	}
	if strings.Contains(lower, "antigravity") {
		return AgentAgy
	}
	return ""
}

func extractSessionIDFromArgv(agent string, argv []string) string {
	for i := 0; i < len(argv); i++ {
		arg := argv[i]
		for _, prefix := range []string{"--session-id=", "--resume=", "--session=", "--conversation-id="} {
			if val, ok := strings.CutPrefix(arg, prefix); ok && validLooseSessionID(val) {
				return val
			}
		}
		if i+1 >= len(argv) {
			continue
		}
		next := argv[i+1]
		switch arg {
		case "--session-id", "--conversation-id":
			if validLooseSessionID(next) {
				return next
			}
		case "--resume", "resume":
			if (agent == AgentClaude || agent == AgentCodex || agent == AgentAgy || agent == "") && validLooseSessionID(next) {
				return next
			}
		case "--session", "-s":
			if (agent == AgentPi || agent == AgentOMP || agent == AgentOpenCode || agent == AgentGrok) && validLooseSessionID(next) {
				return next
			}
		}
	}
	return ""
}

func validLooseSessionID(id string) bool {
	return safeSessionIDRe.MatchString(strings.TrimSpace(id)) &&
		!strings.Contains(id, "..") &&
		!strings.ContainsAny(id, `/\`)
}

// DiscoverSession resolves the concrete local transcript file (or SQLite DB)
// for term across all 7 engines, disambiguating multiple concurrent instances
// running in the same CWD via open FDs, PID metadata, timestamps, and claims.
func (e *Engine) DiscoverSession(ctx context.Context, term TerminalContext) (*SessionRef, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if strings.Contains(term.Address, "/") {
		return e.discoverRemoteSession(ctx, term)
	}
	cwd := term.Cwd
	if filepath.IsAbs(term.ForegroundCwd) {
		cwd = term.ForegroundCwd
	}

	// Enrich argv from zero-fork OS process table when foreground PID is present
	// and herdr-core did not provide full argv.
	if term.ForegroundPID > 0 && len(term.ForegroundArg) == 0 && e.inspectProcess != nil {
		if info, err := e.inspectProcess(ctx, term.ForegroundPID); err == nil && len(info.Argv) > 0 {
			term.ForegroundArg = info.Argv
			if term.ForegroundCmd == "" {
				term.ForegroundCmd = info.Comm
			}
		}
	}

	agent, sessionID := DetectAgent(term, e.launches)
	if agent == "" {
		return nil, nil
	}

	var openPaths []string
	if term.ForegroundPID > 0 && e.openFilePaths != nil {
		if paths, err := e.openFilePaths(ctx, term.ForegroundPID); err == nil {
			openPaths = paths
		}
	}

	switch agent {
	case AgentClaude:
		return e.findClaudeSession(ctx, term, cwd, sessionID, openPaths)
	case AgentCodex:
		return e.findCodexSession(ctx, term, cwd, sessionID, openPaths)
	case AgentPi:
		return e.findPiOrOMPSession(ctx, term, AgentPi, cwd, sessionID, openPaths)
	case AgentOMP:
		return e.findPiOrOMPSession(ctx, term, AgentOMP, cwd, sessionID, openPaths)
	case AgentAgy:
		return e.findAgySession(ctx, term, cwd, sessionID, openPaths), nil
	case AgentOpenCode:
		return e.findOpenCodeSession(ctx, term, cwd, sessionID)
	case AgentGrok:
		return e.findGrokSession(ctx, term, cwd, sessionID, openPaths)
	default:
		return nil, nil
	}
}

func (e *Engine) findClaudeSession(
	ctx context.Context,
	term TerminalContext,
	cwd, sessionID string,
	openPaths []string,
) (*SessionRef, error) {
	projectsRoot := filepath.Join(e.homeDir, ".claude", "projects")
	if sessionID == "" && term.ForegroundPID > 0 {
		sessionID = readClaudePIDSession(e.homeDir, term.ForegroundPID, cwd)
	}
	// Try open FD match first (works even with multiple same-CWD instances).
	if ref := matchOpenPathUnderRoot(AgentClaude, projectsRoot, ".jsonl", openPaths); ref != nil {
		e.claims.Bind(term.Address, term.CreatedMS, ref.FullPath)
		return ref, nil
	}
	if !filepath.IsAbs(cwd) {
		return nil, nil
	}
	projectDir := claudeProjectUnsafeRe.ReplaceAllString(cwd, "-")
	if sessionID != "" {
		rel := filepath.Join(projectDir, sessionID+".jsonl")
		full := filepath.Join(projectsRoot, rel)
		if isRegularUnderRoot(projectsRoot, rel) {
			e.claims.Bind(term.Address, term.CreatedMS, full)
			return &SessionRef{
				Agent:     AgentClaude,
				SessionID: sessionID,
				RootDir:   projectsRoot,
				RelPath:   rel,
				FullPath:  full,
			}, nil
		}
	}
	// Multi-instance same-CWD disambiguation: prefer previously bound file, else
	// pick the unclaimed JSONL closest to terminal CreatedMS / most recent mtime.
	return e.pickDisambiguatedDirFile(ctx, term, AgentClaude, projectsRoot, projectDir, "", ".jsonl"), nil
}

func (e *Engine) findCodexSession(
	ctx context.Context,
	term TerminalContext,
	cwd, sessionID string,
	openPaths []string,
) (*SessionRef, error) {
	sessionsRoot := filepath.Join(e.homeDir, ".codex", "sessions")
	// 1. Zero-fork open FD match (exact per-PID binding for concurrent panes).
	if ref := matchOpenRollout(sessionsRoot, openPaths); ref != nil {
		e.claims.Bind(term.Address, term.CreatedMS, ref.FullPath)
		return ref, nil
	}
	// 2. Previously bound claim for this terminal instance.
	if bound, ok := e.claims.BoundPath(term.Address, term.CreatedMS); ok {
		if rel, err := filepath.Rel(sessionsRoot, bound); err == nil && filepath.IsLocal(rel) && isRegularUnderRoot(sessionsRoot, rel) {
			return &SessionRef{
				Agent:     AgentCodex,
				SessionID: extractCodexSessionID(filepath.Base(bound)),
				RootDir:   sessionsRoot,
				RelPath:   rel,
				FullPath:  bound,
			}, nil
		}
	}
	// 3. Scan ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl using DirCache
	//    (also covers Windows where open-FD probing is unavailable) and
	//    disambiguate by sessionID, CWD header match, CreatedMS, and claims.
	candidates := e.collectCodexRollouts(ctx, sessionsRoot)
	var matched []codexCandidate
	for _, cand := range candidates {
		if sessionID != "" && !strings.Contains(cand.name, sessionID) {
			continue
		}
		if e.claims.IsClaimedByOther(term.Address, cand.fullPath) {
			continue
		}
		if cwd != "" && cand.cwd != "" && filepath.Clean(cand.cwd) != filepath.Clean(cwd) {
			continue
		}
		matched = append(matched, cand)
	}
	if len(matched) == 0 && sessionID == "" {
		// Fall back to Windows/local codex-tui.log session ID hint when present.
		if logSID := readCodexTUILogSessionID(e.homeDir); logSID != "" {
			for _, cand := range candidates {
				if strings.Contains(cand.name, logSID) && !e.claims.IsClaimedByOther(term.Address, cand.fullPath) {
					matched = append(matched, cand)
				}
			}
		}
	}
	if len(matched) == 0 {
		return nil, nil
	}
	best := pickBestByCreatedMS(matched, term.CreatedMS)
	e.claims.Bind(term.Address, term.CreatedMS, best.fullPath)
	return &SessionRef{
		Agent:     AgentCodex,
		SessionID: extractCodexSessionID(best.name),
		RootDir:   sessionsRoot,
		RelPath:   best.relPath,
		FullPath:  best.fullPath,
	}, nil
}

func (e *Engine) findPiOrOMPSession(
	ctx context.Context,
	term TerminalContext,
	agent, cwd, sessionID string,
	openPaths []string,
) (*SessionRef, error) {
	roots := []string{filepath.Join(e.homeDir, ".pi", "agent", "sessions")}
	if agent == AgentOMP {
		roots = []string{
			filepath.Join(e.homeDir, ".omp", "agent", "sessions"),
			filepath.Join(e.homeDir, ".pi", "agent", "sessions"),
		}
	}
	for _, root := range roots {
		if ref := matchOpenPathUnderRoot(agent, root, ".jsonl", openPaths); ref != nil {
			e.claims.Bind(term.Address, term.CreatedMS, ref.FullPath)
			return ref, nil
		}
	}
	if !filepath.IsAbs(cwd) {
		return nil, nil
	}
	projectDir := "--" + strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(strings.TrimLeft(cwd, "/\\")) + "--"
	for _, root := range roots {
		if sessionID != "" {
			if ref := e.pickDisambiguatedDirFile(ctx, term, agent, root, projectDir, "_"+sessionID+".jsonl", ".jsonl"); ref != nil {
				ref.SessionID = sessionID
				return ref, nil
			}
		}
		if ref := e.pickDisambiguatedDirFile(ctx, term, agent, root, projectDir, "", ".jsonl"); ref != nil {
			return ref, nil
		}
	}
	return nil, nil
}

func (e *Engine) findAgySession(
	ctx context.Context,
	term TerminalContext,
	cwd, sessionID string,
	openPaths []string,
) *SessionRef {
	agyHome := e.agyHomeDir
	if agyHome == "" {
		agyHome = filepath.Join(e.homeDir, ".gemini", "antigravity")
	}
	brainRoot := filepath.Join(agyHome, "brain")
	sqliteMeta := findAgySQLiteMetaPath(agyHome)

	// 1. Open FD match.
	if ref := matchOpenPathUnderRoot(AgentAgy, brainRoot, "transcript.jsonl", openPaths); ref != nil {
		ref.SessionID = extractAgyConvID(ref.RelPath)
		ref.AuxFullPath = siblingAgyFullTranscript(brainRoot, ref.RelPath)
		ref.SQLiteMetaPath = sqliteMeta
		e.claims.Bind(term.Address, term.CreatedMS, ref.FullPath)
		return ref
	}
	// 2. Explicit conversation/session ID.
	if sessionID != "" {
		rel := filepath.Join(sessionID, ".system_generated", "logs", "transcript.jsonl")
		if isRegularUnderRoot(brainRoot, rel) {
			full := filepath.Join(brainRoot, rel)
			e.claims.Bind(term.Address, term.CreatedMS, full)
			return &SessionRef{
				Agent:          AgentAgy,
				SessionID:      sessionID,
				RootDir:        brainRoot,
				RelPath:        rel,
				FullPath:       full,
				AuxFullPath:    siblingAgyFullTranscript(brainRoot, rel),
				SQLiteMetaPath: sqliteMeta,
			}
		}
	}
	// 3. Previously bound claim.
	if bound, ok := e.claims.BoundPath(term.Address, term.CreatedMS); ok {
		if rel, err := filepath.Rel(brainRoot, bound); err == nil && filepath.IsLocal(rel) && isRegularUnderRoot(brainRoot, rel) {
			return &SessionRef{
				Agent:          AgentAgy,
				SessionID:      extractAgyConvID(rel),
				RootDir:        brainRoot,
				RelPath:        rel,
				FullPath:       bound,
				AuxFullPath:    siblingAgyFullTranscript(brainRoot, rel),
				SQLiteMetaPath: sqliteMeta,
			}
		}
	}
	// 4. Enumerate brain/<conv-id>/.system_generated/logs/transcript.jsonl using DirCache.
	entries, listErr := e.dirCache.List(ctx, brainRoot)
	if listErr != nil || len(entries) == 0 {
		return nil
	}
	type agyCandidate struct {
		convID   string
		relPath  string
		fullPath string
		modTime  time.Time
		cwdMatch bool
	}
	var cands []agyCandidate
	for _, entry := range entries {
		if !entry.IsDir || !validLooseSessionID(entry.Name) {
			continue
		}
		rel := filepath.Join(entry.Name, ".system_generated", "logs", "transcript.jsonl")
		full := filepath.Join(brainRoot, rel)
		if !isRegularUnderRoot(brainRoot, rel) || e.claims.IsClaimedByOther(term.Address, full) {
			continue
		}
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		cands = append(cands, agyCandidate{
			convID:   entry.Name,
			relPath:  rel,
			fullPath: full,
			modTime:  info.ModTime(),
			cwdMatch: cwd != "" && fileContainsSubstringHead(brainRoot, rel, cwd, 8192),
		})
	}
	if len(cands) == 0 {
		return nil
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].cwdMatch != cands[j].cwdMatch {
			return cands[i].cwdMatch
		}
		return cands[i].modTime.After(cands[j].modTime)
	})
	best := cands[0]
	e.claims.Bind(term.Address, term.CreatedMS, best.fullPath)
	return &SessionRef{
		Agent:          AgentAgy,
		SessionID:      best.convID,
		RootDir:        brainRoot,
		RelPath:        best.relPath,
		FullPath:       best.fullPath,
		AuxFullPath:    siblingAgyFullTranscript(brainRoot, best.relPath),
		SQLiteMetaPath: sqliteMeta,
	}
}

func (e *Engine) findOpenCodeSession(
	_ context.Context,
	term TerminalContext,
	cwd, sessionID string,
) (*SessionRef, error) {
	candidates := []string{
		filepath.Join(e.homeDir, ".local", "share", "opencode", "opencode.db"),
		filepath.Join(e.homeDir, ".opencode", "opencode.db"),
	}
	if cwd != "" && filepath.IsAbs(cwd) {
		candidates = append([]string{filepath.Join(cwd, ".opencode", "opencode.db")}, candidates...)
	}
	for _, dbPath := range candidates {
		rootDir := filepath.Dir(dbPath)
		base := filepath.Base(dbPath)
		if isRegularUnderRoot(rootDir, base) {
			return &SessionRef{
				Agent:     AgentOpenCode,
				SessionID: sessionID,
				RootDir:   rootDir,
				RelPath:   base,
				FullPath:  dbPath,
				IsSQLite:  true,
			}, nil
		}
	}
	_ = term
	return nil, nil
}

func (e *Engine) findGrokSession(
	ctx context.Context,
	term TerminalContext,
	cwd, sessionID string,
	openPaths []string,
) (*SessionRef, error) {
	grokRoot := filepath.Join(e.homeDir, ".grok")
	// 1. Open JSONL FD.
	if ref := matchOpenPathUnderRoot(AgentGrok, grokRoot, ".jsonl", openPaths); ref != nil {
		e.claims.Bind(term.Address, term.CreatedMS, ref.FullPath)
		return ref, nil
	}
	// 2. SQLite database (read-only shadow copy).
	for _, dbName := range []string{"grok.db", "sessions.db", "history.db"} {
		if isRegularUnderRoot(grokRoot, dbName) {
			return &SessionRef{
				Agent:     AgentGrok,
				SessionID: sessionID,
				RootDir:   grokRoot,
				RelPath:   dbName,
				FullPath:  filepath.Join(grokRoot, dbName),
				IsSQLite:  true,
			}, nil
		}
	}
	// 3. JSONL sessions under ~/.grok/sessions/
	sessionsRoot := filepath.Join(grokRoot, "sessions")
	if sessionID != "" {
		rel := sessionID + ".jsonl"
		if isRegularUnderRoot(sessionsRoot, rel) {
			full := filepath.Join(sessionsRoot, rel)
			e.claims.Bind(term.Address, term.CreatedMS, full)
			return &SessionRef{
				Agent:     AgentGrok,
				SessionID: sessionID,
				RootDir:   sessionsRoot,
				RelPath:   rel,
				FullPath:  full,
			}, nil
		}
	}
	_ = cwd
	return e.pickDisambiguatedDirFile(ctx, term, AgentGrok, sessionsRoot, "", "", ".jsonl"), nil
}

func (e *Engine) pickDisambiguatedDirFile(
	ctx context.Context,
	term TerminalContext,
	agent, rootDir, subDir, requiredSuffix, ext string,
) *SessionRef {
	// Keep previously bound file when still present and valid.
	if bound, ok := e.claims.BoundPath(term.Address, term.CreatedMS); ok {
		if rel, err := filepath.Rel(rootDir, bound); err == nil && filepath.IsLocal(rel) && isRegularUnderRoot(rootDir, rel) {
			if requiredSuffix == "" || strings.HasSuffix(filepath.Base(bound), requiredSuffix) {
				return &SessionRef{
					Agent:     agent,
					SessionID: trimSessionIDFromFilename(filepath.Base(bound)),
					RootDir:   rootDir,
					RelPath:   rel,
					FullPath:  bound,
				}
			}
		}
	}

	targetDir := rootDir
	if subDir != "" {
		targetDir = filepath.Join(rootDir, subDir)
	}
	entries, listErr := e.dirCache.List(ctx, targetDir)
	if listErr != nil || len(entries) == 0 {
		return nil
	}
	type candidate struct {
		name     string
		relPath  string
		fullPath string
		modTime  time.Time
	}
	var cands []candidate
	for _, entry := range entries {
		if !entry.IsReg || entry.IsLink {
			continue
		}
		if ext != "" && !strings.HasSuffix(entry.Name, ext) {
			continue
		}
		if requiredSuffix != "" && !strings.HasSuffix(entry.Name, requiredSuffix) {
			continue
		}
		rel := entry.Name
		if subDir != "" {
			rel = filepath.Join(subDir, entry.Name)
		}
		full := filepath.Join(rootDir, rel)
		if e.claims.IsClaimedByOther(term.Address, full) {
			continue
		}
		cands = append(cands, candidate{
			name:     entry.Name,
			relPath:  rel,
			fullPath: full,
			modTime:  entry.ModTime,
		})
	}
	if len(cands) == 0 {
		return nil
	}
	// Prefer files modified at or after terminal creation, closest in time, else newest.
	sort.Slice(cands, func(i, j int) bool {
		if term.CreatedMS > 0 {
			created := time.UnixMilli(int64(term.CreatedMS))
			iAfter := !cands[i].modTime.Before(created.Add(-5 * time.Second))
			jAfter := !cands[j].modTime.Before(created.Add(-5 * time.Second))
			if iAfter != jAfter {
				return iAfter
			}
		}
		return cands[i].modTime.After(cands[j].modTime)
	})
	best := cands[0]
	e.claims.Bind(term.Address, term.CreatedMS, best.fullPath)
	return &SessionRef{
		Agent:     agent,
		SessionID: trimSessionIDFromFilename(best.name),
		RootDir:   rootDir,
		RelPath:   best.relPath,
		FullPath:  best.fullPath,
	}
}

type codexCandidate struct {
	name     string
	relPath  string
	fullPath string
	modTime  time.Time
	cwd      string
}

func (e *Engine) collectCodexRollouts(ctx context.Context, sessionsRoot string) []codexCandidate {
	years, err := e.dirCache.List(ctx, sessionsRoot)
	if err != nil {
		return nil
	}
	var out []codexCandidate
	for _, y := range years {
		if !y.IsDir || len(y.Name) != 4 {
			continue
		}
		months, err := e.dirCache.List(ctx, filepath.Join(sessionsRoot, y.Name))
		if err != nil {
			continue
		}
		for _, m := range months {
			if !m.IsDir || len(m.Name) != 2 {
				continue
			}
			days, err := e.dirCache.List(ctx, filepath.Join(sessionsRoot, y.Name, m.Name))
			if err != nil {
				continue
			}
			for _, d := range days {
				if !d.IsDir || len(d.Name) != 2 {
					continue
				}
				dayRel := filepath.Join(y.Name, m.Name, d.Name)
				files, err := e.dirCache.List(ctx, filepath.Join(sessionsRoot, dayRel))
				if err != nil {
					continue
				}
				for _, f := range files {
					if !f.IsReg || f.IsLink || !strings.HasPrefix(f.Name, "rollout-") || !strings.HasSuffix(f.Name, ".jsonl") {
						continue
					}
					rel := filepath.Join(dayRel, f.Name)
					out = append(out, codexCandidate{
						name:     f.Name,
						relPath:  rel,
						fullPath: filepath.Join(sessionsRoot, rel),
						modTime:  f.ModTime,
						cwd:      readCodexRolloutCwd(sessionsRoot, rel),
					})
				}
			}
		}
	}
	return out
}

func pickBestByCreatedMS(cands []codexCandidate, createdMS uint64) codexCandidate {
	sort.Slice(cands, func(i, j int) bool {
		if createdMS > 0 {
			created := time.UnixMilli(int64(createdMS))
			iAfter := !cands[i].modTime.Before(created.Add(-5 * time.Second))
			jAfter := !cands[j].modTime.Before(created.Add(-5 * time.Second))
			if iAfter != jAfter {
				return iAfter
			}
		}
		return cands[i].modTime.After(cands[j].modTime)
	})
	return cands[0]
}

func readCodexRolloutCwd(rootDir, relPath string) string {
	f, _, err := OpenRegularUnderRoot(rootDir, relPath)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, 8192)
	n, _ := f.ReadAt(buf, 0)
	if n == 0 {
		return ""
	}
	line := string(buf[:n])
	if nl := strings.IndexByte(line, '\n'); nl >= 0 {
		line = line[:nl]
	}
	var meta struct {
		Type    string `json:"type"`
		Payload struct {
			Cwd string `json:"cwd"`
		} `json:"payload"`
	}
	if json.Unmarshal([]byte(line), &meta) == nil && meta.Payload.Cwd != "" {
		return meta.Payload.Cwd
	}
	return ""
}

func readCodexTUILogSessionID(homeDir string) string {
	logDir := filepath.Join(homeDir, ".codex", "log")
	f, info, err := OpenRegularUnderRoot(logDir, "codex-tui.log")
	if err != nil || info.Size() == 0 {
		return ""
	}
	defer f.Close()
	start := max(int64(0), info.Size()-16384)
	buf := make([]byte, info.Size()-start)
	n, _ := f.ReadAt(buf, start)
	if n == 0 {
		return ""
	}
	re := regexp.MustCompile(`rollout-[A-Za-z0-9._-]+\.jsonl`)
	matches := re.FindAllString(string(buf[:n]), -1)
	if len(matches) == 0 {
		return ""
	}
	return extractCodexSessionID(matches[len(matches)-1])
}

func readClaudePIDSession(homeDir string, pid int32, cwd string) string {
	sessionsDir := filepath.Join(homeDir, ".claude", "sessions")
	f, _, err := OpenRegularUnderRoot(sessionsDir, strconv.Itoa(int(pid))+".json")
	if err != nil {
		return ""
	}
	defer f.Close()
	var meta struct {
		SessionID string `json:"sessionId"`
		Cwd       string `json:"cwd"`
		PID       int32  `json:"pid"`
	}
	if json.NewDecoder(io.LimitReader(f, 16<<10)).Decode(&meta) != nil || meta.PID != pid {
		return ""
	}
	if cwd != "" && meta.Cwd != "" && filepath.Clean(meta.Cwd) != filepath.Clean(cwd) {
		return ""
	}
	return meta.SessionID
}

func matchOpenRollout(sessionsRoot string, openPaths []string) *SessionRef {
	match := ""
	for _, p := range openPaths {
		base := filepath.Base(p)
		if !strings.HasPrefix(base, "rollout-") || !strings.HasSuffix(base, ".jsonl") {
			continue
		}
		rel, err := filepath.Rel(sessionsRoot, p)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		if match != "" && match != rel {
			return nil
		}
		match = rel
	}
	if match == "" || !isRegularUnderRoot(sessionsRoot, match) {
		return nil
	}
	return &SessionRef{
		Agent:     AgentCodex,
		SessionID: extractCodexSessionID(filepath.Base(match)),
		RootDir:   sessionsRoot,
		RelPath:   match,
		FullPath:  filepath.Join(sessionsRoot, match),
	}
}

func matchOpenPathUnderRoot(agent, rootDir, suffix string, openPaths []string) *SessionRef {
	for _, p := range openPaths {
		if !strings.HasSuffix(p, suffix) {
			continue
		}
		rel, err := filepath.Rel(rootDir, p)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		if !isRegularUnderRoot(rootDir, rel) {
			continue
		}
		return &SessionRef{
			Agent:     agent,
			SessionID: trimSessionIDFromFilename(filepath.Base(p)),
			RootDir:   rootDir,
			RelPath:   rel,
			FullPath:  filepath.Join(rootDir, rel),
		}
	}
	return nil
}

func isRegularUnderRoot(rootDir, relPath string) bool {
	f, _, err := OpenRegularUnderRoot(rootDir, relPath)
	if err != nil {
		return false
	}
	_ = f.Close()
	return true
}

func fileContainsSubstringHead(rootDir, relPath, needle string, maxBytes int64) bool {
	f, _, err := OpenRegularUnderRoot(rootDir, relPath)
	if err != nil {
		return false
	}
	defer f.Close()
	buf := make([]byte, maxBytes)
	n, _ := f.ReadAt(buf, 0)
	return n > 0 && strings.Contains(string(buf[:n]), needle)
}

func extractCodexSessionID(filename string) string {
	trimmed := strings.TrimSuffix(filename, ".jsonl")
	trimmed = strings.TrimPrefix(trimmed, "rollout-")
	return trimmed
}

func trimSessionIDFromFilename(filename string) string {
	trimmed := strings.TrimSuffix(filename, ".jsonl")
	if idx := strings.LastIndexByte(trimmed, '_'); idx >= 0 && idx+1 < len(trimmed) {
		return trimmed[idx+1:]
	}
	return trimmed
}

func extractAgyConvID(relPath string) string {
	parts := strings.Split(filepath.ToSlash(filepath.Clean(relPath)), "/")
	if len(parts) > 0 {
		return parts[0]
	}
	return ""
}

func siblingAgyFullTranscript(brainRoot, relPath string) string {
	fullRel := filepath.Join(filepath.Dir(relPath), "transcript_full.jsonl")
	if isRegularUnderRoot(brainRoot, fullRel) {
		return filepath.Join(brainRoot, fullRel)
	}
	return ""
}

func findAgySQLiteMetaPath(agyHome string) string {
	for _, rel := range []string{
		"conversations.db",
		filepath.Join("User", "globalStorage", "state.vscdb"),
		"state.vscdb",
	} {
		if isRegularUnderRoot(agyHome, rel) {
			return filepath.Join(agyHome, rel)
		}
	}
	return ""
}
