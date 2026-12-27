package agentconnectedapps

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// PreparedConfirmation is an authorized call that needs the sponsor's
// confirmation, ready to be stored with its card.
type PreparedConfirmation struct {
	Connection externalsource.AgentToolConnection
	Action     json.RawMessage
	Digest     string
	Card       typedcard.ConnectorWriteView
}

// Result is what Execute did with a call: ran it, with its Data, or held it
// for the sponsor's confirmation, with the card to post.
type Result struct {
	Data         any
	Confirmation *PreparedConfirmation
}

// confirmationAction is the stored call. DraftDigest pins the content of a
// draft that a send-draft call sends, which TeamHub read to build the card.
type confirmationAction struct {
	ToolSlug             string          `json:"tool_slug,omitempty"`
	ToolVersion          string          `json:"tool_version,omitempty"`
	Arguments            map[string]any  `json:"arguments,omitempty"`
	DraftDigest          string          `json:"draft_digest,omitempty"`
	CanvasSourceDigest   string          `json:"canvas_source_digest,omitempty"`
	UpstreamConnectionID string          `json:"upstream_connection_id,omitempty"`
	IdentityLabel        string          `json:"identity_label,omitempty"`
	NativeAuthMode       string          `json:"native_auth_mode,omitempty"`
	NativeConfirmation   json.RawMessage `json:"native_confirmation,omitempty"`
}

type confirmationReloadKey struct{}

// prepareConfirmation builds the stored call and its card from what will run
// for an authorized call on an active connection.
func (s *Service) prepareConfirmation(ctx context.Context, connection externalsource.AgentToolConnection, action confirmationAction, tier toolTier, canRemember bool) (Result, error) {
	selection, selErr := s.selectNativeToolkit(ctx, connection)
	if selErr != nil {
		return Result{}, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "select_toolkit", err: selErr}, "execute"), "select_toolkit", 1, 1)
	}
	canvas, err := s.checkedCanvasSource(ctx, connection, action)
	if err != nil {
		return Result{}, attachSearchDiagnostics(err, "canvas_source", 1, 1)
	}
	action.CanvasSourceDigest = canvas.digest
	card, complete := describeConfirmation(connection, action)
	card.CanRemember = canRemember
	card.EditableBody = IsEditableOutboundMessageTool(action.ToolSlug)
	s.attachConnectorAutonomy(ctx, connection, action, tier, &card)
	// A tool without its own card layout shows only its arguments, so they
	// must fit on the card: the sponsor approves nothing they cannot see.
	if !complete {
		return Result{}, &Error{Code: "invalid_input", Message: "The call is too large to show on a confirmation card",
			Issues: []Issue{{Path: "arguments", Code: "too_large_to_confirm", Message: "The arguments must fit on the sponsor's confirmation card"}}}
	}
	var rawDraft map[string]any
	if read := draftReadTool[action.ToolSlug]; read != "" {
		message, raw, err := s.readDraftWithRaw(ctx, connection, action)
		if err != nil {
			return Result{}, err
		}
		rawDraft = raw
		card.Message = message
		card.Title = mailTitle("Send an email", message.To)
		action.DraftDigest = digestOf(message)
	}
	if selection != nil {
		var draftSnap *directgoogle.DraftSnapshot
		if action.ToolSlug == "GMAIL_SEND_DRAFT" && rawDraft != nil {
			snap := directgoogle.ExtractDraftSnapshotFromGmailDraft(str(action.Arguments, "draft_id"), rawDraft)
			draftSnap = &snap
		}
		nativeConf, err := selection.PrepareConfirmation(ctx, connection, action.ToolSlug, action.Arguments, draftSnap)
		if err != nil {
			return Result{}, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "prepare_confirmation", err: err}, "execute"), "prepare_confirmation", 1, 1)
		}
		action.NativeAuthMode = selection.AuthMode()
		action.NativeConfirmation = nativeConf
	}
	encoded, err := json.Marshal(action)
	if err != nil {
		return Result{}, err
	}
	return Result{Confirmation: &PreparedConfirmation{
		Connection: connection, Action: encoded, Card: card,
		Digest: digestOf(map[string]any{"connection_id": connection.ID, "action": action}),
	}}, nil
}

