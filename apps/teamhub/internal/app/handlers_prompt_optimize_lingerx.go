// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	nodeapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	promptOptimizeMaxBodyBytes      = 128 << 10
	promptOptimizeMaxResponseBytes  = 256 << 10
	promptOptimizeMaxChars          = 24000
	promptOptimizeMaxRoomIDLen      = 128
	promptOptimizeUpstreamTimeout   = 60 * time.Second
)

type promptOptimizeRoomReader interface {
	GetRoom(ctx context.Context, accountID, roomID string) (httpapi.Room, error)
}

type promptOptimizeAgentReader interface {
	ListTenantAgents(ctx context.Context, accountID, tenantID string, page agentregistry.DirectoryPage) (httpapi.TenantAgentPage, error)
}

func (a *App) promptOptimize(c *gin.Context) {
	var rooms promptOptimizeRoomReader
	if a.collaboration != nil {
		rooms = a.collaboration
	}
	var placements ephemeralPlacements
	var agents promptOptimizeAgentReader
	if a.agents != nil {
		placements = a.agents
		agents = a.agents
	}
	a.servePromptOptimize(c, placements, rooms, agents, airgap.Enabled)
}

// servePromptOptimize proxies one stateless prompt refinement request without
// persisting drafts, creating Rooms, or echoing draft text in errors.
func (a *App) servePromptOptimize(
	c *gin.Context,
	placements ephemeralPlacements,
	rooms promptOptimizeRoomReader,
	agents promptOptimizeAgentReader,
	offline func() bool,
) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")

	tenantID := c.Param("tenantId")
	owner, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	unavailable := func() {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Prompt optimization is currently unavailable")
	}
	localModelUnavailable := func() {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_MODEL_UNAVAILABLE", "A local model is required to optimize prompts in Offline Mode")
	}
	blocked := func() {
		a.writeError(c, http.StatusForbidden, "AIRGAP_BLOCKED", "Air-Gapped Mode requires a local model")
	}
	if owner == "" || placements == nil {
		unavailable()
		return
	}
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid prompt optimization request")
		return
	}

	var req httpapi.PromptOptimizeRequest
	limited := http.MaxBytesReader(c.Writer, c.Request.Body, promptOptimizeMaxBodyBytes)
	if err := decodeStrictJSON(limited, &req, "expected one prompt optimization request"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Prompt payload exceeds the 128 KiB limit")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid prompt optimization request")
		return
	}

	if strings.TrimSpace(req.Prompt) == "" || utf16CodeUnitLen(req.Prompt) > promptOptimizeMaxChars {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Prompt must be between 1 and 24000 characters")
		return
	}
	if req.Mode != nil && !req.Mode.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid prompt optimization mode")
		return
	}

	ctx := c.Request.Context()
	var roomRoute *nodeapi.PromptOptimizeRouteCandidate
	if req.RoomId != nil {
		roomID := strings.TrimSpace(*req.RoomId)
		if roomID == "" || len(roomID) > promptOptimizeMaxRoomIDLen {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid room identifier")
			return
		}
		accountID := currentPrincipal(c).Session.AccountID
		if rooms == nil || accountID == "" {
			a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
			return
		}
		room, err := rooms.GetRoom(ctx, accountID, roomID)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && room.TenantId != tenantID) {
			a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
			return
		}
		if err != nil {
			unavailable()
			return
		}
		if room.DirectPeer != nil && room.DirectPeer.Kind == httpapi.ActorKindAgent && agents != nil {
			roomRoute = resolvePromptOptimizeRoomRoute(ctx, agents, accountID, tenantID, room.DirectPeer.Id)
		}
	}

	localOnly := req.LocalOnly != nil && *req.LocalOnly
	if (offline != nil && offline()) || a.ephemeralChatEnterpriseCloudBlocked(ctx, tenantID) {
		// Server-side Air-Gap or enterprise cloud restriction always enforces local-only processing.
		localOnly = true
	}

	list, err := placements.AnotherMePlacements(ctx, store.ListAnotherMePlacementsParams{
		TenantID:     tenantID,
		OwnerActorID: owner,
	})
	if err != nil || len(list.Items) != 1 {
		unavailable()
		return
	}
	target := list.Items[0]
	if target.TenantId != tenantID || target.OwnerActorId != owner || target.Status != "active" || target.ComputerId == "" || target.AgentId == "" {
		unavailable()
		return
	}

	preferredRoutes := buildPromptOptimizePreferredRoutes(target.WorkloadOverrides, roomRoute)
	localRuntimeType := strings.TrimSpace(string(target.LocalRuntimeType))
	input := nodeapi.PromptOptimizeInvocation{
		TenantId:     tenantID,
		OwnerActorId: owner,
		AgentId:      target.AgentId,
		ComputerId:   target.ComputerId,
		Prompt:       req.Prompt,
		LocalOnly:    localOnly,
	}
	if localRuntimeType != "" {
		input.LocalRuntimeType = &localRuntimeType
	}
	if target.RuntimeModel != nil && strings.TrimSpace(*target.RuntimeModel) != "" {
		model := strings.TrimSpace(*target.RuntimeModel)
		input.RuntimeModel = &model
	}
	if req.Mode != nil {
		mode := nodeapi.PromptOptimizeMode(*req.Mode)
		input.Mode = &mode
	}
	if len(preferredRoutes) > 0 {
		input.PreferredRoutes = &preferredRoutes
	}

	client := netaddr.NewHTTPClient(netaddr.ClientOptions{
		Policy:  netaddr.PolicyAllowPrivate,
		Timeout: promptOptimizeUpstreamTimeout,
	})
	defer client.CloseIdleConnections()
	gateway, err := roomagent.NewAgentManagementClient(a.cfg.NodeServicesURL, a.cfg.NodeServicesInternalToken, client)
	if err != nil {
		unavailable()
		return
	}
	response, err := gateway.InvokePromptOptimize(ctx, input)
	if err != nil {
		unavailable()
		return
	}
	defer response.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(response.Body, promptOptimizeMaxResponseBytes+1))
	if err != nil || len(rawBody) > promptOptimizeMaxResponseBytes {
		unavailable()
		return
	}

	if response.StatusCode != http.StatusOK {
		code := extractDownstreamErrorCode(rawBody)
		switch response.StatusCode {
		case http.StatusBadRequest:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid prompt optimization request")
		case http.StatusForbidden:
			if code == "LOCAL_MODEL_UNAVAILABLE" {
				localModelUnavailable()
				return
			}
			blocked()
		default:
			if code == "LOCAL_MODEL_UNAVAILABLE" {
				localModelUnavailable()
				return
			}
			unavailable()
		}
		return
	}

	var result httpapi.PromptOptimizeResponse
	if err := json.Unmarshal(rawBody, &result); err != nil || strings.TrimSpace(result.Prompt) == "" || strings.TrimSpace(result.Model) == "" {
		unavailable()
		return
	}
	c.JSON(http.StatusOK, result)
}

