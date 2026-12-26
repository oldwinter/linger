package transcript

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/osprobe"
)

const (
	defaultPageLimit = 60
	maxPageLimit     = 200
)

// ValidToolIDPattern strictly validates tool_id for subagent drill-down (zero path traversal).
var ValidToolIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// ErrInvalidToolID is returned when a subagent drill-down tool_id fails validation.
var ErrInvalidToolID = errors.New("invalid tool_id")

// EngineOptions configures the native Go 7-engine Transcript v2 Engine.
type EngineOptions struct {
	HomeDir        string
	AgyHomeDir     string
	StateDir       string
	XDGStateHome   string
	Now            func() time.Time
	DirCache       *osprobe.DirCache
	ScanKeep       *ScanKeep
	ImageStore     *ImageStore
	RemoteSource   RemoteMirrorSource
	OpenFilePaths  func(ctx context.Context, pid int32) ([]string, error)
	InspectProcess func(ctx context.Context, pid int32) (osprobe.ProcessInfo, error)
}

// Engine coordinates 7-engine discovery, SHA-256 incremental scanning,
// byte-offset paging, SSE streaming, remote mirroring, and ImageStore storage.
type Engine struct {
	homeDir        string
	agyHomeDir     string
	stateDir       string
	now            func() time.Time
	dirCache       *osprobe.DirCache
	scanKeep       *ScanKeep
	images         *ImageStore
	launches       *LaunchRegistry
	claims         *ClaimRegistry
	remoteMirror   *RemoteMirror
	openFilePaths  func(ctx context.Context, pid int32) ([]string, error)
	inspectProcess func(ctx context.Context, pid int32) (osprobe.ProcessInfo, error)

	// Instrumentation counters for tests and diagnostics.
	totalBytesScanned atomic.Int64
}

