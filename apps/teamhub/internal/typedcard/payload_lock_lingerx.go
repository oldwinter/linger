package typedcard

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// TriggerSourceForeground marks an approval requested inside an interactive
	// foreground conversation (waits indefinitely without auto-expiring).
	TriggerSourceForeground = "foreground"
	// TriggerSourceBackground marks an approval requested by an automation,
	// routine, proactive wake, or delegated background task (auto-expires).
	TriggerSourceBackground = "background"

	// DefaultBackgroundApprovalTTL is the default auto-expiry window for
	// background/automation approval cards when not overridden via config.
	DefaultBackgroundApprovalTTL = 30 * time.Minute

	maxEditedOutboundBodyRunes    = 20000
	maxEditedOutboundSubjectRunes = 500
)

// ErrPayloadDigestMismatch reports that a decision card's canonical payload
// digest no longer matches the approved or expected SHA-256 hash. Execution or
// approval must be refused fail-closed.
var ErrPayloadDigestMismatch = errors.New("typed card payload digest mismatch")

var payloadDigestPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// ConnectorWriteDraftEditInput carries a pending connector_write decision and
// the Sponsor's in-place outbound body/subject edits to bind before execution.
type ConnectorWriteDraftEditInput struct {
	Request       ConnectorWriteRequest
	View          ConnectorWriteView
	EditedBody    *string
	EditedSubject *string
}

// ConnectorWriteDraftEditResult is the updated connector_write request and view
// after applying Sponsor edits and re-sealing any provider confirmation digest.
type ConnectorWriteDraftEditResult struct {
	Request ConnectorWriteRequest
	View    ConnectorWriteView
}

// ConnectorWriteDraftEditor rewrites an editable connector_write outbound call
// when the Sponsor edits the draft in-place on a Draft-First approval card.
type ConnectorWriteDraftEditor interface {
	ApplyEditedDraft(input ConnectorWriteDraftEditInput) (ConnectorWriteDraftEditResult, error)
}

// SetBackgroundApprovalTTL configures how long background/automation approval
// cards wait before auto-expiring. Zero or negative restores the 30m default.
func (s *Service) SetBackgroundApprovalTTL(ttl time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.backgroundApprovalTTL = ttl
}

func (s *Service) effectiveBackgroundApprovalTTL() time.Duration {
	s.mu.RLock()
	ttl := s.backgroundApprovalTTL
	s.mu.RUnlock()
	if ttl <= 0 {
		return DefaultBackgroundApprovalTTL
	}
	return ttl
}

// SetConnectorWriteDraftEditor installs the domain editor that updates stored
// connector_write arguments and native confirmation digests when a Sponsor
// edits an outbound message draft in-place.
func (s *Service) SetConnectorWriteDraftEditor(editor ConnectorWriteDraftEditor) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.connectorWriteDraftEditor = editor
}

func (s *Service) draftEditor() ConnectorWriteDraftEditor {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.connectorWriteDraftEditor
}

// IsValidPayloadDigest reports whether digest uses the canonical
// "sha256:<64-lowercase-hex>" format.
func IsValidPayloadDigest(digest string) bool {
	return payloadDigestPattern.MatchString(digest)
}

