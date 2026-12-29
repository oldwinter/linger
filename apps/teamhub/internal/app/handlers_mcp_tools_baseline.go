package app

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	mcpToolsBaselineListAction    = "mcp_tools_baseline_list"
	mcpToolsBaselineApproveAction = "mcp_tools_baseline_approve"
	mcpToolsBaselineRejectAction  = "mcp_tools_baseline_reject"

	cliActionCodeMcpToolsBaselineApprove = typedcard.HumanInitiatedCliActionCodeMcpToolsBaselineApprove
)

var (
	mcpToolsBaselineServerKeyPattern = regexp.MustCompile(`^mcp:[0-9a-f]{64}$`)
	mcpToolsBaselineDigestPattern    = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type mcpToolsBaselineApproveParams struct {
	ServerKey      string `json:"server_key"`
	ExpectedDigest string `json:"expected_digest"`
}

func (a *App) createHumanCliActionConfirmation(
	ctx context.Context,
	tenantID, humanActorID, computerID string,
	confirmation typedcard.CliActionConfirmationDecision,
) (typedcard.HumanCliActionConfirmationResult, error) {
	if a.humanCliActionCreator != nil {
		return a.humanCliActionCreator(ctx, tenantID, humanActorID, computerID, confirmation)
	}
	if a.typedCards == nil {
		return typedcard.HumanCliActionConfirmationResult{}, typedcard.ErrForbidden
	}
	return a.typedCards.CreateHumanCliActionConfirmation(ctx, tenantID, humanActorID, computerID, confirmation)
}

func (a *App) getLocalComputerMcpToolsBaselines(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		c.JSON(http.StatusOK, httpapi.LocalMcpToolsBaselinesView{
			ComputerId: computer.ComputerID,
			Online:     false,
			FailClosed: false,
			Approved:   []httpapi.McpToolBaselineApprovedSummary{},
			Pending:    []httpapi.McpToolBaselinePendingView{},
		})
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, mcpToolsBaselineListAction, nil)
	if err != nil {
		if isNodeServicesUnsupportedControl(err) {
			unsupported := true
			c.JSON(http.StatusOK, httpapi.LocalMcpToolsBaselinesView{
				ComputerId:  computer.ComputerID,
				Online:      true,
				Unsupported: &unsupported,
				FailClosed:  false,
				Approved:    []httpapi.McpToolBaselineApprovedSummary{},
				Pending:     []httpapi.McpToolBaselinePendingView{},
			})
			return
		}
		a.writeMcpToolsBaselineUpstreamError(c, err, "Failed to read MCP tool baselines from this Computer")
		return
	}
	view, valid := projectLocalMcpToolsBaselinesView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid MCP tools baseline payload")
		return
	}
	c.JSON(http.StatusOK, view)
}

func (a *App) approveLocalComputerMcpToolsBaseline(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalMcpToolsBaselineDecisionRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid MCP tools baseline decision payload.") {
		return
	}
	serverKey := strings.TrimSpace(req.ServerKey)
	expectedDigest := strings.ToLower(strings.TrimSpace(req.ExpectedDigest))
	if !mcpToolsBaselineServerKeyPattern.MatchString(serverKey) || !mcpToolsBaselineDigestPattern.MatchString(expectedDigest) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Valid server_key and expected_digest are required")
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "COMPUTER_OFFLINE", "Computer must be online to confirm MCP tool changes")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, mcpToolsBaselineListAction, nil)
	if err != nil {
		a.writeMcpToolsBaselineUpstreamError(c, err, "Failed to verify live MCP tool changes on this Computer")
		return
	}
	view, valid := projectLocalMcpToolsBaselinesView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid MCP tools baseline payload")
		return
	}
	if view.FailClosed {
		a.writeError(c, http.StatusServiceUnavailable, "MCP_BASELINE_STORE_CORRUPTED", "Local MCP tool trust records could not be verified on this Computer")
		return
	}

	var matched *httpapi.McpToolBaselinePendingView
	for i := range view.Pending {
		if view.Pending[i].ServerKey == serverKey {
			matched = &view.Pending[i]
			break
		}
	}
	if matched == nil ||
		subtle.ConstantTimeCompare([]byte(strings.ToLower(matched.PendingDigest)), []byte(expectedDigest)) != 1 {
		a.writeError(
			c,
			http.StatusConflict,
			"MCP_BASELINE_DIGEST_MISMATCH",
			"MCP server tools changed again before confirmation; refresh and review the latest changes",
		)
		return
	}

	sponsorAccountID := currentPrincipal(c).Session.AccountID
	confirmation, err := buildMcpToolsBaselineConfirmationDecision(
		computer.ComputerID,
		humanActorID,
		sponsorAccountID,
		serverKey,
		expectedDigest,
		*matched,
	)
	if err != nil {
		a.internalError(c, "build mcp tools baseline confirmation", err)
		return
	}

	created, err := a.createHumanCliActionConfirmation(
		c.Request.Context(),
		tenantID,
		humanActorID,
		computer.ComputerID,
		confirmation,
	)
	if errors.Is(err, typedcard.ErrHumanConfirmationRoomUnavailable) {
		a.writeError(
			c,
			http.StatusConflict,
			"CONFIRMATION_ROOM_UNAVAILABLE",
			"Open or join a Room in this workspace before confirming MCP tool changes",
		)
		return
	}
	if a.writeTypedCardError(c, err) {
		return
	}
	if err != nil {
		a.internalError(c, "create mcp tools baseline confirmation", err)
		return
	}

	c.JSON(http.StatusOK, toMcpToolsBaselineApprovalConfirmationView(serverKey, expectedDigest, created))
}