// NewEngine constructs a Transcript v2 Engine with zero-fork OS probing and
// atomic local state persistence under $XDG_STATE_HOME/linger/herdr-core/.
func NewEngine(opts EngineOptions) *Engine {
	home := opts.HomeDir
	if home == "" {
		if resolved, err := os.UserHomeDir(); err == nil {
			home = resolved
		}
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	stateDir := ResolveStateDir(opts.StateDir, home, opts.XDGStateHome)
	dirCache := opts.DirCache
	if dirCache == nil {
		dirCache = osprobe.NewDirCache(osprobe.DirCacheOptions{Now: nowFn})
	}
	scanKeep := opts.ScanKeep
	if scanKeep == nil {
		scanKeep = NewScanKeep(ScanKeepOptions{StateDir: stateDir, Now: nowFn})
	}
	images := opts.ImageStore
	if images == nil {
		images = NewImageStore(ImageStoreOptions{
			RootDir: filepath.Join(stateDir, "images"),
			Now:     nowFn,
		})
	}
	openFDs := opts.OpenFilePaths
	if openFDs == nil {
		openFDs = osprobe.OpenFilePaths
	}
	inspectProc := opts.InspectProcess
	if inspectProc == nil {
		inspectProc = osprobe.InspectProcess
	}
	var mirror *RemoteMirror
	if opts.RemoteSource != nil {
		mirror = NewRemoteMirror(stateDir, opts.RemoteSource, nowFn)
	}
	agyHome := opts.AgyHomeDir
	if agyHome == "" && home != "" {
		agyHome = filepath.Join(home, ".gemini", "antigravity")
	}
	return &Engine{
		homeDir:        home,
		agyHomeDir:     agyHome,
		stateDir:       stateDir,
		now:            nowFn,
		dirCache:       dirCache,
		scanKeep:       scanKeep,
		images:         images,
		launches:       NewLaunchRegistry(512),
		claims:         NewClaimRegistry(512),
		remoteMirror:   mirror,
		openFilePaths:  openFDs,
		inspectProcess: inspectProc,
	}
}

// ImageStore returns the content-addressed ImageStore owned by this Engine.
func (e *Engine) ImageStore() *ImageStore {
	if e == nil {
		return nil
	}
	return e.images
}

// ScanKeep returns the incremental checkpoint manager owned by this Engine.
func (e *Engine) ScanKeep() *ScanKeep {
	if e == nil {
		return nil
	}
	return e.scanKeep
}

// TotalBytesScanned reports cumulative payload bytes read during line scanning
// (used to assert Invariant I4 steady-state incremental reads).
func (e *Engine) TotalBytesScanned() int64 {
	if e == nil {
		return 0
	}
	return e.totalBytesScanned.Load()
}

// RecordLaunch stores launch-time session metadata so engines like pi that
// rewrite process.title remain reliably bound to their launched session.
func (e *Engine) RecordLaunch(meta LaunchMetadata) {
	if e == nil {
		return
	}
	e.launches.Record(meta)
}

// Prune trims caches to the authoritative set of live terminal addresses.
func (e *Engine) Prune(liveAddresses map[string]struct{}) {
	if e == nil {
		return
	}
	e.launches.Prune(liveAddresses)
	e.claims.Prune(liveAddresses)
	e.remoteMirror.Prune(liveAddresses)

	livePaths := make(map[string]struct{})
	for _, p := range e.claims.LivePaths() {
		livePaths[p] = struct{}{}
	}
	for _, p := range e.remoteMirror.LivePaths() {
		livePaths[p] = struct{}{}
	}
	for _, childPath := range e.scanKeep.liveSubagentPaths(livePaths) {
		livePaths[childPath] = struct{}{}
	}
	e.scanKeep.Prune(livePaths)
	e.dirCache.SweepIdle(defaultScanKeepIdleTTL)
}

// SweepIdle releases idle parsed items from ScanKeep (preserving durable
// checkpoint metadata per Invariant I4) and evicts idle DirCache snapshots.
func (e *Engine) SweepIdle(maxIdle time.Duration) (scanKeepEvicted int, dirCacheEvicted int) {
	if e == nil {
		return 0, 0
	}
	if e.scanKeep != nil {
		scanKeepEvicted = e.scanKeep.SweepIdle(maxIdle)
	}
	if e.dirCache != nil {
		dirCacheEvicted = e.dirCache.SweepIdle(maxIdle)
	}
	return scanKeepEvicted, dirCacheEvicted
}

func (e *Engine) discoverRemoteSession(ctx context.Context, term TerminalContext) (*SessionRef, error) {
	if e.remoteMirror == nil {
		return nil, nil
	}
	return e.remoteMirror.Sync(ctx, term)
}

// ReadConversation resolves the terminal's coding-assistant transcript across
// all 7 engines and returns one byte-offset paginated ConversationPage.
func (e *Engine) ReadConversation(ctx context.Context, term TerminalContext, opts PageOptions) (ConversationPage, error) {
	if e == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, nil
	}
	ref, err := e.DiscoverSession(ctx, term)
	if err != nil {
		return ConversationPage{Supported: false, Items: []Item{}}, err
	}
	if ref == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, nil
	}
	return e.readSessionRef(ctx, ref, term.Cwd, opts)
}

// ReadSubagent resolves and paginates a child subagent transcript identified by
// toolID (strictly validated against ValidToolIDPattern — zero path traversal).
func (e *Engine) ReadSubagent(ctx context.Context, term TerminalContext, toolID string, opts PageOptions) (ConversationPage, error) {
	if !ValidToolIDPattern.MatchString(toolID) || strings.Contains(toolID, "..") {
		return ConversationPage{Supported: false, Items: []Item{}}, ErrInvalidToolID
	}
	ref, err := e.DiscoverSession(ctx, term)
	if err != nil || ref == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, err
	}
	parentState, _, err := e.loadParsedState(ctx, ref, term.Cwd)
	if err != nil || parentState == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, err
	}
	sa := parentState.subagents[toolID]
	if sa == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, nil
	}
	childPath := sa.TranscriptPath
	if childPath == "" && ref.Agent == AgentAgy && sa.ConversationID != "" && validLooseSessionID(sa.ConversationID) {
		childPath = filepath.Join(e.agyHomeDir, "brain", sa.ConversationID, ".system_generated", "logs", "transcript.jsonl")
	}
	if childPath == "" && ref.Agent == AgentClaude && ref.FullPath != "" {
		subDir := filepath.Join(filepath.Dir(ref.FullPath), strings.TrimSuffix(filepath.Base(ref.FullPath), ".jsonl"), "subagents")
		childPath = filepath.Join(subDir, "agent-"+toolID+".jsonl")
	}
	if childPath == "" {
		return ConversationPage{Supported: false, Items: []Item{}}, nil
	}
	childRef := &SessionRef{
		Agent:       ref.Agent,
		SessionID:   firstNonEmptyStr(sa.ConversationID, toolID),
		RootDir:     filepath.Dir(childPath),
		RelPath:     filepath.Base(childPath),
		FullPath:    childPath,
		AuxFullPath: siblingAgyFullTranscript(filepath.Dir(childPath), filepath.Base(childPath)),
	}
	return e.readSessionRef(ctx, childRef, term.Cwd, opts)
}