// PayloadDigestsEqual compares two canonical payload digests in constant time.
func PayloadDigestsEqual(a, b string) bool {
	if !IsValidPayloadDigest(a) || !IsValidPayloadDigest(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// IsPayloadLockedKind reports whether a decision kind carries a SHA-256
// payload_digest lock over its visible text and execution parameters.
func IsPayloadLockedKind(kind string) bool {
	switch kind {
	case DecisionKindConnectorWrite,
		DecisionKindRuntimePermission,
		DecisionKindCliActionConfirmation,
		DecisionKindAgentChange,
		DecisionKindExternalAccessRequest,
		DecisionKindRoomCreation:
		return true
	default:
		return false
	}
}

// isBackgroundExpiryManagedKind reports whether an approval kind switches
// between permanent foreground waiting and configurable background auto-expiry.
func isBackgroundExpiryManagedKind(kind string) bool {
	switch kind {
	case DecisionKindConnectorWrite,
		DecisionKindAgentChange,
		DecisionKindRuntimePermission:
		return true
	default:
		return false
	}
}

// ComputeDecisionPayloadDigest computes the canonical SHA-256 digest over the
// exact user-visible text and critical execution parameters of an approval
// decision card. Envelope metadata keys (payload_digest, trigger_source) are
// excluded so sealing and PostgreSQL jsonb round-trips are strictly invariant.
func ComputeDecisionPayloadDigest(kind string, viewJSON, requestJSON []byte) (string, error) {
	if !IsPayloadLockedKind(kind) {
		return "", nil
	}
	var canonical any
	switch kind {
	case DecisionKindConnectorWrite:
		var view ConnectorWriteView
		if len(bytes.TrimSpace(viewJSON)) > 0 {
			if err := json.Unmarshal(viewJSON, &view); err != nil {
				return "", err
			}
		}
		var req ConnectorWriteRequest
		if len(bytes.TrimSpace(requestJSON)) > 0 {
			if err := json.Unmarshal(requestJSON, &req); err != nil {
				return "", err
			}
		}
		canonAction, err := canonicalizeOptionalJSON(req.Action)
		if err != nil {
			return "", err
		}
		canonical = struct {
			V            int                    `json:"v"`
			Kind         string                 `json:"kind"`
			ViewKind     string                 `json:"view_kind"`
			App          string                 `json:"app"`
			Account      string                 `json:"account"`
			Title        string                 `json:"title"`
			Tool         string                 `json:"tool"`
			Input        string                 `json:"input"`
			CanRemember  bool                   `json:"can_remember"`
			EditableBody bool                   `json:"editable_body"`
			Message      *ConnectorWriteMessage `json:"message,omitempty"`
			Fields       []ConnectorWriteField  `json:"fields,omitempty"`
			ConnectionID string                 `json:"connection_id"`
			ActionDigest string                 `json:"action_digest"`
			Action       any                    `json:"action,omitempty"`
		}{
			V:            1,
			Kind:         DecisionKindConnectorWrite,
			ViewKind:     view.Kind,
			App:          view.App,
			Account:      view.Account,
			Title:        view.Title,
			Tool:         view.Tool,
			Input:        view.Input,
			CanRemember:  view.CanRemember,
			EditableBody: view.EditableBody,
			Message:      view.Message,
			Fields:       view.Fields,
			ConnectionID: req.ConnectionID,
			ActionDigest: req.ActionDigest,
			Action:       canonAction,
		}
	case DecisionKindRuntimePermission:
		var view RuntimePermissionCard
		if len(bytes.TrimSpace(viewJSON)) > 0 {
			if err := json.Unmarshal(viewJSON, &view); err != nil {
				return "", err
			}
		}
		var req runtimePermissionRequest
		if len(bytes.TrimSpace(requestJSON)) > 0 {
			if err := json.Unmarshal(requestJSON, &req); err != nil {
				return "", err
			}
		}
		var rt struct {
			ExecutionRunRef string `json:"execution_run_ref"`
		}
		if len(bytes.TrimSpace(req.Runtime)) > 0 {
			_ = json.Unmarshal(req.Runtime, &rt)
		}
		type stableScreenshot struct {
			Width  int `json:"width"`
			Height int `json:"height"`
		}
		var shot *stableScreenshot
		if view.Screenshot != nil {
			shot = &stableScreenshot{Width: view.Screenshot.Width, Height: view.Screenshot.Height}
		}
		canonical = struct {
			V               int                           `json:"v"`
			Kind            string                        `json:"kind"`
			ViewKind        string                        `json:"view_kind"`
			Title           string                        `json:"title"`
			Rationale       string                        `json:"rationale"`
			Tool            string                        `json:"tool"`
			Input           string                        `json:"input"`
			Script          *RuntimePermissionScript      `json:"script,omitempty"`
			Patch           string                        `json:"patch,omitempty"`
			Page            *RuntimePermissionPage        `json:"page,omitempty"`
			Screenshot      *stableScreenshot             `json:"screenshot,omitempty"`
			ComputerApp     *RuntimePermissionComputerApp `json:"computer_app,omitempty"`
			ContextKey      string                        `json:"context_key"`
			ActionDigest    string                        `json:"action_digest"`
			ExecutionRunRef string                        `json:"execution_run_ref,omitempty"`
		}{
			V:               1,
			Kind:            DecisionKindRuntimePermission,
			ViewKind:        view.Kind,
			Title:           view.Title,
			Rationale:       view.Rationale,
			Tool:            view.Tool,
			Input:           view.Input,
			Script:          view.Script,
			Patch:           view.Patch,
			Page:            view.Page,
			Screenshot:      shot,
			ComputerApp:     view.ComputerApp,
			ContextKey:      req.ContextKey,
			ActionDigest:    req.ActionDigest,
			ExecutionRunRef: strings.TrimSpace(rt.ExecutionRunRef),
		}
	case DecisionKindCliActionConfirmation:
		var view CliActionConfirmationView
		if len(bytes.TrimSpace(viewJSON)) > 0 {
			if err := json.Unmarshal(viewJSON, &view); err != nil {
				return "", err
			}
		}
		var req CliActionConfirmationRequest
		if len(bytes.TrimSpace(requestJSON)) > 0 {
			if err := json.Unmarshal(requestJSON, &req); err != nil {
				return "", err
			}
		}
		canonParams, err := canonicalizeOptionalJSON(req.Params)
		if err != nil {
			return "", err
		}
		canonical = struct {
			V                    int                 `json:"v"`
			Kind                 string              `json:"kind"`
			ActionCode           string              `json:"action_code"`
			Domain               string              `json:"domain"`
			RiskLevel            string              `json:"risk_level"`
			TargetSummary        string              `json:"target_summary,omitempty"`
			CommandPreview       string              `json:"command_preview,omitempty"`
			FrozenDiff           []CliActionDiffItem `json:"frozen_diff,omitempty"`
			RiskFlags            []string            `json:"risk_flags,omitempty"`
			ActionDigest         string              `json:"action_digest"`
			ComputerID           string              `json:"computer_id,omitempty"`
			HostOwnerRequired    bool                `json:"host_owner_required,omitempty"`
			ExpectedStateVersion string              `json:"expected_state_version,omitempty"`
			SponsorActorID       string              `json:"sponsor_actor_id"`
			SponsorAccountID     string              `json:"sponsor_account_id,omitempty"`
			Params               any                 `json:"params,omitempty"`
		}{
			V:                    1,
			Kind:                 DecisionKindCliActionConfirmation,
			ActionCode:           view.ActionCode,
			Domain:               view.Domain,
			RiskLevel:            view.RiskLevel,
			TargetSummary:        view.TargetSummary,
			CommandPreview:       view.CommandPreview,
			FrozenDiff:           view.FrozenDiff,
			RiskFlags:            view.RiskFlags,
			ActionDigest:         req.ActionDigest,
			ComputerID:           req.ComputerID,
			HostOwnerRequired:    req.HostOwnerRequired,
			ExpectedStateVersion: req.ExpectedStateVersion,
			SponsorActorID:       req.SponsorActorID,
			SponsorAccountID:     req.SponsorAccountID,
			Params:               canonParams,
		}
	case DecisionKindAgentChange:
		var view AgentChangeView
		if len(bytes.TrimSpace(viewJSON)) > 0 {
			if err := json.Unmarshal(viewJSON, &view); err != nil {
				return "", err
			}
		}
		reqObj, err := canonicalizeRequestWithoutEnvelope(requestJSON)
		if err != nil {
			return "", err
		}
		canonical = struct {
			V       int             `json:"v"`
			Kind    string          `json:"kind"`
			View    AgentChangeView `json:"view"`
			Request any             `json:"request,omitempty"`
		}{
			V:       1,
			Kind:    DecisionKindAgentChange,
			View:    view,
			Request: reqObj,
		}
	default:
		viewObj, err := canonicalizeOptionalJSON(viewJSON)
		if err != nil {
			return "", err
		}
		reqObj, err := canonicalizeRequestWithoutEnvelope(requestJSON)
		if err != nil {
			return "", err
		}
		canonical = struct {
			V       int    `json:"v"`
			Kind    string `json:"kind"`
			View    any    `json:"view,omitempty"`
			Request any    `json:"request,omitempty"`
		}{
			V:       1,
			Kind:    kind,
			View:    viewObj,
			Request: reqObj,
		}
	}
	encoded, err := json.Marshal(canonical)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

// VerifyDecisionPayloadLock recomputes the canonical SHA-256 payload_digest
// over viewJSON and requestJSON and verifies it in constant time against both
// the stored request payload_digest (mandatory for payload-locked kinds) and
// answer's approved_payload_digest (when present or on approved answers).
// Missing, malformed, or mismatched digests fail closed with
// ErrPayloadDigestMismatch.
func VerifyDecisionPayloadLock(kind string, viewJSON, requestJSON, answerJSON []byte) error {
	if !IsPayloadLockedKind(kind) {
		return nil
	}
	storedDigest, _, hasValidStored := extractDecisionPayloadMetaStrict(requestJSON)
	if !hasValidStored {
		return ErrPayloadDigestMismatch
	}
	actualDigest, err := ComputeDecisionPayloadDigest(kind, viewJSON, requestJSON)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrPayloadDigestMismatch, err)
	}
	if !PayloadDigestsEqual(storedDigest, actualDigest) {
		return ErrPayloadDigestMismatch
	}
	if len(bytes.TrimSpace(answerJSON)) > 0 {
		approvedDigest, mustVerify := extractApprovedPayloadDigestStrict(answerJSON)
		if mustVerify && !PayloadDigestsEqual(approvedDigest, actualDigest) {
			return ErrPayloadDigestMismatch
		}
	}
	return nil
}

// ApprovedDecisionPayloadDigest extracts the canonical approved_payload_digest
// from an explicit approval answer (decision == "approve"). Empty, "{}", or
// non-approval answers return ("", false).
func ApprovedDecisionPayloadDigest(answerJSON []byte) (string, bool) {
	if len(bytes.TrimSpace(answerJSON)) == 0 {
		return "", false
	}
	var env map[string]any
	if json.Unmarshal(answerJSON, &env) != nil || env == nil {
		return "", false
	}
	decision, ok := env["decision"].(string)
	if !ok || decision != "approve" {
		return "", false
	}
	rawDigest, exists := env["approved_payload_digest"]
	if !exists {
		return "", false
	}
	digestStr, ok := rawDigest.(string)
	if !ok {
		return "", false
	}
	digestStr = strings.TrimSpace(digestStr)
	if !IsValidPayloadDigest(digestStr) {
		return "", false
	}
	return digestStr, true
}

// VerifyApprovedDecisionPayloadLock enforces both request/view sealing AND an
// explicit approval answer (decision == "approve" carrying a non-empty valid
// approved_payload_digest matching the canonical payload digest). Empty, "{}",
// or non-approval answers fail closed with ErrPayloadDigestMismatch.
func VerifyApprovedDecisionPayloadLock(kind string, viewJSON, requestJSON, answerJSON []byte) error {
	if !IsPayloadLockedKind(kind) {
		return nil
	}
	if err := VerifyDecisionPayloadLock(kind, viewJSON, requestJSON, answerJSON); err != nil {
		return err
	}
	approvedDigest, ok := ApprovedDecisionPayloadDigest(answerJSON)
	if !ok {
		return ErrPayloadDigestMismatch
	}
	actualDigest, err := ComputeDecisionPayloadDigest(kind, viewJSON, requestJSON)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrPayloadDigestMismatch, err)
	}
	if !PayloadDigestsEqual(approvedDigest, actualDigest) {
		return ErrPayloadDigestMismatch
	}
	return nil
}

