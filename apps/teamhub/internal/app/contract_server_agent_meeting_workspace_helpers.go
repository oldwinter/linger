package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var (
	agentMeetingMemoSetAllowedFields = map[string]struct{}{
		"capture_id":             {},
		"memo_markdown":          {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingMemoSetRequiredFields = []string{"capture_id", "memo_markdown"}

	agentMeetingTranscriptEditAllowedFields = map[string]struct{}{
		"capture_id":             {},
		"operation":              {},
		"segment_id":             {},
		"segment_ids":            {},
		"text":                   {},
		"split_offset_ms":        {},
		"first_text":             {},
		"second_text":            {},
		"speaker_id":             {},
		"first_speaker_id":       {},
		"second_speaker_id":      {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingTranscriptEditRequiredFields = []string{"capture_id", "operation"}

	agentMeetingSpeakerSetAllowedFields = map[string]struct{}{
		"capture_id":             {},
		"speaker_id":             {},
		"display_name":           {},
		"wiki_contact_id":        {},
		"contact_document_id":    {},
		"is_self":                {},
		"save_as_self_profile":   {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingSpeakerSetRequiredFields = []string{"capture_id", "speaker_id", "display_name"}

	agentMeetingSpeakerDeleteAllowedFields = map[string]struct{}{
		"capture_id":             {},
		"speaker_id":             {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingSpeakerDeleteRequiredFields = []string{"capture_id", "speaker_id"}

	agentMeetingHideAllowedFields = map[string]struct{}{
		"capture_id":             {},
		"rationale":              {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingHideRequiredFields = []string{"capture_id"}
)

// decodeAgentMeetingWorkspaceJSONObject enforces strict token-level JSON object
// parsing: requires one top-level `{...}` object, rejects trailing tokens,
// unknown or wrong-case keys, duplicate keys (exact or case-folded), explicit
// JSON null on every occurrence, forbidden execution-authority claims, missing
// required fields, NUL bytes, invalid UTF-8, and bodies larger than maxBytes.
func (a *App) decodeAgentMeetingWorkspaceJSONObject(
	c *gin.Context,
	maxBytes int64,
	allowedKeys map[string]struct{},
	requiredKeys []string,
	target any,
) bool {
	if c.Request == nil || c.Request.Body == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxBytes)
	data, err := io.ReadAll(body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Request body exceeds maximum allowed size")
			return false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body could not be read")
		return false
	}
	if !utf8.Valid(data) || jsonContainsNUL(data) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body contains invalid characters")
		return false
	}
	tokDec := json.NewDecoder(bytes.NewReader(data))
	openTok, err := tokDec.Token()
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	if delim, ok := openTok.(json.Delim); !ok || delim != '{' {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	seenKeys := make(map[string]struct{}, len(allowedKeys))
	seenFolded := make(map[string]struct{}, len(allowedKeys))
	for tokDec.More() {
		keyTok, err := tokDec.Token()
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
			return false
		}
		key, ok := keyTok.(string)
		if !ok {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
			return false
		}
		folded := strings.ToLower(key)
		for _, forbidden := range agentExecutionClaimKeys {
			if folded == forbidden {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent commands cannot supply execution authority: "+forbidden)
				return false
			}
		}
		if _, allowed := allowedKeys[key]; !allowed {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request contains an unknown or improperly cased field")
			return false
		}
		if _, dup := seenKeys[key]; dup {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request contains duplicate fields")
			return false
		}
		if _, dupFold := seenFolded[folded]; dupFold {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request contains duplicate fields")
			return false
		}
		seenKeys[key] = struct{}{}
		seenFolded[folded] = struct{}{}

		var rawVal json.RawMessage
		if err := tokDec.Decode(&rawVal); err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
			return false
		}
		if bytes.Equal(bytes.TrimSpace(rawVal), []byte("null")) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request fields must not be null")
			return false
		}
		if key == "segment_ids" {
			var rawElems []json.RawMessage
			if err := json.Unmarshal(rawVal, &rawElems); err != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "segment_ids must be an array of strings")
				return false
			}
			for _, elem := range rawElems {
				trimmed := bytes.TrimSpace(elem)
				if len(trimmed) == 0 || trimmed[0] != '"' {
					a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "segment_ids entries must be non-null strings")
					return false
				}
			}
		}
	}
	closeTok, err := tokDec.Token()
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
		return false
	}
	if delim, ok := closeTok.(json.Delim); !ok || delim != '}' {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
		return false
	}
	if _, err := tokDec.Token(); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}
	for _, reqKey := range requiredKeys {
		if _, present := seenKeys[reqKey]; !present {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Missing required field: "+reqKey)
			return false
		}
	}

	typedDec := json.NewDecoder(bytes.NewReader(data))
	typedDec.DisallowUnknownFields()
	if err := typedDec.Decode(target); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
		return false
	}
	if err := typedDec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}
	return true
}

func (a *App) rejectAgentMeetingQueryParams(c *gin.Context) bool {
	if c.Request != nil && c.Request.URL != nil && (c.Request.URL.RawQuery != "" || c.Request.URL.ForceQuery) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace POST endpoints do not accept query parameters")
		return false
	}
	return true
}