// ExecuteConfirmed runs a stored call once after the sponsor approved it. The
// Agent's current authority over the connection is checked again, since it may
// have changed while the card waited. It reports "succeeded", "failed" (the
// call did not take effect), or "unknown", with a short outcome.
func (s *Service) ExecuteConfirmed(ctx context.Context, decisionID, tenantID, agentActorID, connectionID string, stored json.RawMessage) (status, outcome string, data any) {
	if s == nil || s.pool == nil || s.connections == nil || (s.provider == nil && len(s.nativeSelectors) == 0) {
		return "failed", "Connected app tools are unavailable.", nil
	}
	connection, err := s.grantedConnection(ctx, tenantID, agentActorID, connectionID)
	if err != nil {
		return "failed", "The Agent can no longer use this connected account.", nil
	}
	return s.executeConfirmedWithConnection(ctx, decisionID, tenantID, connection, stored)
}

// executeConfirmed is the callback-based form used by focused confirmation
// checks and by callers that already resolved the current grant.
func (s *Service) executeConfirmed(
	ctx context.Context,
	decisionID string,
	stored json.RawMessage,
	loadGranted func(context.Context) (externalsource.AgentToolConnection, error),
) (status, outcome string, data any) {
	var action confirmationAction
	decoder := json.NewDecoder(bytes.NewReader(stored))
	decoder.UseNumber()
	if err := decoder.Decode(&action); err != nil {
		return "failed", "TeamHub could not read the stored call.", nil
	}
	if s == nil || s.provider == nil {
		return "failed", "Connected app tools are unavailable.", nil
	}
	connection, err := loadGranted(ctx)
	if err != nil {
		return "failed", "The Agent can no longer use this connected account.", nil
	}
	if action.UpstreamConnectionID != "" && connection.UpstreamConnectionID != action.UpstreamConnectionID {
		return "failed", "The connected account changed after the card was posted, so the call was not run.", nil
	}
	if action.IdentityLabel != "" && connection.IdentityLabel != action.IdentityLabel {
		return "failed", "The connected account changed after the card was posted, so the call was not run.", nil
	}
	ctx = context.WithValue(ctx, confirmationReloadKey{}, loadGranted)
	return s.executeConfirmedWithConnection(ctx, decisionID, "", connection, stored)
}