// sealDecisionRequestEnvelope injects canonical payload_digest and
// trigger_source metadata into the stored JSONB request object.
func sealDecisionRequestEnvelope(kind string, viewJSON, requestJSON []byte, triggerSource string) ([]byte, string, error) {
	if !IsPayloadLockedKind(kind) {
		return requestJSON, "", nil
	}
	digest, err := ComputeDecisionPayloadDigest(kind, viewJSON, requestJSON)
	if err != nil {
		return nil, "", err
	}
	obj, err := decodeJSONObjectWithNumbers(requestJSON)
	if err != nil {
		return nil, "", err
	}
	obj["payload_digest"] = digest
	if triggerSource == TriggerSourceForeground || triggerSource == TriggerSourceBackground {
		obj["trigger_source"] = triggerSource
	}
	sealed, err := json.Marshal(obj)
	if err != nil {
		return nil, "", err
	}
	return sealed, digest, nil
}

func extractDecisionPayloadMetaStrict(requestJSON []byte) (payloadDigest, triggerSource string, hasValidDigest bool) {
	if len(bytes.TrimSpace(requestJSON)) == 0 {
		return "", "", false
	}
	var env map[string]any
	if json.Unmarshal(requestJSON, &env) != nil || env == nil {
		return "", "", false
	}
	if rawTrigger, ok := env["trigger_source"].(string); ok {
		if rawTrigger == TriggerSourceForeground || rawTrigger == TriggerSourceBackground {
			triggerSource = rawTrigger
		}
	}
	rawDigest, exists := env["payload_digest"]
	if !exists {
		return "", triggerSource, false
	}
	digestStr, ok := rawDigest.(string)
	if !ok || !IsValidPayloadDigest(digestStr) {
		return "", triggerSource, false
	}
	return digestStr, triggerSource, true
}