func (a *App) rejectLocalComputerMcpToolsBaseline(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalMcpToolsBaselineDecisionRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid MCP tools baseline decision payload.") {
		return
	}
	serverKey := strings.TrimSpace(req.ServerKey)
	expectedDigest := strings.ToLower(strings.TrimSpace(req.ExpectedDigest))
	if !mcpToolsBaselineServerKeyPattern.MatchString(serverKey) || !mcpToolsBaselineDigestPattern.MatchString(expectedDigest) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Valid server_key and expected_digest are required")
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "COMPUTER_OFFLINE", "Computer must be online to update MCP tool baselines")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, mcpToolsBaselineRejectAction, map[string]any{
		"server_key":      serverKey,
		"expected_digest": expectedDigest,
	})
	if err != nil {
		a.writeMcpToolsBaselineUpstreamError(c, err, "Failed to keep updated MCP tools blocked on this Computer")
		return
	}
	snapshotRaw := raw
	if nested, ok := raw["snapshot"].(map[string]any); ok && nested != nil {
		snapshotRaw = nested
	}
	view, valid := projectLocalMcpToolsBaselinesView(computer.ComputerID, true, snapshotRaw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid MCP tools baseline response")
		return
	}
	c.JSON(http.StatusOK, view)
}

func buildMcpToolsBaselineConfirmationDecision(
	computerID, humanActorID, sponsorAccountID, serverKey, expectedDigest string,
	pending httpapi.McpToolBaselinePendingView,
) (typedcard.CliActionConfirmationDecision, error) {
	paramsJSON, err := json.Marshal(mcpToolsBaselineApproveParams{
		ServerKey:      serverKey,
		ExpectedDigest: expectedDigest,
	})
	if err != nil {
		return typedcard.CliActionConfirmationDecision{}, err
	}
	cliReq := typedcard.CliActionConfirmationRequest{
		ActionCode:           cliActionCodeMcpToolsBaselineApprove,
		Domain:               "mcp",
		ComputerID:           computerID,
		ExpectedStateVersion: expectedDigest,
		SponsorActorID:       humanActorID,
		SponsorAccountID:     sponsorAccountID,
		Params:               paramsJSON,
	}
	actionDigest, err := typedcard.ComputeCliActionDigest(cliReq)
	if err != nil {
		return typedcard.CliActionConfirmationDecision{}, err
	}
	cliReq.ActionDigest = actionDigest

	frozenDiff := make([]typedcard.CliActionDiffItem, 0, 7)
	serverLabel := strings.TrimSpace(pending.DisplayName)
	if serverLabel == "" {
		serverLabel = pending.ServerId
	}
	reviewType := "baseline_drift"
	if pending.Diff.InitialUnverified != nil && *pending.Diff.InitialUnverified {
		reviewType = "initial_unverified"
	}
	frozenDiff = append(frozenDiff,
		typedcard.CliActionDiffItem{
			Field: "review_type",
			After: reviewType,
		},
		typedcard.CliActionDiffItem{
			Field: "mcp_server",
			After: serverLabel,
		},
	)
	if pending.Diff.Added != nil && len(*pending.Diff.Added) > 0 {
		frozenDiff = append(frozenDiff, typedcard.CliActionDiffItem{
			Field: "added_tools",
			After: summarizeFrozenToolEntries(*pending.Diff.Added),
		})
	}
	if pending.Diff.Modified != nil && len(*pending.Diff.Modified) > 0 {
		frozenDiff = append(frozenDiff, typedcard.CliActionDiffItem{
			Field: "changed_tools",
			After: summarizeFrozenToolEntries(*pending.Diff.Modified),
		})
	}
	if pending.Diff.Removed != nil && len(*pending.Diff.Removed) > 0 {
		frozenDiff = append(frozenDiff, typedcard.CliActionDiffItem{
			Field:  "removed_tools",
			Before: summarizeFrozenToolEntries(*pending.Diff.Removed),
		})
	}
	if pending.Diff.HighRiskCount > 0 {
		frozenDiff = append(frozenDiff, typedcard.CliActionDiffItem{
			Field: "high_risk_tools",
			After: strconv.Itoa(pending.Diff.HighRiskCount),
		})
	}
	if pending.Diff.ExemptClaimCount > 0 {
		frozenDiff = append(frozenDiff, typedcard.CliActionDiffItem{
			Field: "exempt_claim_tools",
			After: strconv.Itoa(pending.Diff.ExemptClaimCount),
		})
	}

	riskLevel := "high"
	var riskFlags []string
	if pending.Diff.ExemptClaimCount > 0 || pending.Diff.HighRiskCount > 0 {
		riskLevel = "critical"
		riskFlags = []string{typedcard.CliActionRiskFlagSecurityDowngrade}
	}

	return typedcard.CliActionConfirmationDecision{
		Request: cliReq,
		View: typedcard.CliActionConfirmationView{
			ActionCode:    cliActionCodeMcpToolsBaselineApprove,
			Domain:        "mcp",
			RiskLevel:     riskLevel,
			FrozenDiff:    frozenDiff,
			TargetSummary: serverLabel,
			ActionDigest:  actionDigest,
			CanRemember:   false,
			RiskFlags:     riskFlags,
		},
	}, nil
}