// ReadSessionFile reads and paginates a known session file directly using the
// 7-engine parser and rooted safe-file reader, enabling zero-terminal previews
// for archived tabs and read-only external past sessions.
func (e *Engine) ReadSessionFile(ctx context.Context, ref SessionRef, cwd string, opts PageOptions) (ConversationPage, error) {
	if e == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, nil
	}
	return e.readSessionRef(ctx, &ref, cwd, opts)
}

func (e *Engine) readSessionRef(ctx context.Context, ref *SessionRef, cwd string, opts PageOptions) (ConversationPage, error) {
	state, fileEnd, err := e.loadParsedState(ctx, ref, cwd)
	if err != nil {
		return ConversationPage{Supported: false, Items: []Item{}}, err
	}
	if state == nil {
		return ConversationPage{Supported: false, Items: []Item{}}, nil
	}
	return buildConversationPage(state, ref, fileEnd, opts), nil
}

func (e *Engine) loadParsedState(ctx context.Context, ref *SessionRef, cwd string) (*parserState, int64, error) {
	if ref.IsSQLite {
		switch ref.Agent {
		case AgentOpenCode:
			state, end, err := e.readOpenCodeSQLite(ctx, ref, cwd)
			if err != nil {
				return nil, 0, err
			}
			state.resolveSubagentStates()
			return state, end, nil
		case AgentGrok:
			state, end, err := e.readGrokSQLite(ctx, ref)
			if err != nil {
				return nil, 0, err
			}
			state.resolveSubagentStates()
			return state, end, nil
		}
	}

	f, info, err := OpenRegularUnderRoot(ref.RootDir, ref.RelPath)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()

	plan, err := e.scanKeep.Plan(ref.FullPath, f, info)
	if err != nil {
		return nil, 0, err
	}

	state := newParserState(ref.Agent, ref.SessionID, e.homeDir, e.agyHomeDir, ref.FullPath, e.images)
	if plan.Unchanged && plan.PriorState != nil {
		state.seedFromCheckpoint(plan.PriorState)
		state.resolveSubagentStates()
		return state, plan.PriorState.ParsedOffset, nil
	}

	var continuing int64
	if !plan.Reset && plan.PriorState != nil && plan.ReadFrom > 0 {
		continuing = plan.PriorState.openLineBytes
		// The scanner's physical row cap includes the delimiter. If a late
		// suffix can cross it, check only through the first possible overflow.
		// A row that just became oversized must lose all its parsed effects.
		room := maxLineBytes - continuing
		if continuing > 0 && room >= 0 && plan.FileSize-plan.ReadFrom > room {
			n, err := ScanLinesRange(ctx, f, plan.ReadFrom, plan.ReadFrom+room+1, func(start, next int64, _ []byte) bool {
				if next-start > room {
					plan.ReadFrom = 0
					continuing = 0
				}
				return false
			})
			e.totalBytesScanned.Add(n)
			if err != nil {
				return nil, 0, err
			}
		}
		if plan.ReadFrom > 0 {
			state.seedFromCheckpoint(plan.PriorState)
		}
	}

	// The scanner trims CR and LF and may report a skipped oversized row
	// without its bytes. Inspect the actual terminator of this snapshot.
	var last [1]byte
	if plan.FileSize > 0 {
		if _, err := f.ReadAt(last[:], plan.FileSize-1); err != nil {
			return nil, 0, err
		}
	}
	var scannedBytes int64
	var scanErr error
	// A writer may still be appending the last JSON object. Keep the file
	// fingerprint at physical EOF but resume at the uncommitted record.
	parsedEnd := plan.FileSize
	// Track the last row boundary even if an oversized, unterminated
	// tail produces no callback. Its eventual LF still belongs to it.
	openLineStart := plan.ReadFrom - continuing
	feed := func(offset, nextOffset int64, line []byte) bool {
		continued := continuing > 0 && offset == plan.ReadFrom
		if nextOffset < plan.FileSize {
			openLineStart = nextOffset
		} else if last[0] != '\n' && !continued {
			openLineStart = offset
			if line != nil && !json.Valid(line) {
				parsedEnd = offset
				return false
			}
		}
		// A complete EOF record was counted on the previous poll. Its
		// trailing bytes through the first LF belong to that same row.
		if continued {
			// Match a cold scan's end cursor for every block from the EOF row.
			for i := len(state.items) - 1; i >= 0 && state.items[i].ByteEnd == offset; i-- {
				state.items[i].ByteEnd = nextOffset
			}
		} else {
			state.feedLine(offset, nextOffset, line)
		}
		return true
	}
	if ref.Agent == AgentAgy && ref.AuxFullPath != "" {
		var neededLines map[int]struct{}
		firstTruncOffset := int64(-1)
		firstTruncLineNum := 0
		scanLineNum := state.lineNum
		scannedBytes, scanErr = ScanLinesRange(ctx, f, plan.ReadFrom, plan.FileSize, func(offset, nextOffset int64, line []byte) bool {
			if continuing > 0 && offset == plan.ReadFrom {
				return feed(offset, nextOffset, line)
			}
			if firstTruncOffset < 0 {
				if lineNeedsAgyFullBackfill(line) {
					firstTruncOffset = offset
					firstTruncLineNum = state.lineNum
					neededLines = map[int]struct{}{scanLineNum: {}}
					scanLineNum++
					return true
				}
				scanLineNum++
				return feed(offset, nextOffset, line)
			}
			if lineNeedsAgyFullBackfill(line) {
				neededLines[scanLineNum] = struct{}{}
			}
			scanLineNum++
			return true
		})
		if scanErr == nil && firstTruncOffset >= 0 {
			state.auxFullLines = loadAgyFullTranscriptLines(ctx, ref.AuxFullPath, neededLines)
			state.lineNum = firstTruncLineNum
			_, scanErr = ScanLinesRange(ctx, f, firstTruncOffset, plan.FileSize, feed)
			state.auxFullLines = nil
		}
	} else {
		scannedBytes, scanErr = ScanLinesRange(ctx, f, plan.ReadFrom, plan.FileSize, feed)
	}
	if scannedBytes > 0 {
		e.totalBytesScanned.Add(scannedBytes)
	}
	if scanErr != nil {
		return nil, 0, scanErr
	}

	if ref.Agent == AgentAgy && ref.SQLiteMetaPath != "" {
		e.enrichAgySettingsFromSQLiteProtobuf(ctx, ref.SQLiteMetaPath, state.sessionID, state)
	}
	state.resolveSubagentStates()

	var settingsPtr *SessionSettings
	if state.hasSettings {
		s := state.settings
		settingsPtr = &s
	}
	var openLineBytes int64
	if last[0] != '\n' {
		openLineBytes = parsedEnd - openLineStart
	}
	e.scanKeep.Save(&FileCheckpoint{
		Path:          ref.FullPath,
		Agent:         ref.Agent,
		SessionID:     state.sessionID,
		Size:          plan.FileSize,
		Inode:         plan.Inode,
		ModTimeNS:     plan.ModTimeNS,
		HeadSHA256:    plan.HeadSHA256,
		TailSHA256:    plan.TailSHA256,
		ParsedOffset:  parsedEnd,
		openLineBytes: openLineBytes,
		LineNum:       state.lineNum,
		Todos:         state.todos,
		Queued:        state.queued,
		Settings:      settingsPtr,
		Subagents:     state.pendingSubagentsSlice(),
		HasAskUser:    state.pendingAskID != "",
		pendingAskID:  state.pendingAskID,
		AskUserPrompt: state.pendingAskQ,
		HasActiveGoal: state.hasActiveGoal,
		items:         state.items,
	}, false)

	return state, parsedEnd, nil
}