func extractDecisionPayloadMeta(requestJSON []byte) (payloadDigest, triggerSource string) {
	payloadDigest, triggerSource, _ = extractDecisionPayloadMetaStrict(requestJSON)
	return payloadDigest, triggerSource
}

func extractApprovedPayloadDigestStrict(answerJSON []byte) (digest string, mustVerify bool) {
	if len(bytes.TrimSpace(answerJSON)) == 0 {
		return "", false
	}
	var env map[string]any
	if json.Unmarshal(answerJSON, &env) != nil || env == nil {
		return "", true
	}
	decision, _ := env["decision"].(string)
	rawDigest, exists := env["approved_payload_digest"]
	if !exists {
		return "", decision == "approve"
	}
	digestStr, ok := rawDigest.(string)
	if !ok {
		return "", true
	}
	return strings.TrimSpace(digestStr), true
}

func resolveDecisionTriggerAndLifetime(
	ctx context.Context,
	tx pgx.Tx,
	kind string,
	currentLifetime time.Duration,
	command DecisionCommand,
	backgroundTTL time.Duration,
) (triggerSource string, lifetime time.Duration, err error) {
	if command.TriggerSource != "" &&
		command.TriggerSource != TriggerSourceForeground &&
		command.TriggerSource != TriggerSourceBackground {
		return "", 0, ErrInvalid
	}
	lifetime = currentLifetime
	if !IsPayloadLockedKind(kind) {
		return "", lifetime, nil
	}

	runBackground := false
	switch command.TriggerSource {
	case TriggerSourceBackground:
		triggerSource = TriggerSourceBackground
		runBackground = true
	case TriggerSourceForeground:
		triggerSource = TriggerSourceForeground
	default:
		if command.RunID != "" && tx != nil {
			var visibilityKind string
			qErr := tx.QueryRow(ctx, `SELECT coalesce(visibility_kind, '') FROM agent_local_runs WHERE run_id=$1`, command.RunID).Scan(&visibilityKind)
			if qErr != nil && !errors.Is(qErr, pgx.ErrNoRows) {
				return "", 0, qErr
			}
			if strings.HasPrefix(visibilityKind, "background_") {
				triggerSource = TriggerSourceBackground
				runBackground = true
			}
		}
		if triggerSource == "" {
			if command.AlterEgoTaskID != "" {
				triggerSource = TriggerSourceBackground
			} else {
				triggerSource = TriggerSourceForeground
			}
		}
	}

	if isBackgroundExpiryManagedKind(kind) {
		if runBackground {
			lifetime = backgroundTTL
		} else if command.AlterEgoTaskID != "" {
			lifetime = alterEgoApprovalTTL
		} else {
			// Interactive foreground chat approvals wait indefinitely.
			lifetime = 0
		}
	}
	return triggerSource, lifetime, nil
}