func (a *App) parseAgentMeetingMemoQuery(c *gin.Context) (string, bool) {
	queryValues, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting memo query string is malformed")
		return "", false
	}
	for key, values := range queryValues {
		if key != "capture_id" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting memo query contains an unknown parameter")
			return "", false
		}
		if len(values) != 1 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be specified exactly once")
			return "", false
		}
		if !utf8.ValidString(values[0]) || strings.ContainsRune(values[0], '\x00') {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting memo query parameters contain invalid characters")
			return "", false
		}
	}
	captureID := queryValues.Get("capture_id")
	if rawParams, exists := c.Get(contractParamsKey); exists {
		params := rawParams.(teamhubagentapi.GetAgentMeetingMemoParams)
		captureID = params.CaptureId
	}
	if !meetingworkspace.ValidCaptureID(captureID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
		return "", false
	}
	return captureID, true
}

func (a *App) parseAgentMeetingTranscriptQuery(c *gin.Context) (string, bool, bool) {
	queryValues, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting transcript query string is malformed")
		return "", false, false
	}
	includeOriginal := false
	for key, values := range queryValues {
		if key != "capture_id" && key != "include_original" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting transcript query contains an unknown parameter")
			return "", false, false
		}
		if len(values) != 1 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, key+" must be specified at most once")
			return "", false, false
		}
		if !utf8.ValidString(values[0]) || strings.ContainsRune(values[0], '\x00') {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting transcript query parameters contain invalid characters")
			return "", false, false
		}
	}
	if rawIncl, present := queryValues["include_original"]; present {
		switch rawIncl[0] {
		case "true":
			includeOriginal = true
		case "false":
			includeOriginal = false
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "include_original must be true or false")
			return "", false, false
		}
	}
	captureID := queryValues.Get("capture_id")
	if rawParams, exists := c.Get(contractParamsKey); exists {
		params := rawParams.(teamhubagentapi.GetAgentMeetingTranscriptParams)
		captureID = params.CaptureId
		if params.IncludeOriginal != nil {
			includeOriginal = *params.IncludeOriginal
		}
	}
	if !meetingworkspace.ValidCaptureID(captureID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
		return "", false, false
	}
	return captureID, includeOriginal, true
}

func resolveAgentMeetingOperationID(c *gin.Context, bodyOperationID *string) (string, bool) {
	return resolveGalleryOperationID(c, bodyOperationID)
}

