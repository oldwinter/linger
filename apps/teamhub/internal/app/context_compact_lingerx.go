package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localhealth"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type compactionResolver interface {
	RoomCompactionTarget(context.Context, string, string, string) (collaboration.RoomCompactionTarget, error)
}

func (a *App) compactRoomContext(c *gin.Context) {
	a.handleRoomCompaction(c, a.collaboration, currentPrincipal(c).Session.AccountID)
}

func (a *App) handleRoomCompaction(c *gin.Context, resolver compactionResolver, accountID string) {
	var req httpapi.RoomContextCompactRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &req, "one object required") != nil ||
		!req.Action.Valid() || req.AgentActorId == "" || (req.Action == "configure") != (req.ThresholdPercent != nil) ||
		(req.ThresholdPercent != nil && !req.ThresholdPercent.Valid()) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid context compaction request")
		return
	}
	roomID := c.Param("roomId")
	ctx := c.Request.Context()
	target, err := resolver.RoomCompactionTarget(ctx, accountID, roomID, req.AgentActorId)
	if errors.Is(err, collaboration.ErrRoomArchived) {
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore this Room before managing its context.")
		return
	}
	if a.notFoundOrError(c, "authorize Room compaction", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	switch target.Runtime {
	case "pi", "codex", "claude", "antigravity":
	default:
		c.JSON(http.StatusOK, httpapi.RoomContextCompactResult{Status: "unsupported"})
		return
	}
	if req.Action != "compact" && (target.Window <= 0 || target.Window > 1<<30 || target.Model == "" || stringValue(req.Model) != target.Model) {
		c.JSON(http.StatusOK, httpapi.RoomContextCompactResult{Status: "unavailable"})
		return
	}
	if target.Runtime == "pi" && req.Action != "compact" {
		a.piCompactionThreshold(c, target, req)
		return
	}
	if req.Action == "inspect" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Only Pi supports model threshold inspection")
		return
	}
	result, err := a.requestContextCompaction(ctx, target, req)
	if err != nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Context maintenance is unavailable")
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) requestContextCompaction(ctx context.Context, target collaboration.RoomCompactionTarget, req httpapi.RoomContextCompactRequest) (httpapi.RoomContextCompactResult, error) {
	var result httpapi.RoomContextCompactResult
	base := strings.TrimRight(a.cfg.NodeServicesURL, "/")
	if base == "" || a.cfg.NodeServicesInternalToken == "" {
		return result, errors.New("agent service unavailable")
	}
	payload := map[string]any{"room_id": target.RoomID, "runtime_type": target.Runtime}
	if req.ThresholdPercent != nil {
		payload["threshold_percent"] = *req.ThresholdPercent
		payload["context_window"] = target.Window
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return result, err
	}
	endpoint := base + "/v1/agents/" + url.PathEscape(target.AgentID) + "/context-compact"
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return result, err
	}
	request.Header.Set("Authorization", "Bearer "+a.cfg.NodeServicesInternalToken)
	request.Header.Set("Content-Type", "application/json")
	res, err := newLocalAiHTTPClient(10 * time.Minute).Do(request)
	if err != nil {
		return result, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&result) != nil || !result.Status.Valid() ||
		(result.Status == "compacted" && req.Action != "compact") || (result.Status == "configured" && req.Action != "configure") || result.Status == "inspected" {
		return result, errors.New("invalid context maintenance response")
	}
	return result, nil
}

func (a *App) piCompactionThreshold(c *gin.Context, target collaboration.RoomCompactionTarget, req httpapi.RoomContextCompactRequest) {
	ctx := c.Request.Context()
	computer, err := lookupLocalAiComputer(ctx, a, target.ComputerID)
	if err != nil || computer.Owner.TenantID != target.TenantID || computer.Owner.OwnerActorID != target.SponsorID || computer.Status == "removed" {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Computer owner can manage model thresholds")
		return
	}
	info := localhealth.ComputerInfo{TenantID: target.TenantID, ComputerID: target.ComputerID, OwnerActorID: target.SponsorID}
	key, err := agentruntimestate.EncodeContextRef(agentruntimestate.ContextRef{Kind: "meta", RoomID: target.RoomID, AgentID: target.AgentID})
	if err != nil {
		c.JSON(http.StatusOK, httpapi.RoomContextCompactResult{Status: "unavailable"})
		return
	}
	payload := map[string]any{"model": target.Model, "context_window": target.Window, "context_key": key}
	if req.ThresholdPercent != nil {
		payload["threshold_percent"] = *req.ThresholdPercent
	}
	data, err := a.localHealthDaemonClient().Dispatch(ctx, info, "pi_compaction_threshold", payload)
	var result httpapi.RoomContextCompactResult
	encoded, _ := json.Marshal(data)
	if err != nil || json.Unmarshal(encoded, &result) != nil || !validPiThresholdReceipt(req, result, target.Window) {
		result = httpapi.RoomContextCompactResult{Status: "unavailable"}
	} else if ms, ok := data["cooldown_ms"].(float64); ok && ms > 0 && ms <= 300000 && result.Status == "inspected" {
		const cooldownHeader = "X-Linger-Compaction-Cooldown-Ms"
		c.Header(cooldownHeader, strconv.Itoa(int(ms)))
		// Extend only the responses already granted CORS by the middleware.
		if headers := c.Writer.Header(); headers.Get("Access-Control-Allow-Origin") != "" {
			const expose = "Access-Control-Expose-Headers"
			c.Header(expose, headers.Get(expose)+", "+cooldownHeader)
		}
	}
	c.JSON(http.StatusOK, result)
}

func validPiThresholdReceipt(req httpapi.RoomContextCompactRequest, result httpapi.RoomContextCompactResult, window int64) bool {
	if result.Status == "busy" || result.Status == "unavailable" {
		return true
	}
	if result.CompactionThresholdTokens == nil || *result.CompactionThresholdTokens <= 0 || *result.CompactionThresholdTokens >= window || result.ThresholdPercent == nil {
		return false
	}
	pct := *result.ThresholdPercent
	if pct != 0 && pct != 60 && pct != 75 && pct != 85 {
		return false
	}
	if req.Action == "inspect" {
		return result.Status == "inspected"
	}
	return result.Status == "configured" && req.ThresholdPercent != nil && int(*req.ThresholdPercent) == pct
}