// applyConnectorWriteDraftEdit applies Sponsor edits to an editable
// connector_write message card and recomputes its SHA-256 payload digest.
func applyConnectorWriteDraftEdit(
	editor ConnectorWriteDraftEditor,
	requestJSON, viewJSON []byte,
	editedBody, editedSubject *string,
) (newRequestJSON, newViewJSON []byte, newDigest string, err error) {
	if editedBody == nil && editedSubject == nil {
		return nil, nil, "", ErrInvalid
	}
	if editedBody != nil {
		if strings.ContainsRune(*editedBody, '\x00') || !utf8.ValidString(*editedBody) ||
			utf8.RuneCountInString(*editedBody) > maxEditedOutboundBodyRunes {
			return nil, nil, "", ErrInvalid
		}
	}
	if editedSubject != nil {
		if strings.ContainsRune(*editedSubject, '\x00') || !utf8.ValidString(*editedSubject) ||
			utf8.RuneCountInString(*editedSubject) > maxEditedOutboundSubjectRunes {
			return nil, nil, "", ErrInvalid
		}
	}

	var req ConnectorWriteRequest
	if err := json.Unmarshal(requestJSON, &req); err != nil {
		return nil, nil, "", ErrInvalid
	}
	var view ConnectorWriteView
	if err := json.Unmarshal(viewJSON, &view); err != nil {
		return nil, nil, "", ErrInvalid
	}
	if view.Kind != "message" || view.Message == nil || !view.EditableBody {
		return nil, nil, "", ErrInvalid
	}

	_, triggerSource := extractDecisionPayloadMeta(requestJSON)

	var edited ConnectorWriteDraftEditResult
	if editor != nil {
		edited, err = editor.ApplyEditedDraft(ConnectorWriteDraftEditInput{
			Request:       req,
			View:          view,
			EditedBody:    editedBody,
			EditedSubject: editedSubject,
		})
		if err != nil {
			return nil, nil, "", ErrInvalid
		}
	} else {
		edited, err = applyFallbackConnectorWriteDraftEdit(ConnectorWriteDraftEditInput{
			Request:       req,
			View:          view,
			EditedBody:    editedBody,
			EditedSubject: editedSubject,
		})
		if err != nil {
			return nil, nil, "", ErrInvalid
		}
	}

	newViewJSON, err = json.Marshal(edited.View)
	if err != nil {
		return nil, nil, "", err
	}
	rawReqJSON, err := json.Marshal(edited.Request)
	if err != nil {
		return nil, nil, "", err
	}
	newRequestJSON, newDigest, err = sealDecisionRequestEnvelope(DecisionKindConnectorWrite, newViewJSON, rawReqJSON, triggerSource)
	if err != nil {
		return nil, nil, "", err
	}
	return newRequestJSON, newViewJSON, newDigest, nil
}