func validateAndBuildAgentTranscriptEditInput(
	req teamhubagentapi.AgentMeetingTranscriptEditRequest,
) (meetingworkspace.TranscriptEditInput, string) {
	op := string(req.Operation)
	input := meetingworkspace.TranscriptEditInput{
		Operation:     op,
		SplitOffsetMS: req.SplitOffsetMs,
	}
	switch op {
	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationEditText):
		if req.SegmentIds != nil || req.SplitOffsetMs != nil || req.FirstText != nil || req.SecondText != nil ||
			req.SpeakerId != nil || req.FirstSpeakerId != nil || req.SecondSpeakerId != nil {
			return meetingworkspace.TranscriptEditInput{}, "edit_text only accepts segment_id and text"
		}
		segID := strings.TrimSpace(derefString(req.SegmentId))
		text := strings.TrimSpace(derefString(req.Text))
		if segID == "" || len(segID) > 128 || text == "" || utf8.RuneCountInString(text) > meetingworkspace.MaxSegmentTextRunes {
			return meetingworkspace.TranscriptEditInput{}, "edit_text requires non-empty segment_id (1..128 bytes) and text (1..20000 characters)"
		}
		input.SegmentID = segID
		input.Text = text
		return input, ""

	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationSplitSegment):
		if req.SegmentIds != nil || req.Text != nil || req.SpeakerId != nil {
			return meetingworkspace.TranscriptEditInput{}, "split_segment does not accept segment_ids, text, or speaker_id"
		}
		segID := strings.TrimSpace(derefString(req.SegmentId))
		firstText := strings.TrimSpace(derefString(req.FirstText))
		secondText := strings.TrimSpace(derefString(req.SecondText))
		if segID == "" || len(segID) > 128 || firstText == "" || secondText == "" ||
			utf8.RuneCountInString(firstText) > meetingworkspace.MaxSegmentTextRunes ||
			utf8.RuneCountInString(secondText) > meetingworkspace.MaxSegmentTextRunes {
			return meetingworkspace.TranscriptEditInput{}, "split_segment requires non-empty segment_id (1..128 bytes), first_text, and second_text"
		}
		if req.SplitOffsetMs != nil && *req.SplitOffsetMs < 0 {
			return meetingworkspace.TranscriptEditInput{}, "split_offset_ms must be non-negative"
		}
		if req.FirstSpeakerId != nil && strings.TrimSpace(*req.FirstSpeakerId) != "" && !meetingworkspace.ValidSpeakerID(strings.TrimSpace(*req.FirstSpeakerId)) {
			return meetingworkspace.TranscriptEditInput{}, "first_speaker_id must be a valid speaker identifier"
		}
		if req.SecondSpeakerId != nil && strings.TrimSpace(*req.SecondSpeakerId) != "" && !meetingworkspace.ValidSpeakerID(strings.TrimSpace(*req.SecondSpeakerId)) {
			return meetingworkspace.TranscriptEditInput{}, "second_speaker_id must be a valid speaker identifier"
		}
		input.SegmentID = segID
		input.FirstText = firstText
		input.SecondText = secondText
		input.FirstSpeakerID = strings.TrimSpace(derefString(req.FirstSpeakerId))
		input.SecondSpeakerID = strings.TrimSpace(derefString(req.SecondSpeakerId))
		return input, ""

	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationMergeSegments):
		if req.SegmentId != nil || req.Text != nil || req.SplitOffsetMs != nil || req.FirstText != nil ||
			req.SecondText != nil || req.SpeakerId != nil || req.FirstSpeakerId != nil || req.SecondSpeakerId != nil {
			return meetingworkspace.TranscriptEditInput{}, "merge_segments only accepts segment_ids"
		}
		if req.SegmentIds == nil || len(*req.SegmentIds) < 2 || len(*req.SegmentIds) > meetingworkspace.MaxMergeSegments {
			return meetingworkspace.TranscriptEditInput{}, "merge_segments requires 2 to 200 segment_ids"
		}
		cleaned := make([]string, 0, len(*req.SegmentIds))
		for _, rawID := range *req.SegmentIds {
			id := strings.TrimSpace(rawID)
			if id == "" || len(id) > 128 {
				return meetingworkspace.TranscriptEditInput{}, "merge_segments segment_ids must be non-empty identifiers"
			}
			cleaned = append(cleaned, id)
		}
		input.SegmentIDs = cleaned
		return input, ""

	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationAssignSegmentSpeaker):
		if req.SegmentIds != nil || req.Text != nil || req.SplitOffsetMs != nil || req.FirstText != nil ||
			req.SecondText != nil || req.FirstSpeakerId != nil || req.SecondSpeakerId != nil {
			return meetingworkspace.TranscriptEditInput{}, "assign_segment_speaker only accepts segment_id and optional speaker_id"
		}
		segID := strings.TrimSpace(derefString(req.SegmentId))
		if segID == "" || len(segID) > 128 {
			return meetingworkspace.TranscriptEditInput{}, "assign_segment_speaker requires non-empty segment_id (1..128 bytes)"
		}
		speakerID := strings.TrimSpace(derefString(req.SpeakerId))
		if speakerID != "" && !meetingworkspace.ValidSpeakerID(speakerID) {
			return meetingworkspace.TranscriptEditInput{}, "speaker_id must be a valid speaker identifier"
		}
		input.SegmentID = segID
		input.SpeakerID = speakerID
		return input, ""

	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationResetToOriginal):
		if req.SegmentId != nil || req.SegmentIds != nil || req.Text != nil || req.SplitOffsetMs != nil ||
			req.FirstText != nil || req.SecondText != nil || req.SpeakerId != nil ||
			req.FirstSpeakerId != nil || req.SecondSpeakerId != nil {
			return meetingworkspace.TranscriptEditInput{}, "reset_to_original does not accept segment or speaker edit fields"
		}
		return input, ""

	default:
		return meetingworkspace.TranscriptEditInput{}, "operation must be edit_text, split_segment, merge_segments, assign_segment_speaker, or reset_to_original"
	}
}