func utf16CodeUnitLen(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func resolvePromptOptimizeRoomRoute(
	ctx context.Context,
	agents promptOptimizeAgentReader,
	accountID, tenantID, directPeerActorID string,
) *nodeapi.PromptOptimizeRouteCandidate {
	page, err := agents.ListTenantAgents(ctx, accountID, tenantID, agentregistry.DirectoryPage{Limit: 200})
	if err != nil {
		return nil
	}
	for _, item := range page.Items {
		if item.Actor.Id != directPeerActorID || item.Runtime.Placement == nil {
			continue
		}
		placement := item.Runtime.Placement
		if placement.Type != httpapi.AgentRuntimePlacementType("local") || placement.ComputerId == nil || placement.RuntimeType == nil {
			continue
		}
		computerID := strings.TrimSpace(*placement.ComputerId)
		runtimeType := strings.TrimSpace(string(*placement.RuntimeType))
		if computerID == "" || runtimeType == "" {
			continue
		}
		candidate := &nodeapi.PromptOptimizeRouteCandidate{
			ComputerId:       computerID,
			LocalRuntimeType: runtimeType,
		}
		if model := strings.TrimSpace(item.Runtime.Model); model != "" {
			candidate.RuntimeModel = &model
		}
		return candidate
	}
	return nil
}

func buildPromptOptimizePreferredRoutes(
	workloadOverrides *map[string]teamhubinternal.SystemModelRouteOverride,
	roomRoute *nodeapi.PromptOptimizeRouteCandidate,
) []nodeapi.PromptOptimizeRouteCandidate {
	var routes []nodeapi.PromptOptimizeRouteCandidate
	seen := make(map[string]struct{}, 4)
	add := func(candidate nodeapi.PromptOptimizeRouteCandidate) {
		computerID := strings.TrimSpace(candidate.ComputerId)
		runtimeType := strings.TrimSpace(candidate.LocalRuntimeType)
		if computerID == "" || runtimeType == "" {
			return
		}
		model := ""
		if candidate.RuntimeModel != nil {
			model = strings.TrimSpace(*candidate.RuntimeModel)
		}
		key := computerID + "\x00" + runtimeType + "\x00" + model
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		entry := nodeapi.PromptOptimizeRouteCandidate{
			ComputerId:       computerID,
			LocalRuntimeType: runtimeType,
		}
		if model != "" {
			entry.RuntimeModel = &model
		}
		routes = append(routes, entry)
	}
	if workloadOverrides != nil {
		// Prefer lightweight low-latency system_model_routes workloads first.
		for _, kind := range []string{"triage", "approval"} {
			override, ok := (*workloadOverrides)[kind]
			if !ok {
				continue
			}
			add(nodeapi.PromptOptimizeRouteCandidate{
				ComputerId:       override.ComputerId,
				LocalRuntimeType: string(override.LocalRuntimeType),
				RuntimeModel:     override.RuntimeModel,
			})
		}
	}
	if roomRoute != nil {
		add(*roomRoute)
	}
	return routes
}

func extractDownstreamErrorCode(body []byte) string {
	var envelope struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &envelope) != nil {
		return ""
	}
	return strings.TrimSpace(envelope.Error.Code)
}