// applyFallbackConnectorWriteDraftEdit handles isolated typedcard unit tests
// when no agentconnectedapps editor is wired. Production App always registers
// agentconnectedapps as ConnectorWriteDraftEditor to also re-seal Direct Google
// native confirmations.
func applyFallbackConnectorWriteDraftEdit(input ConnectorWriteDraftEditInput) (ConnectorWriteDraftEditResult, error) {
	if input.View.Message == nil {
		return ConnectorWriteDraftEditResult{}, ErrInvalid
	}
	actionObj, err := decodeJSONObjectWithNumbers(input.Request.Action)
	if err != nil {
		return ConnectorWriteDraftEditResult{}, ErrInvalid
	}
	args, _ := actionObj["arguments"].(map[string]any)
	if args == nil {
		args = map[string]any{}
	}
	msgCopy := *input.View.Message
	if input.EditedBody != nil {
		msgCopy.Body = *input.EditedBody
		switch input.View.Tool {
		case "SLACK_SEND_MESSAGE":
			args["markdown_text"] = *input.EditedBody
		case "SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK":
			args["initial_comment"] = *input.EditedBody
		default:
			if _, ok := args["message_body"]; ok {
				args["message_body"] = *input.EditedBody
			} else if _, ok := args["body_text"]; ok {
				args["body_text"] = *input.EditedBody
			} else {
				args["body"] = *input.EditedBody
			}
		}
	}
	if input.EditedSubject != nil {
		subject := strings.TrimSpace(*input.EditedSubject)
		switch input.View.Tool {
		case "GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "OUTLOOK_SEND_EMAIL":
			msgCopy.Subject = subject
			args["subject"] = subject
		case "GITHUB_CREATE_AN_ISSUE":
			msgCopy.Subject = subject
			args["title"] = subject
		default:
			return ConnectorWriteDraftEditResult{}, ErrInvalid
		}
	}
	actionObj["arguments"] = args
	encodedAction, err := json.Marshal(actionObj)
	if err != nil {
		return ConnectorWriteDraftEditResult{}, err
	}
	sum := sha256.Sum256(encodedAction)
	viewCopy := input.View
	viewCopy.Message = &msgCopy
	if prettyArgs, err := json.MarshalIndent(args, "", "  "); err == nil {
		viewCopy.Input = truncateText(string(prettyArgs), 8000)
	}
	reqCopy := input.Request
	reqCopy.Action = encodedAction
	reqCopy.ActionDigest = "sha256:" + hex.EncodeToString(sum[:])
	return ConnectorWriteDraftEditResult{Request: reqCopy, View: viewCopy}, nil
}

