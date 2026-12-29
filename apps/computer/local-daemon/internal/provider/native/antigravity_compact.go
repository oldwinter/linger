package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
)

type antigravityTranscriptEntry struct {
	Type      string `json:"type"`
	StepIndex *int   `json:"step_index"`
}

func sameAntigravityTranscriptPath(left, right string) bool {
	cleanLeft := filepath.Clean(left)
	cleanRight := filepath.Clean(right)
	if cleanLeft == cleanRight {
		return true
	}
	if filepath.Base(cleanLeft) != filepath.Base(cleanRight) {
		return false
	}
	dirLeft, errLeft := filepath.EvalSymlinks(filepath.Dir(cleanLeft))
	dirRight, errRight := filepath.EvalSymlinks(filepath.Dir(cleanRight))
	return errLeft == nil && errRight == nil && dirLeft == dirRight
}

func scanAntigravityTranscriptFiltered(path, storeRoot, sessionID string, prefilter func([]byte) bool, visit func(antigravityTranscriptEntry)) bool {
	if path == "" {
		return false
	}
	var (
		file *os.File
		err  error
	)
	if storeRoot != "" && sessionID != "" &&
		sameAntigravityTranscriptPath(path, filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")) {
		file, _, err = runtimehistory.OpenAntigravityTranscript(storeRoot, sessionID)
	} else {
		file, _, err = runtimehistory.OpenAntigravityTranscriptPath(path)
	}
	if err != nil {
		return false
	}
	defer file.Close()
	err = forEachBoundedJSONLLine(
		file,
		maxBoundedJSONLLineBytes,
		func(trimmed []byte) bool {
			if prefilter != nil && !prefilter(trimmed) {
				return true
			}
			var entry antigravityTranscriptEntry
			if json.Unmarshal(trimmed, &entry) == nil {
				visit(entry)
			}
			return true
		},
	)
	return err == nil
}

func inspectAntigravityCheckpoints(path string, minStep *int) (count int, hasAtOrAfter bool, ok bool) {
	return inspectAntigravityCheckpointsInStore(path, "", "", minStep)
}

func inspectAntigravityCheckpointsInStore(path, storeRoot, sessionID string, minStep *int) (count int, hasAtOrAfter bool, ok bool) {
	ok = scanAntigravityTranscriptFiltered(path, storeRoot, sessionID, mayContainAntigravityCheckpoint, func(entry antigravityTranscriptEntry) {
		if entry.Type != "CHECKPOINT" {
			return
		}
		count++
		if minStep != nil && entry.StepIndex != nil && *entry.StepIndex >= *minStep {
			hasAtOrAfter = true
		}
	})
	return count, hasAtOrAfter, ok
}

func newAntigravityCompactionTurn(ctx context.Context, proc *acpProcess, sessionID string) *antigravityTurn {
	return &antigravityTurn{
		proc:       proc,
		runCtx:     ctx,
		compaction: true,
		prompting:  true,
		phase:      "running",
		sessionID:  sessionID,
		tools:      map[string]BackgroundTool{},
		requests:   newModelRequestClock(GranularityDelta),
	}
}