func buildAgentTranscriptEditDryRunSpec(
	ws meetingworkspace.TranscriptWorkspace,
	liveVersion string,
	editInput meetingworkspace.TranscriptEditInput,
) (agentDryRunPlanSpec, error) {
	currentStored := make([]meetingworkspace.StoredSegment, 0, len(ws.Segments))
	for _, seg := range ws.Segments {
		currentStored = append(currentStored, seg.StoredSegment)
	}
	if editInput.Operation == string(teamhubagentapi.AgentMeetingTranscriptEditOperationResetToOriginal) &&
		meetingworkspace.IsResetToOriginalNoOp(ws.RevisionVersion, ws.HasEdits, currentStored, ws.OriginalSegments) {
		return agentDryRunPlanSpec{
			Action:               "meetings_transcript_edit",
			AffectedCount:        0,
			ExpectedStateVersion: liveVersion,
			RiskFlags:            []teamhubagentapi.AgentDryRunRiskFlag{},
			ResourceType:         "meeting_transcript",
			TargetID:             ws.CaptureSessionID,
			TargetName:           ws.CaptureSessionID,
			StateBefore:          "v" + strconv.Itoa(ws.RevisionVersion),
			StateAfter:           "v" + strconv.Itoa(ws.RevisionVersion),
			Summary:              fmt.Sprintf("Transcript for meeting %s already matches original ASR (no-op; revision remains v%d)", ws.CaptureSessionID, ws.RevisionVersion),
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("operation", editInput.Operation, editInput.Operation),
				dryRunDiffChange("segment_count", strconv.Itoa(len(currentStored)), strconv.Itoa(len(currentStored))),
				dryRunDiffChange("has_edits", strconv.FormatBool(ws.HasEdits), "false"),
			},
		}, nil
	}
	nextSegments, _, err := meetingworkspace.ApplyTranscriptEdit(currentStored, ws.OriginalSegments, editInput)
	if err != nil {
		return agentDryRunPlanSpec{}, err
	}
	if _, err := meetingworkspace.EncodeTranscriptRevisionSegments(nextSegments); err != nil {
		return agentDryRunPlanSpec{}, err
	}

	changes := []teamhubagentapi.AgentDryRunDiffChange{
		dryRunDiffChange("operation", editInput.Operation, editInput.Operation),
		dryRunDiffChange("segment_count", strconv.Itoa(len(currentStored)), strconv.Itoa(len(nextSegments))),
	}
	affectedCount := 1
	nextVersion := ws.RevisionVersion + 1
	switch editInput.Operation {
	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationEditText):
		beforeText := ""
		for _, seg := range currentStored {
			if seg.ID == editInput.SegmentID {
				beforeText = seg.Text
				break
			}
		}
		changes = append(changes, dryRunDiffChange(
			"segment_text",
			sanitizeAgentMeetingPreviewText(beforeText, agentMeetingDryRunPreviewMaxLen),
			sanitizeAgentMeetingPreviewText(editInput.Text, agentMeetingDryRunPreviewMaxLen),
		))
	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationSplitSegment):
		changes = append(changes,
			dryRunDiffChange("first_text", "", sanitizeAgentMeetingPreviewText(editInput.FirstText, agentMeetingDryRunPreviewMaxLen)),
			dryRunDiffChange("second_text", "", sanitizeAgentMeetingPreviewText(editInput.SecondText, agentMeetingDryRunPreviewMaxLen)),
		)
	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationMergeSegments):
		affectedCount = len(editInput.SegmentIDs)
		changes = append(changes, dryRunDiffChange("merged_segments", strconv.Itoa(len(editInput.SegmentIDs)), "1"))
	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationAssignSegmentSpeaker):
		beforeSpk := ""
		for _, seg := range currentStored {
			if seg.ID == editInput.SegmentID {
				beforeSpk = seg.SpeakerID
				break
			}
		}
		changes = append(changes, dryRunDiffChange("speaker_id", beforeSpk, editInput.SpeakerID))
	case string(teamhubagentapi.AgentMeetingTranscriptEditOperationResetToOriginal):
		changes = append(changes, dryRunDiffChange("has_edits", strconv.FormatBool(ws.HasEdits), "false"))
	}

	riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagMetadataChange}
	summary := fmt.Sprintf("Apply %s on meeting %s transcript (revision %d -> %d)", editInput.Operation, ws.CaptureSessionID, ws.RevisionVersion, nextVersion)
	return agentDryRunPlanSpec{
		Action:               "meetings_transcript_edit",
		AffectedCount:        affectedCount,
		ExpectedStateVersion: liveVersion,
		RiskFlags:            riskFlags,
		ResourceType:         "meeting_transcript",
		TargetID:             ws.CaptureSessionID,
		TargetName:           ws.CaptureSessionID,
		StateBefore:          "v" + strconv.Itoa(ws.RevisionVersion),
		StateAfter:           "v" + strconv.Itoa(nextVersion),
		Summary:              summary,
		Changes:              changes,
	}, nil
}

func extractSegmentSpeakers(segments []meetingworkspace.ResolvedSegment) ([]string, map[string]int) {
	order := make([]string, 0)
	counts := make(map[string]int)
	for _, seg := range segments {
		if seg.SpeakerID == "" {
			continue
		}
		if _, seen := counts[seg.SpeakerID]; !seen {
			order = append(order, seg.SpeakerID)
		}
		counts[seg.SpeakerID]++
	}
	return order, counts
}

func extractExplicitSpeakerBindings(speakers []meetingworkspace.SpeakerBinding) []meetingworkspace.SpeakerBinding {
	out := make([]meetingworkspace.SpeakerBinding, 0, len(speakers))
	for _, s := range speakers {
		if s.UpdatedAt != nil {
			out = append(out, s)
		}
	}
	return out
}

func speakerByIDMap(speakers []meetingworkspace.SpeakerBinding) map[string]meetingworkspace.SpeakerBinding {
	out := make(map[string]meetingworkspace.SpeakerBinding, len(speakers))
	for _, s := range speakers {
		out[s.SpeakerID] = s
	}
	return out
}

func effectiveSpeakersEqual(a, b meetingworkspace.SpeakerBinding) bool {
	return a.DisplayName == b.DisplayName &&
		a.IsSelf == b.IsSelf &&
		a.WikiContactID == b.WikiContactID &&
		a.ContactDocumentID == b.ContactDocumentID
}

