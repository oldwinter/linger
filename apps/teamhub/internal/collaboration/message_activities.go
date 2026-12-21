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

var (
	instructionPEMRe          = regexp.MustCompile(`(?is)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	instructionJSONSecretRe   = regexp.MustCompile(`(?i)"(proxy-authorization|authorization|set-cookie|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|bearer[_-]?token|client[_-]?secret|secret|password|passwd|passphrase|private[_-]?key|token|credential|credentials)"\s*:\s*"(?:\\.|[^"\\])*"`)
	instructionHeaderSecretRe = regexp.MustCompile(`(?im)\b(proxy-authorization|authorization|set-cookie|cookie)\s*[:=]\s*[^\r\n]+`)
	instructionAuthSchemeRe   = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+`)
	instructionLingerTokenRe  = regexp.MustCompile(`\b(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{3,})?`)
	instructionJWTRe          = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b`)
	instructionVendorKeyRe    = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b`)
	instructionKVSecretRe     = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|secret|password|passwd|passphrase)\s*[:=]\s*[^\s,;'"}\]]+`)
	instructionPosixPathRe    = regexp.MustCompile(`(?:/Users/[^/\s"'` + "`" + `]+|/home/[^/\s"'` + "`" + `]+|/(?:private/)?tmp|/private/var|/var/(?:lib|folders))(?:/[^\s"'` + "`" + `<>]*)?`)
	instructionWinPathRe      = regexp.MustCompile(`[A-Za-z]:\\Users\\[^\s"'` + "`" + `<>]*`)
)

type messageActivityIdentity struct {
	callIDs      map[string]struct{}
	instructions *roomagent.RuntimeHistoryInstructions
	providerKind string
	reason       string
	status       httpapi.MessageActivityLogStatus
	turnIDs      map[string]struct{}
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

func (s *Service) loadMessageActivityIDs(ctx context.Context, localRunID string, through int64) (map[string]struct{}, bool, error) {
	activityIDs := make(map[string]struct{})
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
			activityIDs[row.ActivityID] = struct{}{}
			if len(activityIDs) > messageActivityRecordLimit {
				return activityIDs, true, nil
			}
		}
		next := rows[len(rows)-1].EventOrdinal
		if next <= after {
			break
		}
		after = next
	}
	return activityIDs, false, nil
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
	recordedTurns := make(map[string]struct{}, len(runTurnIDs))
	for _, turnID := range runTurnIDs {
		recordedTurns[turnID] = struct{}{}
	}
	identity := messageActivityIdentity{
		callIDs: map[string]struct{}{}, status: httpapi.MessageActivityLogStatusAvailable, turnIDs: map[string]struct{}{},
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
			for _, callID := range recordToolCallIDs(record) {
				if activityIDsMatchCallID(callID, activityIDs, operationIDs) {
					identity.callIDs[callID] = struct{}{}
				}
				if _, exact := identity.callIDs[callID]; exact && record.TurnID != "" {
					identity.turnIDs[record.TurnID] = struct{}{}
				}
			}
			if _, recorded := recordedTurns[record.TurnID]; recorded && record.TurnID != "" {
				identity.turnIDs[record.TurnID] = struct{}{}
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
					add(block["tool_use_id"])
				default:
					if len(blockType) > len("_tool_result") && blockType[len(blockType)-len("_tool_result"):] == "_tool_result" {
						add(block["tool_use_id"])
					}
				}
			}
		}
	}
	return ids
}