// compactAntigravity submits /compact on the parked ACP session and verifies
// compaction from CHECKPOINT records written to the session's JSONL transcript.
// A clean turn with no open tool calls parks the process back; any other end
// retires the process before returning.
func (s *ParkedSession) compactAntigravity(ctx context.Context, instructions string) CompactResult {
	proc := s.antigravity
	if ctx.Err() != nil {
		antigravityResidents.retire(proc)
		return compactContextResult(ctx)
	}
	proc.mu.Lock()
	sessionID := proc.sessionID
	transcriptPath := proc.transcriptPath
	storeRoot := proc.storeRoot
	model := strings.TrimSpace(proc.appliedModel)
	if model == "" {
		model = strings.TrimSpace(proc.defaultModel)
	}
	proc.mu.Unlock()
	hookEP, _ := proc.hookEP.(*AntigravityHookEndpoint)

	if sessionID == "" || !proc.alive() {
		antigravityResidents.retire(proc)
		return CompactResult{Outcome: "failed", Reason: "Antigravity parked process has no active session"}
	}
	if transcriptPath == "" && hookEP == nil {
		antigravityResidents.retire(proc)
		return CompactResult{Outcome: "failed", Reason: "Antigravity compaction transcript was unavailable"}
	}

	prompt := strings.TrimSpace("/compact " + strings.TrimSpace(instructions))
	baselineCount, _, baselineOK := inspectAntigravityCheckpointsInStore(transcriptPath, storeRoot, sessionID, nil)
	if ctx.Err() != nil {
		antigravityResidents.retire(proc)
		return compactContextResult(ctx)
	}

	turn := newAntigravityCompactionTurn(ctx, proc, sessionID)
	if err := proc.bind(turn); err != nil {
		antigravityResidents.retire(proc)
		return CompactResult{Outcome: "failed", Reason: "Antigravity parked process was not idle for compaction"}
	}

	var (
		hookMu             sync.Mutex
		hookTranscriptPath string
		hookInitialSteps   *int
		unregOnce          sync.Once
		unregister         = func() {}
	)
	if hookEP != nil {
		isolatedStoreRoot := ""
		if proc.runtimeHome != "" {
			isolatedStoreRoot = storeRoot
		}
		compactHandler := func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
			hookMu.Lock()
			if req.TranscriptPath != "" {
				hookTranscriptPath = req.TranscriptPath
			}
			if hookInitialSteps == nil &&
				req.HookEventName == "PreInvocation" && req.InvocationNum == 0 && req.InitialNumSteps != nil {
				steps := *req.InitialNumSteps
				hookInitialSteps = &steps
			}
			hookMu.Unlock()
			proc.noteTranscriptPath(req)
			if req.HookEventName == "PreToolUse" {
				return AntigravityHookResponse{Decision: "deny", Reason: "Tools are disabled during compaction."}
			}
			return AntigravityHookResponse{}
		}
		childHandler := func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
			if req.HookEventName == "PreToolUse" {
				return AntigravityHookResponse{Decision: "deny", Reason: "Tools are disabled during compaction."}
			}
			return AntigravityHookResponse{}
		}
		unreg := hookEP.RegisterWithScope(sessionID, compactHandler, antigravityHookScope{
			isolatedStoreRoot: isolatedStoreRoot,
			childHandler:      childHandler,
		})
		unregister = func() { unregOnce.Do(unreg) }
		defer unregister()
	}

	raw, err := proc.conn.call(ctx, "session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt":    []any{map[string]any{"type": "text", "text": prompt}},
	})
	unregister()
	if err != nil {
		if ctx.Err() != nil {
			_ = proc.conn.notify("session/cancel", map[string]any{"sessionId": sessionID})
		}
		proc.unbind(turn)
		antigravityResidents.retire(proc)
		switch {
		case ctx.Err() != nil:
			return compactContextResult(ctx)
		case errors.Is(err, errACPClosed):
			return CompactResult{Outcome: "failed", Reason: "Antigravity exited during session compaction"}
		default:
			return CompactResult{Outcome: "failed", Reason: "Antigravity session/prompt failed: " + err.Error()}
		}
	}

	var result struct {
		StopReason string     `json:"stopReason"`
		Usage      *acpTokens `json:"usage"`
	}
	unmarshalErr := json.Unmarshal(raw, &result)
	var compactUsage *TokenCount
	if unmarshalErr == nil && result.Usage != nil && result.Usage.nonzero() {
		count := result.Usage.count()
		compactUsage = &count
	}
	usageByModel := compactUsageByModel(model, compactUsage)
	attachUsage := func(res CompactResult) CompactResult {
		if compactUsage != nil {
			res.Model = model
			res.Usage = compactUsage
			res.UsageByModel = usageByModel
		}
		return res
	}
	if unmarshalErr != nil || result.StopReason != "end_turn" {
		proc.unbind(turn)
		antigravityResidents.retire(proc)
		switch {
		case ctx.Err() != nil:
			return attachUsage(compactContextResult(ctx))
		case result.StopReason != "":
			return attachUsage(CompactResult{Outcome: "failed", Reason: "Antigravity compaction stopped: " + result.StopReason})
		default:
			return attachUsage(CompactResult{Outcome: "failed", Reason: "Antigravity compaction returned an unexpected response"})
		}
	}

	hookMu.Lock()
	observedPath := hookTranscriptPath
	initialSteps := hookInitialSteps
	hookMu.Unlock()
	if observedPath != "" {
		if transcriptPath != "" && observedPath != transcriptPath {
			baselineOK = false
		}
		transcriptPath = observedPath
	}

	if transcriptPath == "" {
		proc.unbind(turn)
		antigravityResidents.retire(proc)
		return attachUsage(CompactResult{Outcome: "failed", Reason: "Antigravity compaction transcript was unavailable"})
	}
	afterCount, hasCheckpointFromTurn, afterOK := inspectAntigravityCheckpointsInStore(transcriptPath, storeRoot, sessionID, initialSteps)
	if !afterOK {
		proc.unbind(turn)
		antigravityResidents.retire(proc)
		return attachUsage(CompactResult{Outcome: "failed", Reason: "Antigravity compaction transcript could not be read"})
	}

	var compacted bool
	switch {
	case baselineOK:
		compacted = afterCount > baselineCount
	case initialSteps != nil:
		compacted = hasCheckpointFromTurn
	case afterCount == 0:
		compacted = false
	default:
		proc.unbind(turn)
		antigravityResidents.retire(proc)
		return attachUsage(CompactResult{Outcome: "failed", Reason: "Antigravity compaction could not be verified without a transcript baseline"})
	}

	turn.mu.Lock()
	openTools := len(turn.tools)
	var preTokens, postTokens *int64
	if turn.preTokens != nil {
		v := *turn.preTokens
		preTokens = &v
	}
	if turn.promptUsedTokens != nil && *turn.promptUsedTokens > 0 && (preTokens == nil || *turn.promptUsedTokens != *preTokens) {
		v := *turn.promptUsedTokens
		postTokens = &v
	}
	turn.mu.Unlock()

	var compactResult CompactResult
	if compacted {
		compactResult = attachUsage(CompactResult{Outcome: "compacted", PreTokens: preTokens, PostTokens: postTokens, Model: model})
	} else {
		compactResult = attachUsage(CompactResult{Outcome: "nothing_to_compact"})
	}

	parked := false
	if ctx.Err() == nil && openTools == 0 && proc.alive() {
		proc.mu.Lock()
		canPark := proc.turn == turn && !proc.res.isStopping()
		if canPark {
			proc.turn = nil
		}
		proc.mu.Unlock()
		if canPark {
			parked = antigravityResidents.park(proc, s.fence, false, s.logger, nil)
		}
	}
	if !parked {
		proc.unbind(turn)
		antigravityResidents.retire(proc)
	}
	return compactResult
}