func (s *Service) executeConfirmedWithConnection(ctx context.Context, decisionID, tenantID string, connection externalsource.AgentToolConnection, stored json.RawMessage) (status, outcome string, data any) {
	var action confirmationAction
	decoder := json.NewDecoder(bytes.NewReader(stored))
	decoder.UseNumber()
	if err := decoder.Decode(&action); err != nil {
		return "failed", "TeamHub could not read the stored call.", nil
	}
	if tenantID == "" {
		tenantID = routeTenantID(ctx)
	}
	ctx = withRouteTenantID(ctx, tenantID)
	defer func() {
		s.logCall(ctx, "confirmation", connection, action.ToolSlug, action.ToolVersion, status, "decision_id", decisionID)
	}()
	selection, selErr := s.selectNativeToolkit(ctx, connection)
	if selErr != nil {
		return "failed", "TeamHub could not verify the connected app authentication mode, so the call was not run.", nil
	}
	if action.NativeAuthMode != "" && (selection == nil || selection.AuthMode() != action.NativeAuthMode) {
		return "failed", "The connected app authentication mode changed after the card was posted, so the call was not run.", nil
	}
	if action.NativeAuthMode == "" && selection != nil {
		return "failed", "The connected app authentication mode changed after the card was posted, so the call was not run.", nil
	}
	guardTarget := s.connectorGuardTargetPreCheck(connection, selection, action.ToolSlug, action.ToolVersion, action.Arguments)
	var guardCheck outboundguard.CheckResult
	guardSettled := false
	defer func() {
		if !guardSettled && s.outboundGuard != nil && guardTarget != "" && guardCheck.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(tenantID, guardTarget, guardCheck.Epoch)
		}
	}()
	if s.outboundGuard != nil && guardTarget != "" {
		guardCheck = s.outboundGuard.CheckAndConsume(tenantID, guardTarget)
		if !guardCheck.Allowed {
			circuitErr := outboundCircuitOpenError(guardCheck)
			return "failed", circuitErr.Code + ": " + circuitErr.Message + ".", nil
		}
	}
	if err := s.checkConnectionActive(ctx, connection); err != nil {
		if s.recordConnectorPreFlightFailure(tenantID, guardTarget, guardCheck, err) {
			guardSettled = true
		}
		var domain *Error
		if errors.As(err, &domain) && (domain.Code == "connection_not_active" || domain.Code == "provider_auth_failed") {
			return "failed", "The connected account is not active.", nil
		}
		return "failed", "TeamHub could not reach the connected app to verify the account, so the call was not run.", nil
	}
	tool, err := s.pinnedTool(ctx, connection, action.ToolSlug, action.ToolVersion, "execute")
	if err != nil {
		if s.recordConnectorPreFlightFailure(tenantID, guardTarget, guardCheck, err) {
			guardSettled = true
		}
		var domain *Error
		if errors.As(err, &domain) && len(domain.Issues) > 0 {
			// A pinned version that is gone names itself.
			return "failed", domain.Message + ".", nil
		}
		if errors.As(err, &domain) && domain.Code == "tool_not_found" {
			return "failed", "The connected app tool is no longer available.", nil
		}
		return "failed", "TeamHub could not reach the connected app, so the call was not run.", nil
	}
	tier := classifyTool(tool, action.Arguments)
	if selection != nil {
		if nativeTier := selection.ClassifyTool(tool.Slug, action.Arguments); nativeTier < tier {
			tier = nativeTier
		}
	}
	refinedTarget := connectorGuardTargetForTier(connection.AppKey, connection.ToolkitSlug, action.ToolSlug, tier)
	if s.outboundGuard != nil && refinedTarget != "" && refinedTarget != guardTarget {
		if guardTarget != "" && guardCheck.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(tenantID, guardTarget, guardCheck.Epoch)
		}
		guardTarget = ""
		guardCheck = outboundguard.CheckResult{}
		nextCheck := s.outboundGuard.CheckAndConsume(tenantID, refinedTarget)
		if !nextCheck.Allowed {
			circuitErr := outboundCircuitOpenError(nextCheck)
			return "failed", circuitErr.Code + ": " + circuitErr.Message + ".", nil
		}
		guardTarget = refinedTarget
		guardCheck = nextCheck
	}
	var currentDraftSnap *directgoogle.DraftSnapshot
	if action.DraftDigest != "" {
		message, rawDraft, err := s.readDraftWithRaw(ctx, connection, action)
		if err != nil {
			return "failed", "TeamHub could not read the draft to check it, so it was not sent.", nil
		}
		if !digestsEqual(digestOf(message), action.DraftDigest) {
			return "failed", "The draft changed after the card was posted, so it was not sent.", nil
		}
		if action.ToolSlug == "GMAIL_SEND_DRAFT" && rawDraft != nil {
			snap := directgoogle.ExtractDraftSnapshotFromGmailDraft(str(action.Arguments, "draft_id"), rawDraft)
			currentDraftSnap = &snap
		}
	}
	canvas, err := s.checkedCanvasSource(ctx, connection, action)
	if err != nil {
		return "failed", "The email canvas changed or could not be checked. Update the Gmail draft from the current canvas and request a new confirmation; nothing was sent.", nil
	}
	if reload, ok := ctx.Value(confirmationReloadKey{}).(func(context.Context) (externalsource.AgentToolConnection, error)); ok {
		current, reloadErr := reload(ctx)
		if reloadErr != nil || current != connection {
			return "failed", "The Agent can no longer use this connected account.", nil
		}
	}
	var execution composio.ToolExecution
	if selection != nil {
		if len(action.NativeConfirmation) == 0 {
			return "failed", "The confirmed action digest is missing, so the call was not run.", nil
		}
		execution, err = selection.ExecuteConfirmedTool(ctx, connection, action.ToolSlug, action.Arguments, action.NativeConfirmation, currentDraftSnap)
		if s.outboundGuard != nil && guardTarget != "" {
			s.recordConnectorOutboundStatus(tenantID, guardTarget, guardCheck, execution, err)
			guardSettled = true
		}
		if err != nil {
			switch {
			case errors.Is(err, directgoogle.ErrDraftChanged):
				return "failed", "The draft changed after the card was posted, so it was not sent.", nil
			case errors.Is(err, directgoogle.ErrDigestMismatch):
				return "failed", "The confirmed action digest did not match, so the call was not run.", nil
			case errors.Is(err, externalsource.ErrNotActive),
				errors.Is(err, directgoogle.ErrNotConfigured),
				errors.Is(err, directgoogle.ErrNotConnected),
				errors.Is(err, directgoogle.ErrTokenRevoked):
				return "failed", "Direct Google OAuth authorization is no longer valid, so the call was not run.", nil
			case errors.Is(err, externalsource.ErrInvalid),
				errors.Is(err, directgoogle.ErrInvalid),
				errors.Is(err, directgoogle.ErrForbidden):
				return "failed", "The confirmed action input was rejected, so the call was not run.", nil
			case errors.Is(err, directgoogle.ErrBridgeUnavailable):
				return "failed", "Direct Google OAuth RPC bridge is unavailable, so the call was not run.", nil
			}
			status, outcome, value := failedOrUnknown(err)
			if status == "unknown" {
				s.recordCanvasSend(ctx, connection, canvas, "unknown", "The Agent's send was not confirmed. Check Sent in Gmail before sending again.")
			}
			return status, outcome, value
		}
	} else {
		if s.provider == nil {
			return "failed", "Connected app tools are unavailable.", nil
		}
		execution, err = s.provider.ExecuteTool(ctx, connection.UpstreamConnectionID, connection.UserID,
			action.ToolSlug, action.ToolVersion, action.Arguments)
		if s.outboundGuard != nil && guardTarget != "" {
			s.recordConnectorOutboundStatus(tenantID, guardTarget, guardCheck, execution, err)
			guardSettled = true
		}
		if err != nil {
			status, outcome, value := failedOrUnknown(err)
			if status == "unknown" {
				s.recordCanvasSend(ctx, connection, canvas, "unknown", "The Agent's send was not confirmed. Check Sent in Gmail before sending again.")
			}
			return status, outcome, value
		}
	}
	if !execution.Successful {
		outcome := "The connected application rejected the call."
		if detail := providerErrorText(execution.Error); detail != "" {
			outcome += " " + detail
		}
		return "failed", outcome, nil
	}
	s.recordCanvasSend(ctx, connection, canvas, "sent", "")
	return "succeeded", "", sanitizeValue(execution.Data)
}