func formatEffectiveSpeakerState(s meetingworkspace.SpeakerBinding, present bool) string {
	if !present {
		return "(absent)"
	}
	parts := []string{
		fmt.Sprintf("display_name=%q", sanitizeAgentMeetingPreviewText(s.DisplayName, 80)),
		"is_self=" + strconv.FormatBool(s.IsSelf),
	}
	if s.WikiContactID != "" {
		parts = append(parts, "wiki_contact_id="+sanitizeAgentMeetingPreviewText(s.WikiContactID, 80))
	}
	if s.ContactDocumentID != "" {
		parts = append(parts, "contact_document_id="+sanitizeAgentMeetingPreviewText(s.ContactDocumentID, 80))
	}
	return strings.Join(parts, ", ")
}

func appendOtherEffectiveSpeakerDiffs(
	changes []teamhubagentapi.AgentDryRunDiffChange,
	targetSpeakerID string,
	beforeSpeakers, afterSpeakers []meetingworkspace.SpeakerBinding,
) ([]teamhubagentapi.AgentDryRunDiffChange, []string) {
	beforeMap := speakerByIDMap(beforeSpeakers)
	afterMap := speakerByIDMap(afterSpeakers)
	seen := make(map[string]struct{}, len(beforeSpeakers)+len(afterSpeakers))
	order := make([]string, 0, len(beforeSpeakers)+len(afterSpeakers))
	for _, s := range beforeSpeakers {
		if s.SpeakerID == targetSpeakerID {
			continue
		}
		if _, ok := seen[s.SpeakerID]; !ok {
			seen[s.SpeakerID] = struct{}{}
			order = append(order, s.SpeakerID)
		}
	}
	for _, s := range afterSpeakers {
		if s.SpeakerID == targetSpeakerID {
			continue
		}
		if _, ok := seen[s.SpeakerID]; !ok {
			seen[s.SpeakerID] = struct{}{}
			order = append(order, s.SpeakerID)
		}
	}
	const maxDryRunDiffChanges = 32
	var changedIDs []string
	for _, id := range order {
		bVal, bOK := beforeMap[id]
		aVal, aOK := afterMap[id]
		if bOK == aOK && (!bOK || effectiveSpeakersEqual(bVal, aVal)) {
			continue
		}
		changedIDs = append(changedIDs, id)
		if len(changes) >= maxDryRunDiffChanges {
			continue
		}
		beforeVal := sanitizeAgentMeetingPreviewText(id+": "+formatEffectiveSpeakerState(bVal, bOK), 240)
		afterVal := sanitizeAgentMeetingPreviewText(id+": "+formatEffectiveSpeakerState(aVal, aOK), 240)
		changes = append(changes, dryRunDiffChange(
			"effective_speaker",
			beforeVal,
			afterVal,
		))
	}
	return changes, changedIDs
}