// activityIDsMatchCallID checks whether any published activity ID belongs to
// callID across direct IDs, legacy native hashes, and Local Computer operation
// hashes (including Pi and Antigravity adapter-hashed invocation IDs).
func activityIDsMatchCallID(callID string, activityIDs map[string]struct{}, operationIDs []string) bool {
	if callID == "" || len(activityIDs) == 0 {
		return false
	}
	rawDigest := sha256.Sum256([]byte(callID))
	rawHex := hex.EncodeToString(rawDigest[:])
	if _, found := activityIDs["native-"+rawHex]; found {
		return true
	}
	candidates := [...]string{
		callID,
		"pi-call-" + rawHex,
		"antigravity-call-" + rawHex,
	}
	for _, candidate := range candidates {
		if _, found := activityIDs[candidate]; found {
			return true
		}
		for _, operationID := range operationIDs {
			localDigest := sha256.Sum256([]byte(operationID + "\x00" + candidate))
			if _, found := activityIDs["activity-"+hex.EncodeToString(localDigest[:16])]; found {
				return true
			}
		}
	}
	return false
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
	// Strictly gate instructions behind matched authorized records so an
	// unmatched or unavailable request never leaks another turn's prompts.
	if includeInstructions &&
		identity.status == httpapi.MessageActivityLogStatusAvailable &&
		len(records) > 0 &&
		identity.instructions != nil {
		model.Instructions = messageActivityInstructionsModel(*identity.instructions, records)
	}
	for _, record := range records {
		model.Records = append(model.Records, messageActivityRecordModel(record))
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

func isInstructionSecretKey(key string) bool {
	normalized := strings.ToLower(strings.TrimSpace(key))
	normalized = strings.ReplaceAll(normalized, "-", "_")
	switch normalized {
	case "authorization", "proxy_authorization", "cookie", "set_cookie",
		"api_key", "apikey", "access_token", "refresh_token", "session_token",
		"id_token", "bearer_token", "token", "secret", "client_secret",
		"password", "passwd", "passphrase", "private_key", "credential", "credentials":
		return true
	default:
		return false
	}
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
		for k, v := range typed {
			if isInstructionSecretKey(k) {
				out[k] = "[REDACTED]"
			} else {
				out[k] = redactInstructionJSONValue(v, depth+1)
			}
		}
		return out
	default:
		return value
	}
}

func redactMessageActivityInstructionText(text string) string {
	return redactMessageActivityInstructionTextDepth(text, 0)
}

func redactMessageActivityInstructionTextDepth(text string, depth int) string {
	if depth <= 4 && len(text) <= 512*1024 {
		trimmed := strings.TrimSpace(text)
		if len(trimmed) >= 2 && (trimmed[0] == '{' || trimmed[0] == '[') {
			var parsed any
			if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
				if encoded, err := json.Marshal(redactInstructionJSONValue(parsed, depth+1)); err == nil {
					return string(encoded)
				}
			}
		}
	}
	out := instructionPEMRe.ReplaceAllString(text, "[REDACTED_PRIVATE_KEY]")
	out = instructionJSONSecretRe.ReplaceAllString(out, `"$1":"[REDACTED]"`)
	out = instructionHeaderSecretRe.ReplaceAllString(out, "$1: [REDACTED]")
	out = instructionAuthSchemeRe.ReplaceAllString(out, "$1 [REDACTED]")
	out = instructionLingerTokenRe.ReplaceAllString(out, "[REDACTED]")
	out = instructionJWTRe.ReplaceAllString(out, "[REDACTED]")
	out = instructionVendorKeyRe.ReplaceAllString(out, "[REDACTED]")
	out = instructionKVSecretRe.ReplaceAllString(out, "$1=[REDACTED]")
	out = instructionPosixPathRe.ReplaceAllString(out, "[REDACTED_PATH]")
	out = instructionWinPathRe.ReplaceAllString(out, "[REDACTED_PATH]")
	return out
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

func messageActivityRecordModel(record roomagent.RuntimeHistoryRecord) httpapi.MessageActivityRecord {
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
			Path: redacted.Path, Reason: httpapi.MessageActivityRedactedFieldReason(redacted.Reason), ByteCount: redacted.ByteCount,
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
	activityIDs, activityTruncated, err := s.loadMessageActivityIDs(ctx, run.runID, run.eventOrdinal)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity identities", err)
	}
	turnIDs, err := s.queries.ListAgentRuntimeNativeTurnIDs(ctx, run.runID)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity native turns", err)
	}
	if len(activityIDs) == 0 && len(turnIDs) == 0 {
		return unavailableMessageActivityLog("This Runtime run has no Activity identity for native History"), nil
	}
	operationIDs, err := s.queries.ListAgentRuntimeNativeOperationIDs(ctx, run.runID)
	if err != nil {
		return httpapi.MessageActivityLog{}, internal("load Message activity native operations", err)
	}
	identity, err := findMessageActivityIdentity(ctx, historyReader, target, activityIDs, turnIDs, operationIDs)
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