// grantedConnection checks the Agent's current grant on the connection
// without a credential token: the settle job acts on the sponsor's approval.
func (s *Service) grantedConnection(ctx context.Context, tenantID, agentActorID, connectionID string) (externalsource.AgentToolConnection, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return externalsource.AgentToolConnection{}, err
	}
	defer tx.Rollback(ctx)
	connection, err := s.connections.LockGrantedAgentToolConnectionInTx(ctx, tx, agentActorID, tenantID, connectionID)
	resolveVirtual := false
	var sponsorAccountID, agentType string
	var grantStates map[string]virtualAppGrantState
	if errors.Is(err, externalsource.ErrNotFound) && len(s.nativeSelectors) > 0 {
		sponsorAccountID, agentType, err = s.lookupAgentSponsorAccountInTx(ctx, tx, tenantID, agentActorID)
		if err != nil {
			return externalsource.AgentToolConnection{}, err
		}
		if sponsorAccountID != "" && virtualNativeEligibleForAgent(agentType) {
			grantStates, err = lookupVirtualAppGrantStatesInTx(ctx, tx, tenantID, agentActorID)
			if err != nil {
				return externalsource.AgentToolConnection{}, err
			}
			resolveVirtual = true
		}
	} else if err != nil {
		return externalsource.AgentToolConnection{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return externalsource.AgentToolConnection{}, err
	}
	if resolveVirtual {
		virtualConn, ok, virtErr := s.resolveVirtualNativeConnection(ctx, tenantID, sponsorAccountID, agentActorID, connectionID)
		if virtErr != nil {
			return externalsource.AgentToolConnection{}, virtErr
		}
		if !ok {
			return externalsource.AgentToolConnection{}, externalsource.ErrNotFound
		}
		allowed, policy := resolveVirtualNativeGrantPolicy(agentType, grantStates[virtualConn.AppKey])
		if !allowed {
			return externalsource.AgentToolConnection{}, externalsource.ErrNotFound
		}
		virtualConn.WritePolicy = policy
		return virtualConn, nil
	}
	return connection, nil
}