func buildAgentSpeakerSetDryRunSpec(
	ws meetingworkspace.TranscriptWorkspace,
	captureID, speakerID, displayName, wikiContactID, contactDocID string,
	isSelf, saveSelfProfile bool,
	existing *meetingworkspace.SpeakerBinding,
	liveVersion string,
) agentDryRunPlanSpec {
	segOrder, segCounts := extractSegmentSpeakers(ws.Segments)
	explicitBefore := extractExplicitSpeakerBindings(ws.Speakers)
	beforeSpeakers := meetingworkspace.ResolveEffectiveSpeakers(segOrder, segCounts, explicitBefore, ws.SelfSpeakerProfile)
	beforeMap := speakerByIDMap(beforeSpeakers)

	stubTS := time.Unix(1, 0).UTC()
	explicitAfter := make([]meetingworkspace.SpeakerBinding, 0, len(explicitBefore)+1)
	var clearedExplicit []meetingworkspace.SpeakerBinding
	replacedTarget := false
	for _, b := range explicitBefore {
		cp := b
		if cp.SpeakerID == speakerID {
			cp.DisplayName = displayName
			cp.WikiContactID = wikiContactID
			cp.ContactDocumentID = contactDocID
			cp.IsSelf = isSelf
			cp.UpdatedAt = &stubTS
			replacedTarget = true
		} else if isSelf && cp.IsSelf {
			clearedExplicit = append(clearedExplicit, b)
			cp.IsSelf = false
		}
		explicitAfter = append(explicitAfter, cp)
	}
	if !replacedTarget {
		explicitAfter = append(explicitAfter, meetingworkspace.SpeakerBinding{
			SpeakerID:         speakerID,
			DisplayName:       displayName,
			WikiContactID:     wikiContactID,
			ContactDocumentID: contactDocID,
			IsSelf:            isSelf,
			UpdatedAt:         &stubTS,
		})
	}
	selfProfileAfter := ws.SelfSpeakerProfile
	if saveSelfProfile {
		selfProfileAfter = &meetingworkspace.SelfSpeakerProfile{
			DisplayName:      displayName,
			DefaultSpeakerID: speakerID,
			WikiContactID:    wikiContactID,
		}
	}
	afterSpeakers := meetingworkspace.ResolveEffectiveSpeakers(segOrder, segCounts, explicitAfter, selfProfileAfter)

	beforeName := "(unbound)"
	beforeSelf := "false"
	beforeState := "unbound"
	prevWiki := ""
	prevDoc := ""
	if existing != nil {
		beforeName = sanitizeAgentMeetingPreviewText(existing.DisplayName, 120)
		beforeSelf = strconv.FormatBool(existing.IsSelf)
		beforeState = "bound"
		prevWiki = existing.WikiContactID
		prevDoc = existing.ContactDocumentID
	} else if beforeTarget, ok := beforeMap[speakerID]; ok && beforeTarget.IsSelf {
		beforeName = sanitizeAgentMeetingPreviewText(beforeTarget.DisplayName, 120)
		beforeSelf = "true"
		beforeState = "self_profile_default"
		prevWiki = beforeTarget.WikiContactID
	}

	afterName := sanitizeAgentMeetingPreviewText(displayName, 120)
	changes := []teamhubagentapi.AgentDryRunDiffChange{
		dryRunDiffChange("speaker_id", speakerID, speakerID),
		dryRunDiffChange("display_name", beforeName, afterName),
		dryRunDiffChange("is_self", beforeSelf, strconv.FormatBool(isSelf)),
		dryRunDiffChange("save_self_profile", "false", strconv.FormatBool(saveSelfProfile)),
	}

	// Count actual persisted writes: target speaker binding (+1), each cleared
	// prior explicit self speaker binding (+1), and owner self_speaker_profile
	// preference upsert (+1 when saveSelfProfile is true).
	affectedCount := 1 + len(clearedExplicit)
	if saveSelfProfile {
		affectedCount++
	}
	for _, cleared := range clearedExplicit {
		clearedLabel := sanitizeAgentMeetingPreviewText(cleared.SpeakerID+" ("+cleared.DisplayName+")", 120)
		changes = append(changes, dryRunDiffChange("cleared_self_speaker", clearedLabel, "is_self=false"))
	}
	if saveSelfProfile {
		prevProfile := "(none)"
		if ws.SelfSpeakerProfile != nil && (ws.SelfSpeakerProfile.DefaultSpeakerID != "" || ws.SelfSpeakerProfile.DisplayName != "") {
			prevProfile = sanitizeAgentMeetingPreviewText(
				ws.SelfSpeakerProfile.DefaultSpeakerID+" ("+ws.SelfSpeakerProfile.DisplayName+")",
				120,
			)
		}
		nextProfile := sanitizeAgentMeetingPreviewText(speakerID+" ("+afterName+")", 120)
		changes = append(changes, dryRunDiffChange("self_speaker_profile", prevProfile, nextProfile))
	}
	if wikiContactID != "" || prevWiki != "" {
		changes = append(changes, dryRunDiffChange(
			"wiki_contact_id",
			sanitizeAgentMeetingPreviewText(prevWiki, 120),
			sanitizeAgentMeetingPreviewText(wikiContactID, 120),
		))
	}
	if contactDocID != "" || prevDoc != "" {
		changes = append(changes, dryRunDiffChange(
			"contact_document_id",
			sanitizeAgentMeetingPreviewText(prevDoc, 120),
			sanitizeAgentMeetingPreviewText(contactDocID, 120),
		))
	}

	var otherChanged []string
	changes, otherChanged = appendOtherEffectiveSpeakerDiffs(changes, speakerID, beforeSpeakers, afterSpeakers)

	summary := fmt.Sprintf("Bind speaker %s on meeting %s to %q", speakerID, captureID, afterName)
	if len(clearedExplicit) > 0 {
		clearedIDs := make([]string, 0, len(clearedExplicit))
		for _, c := range clearedExplicit {
			clearedIDs = append(clearedIDs, c.SpeakerID)
		}
		summary += fmt.Sprintf(" (clears is_self on %s)", strings.Join(clearedIDs, ", "))
	}
	if saveSelfProfile {
		summary += " (also updates self_speaker_profile)"
	}
	if len(otherChanged) > 0 {
		summary += fmt.Sprintf(" (effective attribution changes on %s)", strings.Join(otherChanged, ", "))
	}
	riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagMetadataChange}
	if affectedCount > 1 {
		riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMultiItem)
	}
	return agentDryRunPlanSpec{
		Action:               "meetings_speaker_set",
		AffectedCount:        affectedCount,
		ExpectedStateVersion: liveVersion,
		RiskFlags:            riskFlags,
		ResourceType:         "meeting_speaker",
		TargetID:             captureID,
		TargetName:           afterName,
		StateBefore:          beforeState,
		StateAfter:           "bound",
		Summary:              summary,
		Changes:              changes,
	}
}

