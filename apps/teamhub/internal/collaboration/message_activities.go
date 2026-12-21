package collaboration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const messageActivityPageLimit = 500

const messageActivityRecordLimit = 10000

// maxMessageActivityHistoryPages bounds reverse pagination across native
// Runtime history so corrupt cursor chains or unbounded histories cannot spin
// indefinitely or exhaust memory.
const maxMessageActivityHistoryPages = 200

// maxMessageActivityInstructionsBytes caps the total UTF-8 size of returned
// instruction blocks per MessageActivityLog response.
const maxMessageActivityInstructionsBytes = 128 * 1024

const (
	maxEmbeddedJSONScanBytes   = 512 * 1024
	maxEmbeddedJSONDepth       = 4
	maxEmbeddedJSONFragments   = 64
	maxEmbeddedJSONAttempts    = 128
	maxEmbeddedJSONBudgetBytes = 1024 * 1024
)

var (
	instructionPEMRe          = regexp.MustCompile(`(?is)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	instructionPEMTruncRe     = regexp.MustCompile(`(?is)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$`)
	instructionJSONSecretRe   = regexp.MustCompile(`(?is)"([^"\\\r\n]{0,64}(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|bearer[-_]?token|client[-_]?secret|private[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|secret|password|passwd|passphrase|credential|credentials|jwt|tokens?|th_(?:svc|agent|run|sess|usr|api|pat)_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+)[^"\\\r\n]{0,64})"\s*:\s*("(?:\\.|[^"\\\r\n])*"?|\[(?:"(?:\\.|[^"\\])*"|[^\[\]"])*\]|\[[\s\S]*$|\{[\s\S]*$)`)
	instructionHeaderSecretRe = regexp.MustCompile(`(?im)\b(proxy-authorization|authorization|set-cookie|cookie)\s*[:=]\s*[^\r\n]+`)
	instructionAuthSchemeRe   = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+`)
	instructionLingerTokenRe  = regexp.MustCompile(`\b(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{3,})?`)
	instructionJWTRe          = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b`)
	instructionVendorKeyRe    = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b`)
	instructionKVSecretRe     = regexp.MustCompile(`(?i)\b([A-Za-z0-9_]*?(?:proxy[_-]?authorization|authorization|set[-_]?cookie|cookie|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|bearer[_-]?token|client[_-]?secret|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|credential|credentials|secret|password|passwd|passphrase|token|jwt))(\s*[:=]\s*)((?:Bearer|Basic)\s+\[REDACTED\]|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|\[REDACTED(?:_[A-Z_]+)?\]|[^\s,;'"}\]]+)`)
	instructionPosixPathRe    = regexp.MustCompile(`(?:/Users/[^/\s"'` + "`" + `]+|/home/[^/\s"'` + "`" + `]+|/(?:private/)?tmp|/private/var|/var/(?:lib|folders))(?:/[^\s"'` + "`" + `<>]*)?`)
	instructionWinPathRe      = regexp.MustCompile(`[A-Za-z]:\\Users\\[^\s"'` + "`" + `<>]*`)
)

type messageActivityIdentity struct {
	callIDs         map[string]struct{}
	callActivityIDs map[string][]string
	instructions    *roomagent.RuntimeHistoryInstructions
	providerKind    string
	reason          string
	recordedTurns   map[string]struct{}
	status          httpapi.MessageActivityLogStatus
	turnIDs         map[string]struct{}
}

// MessageActivityOptions configures optional fields included in MessageActivityLog.
type MessageActivityOptions struct {
	IncludeInstructions bool
}

type messageActivityHistoryReader interface {
	ReadRuntimeHistory(
		context.Context,
		roomagent.RuntimeContextTarget,
		roomagent.RuntimeHistoryReadOptions,
	) (roomagent.RuntimeHistory, error)
}

// runActivitySource is the Run whose native history an activity log reads.
type runActivitySource struct {
	runID        string
	contextKey   string
	tenantID     string
	agentActorID string
	eventOrdinal int64
}

func (s *Service) loadMessageActivityIDs(ctx context.Context, localRunID string, through int64) (map[string]int64, bool, error) {
	activityOrdinals := make(map[string]int64)
	after := int64(0)
	for after < through {
		rows, err := s.queries.ListPublishedRuntimeActivityIDs(ctx, store.ListPublishedRuntimeActivityIDsParams{
			LocalRunID: localRunID, AfterOrdinal: after, PublishedThroughOrdinal: through, ResultLimit: messageActivityPageLimit,
		})
		if err != nil {
			return nil, false, err
		}
		if len(rows) == 0 {
			break
		}
		for _, row := range rows {
			// Preserve the earliest (MIN) event_ordinal per activity_id so
			// cross-operation call ID reuse consumes activities in exact
			// publication order rather than lexicographical operation_id order (P1-3).
			if prev, exists := activityOrdinals[row.ActivityID]; !exists || row.EventOrdinal < prev {
				activityOrdinals[row.ActivityID] = row.EventOrdinal
			}
			if len(activityOrdinals) > messageActivityRecordLimit {
				return activityOrdinals, true, nil
			}
		}
		next := rows[len(rows)-1].EventOrdinal
		if next <= after {
			break
		}
		after = next
	}
	return activityOrdinals, false, nil
}

// findMessageActivityIdentity finds the native records of a Run: the tool
// calls behind its published activities, and the turns those calls or the
// Run's own recorded turns belong to. A recorded turn links only when the
// Runtime stamps its native records with the same ID.
func findMessageActivityIdentity(
	ctx context.Context,
	historyReader messageActivityHistoryReader,
	target roomagent.RuntimeContextTarget,
	activityIDs map[string]struct{},
	runTurnIDs []string,
	operationIDs []string,
) (messageActivityIdentity, error) {
	activityOrdinals := make(map[string]int64, len(activityIDs))
	for id := range activityIDs {
		activityOrdinals[id] = 0
	}
	return findMessageActivityIdentityWithOrdinals(ctx, historyReader, target, activityOrdinals, runTurnIDs, operationIDs)
}

func findMessageActivityIdentityWithOrdinals(
	ctx context.Context,
	historyReader messageActivityHistoryReader,
	target roomagent.RuntimeContextTarget,
	activityOrdinals map[string]int64,
	runTurnIDs []string,
	operationIDs []string,
) (messageActivityIdentity, error) {
	recordedTurns := make(map[string]struct{}, len(runTurnIDs))
	for _, turnID := range runTurnIDs {
		if turnID != "" {
			recordedTurns[turnID] = struct{}{}
		}
	}
	hasRecordedTurns := len(recordedTurns) > 0
	identity := messageActivityIdentity{
		callIDs:         map[string]struct{}{},
		callActivityIDs: map[string][]string{},
		recordedTurns:   recordedTurns,
		status:          httpapi.MessageActivityLogStatusAvailable,
		turnIDs:         map[string]struct{}{},
	}
	cursor, seen := "", map[string]struct{}{}
	for pages := 0; pages < maxMessageActivityHistoryPages; pages++ {
		if err := ctx.Err(); err != nil {
			return messageActivityIdentity{}, err
		}
		limit := messageActivityPageLimit
		options := roomagent.RuntimeHistoryReadOptions{Limit: &limit}
		if cursor != "" {
			options.Cursor = &cursor
		}
		page, err := historyReader.ReadRuntimeHistory(ctx, target, options)
		if err != nil {
			return messageActivityIdentity{}, err
		}
		identity.providerKind = fallbackProviderKind(page.ProviderKind)
		identity.status = messageActivityStatus(page.Status)
		identity.reason = page.Reason
		if identity.instructions == nil && page.Instructions != nil {
			identity.instructions = page.Instructions
		}
		if identity.status != httpapi.MessageActivityLogStatusAvailable {
			return identity, nil
		}
		for _, record := range page.Records {
			_, inRecordedTurns := recordedTurns[record.TurnID]
			if inRecordedTurns && record.TurnID != "" {
				identity.turnIDs[record.TurnID] = struct{}{}
			}
			// P0-1: When authoritative recordedTurns exist, they form a hard
			// boundary: a reused callID on another turn must never expand
			// identity.turnIDs or bind that unauthorized turn.
			if hasRecordedTurns && record.TurnID != "" && !inRecordedTurns {
				continue
			}
			for _, callID := range recordToolCallIDs(record) {
				matchedActivities := matchingActivityIDsForCallID(callID, activityOrdinals, operationIDs)
				if len(matchedActivities) > 0 {
					identity.callIDs[callID] = struct{}{}
					if _, exists := identity.callActivityIDs[callID]; !exists {
						identity.callActivityIDs[callID] = matchedActivities
					}
				}
				if !hasRecordedTurns {
					if _, exact := identity.callIDs[callID]; exact && record.TurnID != "" {
						identity.turnIDs[record.TurnID] = struct{}{}
					}
				}
			}
		}
		if page.PreviousCursor == "" {
			return identity, nil
		}
		if _, duplicate := seen[page.PreviousCursor]; duplicate {
			return identity, nil
		}
		seen[page.PreviousCursor] = struct{}{}
		cursor = page.PreviousCursor
	}
	return identity, nil
}

func readMessageActivityRecords(
	ctx context.Context,
	historyReader messageActivityHistoryReader,
	target roomagent.RuntimeContextTarget,
	identity messageActivityIdentity,
) ([]roomagent.RuntimeHistoryRecord, bool, error) {
	records := make([]roomagent.RuntimeHistoryRecord, 0)
	cursor, seen := "", map[string]struct{}{}
	oldestLoaded := int(^uint(0) >> 1)
	oldestSelected := oldestLoaded
	truncated := false
	for pages := 0; pages < maxMessageActivityHistoryPages; pages++ {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		limit := messageActivityPageLimit
		options := roomagent.RuntimeHistoryReadOptions{Limit: &limit}
		if cursor != "" {
			options.Cursor = &cursor
		}
		page, err := historyReader.ReadRuntimeHistory(ctx, target, options)
		if err != nil {
			return nil, false, err
		}
		if messageActivityStatus(page.Status) != httpapi.MessageActivityLogStatusAvailable {
			return nil, false, errors.New("Runtime history became unavailable")
		}
		for _, record := range page.Records {
			if record.Ordinal < oldestLoaded {
				oldestLoaded = record.Ordinal
			}
			if len(identity.recordedTurns) > 0 && record.TurnID != "" {
				if _, authorized := identity.recordedTurns[record.TurnID]; !authorized {
					continue
				}
			}
			if !messageActivityRecordMatches(record, identity.callIDs, identity.turnIDs) {
				continue
			}
			records = append(records, record)
			if record.Ordinal < oldestSelected {
				oldestSelected = record.Ordinal
			}
		}
		if len(records) > messageActivityRecordLimit {
			sort.Slice(records, func(i, j int) bool { return records[i].Ordinal < records[j].Ordinal })
			return records[len(records)-messageActivityRecordLimit:], true, nil
		}
		completeNativeTurn := len(identity.turnIDs) == 1 && len(records) > 0 && oldestLoaded < oldestSelected
		if completeNativeTurn || page.PreviousCursor == "" {
			break
		}
		if _, duplicate := seen[page.PreviousCursor]; duplicate {
			break
		}
		seen[page.PreviousCursor] = struct{}{}
		cursor = page.PreviousCursor
		if pages+1 == maxMessageActivityHistoryPages {
			truncated = true
		}
	}
	sort.Slice(records, func(i, j int) bool { return records[i].Ordinal < records[j].Ordinal })
	return records, truncated, nil
}

// messageActivityRecordMatches selects a Run's records: those of its turns,
// and linked calls a Runtime wrote without a turn ID, as a Codex Daemon that
// does not carry the turn forward does. A linked call stamped with another
// turn stays out.
func messageActivityRecordMatches(
	record roomagent.RuntimeHistoryRecord,
	callIDs map[string]struct{},
	turnIDs map[string]struct{},
) bool {
	if _, turn := turnIDs[record.TurnID]; turn && record.TurnID != "" {
		return true
	}
	if len(turnIDs) > 0 && record.TurnID != "" {
		return false
	}
	for _, callID := range recordToolCallIDs(record) {
		if _, call := callIDs[callID]; call {
			return true
		}
	}
	return false
}

// recordToolCallIDs returns every native tool call ID present on a sanitized
// history record, including multi-call assistant content blocks (Claude/Pi)
// and Antigravity planner tool_calls.
func recordToolCallIDs(record roomagent.RuntimeHistoryRecord) []string {
	var ids []string
	seen := map[string]struct{}{}
	add := func(value any) {
		id, ok := value.(string)
		if !ok || id == "" {
			return
		}
		if _, exists := seen[id]; exists {
			return
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	add(record.ToolCallID)
	native := record.NativeRecord
	if native == nil {
		return ids
	}
	add(native["tool_call_id"])
	if toolCalls, ok := native["tool_calls"].([]any); ok {
		for _, item := range toolCalls {
			if call, ok := item.(map[string]any); ok {
				add(call["id"])
			}
		}
	}
	if message, ok := native["message"].(map[string]any); ok {
		if content, ok := message["content"].([]any); ok {
			for _, item := range content {
				block, ok := item.(map[string]any)
				if !ok {
					continue
				}
				blockType, _ := block["type"].(string)
				switch blockType {
				case "tool_use", "server_tool_use", "toolCall":
					add(block["id"])
				case "tool_result":
					if id, ok := block["tool_use_id"].(string); ok && id != "" {
						add(id)
					} else {
						add(block["id"])
					}
				default:
					if len(blockType) > len("_tool_result") && blockType[len(blockType)-len("_tool_result"):] == "_tool_result" {
						if id, ok := block["tool_use_id"].(string); ok && id != "" {
							add(id)
						} else {
							add(block["id"])
						}
					}
				}
			}
		}
	}
	return ids
}

// matchingActivityIDsForCallID returns every published activity ID that
// correlates with callID across direct IDs, legacy native hashes, and Local
// Computer operation hashes (including Pi and Antigravity adapter-hashed IDs),
// ordered strictly by earliest published event_ordinal ascending (P1-3).
func matchingActivityIDsForCallID(callID string, activityOrdinals map[string]int64, operationIDs []string) []string {
	if callID == "" || len(activityOrdinals) == 0 {
		return nil
	}
	var matched []string
	seen := map[string]struct{}{}
	add := func(id string) {
		if _, found := activityOrdinals[id]; !found {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		matched = append(matched, id)
	}
	rawDigest := sha256.Sum256([]byte(callID))
	rawHex := hex.EncodeToString(rawDigest[:])
	add("native-" + rawHex)
	candidates := [...]string{
		callID,
		"pi-call-" + rawHex,
		"antigravity-call-" + rawHex,
	}
	for _, candidate := range candidates {
		add(candidate)
		for _, operationID := range operationIDs {
			localDigest := sha256.Sum256([]byte(operationID + "\x00" + candidate))
			add("activity-" + hex.EncodeToString(localDigest[:16]))
		}
	}
	if len(matched) > 1 {
		sort.SliceStable(matched, func(i, j int) bool {
			ordI := activityOrdinals[matched[i]]
			ordJ := activityOrdinals[matched[j]]
			if ordI != ordJ {
				return ordI < ordJ
			}
			return matched[i] < matched[j]
		})
	}
	return matched
}

func distinctRecordTurnCount(records []roomagent.RuntimeHistoryRecord) int {
	turns := map[string]struct{}{}
	for _, rec := range records {
		if rec.TurnID != "" {
			turns[rec.TurnID] = struct{}{}
		}
	}
	return len(turns)
}

const maxMessageActivityCallActivityIDs = 256

type toolCallScopeKey struct {
	turnID          string
	parentToolUseID string
	callID          string
}

type activeToolCallBinding struct {
	scope      toolCallScopeKey
	activityID string
}

type activityBindingSlot struct {
	callID     string
	activityID string
}

type pendingResultSlot struct {
	scope toolCallScopeKey
	slot  *activityBindingSlot
}

type plannedActivityRecord struct {
	record           roomagent.RuntimeHistoryRecord
	compound         bool
	scalarSlot       *activityBindingSlot
	correlationSlots []*activityBindingSlot
}

type recordToolCallEntry struct {
	callID          string
	turnID          string
	parentToolUseID string
	isResult        bool
}

type activityCorrelationState struct {
	callActivityIDs map[string][]string
	callOccurrence  map[string]int
	activeByScope   map[toolCallScopeKey]string
	activeHistory   map[string][]activeToolCallBinding
	pendingResults  []pendingResultSlot
}

func newActivityCorrelationState(callActivityIDs map[string][]string) *activityCorrelationState {
	return &activityCorrelationState{
		callActivityIDs: callActivityIDs,
		callOccurrence:  map[string]int{},
		activeByScope:   map[toolCallScopeKey]string{},
		activeHistory:   map[string][]activeToolCallBinding{},
	}
}

func mapStringField(obj map[string]any, key string) string {
	if obj == nil {
		return ""
	}
	v, _ := obj[key].(string)
	return v
}

func isRowLevelTurnID(record roomagent.RuntimeHistoryRecord) bool {
	turn := record.TurnID
	if turn == "" || record.NativeRecord == nil {
		return false
	}
	native := record.NativeRecord
	nativeType := mapStringField(native, "type")
	switch nativeType {
	case "message":
		return turn == mapStringField(native, "id")
	case "assistant", "user":
		return turn == mapStringField(native, "uuid")
	case "PLANNER_RESPONSE", "GENERIC":
		switch step := native["step_index"].(type) {
		case int:
			return turn == fmt.Sprintf("step-%d", step)
		case int64:
			return turn == fmt.Sprintf("step-%d", step)
		case float64:
			return turn == fmt.Sprintf("step-%d", int64(step))
		default:
			return turn == fmt.Sprintf("ordinal-%d", record.Ordinal)
		}
	default:
		return false
	}
}

// recordToolScope extracts (turn_id, parent_tool_use_id) matching the frontend
// native-activity-records toolScope semantics so interleaved calls across turns
// or parent/sub-agent scopes never overwrite each other's active binding (P1-1).
func recordToolScope(record roomagent.RuntimeHistoryRecord, block map[string]any) (string, string) {
	native := record.NativeRecord
	var payload map[string]any
	var message map[string]any
	if native != nil {
		payload, _ = native["payload"].(map[string]any)
		message, _ = native["message"].(map[string]any)
	}
	turnID := mapStringField(block, "turn_id")
	if turnID == "" && record.TurnID != "" && !isRowLevelTurnID(record) {
		turnID = record.TurnID
	}
	if turnID == "" {
		turnID = mapStringField(payload, "turn_id")
	}
	if turnID == "" {
		turnID = mapStringField(message, "turn_id")
	}
	if turnID == "" {
		turnID = mapStringField(native, "turn_id")
	}

	parentID := ""
	for _, obj := range []map[string]any{block, native, payload, message} {
		if obj == nil {
			continue
		}
		raw, exists := obj["parent_tool_use_id"]
		if !exists {
			continue
		}
		if raw == nil {
			parentID = ""
			break
		}
		if s, ok := raw.(string); ok && s != "" {
			parentID = s
			break
		}
	}
	return turnID, parentID
}

func scopesCompatible(left, right toolCallScopeKey) bool {
	if left.callID != right.callID || left.parentToolUseID != right.parentToolUseID {
		return false
	}
	if left.turnID != "" && right.turnID != "" && left.turnID != right.turnID {
		return false
	}
	return true
}

func (st *activityCorrelationState) nextActivityID(callID string) string {
	matches := st.callActivityIDs[callID]
	if len(matches) == 0 {
		return ""
	}
	index := st.callOccurrence[callID]
	st.callOccurrence[callID] = index + 1
	if index >= len(matches) {
		index = len(matches) - 1
	}
	return matches[index]
}

// resolveSlot binds a tool_call immediately (and backfills any earlier
// out-of-order tool_result stashed under a matching scope), or stashes an
// out-of-order tool_result slot until a matching tool_call arrives or pure
// orphans are finalized at the end of the pass (Round-7 P1).
func (st *activityCorrelationState) resolveSlot(entry recordToolCallEntry) *activityBindingSlot {
	if len(st.callActivityIDs) == 0 || entry.callID == "" {
		return nil
	}
	if len(st.callActivityIDs[entry.callID]) == 0 {
		return nil
	}
	scope := toolCallScopeKey{
		turnID:          entry.turnID,
		parentToolUseID: entry.parentToolUseID,
		callID:          entry.callID,
	}
	if !entry.isResult {
		actID := st.nextActivityID(entry.callID)
		st.activeByScope[scope] = actID
		st.activeHistory[entry.callID] = append(st.activeHistory[entry.callID], activeToolCallBinding{
			scope:      scope,
			activityID: actID,
		})
		if len(st.pendingResults) > 0 {
			// FIFO pop ONLY the first matching pending out-of-order result:
			// prefer an exact (turn_id, parent_tool_use_id, call_id) match first,
			// then fall back to the first compatible turn-missing match so
			// multiple same-scope out-of-order retries consume 1:1 in order (Round-8 P1).
			matchIdx := -1
			for i, pending := range st.pendingResults {
				if pending.scope == scope {
					matchIdx = i
					break
				}
			}
			if matchIdx < 0 {
				for i, pending := range st.pendingResults {
					if scopesCompatible(pending.scope, scope) {
						matchIdx = i
						break
					}
				}
			}
			if matchIdx >= 0 {
				st.pendingResults[matchIdx].slot.activityID = actID
				st.pendingResults = append(st.pendingResults[:matchIdx], st.pendingResults[matchIdx+1:]...)
			}
		}
		return &activityBindingSlot{callID: entry.callID, activityID: actID}
	}
	// Match tool_result strictly by (turn_id, parent_tool_use_id, call_id).
	if active, ok := st.activeByScope[scope]; ok {
		return &activityBindingSlot{callID: entry.callID, activityID: active}
	}
	// Fall back only when turn_id is missing on one side while parent matches.
	history := st.activeHistory[entry.callID]
	for i := len(history) - 1; i >= 0; i-- {
		if scopesCompatible(history[i].scope, scope) {
			return &activityBindingSlot{callID: entry.callID, activityID: history[i].activityID}
		}
	}
	// Out-of-order result with no preceding matching tool_call yet: stash slot
	// for backfill when the first matching tool_call arrives (or orphan allocation).
	slot := &activityBindingSlot{callID: entry.callID}
	st.pendingResults = append(st.pendingResults, pendingResultSlot{scope: scope, slot: slot})
	return slot
}

// finalizePendingOrphans assigns remaining unconsumed activity IDs to pure
// orphan tool_results (whose tool_call was never present in the page) in FIFO
// order so distinct or repeated same-scope orphan results never alias onto one ID.
func (st *activityCorrelationState) finalizePendingOrphans() {
	for _, pending := range st.pendingResults {
		pending.slot.activityID = st.nextActivityID(pending.scope.callID)
	}
	st.pendingResults = nil
}

func toolCallEntryFromContentBlock(
	record roomagent.RuntimeHistoryRecord,
	block map[string]any,
) (recordToolCallEntry, bool) {
	blockType := mapStringField(block, "type")
	switch blockType {
	case "tool_use", "server_tool_use", "toolCall":
		id := mapStringField(block, "id")
		if id == "" {
			return recordToolCallEntry{}, false
		}
		turnID, parentID := recordToolScope(record, block)
		return recordToolCallEntry{
			callID:          id,
			turnID:          turnID,
			parentToolUseID: parentID,
			isResult:        false,
		}, true
	case "tool_result":
		id := mapStringField(block, "tool_use_id")
		if id == "" {
			id = mapStringField(block, "id")
		}
		if id == "" {
			return recordToolCallEntry{}, false
		}
		turnID, parentID := recordToolScope(record, block)
		return recordToolCallEntry{
			callID:          id,
			turnID:          turnID,
			parentToolUseID: parentID,
			isResult:        true,
		}, true
	default:
		if len(blockType) > len("_tool_result") && blockType[len(blockType)-len("_tool_result"):] == "_tool_result" {
			id := mapStringField(block, "tool_use_id")
			if id == "" {
				id = mapStringField(block, "id")
			}
			if id == "" {
				return recordToolCallEntry{}, false
			}
			turnID, parentID := recordToolScope(record, block)
			return recordToolCallEntry{
				callID:          id,
				turnID:          turnID,
				parentToolUseID: parentID,
				isResult:        true,
			}, true
		}
		return recordToolCallEntry{}, false
	}
}

func shallowCopyMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func copyPlannerContinuationNative(src map[string]any, calls []any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		switch k {
		case "content", "text", "thinking", "summary", "reasoning", "tool_calls":
			continue
		default:
			dst[k] = v
		}
	}
	dst["tool_calls"] = calls
	return dst
}

func planCompoundRecords(
	record roomagent.RuntimeHistoryRecord,
	st *activityCorrelationState,
) ([]plannedActivityRecord, bool) {
	native := record.NativeRecord
	if native == nil {
		return nil, false
	}
	// Format A: Antigravity PLANNER_RESPONSE with tool_calls array.
	if mapStringField(native, "type") == "PLANNER_RESPONSE" {
		toolCalls, ok := native["tool_calls"].([]any)
		if !ok || len(toolCalls) == 0 {
			return nil, false
		}
		type plannerChunk struct {
			calls       []any
			slots       []*activityBindingSlot
			firstCallID string
		}
		var chunks []plannerChunk
		cur := plannerChunk{}
		for _, item := range toolCalls {
			call, _ := item.(map[string]any)
			var slot *activityBindingSlot
			callID := ""
			if call != nil {
				callID = mapStringField(call, "id")
				if callID != "" {
					turnID, parentID := recordToolScope(record, call)
					slot = st.resolveSlot(recordToolCallEntry{
						callID:          callID,
						turnID:          turnID,
						parentToolUseID: parentID,
						isResult:        false,
					})
				}
			}
			// Keep native blocks and call_activity_ids chunked together <= 256.
			if slot != nil && len(cur.slots) >= maxMessageActivityCallActivityIDs {
				chunks = append(chunks, cur)
				cur = plannerChunk{}
			}
			if cur.firstCallID == "" && callID != "" {
				cur.firstCallID = callID
			}
			cur.calls = append(cur.calls, item)
			if slot != nil {
				cur.slots = append(cur.slots, slot)
			}
		}
		if len(cur.calls) > 0 {
			chunks = append(chunks, cur)
		}
		if len(chunks) <= 1 {
			var slots []*activityBindingSlot
			if len(chunks) == 1 {
				slots = chunks[0].slots
			}
			return []plannedActivityRecord{{
				record:           record,
				compound:         true,
				correlationSlots: slots,
			}}, true
		}
		out := make([]plannedActivityRecord, 0, len(chunks))
		for idx, ch := range chunks {
			chunkRec := record
			if idx == 0 {
				nativeCopy := shallowCopyMap(native)
				nativeCopy["tool_calls"] = ch.calls
				chunkRec.NativeRecord = nativeCopy
			} else {
				chunkRec.NativeRecord = copyPlannerContinuationNative(native, ch.calls)
				chunkRec.RedactedFields = nil
			}
			chunkRec.ToolCallID = ch.firstCallID
			out = append(out, plannedActivityRecord{
				record:           chunkRec,
				compound:         true,
				correlationSlots: ch.slots,
			})
		}
		return out, true
	}

	// Format B: Claude / Pi message.content blocks array.
	message, ok := native["message"].(map[string]any)
	if !ok {
		return nil, false
	}
	content, ok := message["content"].([]any)
	if !ok || len(content) == 0 {
		return nil, false
	}
	hasToolBlock := false
	for _, item := range content {
		block, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if _, isTool := toolCallEntryFromContentBlock(record, block); isTool {
			hasToolBlock = true
			break
		}
	}
	if !hasToolBlock {
		return nil, false
	}

	type contentChunk struct {
		blocks      []any
		slots       []*activityBindingSlot
		firstCallID string
	}
	var chunks []contentChunk
	cur := contentChunk{}
	for _, item := range content {
		block, _ := item.(map[string]any)
		var slot *activityBindingSlot
		callID := ""
		if block != nil {
			if entry, isTool := toolCallEntryFromContentBlock(record, block); isTool {
				callID = entry.callID
				slot = st.resolveSlot(entry)
			}
		}
		if slot != nil && len(cur.slots) >= maxMessageActivityCallActivityIDs {
			chunks = append(chunks, cur)
			cur = contentChunk{}
		}
		if cur.firstCallID == "" && callID != "" {
			cur.firstCallID = callID
		}
		cur.blocks = append(cur.blocks, item)
		if slot != nil {
			cur.slots = append(cur.slots, slot)
		}
	}
	if len(cur.blocks) > 0 {
		chunks = append(chunks, cur)
	}
	if len(chunks) <= 1 {
		var slots []*activityBindingSlot
		if len(chunks) == 1 {
			slots = chunks[0].slots
		}
		return []plannedActivityRecord{{
			record:           record,
			compound:         true,
			correlationSlots: slots,
		}}, true
	}
	out := make([]plannedActivityRecord, 0, len(chunks))
	for idx, ch := range chunks {
		chunkRec := record
		msgCopy := shallowCopyMap(message)
		msgCopy["content"] = ch.blocks
		nativeCopy := shallowCopyMap(native)
		nativeCopy["message"] = msgCopy
		chunkRec.NativeRecord = nativeCopy
		if idx > 0 {
			chunkRec.RedactedFields = nil
		}
		chunkRec.ToolCallID = ch.firstCallID
		out = append(out, plannedActivityRecord{
			record:           chunkRec,
			compound:         true,
			correlationSlots: ch.slots,
		})
	}
	return out, true
}

func planRecordModels(
	record roomagent.RuntimeHistoryRecord,
	st *activityCorrelationState,
) []plannedActivityRecord {
	switch record.Category {
	case "provider_event", "usage", "compaction", "reasoning":
		return []plannedActivityRecord{{record: record}}
	}
	if planned, handled := planCompoundRecords(record, st); handled {
		return planned
	}
	if record.Category != "tool_call" && record.Category != "tool_result" {
		return []plannedActivityRecord{{record: record}}
	}
	callID := record.ToolCallID
	if callID == "" && record.NativeRecord != nil {
		callID = mapStringField(record.NativeRecord, "tool_call_id")
	}
	if callID == "" {
		return []plannedActivityRecord{{record: record}}
	}
	turnID, parentID := recordToolScope(record, nil)
	slot := st.resolveSlot(recordToolCallEntry{
		callID:          callID,
		turnID:          turnID,
		parentToolUseID: parentID,
		isResult:        record.Category == "tool_result",
	})
	return []plannedActivityRecord{{
		record:     record,
		scalarSlot: slot,
	}}
}

func materializePlannedRecord(planned plannedActivityRecord) httpapi.MessageActivityRecord {
	if !planned.compound {
		actID := ""
		if planned.scalarSlot != nil {
			actID = planned.scalarSlot.activityID
		}
		return messageActivityRecordModel(planned.record, actID, nil)
	}
	corrs := make([]httpapi.MessageActivityCallActivityId, 0, len(planned.correlationSlots))
	for _, slot := range planned.correlationSlots {
		if slot == nil || slot.activityID == "" {
			continue
		}
		corrs = append(corrs, httpapi.MessageActivityCallActivityId{
			CallId:     slot.callID,
			ActivityId: slot.activityID,
		})
	}
	scalar := ""
	if len(corrs) == 1 && planned.record.ToolCallID == corrs[0].CallId {
		scalar = corrs[0].ActivityId
	}
	return messageActivityRecordModel(planned.record, scalar, corrs)
}

func messageActivityLogFromIdentity(
	identity messageActivityIdentity,
	records []roomagent.RuntimeHistoryRecord,
	truncated bool,
	includeInstructions bool,
	runID string,
) httpapi.MessageActivityLog {
	model := httpapi.MessageActivityLog{
		Status: identity.status, ProviderKind: fallbackProviderKind(identity.providerKind),
		HasNativeTurn: len(identity.turnIDs) > 0, Truncated: truncated,
		Records: make([]httpapi.MessageActivityRecord, 0, len(records)),
	}
	if runID != "" {
		model.RunId = stringPointer(runID)
	}
	if identity.reason != "" {
		model.Reason = stringPointer(identity.reason)
	}
	// P0-1: Strictly gate instructions behind matched authorized records AND
	// fail-closed omit instructions whenever there is no authoritative turn
	// mapping and candidate records/turns span multiple turns.
	ambiguousMultiTurnWithoutAuthority := len(identity.recordedTurns) == 0 &&
		(len(identity.turnIDs) > 1 || distinctRecordTurnCount(records) > 1)
	if includeInstructions &&
		identity.status == httpapi.MessageActivityLogStatusAvailable &&
		len(records) > 0 &&
		identity.instructions != nil &&
		!ambiguousMultiTurnWithoutAuthority {
		model.Instructions = messageActivityInstructionsModel(*identity.instructions, records)
	}
	corrState := newActivityCorrelationState(identity.callActivityIDs)
	planned := make([]plannedActivityRecord, 0, len(records))
	for _, record := range records {
		expanded := planRecordModels(record, corrState)
		remaining := messageActivityRecordLimit - len(planned)
		if remaining <= 0 {
			model.Truncated = true
			break
		}
		if len(expanded) > remaining {
			planned = append(planned, expanded[:remaining]...)
			model.Truncated = true
			break
		}
		planned = append(planned, expanded...)
	}
	corrState.finalizePendingOrphans()
	for _, item := range planned {
		model.Records = append(model.Records, materializePlannedRecord(item))
	}
	return model
}

func isSessionBaseInstructionBlock(block roomagent.RuntimeHistoryInstructionBlock) bool {
	if block.RecordOrdinal != 0 {
		return false
	}
	recordType := strings.ToLower(strings.TrimSpace(block.RecordType))
	field := strings.ToLower(strings.TrimSpace(block.Field))
	if field == "developer_message" || recordType == "response_item" {
		return false
	}
	if recordType == "session_meta" && (field == "base_instructions" || field == "") {
		return true
	}
	if recordType == "system_prompt" && (field == "system" || field == "base_instructions" || field == "") {
		return true
	}
	return false
}

func normalizeInstructionKey(key string) string {
	var out strings.Builder
	for i, r := range key {
		if i > 0 && r >= 'A' && r <= 'Z' {
			out.WriteByte('_')
		}
		if r == '-' || r == ' ' {
			out.WriteByte('_')
		} else {
			out.WriteRune(r)
		}
	}
	return strings.ToLower(strings.TrimSpace(out.String()))
}

func isInstructionNumericTokenCountMap(value any) bool {
	m, ok := value.(map[string]any)
	if !ok || len(m) == 0 {
		return false
	}
	for k, v := range m {
		nk := normalizeInstructionKey(k)
		switch nk {
		case "input", "output", "cache_read", "cache_write", "reasoning",
			"input_tokens", "output_tokens", "total_tokens", "pre_tokens",
			"post_tokens", "cached_input_tokens", "reasoning_output_tokens":
			if _, isFloat := v.(float64); !isFloat {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func isInstructionSecretKeyValue(key string, value any) bool {
	normalized := normalizeInstructionKey(key)
	switch normalized {
	case "credentials_redacted", "redacted":
		_, isBool := value.(bool)
		return !isBool
	case "redacted_fields":
		_, isSlice := value.([]any)
		return !isSlice
	case "tokens", "input_tokens", "output_tokens", "total_tokens",
		"pre_tokens", "post_tokens", "tokens_before", "tokens_after",
		"cached_input_tokens", "reasoning_output_tokens",
		"token_count", "token_counts", "token_usage", "last_token_usage", "total_token_usage":
		if _, isFloat := value.(float64); isFloat {
			return false
		}
		if isInstructionNumericTokenCountMap(value) {
			return false
		}
		return true
	}
	for _, needle := range []string{
		"authorization", "cookie", "secret", "password", "passwd", "passphrase",
		"private_key", "api_key", "apikey", "access_key", "signing_key",
		"encryption_key", "master_key", "credential", "jwt", "token",
	} {
		if strings.Contains(normalized, needle) {
			return true
		}
	}
	return false
}

type instructionJSONCandidate struct {
	start      int
	end        int
	childStart int
}

type instructionJSONScanFrame struct {
	kind           byte
	pos            int
	candidateStart int
	firstNonWs     byte
	hasColon       bool
	valid          bool
}

// findInstructionJSONCandidates performs a strictly O(n) append-only post-order
// flat-index stack scan with zero per-frame child copying and inner-candidate
// fallback (P1-4).
func findInstructionJSONCandidates(text string) []instructionJSONCandidate {
	var stack []instructionJSONScanFrame
	var candidates []instructionJSONCandidate
	inString := false
	escape := false
	for i := 0; i < len(text); i++ {
		ch := text[i]
		if inString {
			if escape {
				escape = false
			} else if ch == '\\' {
				escape = true
			} else if ch == '"' {
				inString = false
			} else if ch == '\n' || ch == '\r' {
				inString = false
				escape = false
				if len(stack) > 0 {
					stack[len(stack)-1].valid = false
				}
			}
			continue
		}
		if len(stack) > 0 && ch == '"' {
			if stack[len(stack)-1].firstNonWs == 0 {
				stack[len(stack)-1].firstNonWs = '"'
			}
			inString = true
			continue
		}
		switch ch {
		case '{', '[':
			if len(stack) > 0 && stack[len(stack)-1].firstNonWs == 0 {
				stack[len(stack)-1].firstNonWs = ch
			}
			stack = append(stack, instructionJSONScanFrame{
				kind:           ch,
				pos:            i,
				candidateStart: len(candidates),
				valid:          true,
			})
		case '}':
			if len(stack) > 0 && stack[len(stack)-1].kind == '{' {
				frame := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				if frame.valid && frame.firstNonWs == '"' && frame.hasColon {
					candidates = append(candidates, instructionJSONCandidate{
						start:      frame.pos,
						end:        i,
						childStart: frame.candidateStart,
					})
				}
			}
		case ']':
			if len(stack) > 0 && stack[len(stack)-1].kind == '[' {
				stack = stack[:len(stack)-1]
			}
		case ':':
			if len(stack) > 0 && stack[len(stack)-1].kind == '{' {
				stack[len(stack)-1].hasColon = true
			}
		case ' ', '\t', '\n', '\r':
		default:
			if len(stack) > 0 && stack[len(stack)-1].firstNonWs == 0 {
				stack[len(stack)-1].firstNonWs = ch
			}
		}
	}
	return candidates
}

func redactEmbeddedInstructionJSONFragments(text string, depth int) (string, bool) {
	if depth >= maxEmbeddedJSONDepth {
		trimmed := strings.TrimSpace(text)
		if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') {
			return "[TRUNCATED_DEPTH]", true
		}
		return text, false
	}
	truncatedPrefix := false
	work := text
	if len(work) > maxEmbeddedJSONScanBytes {
		work, _ = truncateUTF8Bytes(work, maxEmbeddedJSONScanBytes)
		truncatedPrefix = true
	}
	trimmed := strings.TrimSpace(work)
	if len(trimmed) >= 2 && (trimmed[0] == '{' || trimmed[0] == '[') {
		var parsed any
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
			if encoded, err := json.Marshal(redactInstructionJSONValue(parsed, depth+1)); err == nil {
				return string(encoded), true
			}
		}
	}
	if !strings.ContainsRune(work, '{') {
		return work, truncatedPrefix
	}
	candidates := findInstructionJSONCandidates(work)
	if len(candidates) == 0 {
		return work, truncatedPrefix
	}
	var out strings.Builder
	cursor := 0
	fragments := 0
	attempts := 0
	parsedBytes := 0
	budgetExceeded := false

	workStack := make([]int, 0, 16)
	pushDirectRange := func(lo, hi int) {
		for k := hi; k >= lo; {
			workStack = append(workStack, k)
			k = candidates[k].childStart - 1
		}
	}
	pushDirectRange(0, len(candidates)-1)

	for len(workStack) > 0 {
		idx := workStack[len(workStack)-1]
		workStack = workStack[:len(workStack)-1]
		cand := candidates[idx]
		if cand.start < cursor {
			continue
		}
		sliceLen := cand.end + 1 - cand.start
		if fragments >= maxEmbeddedJSONFragments ||
			attempts >= maxEmbeddedJSONAttempts ||
			parsedBytes+sliceLen > maxEmbeddedJSONBudgetBytes {
			if fragments < maxEmbeddedJSONFragments &&
				attempts < maxEmbeddedJSONAttempts &&
				sliceLen > maxEmbeddedJSONBudgetBytes &&
				cand.childStart < idx {
				attempts++
				pushDirectRange(cand.childStart, idx-1)
				continue
			}
			out.WriteString(work[cursor:cand.start])
			out.WriteString("\n...[TRUNCATED]")
			cursor = len(work)
			budgetExceeded = true
			break
		}
		attempts++
		parsedBytes += sliceLen
		var parsed any
		if err := json.Unmarshal([]byte(work[cand.start:cand.end+1]), &parsed); err == nil {
			if encoded, err := json.Marshal(redactInstructionJSONValue(parsed, depth+1)); err == nil {
				out.WriteString(work[cursor:cand.start])
				out.Write(encoded)
				cursor = cand.end + 1
				fragments++
				continue
			}
		}
		if cand.childStart < idx {
			pushDirectRange(cand.childStart, idx-1)
		}
	}
	if cursor == 0 && !budgetExceeded {
		return work, truncatedPrefix
	}
	if !budgetExceeded {
		out.WriteString(work[cursor:])
	}
	return out.String(), false
}

func redactInstructionJSONValue(value any, depth int) any {
	if depth > 16 {
		return "[TRUNCATED_DEPTH]"
	}
	switch typed := value.(type) {
	case string:
		return redactMessageActivityInstructionTextDepth(typed, depth)
	case []any:
		out := make([]any, len(typed))
		for i, item := range typed {
			out[i] = redactInstructionJSONValue(item, depth+1)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(typed))
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			v := typed[k]
			scrubbedKey := redactPlainInstructionText(k)
			safeKey := scrubbedKey
			if _, exists := out[safeKey]; exists {
				safeKey = fmt.Sprintf("%s#%d", scrubbedKey, len(out))
			}
			if scrubbedKey != k || isInstructionSecretKeyValue(k, v) {
				out[safeKey] = "[REDACTED]"
			} else {
				out[safeKey] = redactInstructionJSONValue(v, depth+1)
			}
		}
		return out
	default:
		return value
	}
}

func redactPlainInstructionText(text string) string {
	out := instructionPEMRe.ReplaceAllString(text, "[REDACTED_PRIVATE_KEY]")
	out = instructionPEMTruncRe.ReplaceAllString(out, "[REDACTED_PRIVATE_KEY]")
	out = instructionJSONSecretRe.ReplaceAllStringFunc(out, func(match string) string {
		sub := instructionJSONSecretRe.FindStringSubmatch(match)
		if len(sub) < 3 {
			return `"[REDACTED]":"[REDACTED]"`
		}
		key := sub[1]
		val := strings.TrimSpace(sub[2])
		nk := normalizeInstructionKey(key)
		if nk == "credentials_redacted" || nk == "redacted" || nk == "redacted_fields" {
			return match
		}
		if (nk == "tokens" || strings.HasSuffix(nk, "_tokens")) && strings.HasPrefix(val, "{") && strings.HasSuffix(val, "}") {
			var parsed any
			if json.Unmarshal([]byte(val), &parsed) == nil && isInstructionNumericTokenCountMap(parsed) {
				return match
			}
		}
		scrubbedKey := instructionLingerTokenRe.ReplaceAllString(key, "[REDACTED]")
		scrubbedKey = instructionVendorKeyRe.ReplaceAllString(scrubbedKey, "[REDACTED]")
		scrubbedKey = instructionAuthSchemeRe.ReplaceAllString(scrubbedKey, "$1 [REDACTED]")
		scrubbedKey = instructionJWTRe.ReplaceAllString(scrubbedKey, "[REDACTED]")
		return fmt.Sprintf("%q:%q", scrubbedKey, "[REDACTED]")
	})
	out = instructionHeaderSecretRe.ReplaceAllString(out, "$1: [REDACTED]")
	out = instructionAuthSchemeRe.ReplaceAllString(out, "$1 [REDACTED]")
	out = instructionLingerTokenRe.ReplaceAllString(out, "[REDACTED]")
	out = instructionJWTRe.ReplaceAllString(out, "[REDACTED]")
	out = instructionVendorKeyRe.ReplaceAllString(out, "[REDACTED]")
	out = instructionKVSecretRe.ReplaceAllStringFunc(out, func(match string) string {
		sub := instructionKVSecretRe.FindStringSubmatch(match)
		if len(sub) < 4 {
			return match
		}
		if strings.HasSuffix(sub[3], "[REDACTED]") && (strings.HasPrefix(strings.ToLower(sub[3]), "bearer ") || strings.HasPrefix(strings.ToLower(sub[3]), "basic ")) {
			return match
		}
		return sub[1] + sub[2] + "[REDACTED]"
	})
	out = instructionPosixPathRe.ReplaceAllString(out, "[REDACTED_PATH]")
	out = instructionWinPathRe.ReplaceAllString(out, "[REDACTED_PATH]")
	return out
}

func redactMessageActivityInstructionText(text string) string {
	return redactMessageActivityInstructionTextDepth(text, 0)
}

func redactMessageActivityInstructionTextDepth(text string, depth int) string {
	processed, done := redactEmbeddedInstructionJSONFragments(text, depth)
	if done {
		return processed
	}
	return redactPlainInstructionText(processed)
}

func truncateUTF8Bytes(value string, maxBytes int) (string, bool) {
	if len(value) <= maxBytes {
		return value, false
	}
	if maxBytes <= 0 {
		return "", true
	}
	const suffix = "\n...[TRUNCATED]"
	if maxBytes <= len(suffix) {
		end := maxBytes
		for end > 0 && !utf8.RuneStart(value[end]) {
			end--
		}
		return value[:end], true
	}
	end := maxBytes - len(suffix)
	for end > 0 && !utf8.RuneStart(value[end]) {
		end--
	}
	return value[:end] + suffix, true
}

func boolPointer(value bool) *bool {
	return &value
}

func messageActivityInstructionsModel(
	instructions roomagent.RuntimeHistoryInstructions,
	matchedRecords []roomagent.RuntimeHistoryRecord,
) *httpapi.MessageActivityInstructions {
	source := instructions.Source
	if source == "" {
		source = "unknown"
	}
	if instructions.Status != string(httpapi.MessageActivityInstructionsStatusAvailable) {
		out := &httpapi.MessageActivityInstructions{
			Status: httpapi.MessageActivityInstructionsStatusUnavailable,
			Source: source,
			Blocks: []httpapi.MessageActivityInstructionBlock{},
		}
		if instructions.Reason != "" {
			out.Reason = stringPointer(instructions.Reason)
		}
		return out
	}

	matchedOrdinals := make(map[int]struct{}, len(matchedRecords))
	for _, rec := range matchedRecords {
		matchedOrdinals[rec.Ordinal] = struct{}{}
	}

	filtered := make([]httpapi.MessageActivityInstructionBlock, 0, len(instructions.Blocks))
	usedBytes := 0
	truncated := false
	for _, block := range instructions.Blocks {
		// P0-1: Only allow blocks whose RecordOrdinal is explicitly in the
		// matched record set, plus the initial ordinal-0 session_meta /
		// system_prompt base instruction. Never allow an unmatched gap ordinal
		// inside [min, max].
		_, directMatch := matchedOrdinals[block.RecordOrdinal]
		if !directMatch && !isSessionBaseInstructionBlock(block) {
			continue
		}
		sanitized := redactMessageActivityInstructionText(block.Text)
		remaining := maxMessageActivityInstructionsBytes - usedBytes
		if remaining <= 0 {
			truncated = true
			break
		}
		clipped, wasClipped := truncateUTF8Bytes(sanitized, remaining)
		if wasClipped {
			truncated = true
		}
		usedBytes += len(clipped)
		filtered = append(filtered, httpapi.MessageActivityInstructionBlock{
			RecordOrdinal:  block.RecordOrdinal,
			RecordType:     block.RecordType,
			Field:          block.Field,
			ContentOrdinal: block.ContentOrdinal,
			Timestamp:      block.Timestamp,
			Text:           clipped,
		})
		if wasClipped {
			break
		}
	}

	if len(filtered) == 0 {
		return &httpapi.MessageActivityInstructions{
			Status: httpapi.MessageActivityInstructionsStatusUnavailable,
			Source: source,
			Reason: stringPointer("no_matched_turn_instructions"),
			Blocks: []httpapi.MessageActivityInstructionBlock{},
		}
	}

	out := &httpapi.MessageActivityInstructions{
		Status: httpapi.MessageActivityInstructionsStatusAvailable,
		Source: source,
		Blocks: filtered,
	}
	if truncated {
		out.Truncated = boolPointer(true)
	}
	return out
}

// sanitizeRedactedFieldPath scrubs incoming JSON Pointer paths segment by
// segment so mixed-version legacy Daemons cannot leak dynamic secret keys
var dynamicSecretSegmentPattern = regexp.MustCompile(`(?i)(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{1,}|(?:sk-[A-Za-z0-9_-]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})|\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b|\b(?:Bearer|Basic)\s+\S+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)

// through redacted_fields[].path (P0-1).
func sanitizeRedactedFieldPath(rawPath string) string {
	if rawPath == "" {
		return ""
	}
	if !strings.HasPrefix(rawPath, "/") {
		sanitized := redactPlainInstructionText(rawPath)
		if dynamicSecretSegmentPattern.MatchString(rawPath) ||
			(sanitized != rawPath && (strings.Contains(sanitized, "[REDACTED]") || strings.Contains(sanitized, "[REDACTED_PRIVATE_KEY]"))) {
			return "[REDACTED]"
		}
		truncated, _ := truncateUTF8Bytes(sanitized, 4096)
		return truncated
	}
	segments := strings.Split(rawPath[1:], "/")
	var out strings.Builder
	for _, seg := range segments {
		unescaped := strings.ReplaceAll(strings.ReplaceAll(seg, "~1", "/"), "~0", "~")
		sanitized := unescaped
		if dynamicSecretSegmentPattern.MatchString(unescaped) {
			sanitized = "[REDACTED]"
		} else {
			redacted := redactPlainInstructionText(unescaped)
			if redacted != unescaped && (strings.Contains(redacted, "[REDACTED]") || strings.Contains(redacted, "[REDACTED_PRIVATE_KEY]")) {
				sanitized = "[REDACTED]"
			} else {
				sanitized = redacted
			}
		}
		reEscaped := strings.ReplaceAll(strings.ReplaceAll(sanitized, "~", "~0"), "/", "~1")
		out.WriteByte('/')
		out.WriteString(reEscaped)
	}
	result := out.String()
	truncated, _ := truncateUTF8Bytes(result, 4096)
	return truncated
}

func messageActivityRecordModel(
	record roomagent.RuntimeHistoryRecord,
	activityID string,
	callActivityIDs []httpapi.MessageActivityCallActivityId,
) httpapi.MessageActivityRecord {
	item := httpapi.MessageActivityRecord{
		Ordinal: record.Ordinal, Timestamp: record.Timestamp,
		Category: httpapi.MessageActivityRecordCategory(record.Category), NativeType: record.NativeType,
		NativeRecord:   record.NativeRecord,
		RedactedFields: make([]httpapi.MessageActivityRedactedField, 0, len(record.RedactedFields)),
	}
	if record.TurnID != "" {
		item.TurnId = stringPointer(record.TurnID)
	}
	if record.ToolCallID != "" {
		item.ToolCallId = stringPointer(record.ToolCallID)
	}
	if activityID != "" {
		item.ActivityId = stringPointer(activityID)
	}
	if len(callActivityIDs) > 0 {
		if len(callActivityIDs) > maxMessageActivityCallActivityIDs {
			callActivityIDs = callActivityIDs[:maxMessageActivityCallActivityIDs]
		}
		copied := append([]httpapi.MessageActivityCallActivityId(nil), callActivityIDs...)
		item.CallActivityIds = &copied
	}
	if record.ToolName != "" {
		item.ToolName = stringPointer(record.ToolName)
	}
	if record.Role != "" {
		item.Role = stringPointer(record.Role)
	}
	if record.Phase != "" {
		item.Phase = stringPointer(record.Phase)
	}
	for _, redacted := range record.RedactedFields {
		item.RedactedFields = append(item.RedactedFields, httpapi.MessageActivityRedactedField{
			Path:      sanitizeRedactedFieldPath(redacted.Path),
			Reason:    httpapi.MessageActivityRedactedFieldReason(redacted.Reason),
			ByteCount: redacted.ByteCount,
		})
	}
	return item
}

func unavailableMessageActivityLog(reason string) httpapi.MessageActivityLog {
	return httpapi.MessageActivityLog{
		Status: httpapi.MessageActivityLogStatusUnavailable, ProviderKind: "unknown", Reason: stringPointer(reason),
		HasNativeTurn: false, Truncated: false,
		Records: []httpapi.MessageActivityRecord{},
	}
}

func messageActivityStatus(status string) httpapi.MessageActivityLogStatus {
	switch status {
	case "available":
		return httpapi.MessageActivityLogStatusAvailable
	case "unsupported":
		return httpapi.MessageActivityLogStatusUnsupported
	default:
		return httpapi.MessageActivityLogStatusUnavailable
	}
}

func fallbackProviderKind(value string) string {
	if value == "" {
		return "unknown"
	}
	return value
}

// runtimeContextTarget derives the Runtime identity from the canonical
// Context key and requires the stored identity columns to agree with it.
func runtimeContextTarget(row store.GetAgentExecutionContextRow) (roomagent.RuntimeContextTarget, error) {
	switch row.ContextKind {
	case "meta", "alter_ego", "document":
	default:
		return roomagent.RuntimeContextTarget{}, fmt.Errorf("unsupported Runtime Context kind %q", row.ContextKind)
	}
	decoded, err := agentruntimestate.DecodeContextKey(row.ContextKey)
	if err != nil || decoded.Kind != row.ContextKind || decoded.AgentID != row.AgentManagementID ||
		decoded.TaskID != row.TaskID.String || decoded.RoomID != row.RoomID.String ||
		decoded.DocumentID != row.DocumentID.String {
		return roomagent.RuntimeContextTarget{}, errors.New("Runtime Context identity is inconsistent")
	}
	return roomagent.RuntimeContextTarget{
		TenantID:   row.TenantID,
		ContextKey: row.ContextKey,
		Ref: roomagent.RuntimeContextRef{
			Kind: decoded.Kind, AgentID: decoded.AgentID, RoomID: decoded.RoomID, TaskID: decoded.TaskID,
			DocumentID: decoded.DocumentID,
		},
	}, nil
}

func stringPointer(value string) *string {
	return &value
}

// MessageActivityHistoryReader reads an Agent Runtime's native history.
type MessageActivityHistoryReader = messageActivityHistoryReader

// ErrMessageActivitiesUnavailable reports that the Agent Runtime history
// could not be read.
var ErrMessageActivitiesUnavailable = errors.New("message activities are unavailable")

// MessageActivities reads the sanitized Runtime records behind an Agent
// Message. history is nil when the Agent Service cannot read Runtime
// history. It reports pgx.ErrNoRows when the Message is not visible.
func (s *Service) MessageActivities(ctx context.Context, accountID, roomID, messageID string, history MessageActivityHistoryReader, opts ...MessageActivityOptions) (httpapi.MessageActivityLog, error) {
	var options MessageActivityOptions
	if len(opts) > 0 {
		options = opts[0]
	}
	message, err := s.queries.GetMessageForAccount(ctx, store.GetMessageForAccountParams{
		ID: messageID, RoomID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.MessageActivityLog{}, err
	}
	if message.AuthorKind != "agent" {
		return unavailableMessageActivityLog("This Message has no linked Agent Runtime run"), nil
	}
	run, err := s.queries.GetAgentRunStatusForMessage(ctx, store.GetAgentRunStatusForMessageParams{
		MessageID: message.ID, RoomID: message.RoomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return unavailableMessageActivityLog("The linked Agent Runtime run is no longer available"), nil
	}
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity run", err)
	}
	return s.runtimeActivityLog(ctx, runActivitySource{
		runID: run.RunID, contextKey: run.ContextKey, tenantID: run.TenantID, agentActorID: run.AgentActorID,
		eventOrdinal: run.EventOrdinal,
	}, history, options)
}

// RunActivities reads the sanitized Runtime records of one Room Run.
// It reports pgx.ErrNoRows when the Run is not visible.
func (s *Service) RunActivities(ctx context.Context, accountID, roomID, runID string, history MessageActivityHistoryReader, opts ...MessageActivityOptions) (httpapi.MessageActivityLog, error) {
	var options MessageActivityOptions
	if len(opts) > 0 {
		options = opts[0]
	}
	run, err := s.queries.GetRoomRunStatusForAccount(ctx, store.GetRoomRunStatusForAccountParams{
		AccountID: accountID, RoomID: roomID, RunID: runID,
	})
	if err != nil {
		return httpapi.MessageActivityLog{}, err
	}
	return s.runtimeActivityLog(ctx, runActivitySource{
		runID: run.RunID, contextKey: run.ContextKey, tenantID: run.TenantID, agentActorID: run.AgentActorID,
		eventOrdinal: run.EventOrdinal,
	}, history, options)
}

func (s *Service) runtimeActivityLog(ctx context.Context, run runActivitySource, historyReader MessageActivityHistoryReader, options MessageActivityOptions) (httpapi.MessageActivityLog, error) {
	executionContext, err := s.queries.GetAgentExecutionContext(ctx, run.contextKey)
	if errors.Is(err, pgx.ErrNoRows) {
		return unavailableMessageActivityLog("The linked Agent Runtime Context is no longer available"), nil
	}
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity Context", err)
	}
	if executionContext.TenantID != run.tenantID || executionContext.AgentActorID != run.agentActorID {
		return httpapi.MessageActivityLog{}, internal("validate Message activity Context", errors.New("Message and Runtime Context identity are inconsistent"))
	}
	target, err := runtimeContextTarget(executionContext)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("validate Message activity Context", err)
	}
	if historyReader == nil {
		return unavailableMessageActivityLog("Agent Runtime history is unavailable"), nil
	}
	activityOrdinals, activityTruncated, err := s.loadMessageActivityIDs(ctx, run.runID, run.eventOrdinal)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity identities", err)
	}
	turnIDs, err := s.queries.ListAgentRuntimeNativeTurnIDs(ctx, run.runID)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity native turns", err)
	}
	if len(activityOrdinals) == 0 && len(turnIDs) == 0 {
		return unavailableMessageActivityLog("This Runtime run has no Activity identity for native History"), nil
	}
	operationIDs, err := s.queries.ListAgentRuntimeNativeOperationIDs(ctx, run.runID)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity native operations", err)
	}
	identity, err := findMessageActivityIdentityWithOrdinals(ctx, historyReader, target, activityOrdinals, turnIDs, operationIDs)
	if err != nil {
		return httpapi.MessageActivityLog{}, ErrMessageActivitiesUnavailable
	}
	if identity.status != httpapi.MessageActivityLogStatusAvailable {
		return messageActivityLogFromIdentity(identity, nil, activityTruncated, options.IncludeInstructions, run.runID), nil
	}
	records, recordsTruncated, err := readMessageActivityRecords(ctx, historyReader, target, identity)
	if err != nil {
		return httpapi.MessageActivityLog{}, ErrMessageActivitiesUnavailable
	}
	model := messageActivityLogFromIdentity(identity, records, activityTruncated || recordsTruncated, options.IncludeInstructions, run.runID)
	if len(model.Records) == 0 && model.Reason == nil {
		model.Reason = stringPointer("No sanitized Runtime records were linked to this Message")
	}
	return model, nil
}