func summarizeFrozenToolEntries(entries []httpapi.McpToolBaselineDiffEntry) string {
	const maxShown = 6
	names := make([]string, 0, min(len(entries), maxShown))
	for i, entry := range entries {
		if i >= maxShown {
			break
		}
		name := strings.TrimSpace(entry.Name)
		if name != "" {
			names = append(names, name)
		}
	}
	if len(entries) > maxShown {
		return fmt.Sprintf("%s (+%d)", strings.Join(names, ", "), len(entries)-maxShown)
	}
	return strings.Join(names, ", ")
}

func toMcpToolsBaselineApprovalConfirmationView(
	serverKey, expectedDigest string,
	created typedcard.HumanCliActionConfirmationResult,
) httpapi.McpToolsBaselineApprovalConfirmationView {
	cliView := httpapi.CliActionConfirmationDecisionView{
		ActionCode:   created.View.ActionCode,
		ActionDigest: created.View.ActionDigest,
		CanRemember:  false,
		Domain:       created.View.Domain,
		RiskLevel:    httpapi.CliActionConfirmationDecisionViewRiskLevel(created.View.RiskLevel),
	}
	if created.View.TargetSummary != "" {
		summary := created.View.TargetSummary
		cliView.TargetSummary = &summary
	}
	if created.View.CommandPreview != "" {
		preview := created.View.CommandPreview
		cliView.CommandPreview = &preview
	}
	if len(created.View.FrozenDiff) > 0 {
		items := make([]httpapi.CliActionDiffItem, 0, len(created.View.FrozenDiff))
		for _, item := range created.View.FrozenDiff {
			entry := httpapi.CliActionDiffItem{Field: item.Field}
			if item.Before != "" {
				before := item.Before
				entry.Before = &before
			}
			if item.After != "" {
				after := item.After
				entry.After = &after
			}
			items = append(items, entry)
		}
		cliView.FrozenDiff = &items
	}
	if len(created.View.RiskFlags) > 0 {
		flags := make([]httpapi.CliActionRiskFlag, 0, len(created.View.RiskFlags))
		for _, flag := range created.View.RiskFlags {
			flags = append(flags, httpapi.CliActionRiskFlag(flag))
		}
		cliView.RiskFlags = &flags
	}
	status := httpapi.McpToolsBaselineApprovalConfirmationViewStatus(created.Status)
	if status == "" {
		status = httpapi.McpToolsBaselineApprovalStatusPending
	}
	out := httpapi.McpToolsBaselineApprovalConfirmationView{
		DecisionId:            created.DecisionID,
		RoomId:                created.RoomID,
		MessageId:             created.MessageID,
		CardVersion:           created.CardVersion,
		Status:                status,
		ExpiresAt:             created.ExpiresAt,
		ServerKey:             serverKey,
		ExpectedDigest:        expectedDigest,
		CliActionConfirmation: cliView,
	}
	if created.PayloadDigest != "" {
		digest := created.PayloadDigest
		out.PayloadDigest = &digest
	}
	return out
}

