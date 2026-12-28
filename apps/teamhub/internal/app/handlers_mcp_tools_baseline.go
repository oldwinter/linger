package app

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	mcpToolsBaselineListAction    = "mcp_tools_baseline_list"
	mcpToolsBaselineApproveAction = "mcp_tools_baseline_approve"
	mcpToolsBaselineRejectAction  = "mcp_tools_baseline_reject"

	cliActionCodeMcpToolsBaselineApprove = "mcp.tools_baseline.approve"
)

var (
	mcpToolsBaselineServerKeyPattern = regexp.MustCompile(`^mcp:[0-9a-f]{64}$`)
	mcpToolsBaselineDigestPattern    = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type mcpToolsBaselineApproveParams struct {
	ServerKey      string `json:"server_key"`
	ExpectedDigest string `json:"expected_digest"`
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
	a.decideLocalComputerMcpToolsBaseline(c, true, "Failed to approve updated MCP tools on this Computer")
}

func (a *App) rejectLocalComputerMcpToolsBaseline(c *gin.Context) {
	a.decideLocalComputerMcpToolsBaseline(c, false, "Failed to keep updated MCP tools blocked on this Computer")
}

func (a *App) decideLocalComputerMcpToolsBaseline(c *gin.Context, approve bool, fallbackErr string) {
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

	payload := map[string]any{
		"server_key":      serverKey,
		"expected_digest": expectedDigest,
	}
	var (
		raw map[string]any
		err error
	)
	if approve {
		raw, err = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, mcpToolsBaselineApproveAction, payload)
	} else {
		raw, err = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, mcpToolsBaselineRejectAction, payload)
	}
	if err != nil {
		a.writeMcpToolsBaselineUpstreamError(c, err, fallbackErr)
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

func (a *App) writeMcpToolsBaselineUpstreamError(c *gin.Context, err error, fallbackMsg string) {
	var upstream *nodeServicesStatusError
	if errors.As(err, &upstream) {
		code := upstream.Code
		msg := upstream.Message
		if msg == "" {
			msg = fallbackMsg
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
				return errors.New("expected_state_version does not match expected_digest")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return errors.New("local computer is unavailable for baseline verification")
			}
			raw, err := a.dispatchDaemonLocalAiControl(ctx, computer, mcpToolsBaselineListAction, nil)
			if err != nil {
				return errors.New("could not inspect live MCP tool baseline on local computer")
			}
			view, valid := projectLocalMcpToolsBaselinesView(computer.ComputerID, true, raw)
			if !valid || view.FailClosed {
				return errors.New("local MCP tool baseline store is unavailable or failed closed")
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
				return cliActionFailed("local computer is unavailable")
			}
			raw, err := a.dispatchDaemonLocalAiControl(ctx, computer, mcpToolsBaselineApproveAction, map[string]any{
				"server_key":      serverKey,
				"expected_digest": expectedDigest,
			})
			if err != nil {
				var upstream *nodeServicesStatusError
				if errors.As(err, &upstream) && upstream.Code == "MCP_BASELINE_DIGEST_MISMATCH" {
					return cliActionFailed("MCP server tools changed again before approval; the server remains blocked")
				}
				return cliActionFailed("could not approve updated MCP tools on the local computer")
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