func buildConversationPage(state *parserState, ref *SessionRef, fileEnd int64, opts PageOptions) ConversationPage {
	limit := opts.Limit
	if limit <= 0 {
		limit = defaultPageLimit
	}
	if limit > maxPageLimit {
		limit = maxPageLimit
	}

	all := state.items
	var sliced []Item
	hasMore := false
	var startOff, endOff int64

	switch {
	case opts.Since != nil:
		since := *opts.Since
		if since < 0 {
			since = 0
		}
		hasUpdates := false
		for _, item := range all {
			if item.ByteOffset >= since {
				sliced = append(sliced, item)
			} else if item.Tool != nil && item.Tool.updatedAt >= since {
				// A result patches the original ID, even when the call is on
				// an earlier page. Order this delta by its update cursor.
				item.ByteOffset = item.Tool.updatedAt
				sliced = append(sliced, item)
				hasUpdates = true
			}
		}
		if hasUpdates {
			slices.SortStableFunc(sliced, func(a, b Item) int { return cmp.Compare(a.ByteOffset, b.ByteOffset) })
		}
		endOff = fileEnd
		if len(sliced) > limit {
			endOff = sliced[limit].ByteOffset
			sliced = sliced[:limit]
			hasMore = true
		}
	case opts.Before != nil:
		before := *opts.Before
		if before < 0 {
			before = 0
		}
		var eligible []Item
		for _, item := range all {
			if item.ByteOffset < before {
				eligible = append(eligible, item)
			}
		}
		if len(eligible) > limit {
			hasMore = true
			sliced = eligible[len(eligible)-limit:]
		} else {
			sliced = eligible
		}
	default:
		if len(all) > limit {
			hasMore = true
			sliced = all[len(all)-limit:]
		} else {
			sliced = all
		}
	}

	if sliced == nil {
		sliced = []Item{}
	} else {
		cp := make([]Item, len(sliced))
		copy(cp, sliced)
		sliced = cp
	}

	// Checkpoints are shared by status probes, local control and TeamHub.
	// Only the response knows which transport should serve its images.
	for i := range sliced {
		sliced[i].Images = slices.Clone(sliced[i].Images)
		for j, img := range sliced[i].Images {
			sliced[i].Images[j] = makeImageRef(img.Name, img.MIME, opts.ImageURLBase)
		}
	}
	if len(sliced) > 0 {
		startOff = sliced[0].ByteOffset
		if opts.Since == nil && opts.Before != nil {
			endOff = min(*opts.Before, sliced[len(sliced)-1].ByteEnd)
		} else if opts.Since == nil {
			endOff = fileEnd
		}
	} else {
		if opts.Before != nil {
			startOff = *opts.Before
			endOff = *opts.Before
		} else if opts.Since != nil {
			startOff = min(*opts.Since, fileEnd)
			endOff = fileEnd
		} else {
			startOff = 0
			endOff = fileEnd
		}
	}

	var settingsPtr *SessionSettings
	if state.hasSettings {
		s := state.settings
		settingsPtr = &s
	}

	return ConversationPage{
		Supported:         true,
		Agent:             ref.Agent,
		SessionID:         firstNonEmptyStr(state.sessionID, ref.SessionID),
		Start:             startOff,
		End:               endOff,
		HasMore:           hasMore,
		Items:             sliced,
		Todos:             state.todos,
		Queued:            state.queued,
		Settings:          settingsPtr,
		PendingSubagents:  state.pendingSubagentsSlice(),
		SourcePath:        ref.FullPath,
		HasPendingAskUser: state.pendingAskID != "",
		AskUserQuestion:   state.pendingAskQ,
		HasActiveGoal:     state.hasActiveGoal,
	}
}