const antigravityTranscriptOffsetInvalid int64 = -1

type antigravityTranscriptStep struct {
	Model     string
	Usage     TokenCount
	CreatedAt time.Time
}

type antigravityTurnTranscriptScan struct {
	Checkpoints             int64
	LastCheckpointStepIndex int
	LastCheckpointAt        time.Time
	HasTrailingPartial      bool
	Steps                   []antigravityTranscriptStep
}

func mayContainAntigravityTurnMetric(line []byte) bool {
	return bytes.Contains(line, []byte("CHECKPOINT")) ||
		bytes.Contains(line, []byte("PLANNER_RESPONSE")) ||
		bytes.Contains(line, antigravityUnicodeEscape)
}

// antigravityTranscriptAbsent reports whether the canonical Antigravity
// transcript path genuinely does not exist yet (as opposed to existing but
// being unreadable, non-regular, or blocked by a symlink).
func antigravityTranscriptAbsent(appDataDir, sessionID string) bool {
	if strings.TrimSpace(appDataDir) == "" || strings.TrimSpace(sessionID) == "" {
		return false
	}
	root, err := os.OpenRoot(appDataDir)
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	defer root.Close()
	segments := []string{
		"brain",
		filepath.Join("brain", sessionID),
		filepath.Join("brain", sessionID, ".system_generated"),
		filepath.Join("brain", sessionID, ".system_generated", "logs"),
		filepath.Join("brain", sessionID, ".system_generated", "logs", "transcript.jsonl"),
	}
	for i, segment := range segments {
		info, statErr := root.Lstat(segment)
		if statErr != nil {
			return errors.Is(statErr, fs.ErrNotExist)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return false
		}
		if i < len(segments)-1 && !info.IsDir() {
			return false
		}
	}
	return false
}