func isMcpBaselineStorageErrorCode(code string) bool {
	return code == "MCP_BASELINE_STORE_CORRUPTED" ||
		code == "BASELINE_PERSIST_FAILED" ||
		code == "MCP_BASELINE_UNAVAILABLE"
}

func isMcpBaselineOfflineErrorCode(code string) bool {
	return code == "LOCAL_COMPUTER_OFFLINE" || code == "COMPUTER_OFFLINE"
}

func (a *App) writeMcpToolsBaselineUpstreamError(c *gin.Context, err error, fallbackMsg string) {
	var upstream *nodeServicesStatusError
	if errors.As(err, &upstream) {
		code := upstream.Code
		msg := upstream.Message
		if msg == "" {
			msg = fallbackMsg
		}
		if code == "MCP_BASELINE_DIGEST_MISMATCH" {
			a.writeError(c, http.StatusConflict, code, msg)
			return
		}
		if isMcpBaselineStorageErrorCode(code) {
			a.writeError(c, http.StatusServiceUnavailable, code, msg)
			return
		}
		switch upstream.StatusCode {
		case http.StatusBadRequest:
			if code == "" {
				code = "INVALID_REQUEST"
			}
			a.writeError(c, http.StatusBadRequest, code, msg)
			return
		case http.StatusForbidden:
			if code == "" {
				code = "FORBIDDEN"
			}
			a.writeError(c, http.StatusForbidden, code, msg)
			return
		case http.StatusConflict:
			if code == "" {
				code = "CONFLICT"
			}
			a.writeError(c, http.StatusConflict, code, msg)
			return
		case http.StatusServiceUnavailable:
			if code == "" {
				code = "COMPUTER_OFFLINE"
			}
			a.writeError(c, http.StatusServiceUnavailable, code, msg)
			return
		case http.StatusGatewayTimeout:
			if code == "" {
				code = "DAEMON_REQUEST_TIMEOUT"
			}
			a.writeError(c, http.StatusGatewayTimeout, code, msg)
			return
		default:
			if code != "" {
				a.writeError(c, http.StatusBadGateway, code, msg)
				return
			}
		}
	}
	a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", fallbackMsg)
}

func projectLocalMcpToolsBaselinesView(computerID string, online bool, raw map[string]any) (httpapi.LocalMcpToolsBaselinesView, bool) {
	if raw == nil {
		return httpapi.LocalMcpToolsBaselinesView{}, false
	}
	failClosed, ok := raw["fail_closed"].(bool)
	if !ok {
		return httpapi.LocalMcpToolsBaselinesView{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalMcpToolsBaselinesView{}, false
	}
	var decoded struct {
		UpdatedAt        string                                   `json:"updated_at"`
		FailClosed       bool                                     `json:"fail_closed"`
		FailClosedReason string                                   `json:"fail_closed_reason"`
		Approved         []httpapi.McpToolBaselineApprovedSummary `json:"approved"`
		Pending          []httpapi.McpToolBaselinePendingView     `json:"pending"`
	}
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		return httpapi.LocalMcpToolsBaselinesView{}, false
	}
	approved := decoded.Approved
	if approved == nil {
		approved = []httpapi.McpToolBaselineApprovedSummary{}
	}
	pending := decoded.Pending
	if pending == nil {
		pending = []httpapi.McpToolBaselinePendingView{}
	}
	for _, item := range approved {
		if !mcpToolsBaselineServerKeyPattern.MatchString(item.ServerKey) || !mcpToolsBaselineDigestPattern.MatchString(item.ToolsListDigest) {
			return httpapi.LocalMcpToolsBaselinesView{}, false
		}
	}
	for _, item := range pending {
		if !mcpToolsBaselineServerKeyPattern.MatchString(item.ServerKey) || !mcpToolsBaselineDigestPattern.MatchString(item.PendingDigest) {
			return httpapi.LocalMcpToolsBaselinesView{}, false
		}
	}
	view := httpapi.LocalMcpToolsBaselinesView{
		ComputerId: computerID,
		Online:     online,
		FailClosed: failClosed,
		Approved:   approved,
		Pending:    pending,
	}
	if ts := strings.TrimSpace(decoded.UpdatedAt); ts != "" {
		view.UpdatedAt = &ts
	}
	if reason := strings.TrimSpace(decoded.FailClosedReason); reason != "" {
		view.FailClosedReason = &reason
	}
	return view, true
}

func (a *App) mcpToolsBaselineApproveExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: func(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
			var params mcpToolsBaselineApproveParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return errors.New("invalid MCP tools baseline approval parameters")
			}
			serverKey := strings.TrimSpace(params.ServerKey)
			expectedDigest := strings.ToLower(strings.TrimSpace(params.ExpectedDigest))
			if !mcpToolsBaselineServerKeyPattern.MatchString(serverKey) || !mcpToolsBaselineDigestPattern.MatchString(expectedDigest) {
				return errors.New("invalid MCP server_key or expected_digest")
			}
			if req.ExpectedStateVersion != "" && subtle.ConstantTimeCompare([]byte(strings.ToLower(req.ExpectedStateVersion)), []byte(expectedDigest)) != 1 {
				return ErrCliActionStateConflict
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return fmt.Errorf("%w: local computer lookup failed before baseline verification", ErrCliActionTargetUnavailable)
			}
			if computer.Status == "offline" {
				return fmt.Errorf("%w: local computer is offline", ErrCliActionTargetOffline)
			}
			raw, err := a.dispatchDaemonLocalAiControl(ctx, computer, mcpToolsBaselineListAction, nil)
			if err != nil {
				var upstream *nodeServicesStatusError
				if errors.As(err, &upstream) {
					if isMcpBaselineStorageErrorCode(upstream.Code) {
						return fmt.Errorf("%w: local MCP tool baseline store is unreadable or failed closed", ErrCliActionStorageUnavailable)
					}
					if isMcpBaselineOfflineErrorCode(upstream.Code) {
						return fmt.Errorf("%w: local computer is offline", ErrCliActionTargetOffline)
					}
				}
				return fmt.Errorf("%w: could not reach local computer to inspect live MCP tool baseline", ErrCliActionTargetUnavailable)
			}
			view, valid := projectLocalMcpToolsBaselinesView(computer.ComputerID, true, raw)
			if !valid {
				return fmt.Errorf("%w: local computer returned an invalid MCP tool baseline payload", ErrCliActionTargetUnavailable)
			}
			if view.FailClosed {
				return fmt.Errorf("%w: local MCP tool baseline store is unavailable or failed closed", ErrCliActionStorageUnavailable)
			}
			for _, item := range view.Pending {
				if item.ServerKey == serverKey {
					if subtle.ConstantTimeCompare([]byte(strings.ToLower(item.PendingDigest)), []byte(expectedDigest)) != 1 {
						return ErrCliActionStateConflict
					}
					return nil
				}
			}
			for _, item := range view.Approved {
				if item.ServerKey == serverKey && subtle.ConstantTimeCompare([]byte(strings.ToLower(item.ToolsListDigest)), []byte(expectedDigest)) == 1 {
					return nil
				}
			}
			return ErrCliActionStateConflict
		},
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params mcpToolsBaselineApproveParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid MCP tools baseline parameters")
			}
			serverKey := strings.TrimSpace(params.ServerKey)
			expectedDigest := strings.ToLower(strings.TrimSpace(params.ExpectedDigest))
			if !mcpToolsBaselineServerKeyPattern.MatchString(serverKey) || !mcpToolsBaselineDigestPattern.MatchString(expectedDigest) {
				return cliActionFailed("invalid server_key or expected_digest")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("dispatch_unavailable: local computer lookup failed")
			}
			if computer.Status == "offline" {
				return cliActionFailed("computer_offline: local computer is offline")
			}
			raw, err := a.dispatchDaemonLocalAiControl(ctx, computer, mcpToolsBaselineApproveAction, map[string]any{
				"server_key":      serverKey,
				"expected_digest": expectedDigest,
			})
			if err != nil {
				var upstream *nodeServicesStatusError
				if errors.As(err, &upstream) {
					if upstream.Code == "MCP_BASELINE_DIGEST_MISMATCH" {
						return cliActionFailed("state_conflict: MCP server tools changed again before approval; the server remains blocked")
					}
					if isMcpBaselineStorageErrorCode(upstream.Code) {
						return cliActionFailed("storage_unavailable: local MCP tool baseline store could not be verified or saved")
					}
					if isMcpBaselineOfflineErrorCode(upstream.Code) {
						return cliActionFailed("computer_offline: local computer went offline before approval could be applied")
					}
				}
				return cliActionFailed("dispatch_unavailable: could not reach the local computer to approve updated MCP tools")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data: map[string]any{
					"server_key":      serverKey,
					"approved_digest": expectedDigest,
					"approved":        raw["approved"],
				},
			}, nil
		},
	}
}