func canonicalizeOptionalJSON(raw json.RawMessage) (any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var decoded any
	if err := dec.Decode(&decoded); err != nil {
		return nil, err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, ErrInvalid
	}
	return canonicalizeCliActionJSONValue(decoded)
}

func canonicalizeRequestWithoutEnvelope(raw json.RawMessage) (any, error) {
	val, err := canonicalizeOptionalJSON(raw)
	if err != nil {
		return nil, err
	}
	if obj, ok := val.(map[string]any); ok {
		cleaned := make(map[string]any, len(obj))
		for k, v := range obj {
			if k == "payload_digest" || k == "trigger_source" {
				continue
			}
			cleaned[k] = v
		}
		return cleaned, nil
	}
	return val, nil
}

func decodeJSONObjectWithNumbers(raw []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return map[string]any{}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil || obj == nil {
		return nil, ErrInvalid
	}
	return obj, nil
}

func sealCreateDecisionPayload(
	ctx context.Context,
	tx pgx.Tx,
	draft *decisionDraft,
	viewJSON, requestJSON []byte,
	command DecisionCommand,
	backgroundTTL time.Duration,
) ([]byte, error) {
	triggerSource, resolvedLifetime, err := resolveDecisionTriggerAndLifetime(
		ctx, tx, draft.kind, draft.lifetime, command, backgroundTTL,
	)
	if err != nil {
		return nil, err
	}
	draft.lifetime = resolvedLifetime
	sealed, _, err := sealDecisionRequestEnvelope(draft.kind, viewJSON, requestJSON, triggerSource)
	return sealed, err
}

func validatePayloadLockAnswerCommand(kind string, command DecisionAnswerCommand) error {
	if kind != DecisionKindConnectorWrite && (command.EditedBody != nil || command.EditedSubject != nil) {
		return ErrInvalid
	}
	if command.ExpectedPayloadDigest != "" && !IsValidPayloadDigest(command.ExpectedPayloadDigest) {
		return ErrInvalid
	}
	if command.ViaEmojiReaction || command.ViaIMChannel {
		if kind == DecisionKindCliActionConfirmation {
			return ErrForbidden
		}
		if command.Decision == "approve" && (command.ViaEmojiReaction || IsPayloadLockedKind(kind)) && !IsValidPayloadDigest(command.ExpectedPayloadDigest) {
			return ErrInvalid
		}
	}
	if (command.EditedBody != nil || command.EditedSubject != nil) && command.Decision != "approve" {
		return ErrInvalid
	}
	return nil
}