func antigravityTranscriptOffset(appDataDir, sessionID string) int64 {
	file, info, err := runtimehistory.OpenAntigravityTranscript(appDataDir, sessionID)
	if err != nil {
		if antigravityTranscriptAbsent(appDataDir, sessionID) {
			return 0
		}
		return antigravityTranscriptOffsetInvalid
	}
	_ = file.Close()
	if info.Size() < 0 {
		return antigravityTranscriptOffsetInvalid
	}
	return info.Size()
}

// scanAntigravityTurnTranscript reads the bounded delta of an Antigravity
// session transcript since startOffset, preserving CHECKPOINT and
// PLANNER_RESPONSE ordering in a single pass. It never resets unreadable or
// truncated files back to byte 0 and only advances the returned cursor through
// the last complete newline so partial trailing lines are not swallowed.
func scanAntigravityTurnTranscript(appDataDir, sessionID string, startOffset int64) (antigravityTurnTranscriptScan, int64) {
	if startOffset < 0 {
		return antigravityTurnTranscriptScan{}, startOffset
	}
	file, info, err := runtimehistory.OpenAntigravityTranscript(appDataDir, sessionID)
	if err != nil {
		return antigravityTurnTranscriptScan{}, startOffset
	}
	defer file.Close()
	size := info.Size()
	if size < 0 {
		return antigravityTurnTranscriptScan{}, startOffset
	}
	if size < startOffset {
		// File was truncated or rewritten since our baseline; never rescan from
		// byte 0 and replay old turns. Sync the cursor to current EOF so only
		// newly appended lines are read later.
		return antigravityTurnTranscriptScan{}, size
	}
	remaining := size - startOffset
	if remaining <= 0 {
		return antigravityTurnTranscriptScan{}, size
	}
	readStart := startOffset
	skipFirstPartialLine := false
	if remaining > antigravityTranscriptMaxScanBytes {
		readStart = size - antigravityTranscriptMaxScanBytes
		remaining = antigravityTranscriptMaxScanBytes
		skipFirstPartialLine = true
	}
	if readStart > 0 {
		if _, err := file.Seek(readStart, io.SeekStart); err != nil {
			return antigravityTurnTranscriptScan{}, startOffset
		}
	}
	var scan antigravityTurnTranscriptScan
	firstLine := true
	consumed, hasTrailingPartial, readErr := forEachCompleteBoundedJSONLLine(
		io.LimitReader(file, remaining),
		maxBoundedJSONLLineBytes,
		func(trimmed []byte) bool {
			if skipFirstPartialLine && firstLine {
				firstLine = false
				return true
			}
			firstLine = false
			if !mayContainAntigravityTurnMetric(trimmed) {
				return true
			}
			var entry struct {
				Type             string `json:"type"`
				Status           string `json:"status"`
				Model            string `json:"model"`
				CreatedAt        string `json:"created_at"`
				InputTokens      int64  `json:"input_tokens"`
				CacheReadTokens  int64  `json:"cache_read_tokens"`
				CacheWriteTokens int64  `json:"cache_write_tokens"`
				OutputTokens     int64  `json:"output_tokens"`
				ThinkingTokens   *int64 `json:"thinking_tokens"`
				ThoughtTokens    *int64 `json:"thought_tokens"`
			}
			if json.Unmarshal(trimmed, &entry) != nil {
				return true
			}
			if entry.Status != "" && entry.Status != "DONE" && entry.Status != "CORTEX_STEP_STATUS_DONE" {
				return true
			}
			var createdAt time.Time
			if entry.CreatedAt != "" {
				if ts, parseErr := time.Parse(time.RFC3339Nano, entry.CreatedAt); parseErr == nil {
					createdAt = ts
				}
			}
			switch entry.Type {
			case "CHECKPOINT":
				scan.Checkpoints++
				scan.LastCheckpointStepIndex = len(scan.Steps)
				if !createdAt.IsZero() {
					scan.LastCheckpointAt = createdAt
				}
			case "PLANNER_RESPONSE":
				out := max(entry.OutputTokens, 0)
				var reasoning int64
				switch {
				case entry.ThinkingTokens != nil:
					reasoning = min(max(*entry.ThinkingTokens, 0), out)
				case entry.ThoughtTokens != nil:
					thought := max(*entry.ThoughtTokens, 0)
					out += thought
					reasoning = thought
				}
				count := TokenCount{
					Input:      max(entry.InputTokens, 0),
					Output:     out,
					CacheRead:  max(entry.CacheReadTokens, 0),
					CacheWrite: max(entry.CacheWriteTokens, 0),
					Reasoning:  reasoning,
				}
				if count == (TokenCount{}) {
					return true
				}
				scan.Steps = append(scan.Steps, antigravityTranscriptStep{
					Model:     strings.TrimSpace(entry.Model),
					Usage:     count,
					CreatedAt: createdAt,
				})
			}
			return true
		},
	)
	if readErr != nil {
		return antigravityTurnTranscriptScan{}, startOffset
	}
	scan.HasTrailingPartial = hasTrailingPartial
	if consumed <= 0 {
		return scan, startOffset
	}
	return scan, readStart + consumed
}