// failedOrUnknown classifies a provider error. A request the provider refused
// outright did not take effect; anything else may have.
func failedOrUnknown(err error) (string, string, any) {
	if status, ok := composio.ErrorStatus(err); ok && status >= 400 && status < 500 &&
		status != http.StatusRequestTimeout && status != http.StatusTooManyRequests {
		return "failed", mapToolError(err, "execute").Message + ".", nil
	}
	return "unknown", "The connected application did not confirm the result.", nil
}

func providerErrorText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return truncate(text, 500)
	}
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	return truncate(string(raw), 500)
}

func (s *Service) checkConnectionActive(ctx context.Context, connection externalsource.AgentToolConnection) error {
	status, err := s.liveConnectionStatus(ctx, connection)
	if err != nil {
		return attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "connection_status", err: err}, "execute"), "connection_status", 1, 1)
	}
	if status != composio.ConnectionActive {
		return mapToolError(externalsource.ErrNotActive, "execute")
	}
	return nil
}

// readTool runs a read-only provider tool and returns its data object.
func (s *Service) readTool(ctx context.Context, connection externalsource.AgentToolConnection, slug, version string, arguments map[string]any) (map[string]any, error) {
	selection, selErr := s.selectNativeToolkit(ctx, connection)
	if selErr != nil {
		return nil, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "select_toolkit", err: selErr}, "read"), "select_toolkit", 1, 1)
	}
	var execution composio.ToolExecution
	var err error
	if selection != nil {
		execution, err = selection.ExecuteTool(withRouteWritePolicy(ctx, connection.WritePolicy), connection.UpstreamConnectionID, slug, version, arguments)
	} else {
		if s.provider == nil {
			return nil, attachSearchDiagnostics(unavailableError(nil), "read_draft", 1, 1)
		}
		execution, err = s.provider.ExecuteTool(ctx, connection.UpstreamConnectionID, connection.UserID, slug, version, arguments)
	}
	if err != nil {
		return nil, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "read_draft", err: err}, "read"), "read_draft", 1, 1)
	}
	data, ok := execution.Data.(map[string]any)
	if !execution.Successful || !ok {
		return nil, &Error{Code: "tool_execution_failed", Message: "The connected application did not return the draft"}
	}
	// Some tools wrap their result in their own execution envelope.
	if inner, ok := data["data"].(map[string]any); ok {
		if _, wrapped := data["successful"]; wrapped {
			data = inner
		}
	}
	if inner, ok := data["response_data"].(map[string]any); ok {
		data = inner
	}
	return data, nil
}

func digestOf(value any) string {
	encoded, _ := json.Marshal(value)
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func digestsEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

var errDraftUnreadable = errors.New("draft content is unreadable")