func buildAgentSpeakerDeleteDryRunSpec(
	ws meetingworkspace.TranscriptWorkspace,
	captureID, speakerID string,
	existing *meetingworkspace.SpeakerBinding,
	liveVersion string,
) agentDryRunPlanSpec {
	segOrder, segCounts := extractSegmentSpeakers(ws.Segments)
	explicitBefore := extractExplicitSpeakerBindings(ws.Speakers)
	beforeSpeakers := meetingworkspace.ResolveEffectiveSpeakers(segOrder, segCounts, explicitBefore, ws.SelfSpeakerProfile)

	explicitAfter := make([]meetingworkspace.SpeakerBinding, 0, len(explicitBefore))
	for _, b := range explicitBefore {
		if b.SpeakerID == speakerID {
			continue
		}
		explicitAfter = append(explicitAfter, b)
	}
	afterSpeakers := meetingworkspace.ResolveEffectiveSpeakers(segOrder, segCounts, explicitAfter, ws.SelfSpeakerProfile)
	afterMap := speakerByIDMap(afterSpeakers)

	beforeName := sanitizeAgentMeetingPreviewText(existing.DisplayName, 120)
	afterTarget, remainsEffective := afterMap[speakerID]

	var (
		stateAfter string
		summary    string
		changes    []teamhubagentapi.AgentDryRunDiffChange
	)
	if !remainsEffective {
		stateAfter = "removed"
		summary = fmt.Sprintf("Remove custom speaker binding %s (%s) on meeting %s; speaker has no transcript segments and will disappear from the effective speaker list", speakerID, beforeName, captureID)
		changes = []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("speaker_id", speakerID, speakerID),
			dryRunDiffChange("presence", "bound", "removed"),
			dryRunDiffChange("display_name", beforeName, "(removed)"),
			dryRunDiffChange("is_self", strconv.FormatBool(existing.IsSelf), "false"),
		}
		if existing.WikiContactID != "" {
			changes = append(changes, dryRunDiffChange("wiki_contact_id", sanitizeAgentMeetingPreviewText(existing.WikiContactID, 120), ""))
		}
		if existing.ContactDocumentID != "" {
			changes = append(changes, dryRunDiffChange("contact_document_id", sanitizeAgentMeetingPreviewText(existing.ContactDocumentID, 120), ""))
		}
	} else {
		afterName := sanitizeAgentMeetingPreviewText(afterTarget.DisplayName, 120)
		stateAfter = "fallback"
		summary = fmt.Sprintf("Remove custom speaker binding %s (%s) on meeting %s", speakerID, beforeName, captureID)
		if afterTarget.IsSelf {
			stateAfter = "self_profile_default"
			summary = fmt.Sprintf("Remove custom speaker binding %s (%s) on meeting %s; owner self_speaker_profile (%s) will re-apply", speakerID, beforeName, captureID, afterName)
		}
		changes = []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("speaker_id", speakerID, speakerID),
			dryRunDiffChange("display_name", beforeName, afterName),
			dryRunDiffChange("is_self", strconv.FormatBool(existing.IsSelf), strconv.FormatBool(afterTarget.IsSelf)),
		}
		if existing.WikiContactID != "" || afterTarget.WikiContactID != "" {
			changes = append(changes, dryRunDiffChange(
				"wiki_contact_id",
				sanitizeAgentMeetingPreviewText(existing.WikiContactID, 120),
				sanitizeAgentMeetingPreviewText(afterTarget.WikiContactID, 120),
			))
		}
		if existing.ContactDocumentID != "" {
			changes = append(changes, dryRunDiffChange(
				"contact_document_id",
				sanitizeAgentMeetingPreviewText(existing.ContactDocumentID, 120),
				"",
			))
		}
	}

	var otherChanged []string
	changes, otherChanged = appendOtherEffectiveSpeakerDiffs(changes, speakerID, beforeSpeakers, afterSpeakers)
	if len(otherChanged) > 0 {
		summary += fmt.Sprintf(" (effective attribution changes on %s)", strings.Join(otherChanged, ", "))
	}

	return agentDryRunPlanSpec{
		Action:               "meetings_speaker_delete",
		AffectedCount:        1,
		ExpectedStateVersion: liveVersion,
		RiskFlags:            []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagMetadataChange},
		ResourceType:         "meeting_speaker",
		TargetID:             captureID,
		TargetName:           beforeName,
		StateBefore:          "bound",
		StateAfter:           stateAfter,
		Summary:              summary,
		Changes:              changes,
	}
}

func findSpeakerBindingByID(speakers []meetingworkspace.SpeakerBinding, speakerID string) *meetingworkspace.SpeakerBinding {
	for i := range speakers {
		if speakers[i].SpeakerID == speakerID && speakers[i].UpdatedAt != nil {
			copied := speakers[i]
			return &copied
		}
	}
	return nil
}

func sanitizeAgentMeetingPreviewText(raw string, maxRunes int) string {
	return sanitizeDryRunFieldText(raw, maxRunes)
}

func projectAgentMeetingMemo(memo meetingworkspace.Memo) teamhubagentapi.AgentMeetingMemo {
	return teamhubagentapi.AgentMeetingMemo{
		CaptureId:    memo.CaptureSessionID,
		MemoMarkdown: memo.MemoMarkdown,
		Version:      memo.Version,
		UpdatedAt:    memo.UpdatedAt,
		StateVersion: meetingworkspace.MemoStateVersion(memo),
	}
}

func projectAgentMeetingSelfSpeakerProfile(profile *meetingworkspace.SelfSpeakerProfile) *teamhubagentapi.AgentMeetingSelfSpeakerProfile {
	if profile == nil {
		return nil
	}
	out := &teamhubagentapi.AgentMeetingSelfSpeakerProfile{}
	if profile.DisplayName != "" {
		v := profile.DisplayName
		out.DisplayName = &v
	}
	if profile.DefaultSpeakerID != "" {
		v := profile.DefaultSpeakerID
		out.DefaultSpeakerId = &v
	}
	if profile.WikiContactID != "" {
		v := profile.WikiContactID
		out.WikiContactId = &v
	}
	return out
}