func countAntigravityTurnCheckpoints(appDataDir, sessionID string, startOffset int64) int64 {
	scan, _ := scanAntigravityTurnTranscript(appDataDir, sessionID, startOffset)
	return scan.Checkpoints
}

// summarizeAntigravityCompaction returns checkpoint count plus observed
// pre/post compaction primary-step token counts when available in the
// transcript delta.
func summarizeAntigravityCompaction(
	appDataDir, sessionID string,
	startOffset int64,
	primaryModel string,
) (compactions int64, preTokens, postTokens *int64) {
	scan, _ := scanAntigravityTurnTranscript(appDataDir, sessionID, startOffset)
	if scan.Checkpoints <= 0 {
		return 0, nil, nil
	}
	allPrimary, postPrimary := filterAntigravityPrimarySteps(
		scan.Steps,
		scan.LastCheckpointStepIndex,
		primaryModel,
	)
	preCount := len(allPrimary) - len(postPrimary)
	if preCount > 0 {
		step := allPrimary[preCount-1].Usage
		if total := step.Input + step.CacheRead + step.CacheWrite + step.Output; total > 0 {
			preTokens = &total
		}
	}
	if len(postPrimary) > 0 {
		step := postPrimary[0].Usage
		if total := step.Input + step.CacheRead + step.CacheWrite + step.Output; total > 0 {
			postTokens = &total
		}
	}
	return scan.Checkpoints, preTokens, postTokens
}