func verifyAndApplyAnswerPayloadLock(
	editor ConnectorWriteDraftEditor,
	authority store.GetDecisionAuthorityRow,
	command DecisionAnswerCommand,
	answer *decisionAnswer,
) (updatedRequest, updatedView []byte, err error) {
	if !IsPayloadLockedKind(authority.Kind) {
		return nil, nil, nil
	}
	if err := VerifyDecisionPayloadLock(authority.Kind, authority.View, authority.Request, nil); err != nil {
		return nil, nil, err
	}
	currentDigest, err := ComputeDecisionPayloadDigest(authority.Kind, authority.View, authority.Request)
	if err != nil {
		return nil, nil, err
	}
	if command.ExpectedPayloadDigest != "" && !PayloadDigestsEqual(command.ExpectedPayloadDigest, currentDigest) {
		return nil, nil, ErrPayloadDigestMismatch
	}
	if command.EditedBody != nil || command.EditedSubject != nil {
		newReq, newView, newDigest, editErr := applyConnectorWriteDraftEdit(
			editor, authority.Request, authority.View, command.EditedBody, command.EditedSubject,
		)
		if editErr != nil {
			return nil, nil, editErr
		}
		answer.ApprovedPayloadDigest = newDigest
		answer.EditedBodyApplied = true
		return newReq, newView, nil
	}
	if answer.Decision == "approve" && currentDigest != "" {
		answer.ApprovedPayloadDigest = currentDigest
	}
	return nil, nil, nil
}

func updateDecisionAnswerRow(
	ctx context.Context,
	tx pgx.Tx,
	decisionID, status string,
	encoded []byte,
	lifetime float64,
	callerActorID string,
	clearExpiry bool,
	updatedRequest, updatedView []byte,
) (pgtype.Timestamptz, error) {
	var expiresAt pgtype.Timestamptz
	var err error
	if len(updatedRequest) > 0 && len(updatedView) > 0 {
		err = tx.QueryRow(ctx, `UPDATE decisions SET status=$2, answer=$3, decided_at=clock_timestamp(), decided_by_actor_id=$5,
 finished_at=CASE WHEN $2 IN ('denied','answered','succeeded') THEN clock_timestamp() END,
 expires_at=CASE WHEN $6::boolean THEN NULL WHEN $4::float8>0 THEN clock_timestamp()+make_interval(secs => $4::float8) ELSE expires_at END,
 request=$7::jsonb, view=$8::jsonb
 WHERE id=$1 AND status IN ('pending','authorizing') RETURNING expires_at`,
			decisionID, status, encoded, lifetime, callerActorID, clearExpiry, updatedRequest, updatedView).Scan(&expiresAt)
	} else {
		err = tx.QueryRow(ctx, `UPDATE decisions SET status=$2, answer=$3, decided_at=clock_timestamp(), decided_by_actor_id=$5,
 finished_at=CASE WHEN $2 IN ('denied','answered','succeeded') THEN clock_timestamp() END,
 expires_at=CASE WHEN $6::boolean THEN NULL WHEN $4::float8>0 THEN clock_timestamp()+make_interval(secs => $4::float8) ELSE expires_at END
 WHERE id=$1 AND status IN ('pending','authorizing') RETURNING expires_at`,
			decisionID, status, encoded, lifetime, callerActorID, clearExpiry).Scan(&expiresAt)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return pgtype.Timestamptz{}, ErrConflict
	}
	return expiresAt, err
}

func (s *Service) checkClaimedDecisionPayloadLock(ctx context.Context, decisionID string, claim ClaimedDecision) (DecisionNotice, bool, error) {
	if VerifyApprovedDecisionPayloadLock(claim.Kind, claim.View, claim.Request, claim.Answer) == nil {
		return DecisionNotice{}, true, nil
	}
	out, err := s.finishDecisionWithCleanup(ctx, claim, DecisionResult{
		Status:  "failed",
		Outcome: "payload_digest_mismatch: the approved payload changed before execution, so nothing ran. Request a fresh approval.",
	})
	if err != nil {
		return DecisionNotice{}, false, err
	}
	if out.ownershipLost && isSkillPublishView(claim.Kind, claim.View) {
		return DecisionNotice{}, false, out.cleanupErr
	}
	if out.handedOffInTx {
		return out.notice, false, out.cleanupErr
	}
	notice, err := s.HandOffDecision(ctx, decisionID)
	if err != nil {
		return DecisionNotice{}, false, err
	}
	return notice, false, out.cleanupErr
}

func populateDecisionCardPayloadMeta(card *decisionCard, decision decisionRecord) {
	if !IsPayloadLockedKind(decision.Kind) {
		return
	}
	payloadDigest, triggerSource, ok := extractDecisionPayloadMetaStrict(decision.Request)
	if ok {
		card.PayloadDigest = payloadDigest
	}
	card.TriggerSource = triggerSource
}