func projectAgentMeetingSpeakerBinding(b meetingworkspace.SpeakerBinding) teamhubagentapi.AgentMeetingSpeakerBinding {
	out := teamhubagentapi.AgentMeetingSpeakerBinding{
		SpeakerId:     b.SpeakerID,
		FallbackLabel: b.FallbackLabel,
		DisplayName:   b.DisplayName,
		IsSelf:        b.IsSelf,
		SegmentCount:  b.SegmentCount,
		UpdatedAt:     b.UpdatedAt,
	}
	if b.WikiContactID != "" {
		v := b.WikiContactID
		out.WikiContactId = &v
	}
	if b.ContactDocumentID != "" {
		v := b.ContactDocumentID
		out.ContactDocumentId = &v
	}
	return out
}

func projectAgentMeetingTranscript(ws meetingworkspace.TranscriptWorkspace, includeOriginal bool) teamhubagentapi.AgentMeetingTranscriptWorkspace {
	segments := make([]teamhubagentapi.AgentMeetingTranscriptSegment, 0, len(ws.Segments))
	for _, seg := range ws.Segments {
		srcIDs := seg.SourceSegmentIDs
		if srcIDs == nil {
			srcIDs = []string{}
		}
		item := teamhubagentapi.AgentMeetingTranscriptSegment{
			Id:               seg.ID,
			SourceSegmentIds: srcIDs,
			StartOffsetMs:    seg.StartOffsetMS,
			EndOffsetMs:      seg.EndOffsetMS,
			Text:             seg.Text,
			Edited:           seg.Edited,
			SpeakerIsSelf:    seg.SpeakerIsSelf,
		}
		if seg.SpeakerID != "" {
			v := seg.SpeakerID
			item.SpeakerId = &v
		}
		if seg.SpeakerName != "" {
			v := seg.SpeakerName
			item.SpeakerName = &v
		}
		if seg.WikiContactID != "" {
			v := seg.WikiContactID
			item.WikiContactId = &v
		}
		if seg.ContactDocumentID != "" {
			v := seg.ContactDocumentID
			item.ContactDocumentId = &v
		}
		if seg.SplitFromID != "" {
			v := seg.SplitFromID
			item.SplitFromId = &v
		}
		if len(seg.MergedFromIDs) > 0 {
			cp := append([]string(nil), seg.MergedFromIDs...)
			item.MergedFromIds = &cp
		}
		segments = append(segments, item)
	}
	speakers := make([]teamhubagentapi.AgentMeetingSpeakerBinding, 0, len(ws.Speakers))
	for _, spk := range ws.Speakers {
		speakers = append(speakers, projectAgentMeetingSpeakerBinding(spk))
	}
	out := teamhubagentapi.AgentMeetingTranscriptWorkspace{
		CaptureId:          ws.CaptureSessionID,
		RevisionVersion:    ws.RevisionVersion,
		UpdatedAt:          ws.UpdatedAt,
		BaseOffsetMs:       ws.BaseOffsetMS,
		HasEdits:           ws.HasEdits,
		StateVersion:       meetingworkspace.TranscriptStateVersion(ws),
		Segments:           segments,
		Speakers:           speakers,
		SelfSpeakerProfile: projectAgentMeetingSelfSpeakerProfile(ws.SelfSpeakerProfile),
		RenderedMarkdown:   ws.RenderedMarkdown,
	}
	if includeOriginal {
		originals := make([]teamhubagentapi.AgentMeetingOriginalTranscriptSegment, 0, len(ws.OriginalSegments))
		for _, seg := range ws.OriginalSegments {
			item := teamhubagentapi.AgentMeetingOriginalTranscriptSegment{
				Id:            seg.ID,
				StartOffsetMs: seg.StartOffsetMS,
				EndOffsetMs:   seg.EndOffsetMS,
				Text:          seg.Text,
			}
			if seg.SpeakerID != "" {
				v := seg.SpeakerID
				item.SpeakerId = &v
			}
			originals = append(originals, item)
		}
		out.OriginalSegments = &originals
		origMD := ws.OriginalMarkdown
		out.OriginalMarkdown = &origMD
	}
	return out
}

func (a *App) writeAgentMeetingWorkspaceError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, meetingworkspace.ErrNotFound), errors.Is(err, pgx.ErrNoRows):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Meeting workspace resource was not found")
	case errors.Is(err, meetingworkspace.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "Operation ID was already used with different input")
	case errors.Is(err, meetingworkspace.ErrMemoConflict),
		errors.Is(err, meetingworkspace.ErrTranscriptConflict),
		errors.Is(err, meetingworkspace.ErrVersionConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Meeting workspace state changed on the server; refresh or rerun with --dry-run before retrying")
	case errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit),
		errors.Is(err, meetingworkspace.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, err.Error())
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", requestIDOrNew(c), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Meeting workspace operation could not complete")
	}
	return true
}
