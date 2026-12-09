package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	cliActionCodeModelsDownload       = "models.download"
	cliActionCodeModelsRemove         = "models.remove"
	cliActionCodeModelsLoadForce      = "models.load.force_memory"
	cliActionCodeModelsKitApply       = "models.kit.apply"
	cliActionCodeModelsSourceSwitch   = "models.source.switch"
	cliActionCodeModelsMagpieTakeover = "models.magpie.takeover"
	cliActionCodeModelsMagpieRestore  = "models.magpie.restore"
)

var (
	errByokSSRFBlocked = errors.New("BYOK endpoint address is blocked by SSRF policy")

	// lookupByokHostIPs is overridable in tests to deterministically exercise
	// DNS-rebinding and private-IP SSRF defenses without external DNS lookups.
	lookupByokHostIPs = func(ctx context.Context, host string) ([]netip.Addr, error) {
		resolveCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		return net.DefaultResolver.LookupNetIP(resolveCtx, "ip", host)
	}

	byokBlockedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("169.254.0.0/16"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("192.168.0.0/16"),
		netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("224.0.0.0/4"),
		netip.MustParsePrefix("240.0.0.0/4"),
		netip.MustParsePrefix("::/128"),
		netip.MustParsePrefix("::1/128"),
		netip.MustParsePrefix("64:ff9b::/96"),
		netip.MustParsePrefix("100::/64"),
		netip.MustParsePrefix("2001:db8::/32"),
		netip.MustParsePrefix("fc00::/7"),
		netip.MustParsePrefix("fe80::/10"),
		netip.MustParsePrefix("ff00::/8"),
	}
)

func (a *App) getAgentModelsStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_status")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	resp := teamhubagentapi.AgentModelsStatusResponse{
		ComputerId:   computer.ComputerID,
		Online:       online,
		Available:    false,
		Mode:         teamhubagentapi.AgentModelsStatusModeUnknown,
		Runtime:      "",
		RuntimeModel: "",
		LoadedModels: []string{},
		Multimodal:   teamhubagentapi.AgentModelsMultimodalSummary{},
	}

	// 1. Fold active model source status (mode, runtime, runtime_model, BYOK metadata).
	if online {
		if management, ok := a.localComputers.(roomagent.ModelSourceManagement); ok && management != nil {
			if status, err := management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer)); err == nil {
				if pub, convErr := publicModelSourceStatus(status); convErr == nil {
					pub = resolveDefaultSubscriptionRuntime(pub, computer)
					resp.Mode = teamhubagentapi.AgentModelsStatusResponseMode(pub.Mode)
					resp.Runtime = string(pub.Runtime)
					resp.RuntimeModel = pub.RuntimeModel
					resp.DirectPi = pub.DirectPi
					resp.ByokConfigured = pub.Byok.Configured
					resp.ByokKeySaved = pub.Byok.KeySaved
				}
			}
		}
	}

	// 2. Fold local models library snapshot (loaded IDs, downloaded count, memory/disk headroom).
	if reader := a.localModelsReader(); reader != nil {
		if record, err := reader.LocalModels(c.Request.Context(), computer.Owner.TenantID, auth.SponsorActorID, computer.ComputerID); err == nil {
			if view, err := localModelsView(record, auth.SponsorActorID, time.Now()); err == nil {
				resp.Available = view.Available
				loaded := make([]string, 0, 4)
				downloadedCount := 0
				for _, row := range view.Models {
					switch row.Model.State {
					case httpapi.LocalModelStateLoaded:
						loaded = append(loaded, row.Model.Id)
						downloadedCount++
					case httpapi.LocalModelStateLoading, httpapi.LocalModelStateIdle:
						downloadedCount++
					}
				}
				resp.LoadedModels = loaded
				resp.DownloadedCount = downloadedCount
				var totalBytes, usedBytes int64
				for _, pool := range view.Pools {
					totalBytes += pool.TotalBytes
					usedBytes += pool.UsedBytes
				}
				if totalBytes > 0 {
					resp.TotalMemoryGb = bytesToGB1(totalBytes)
					if totalBytes > usedBytes {
						resp.FreeMemoryGb = bytesToGB1(totalBytes - usedBytes)
					}
				} else if view.Computer.Host != nil {
					resp.TotalMemoryGb = bytesToGB1(view.Computer.Host.RamTotalBytes)
				}
				if view.Computer.Host != nil {
					resp.DiskFreeGb = bytesToGB1(view.Computer.Host.DiskFreeBytes)
				}
			}
		}
	}

	// 3. Fold multimodal readiness (image / video / arbiter exclusive state).
	if online {
		if raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "local_media_status", nil); err == nil {
			mm := projectLocalMultimodalStatusView(computer.ComputerID, true, raw)
			imageReady := mm.Available && mm.Image != nil && mm.Image.Installed
			videoReady := mm.Available && mm.Video != nil && mm.Video.Installed
			exclusiveActive := mm.Arbiter != nil && mm.Arbiter.ExclusiveActive
			resp.Multimodal = teamhubagentapi.AgentModelsMultimodalSummary{
				ImageReady:      imageReady,
				VideoReady:      videoReady,
				ExclusiveActive: exclusiveActive,
			}
		}
	}

	// 4. Fold kit update state if available.
	if a.agentRuntimeState != nil {
		if kitRec, err := a.agentRuntimeState.LocalModelsKit(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID); err == nil {
			if kitView, err := localModelsKitUpdateView(kitRec, auth.SponsorActorID, time.Now()); err == nil && kitView.Status != nil {
				st := string(kitView.Status.State)
				resp.KitState = &st
			}
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) listAgentModels(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_list")
	if !ok {
		return
	}
	stateFilter := teamhubagentapi.AgentModelsListStateFilterActive
	if rawState := strings.TrimSpace(c.Query("state")); rawState != "" {
		switch teamhubagentapi.AgentModelsListStateFilter(rawState) {
		case teamhubagentapi.AgentModelsListStateFilterActive,
			teamhubagentapi.AgentModelsListStateFilterLoaded,
			teamhubagentapi.AgentModelsListStateFilterDownloaded,
			teamhubagentapi.AgentModelsListStateFilterAvailable,
			teamhubagentapi.AgentModelsListStateFilterAll:
			stateFilter = teamhubagentapi.AgentModelsListStateFilter(rawState)
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "state must be active, loaded, downloaded, available, or all")
			return
		}
	}
	limit := 20
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > 100 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 100")
			return
		}
		limit = parsed
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	reader := a.localModelsReader()
	if reader == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local models service is unavailable")
		return
	}
	record, err := reader.LocalModels(c.Request.Context(), computer.Owner.TenantID, auth.SponsorActorID, computer.ComputerID)
	if err != nil {
		if errors.Is(err, agentruntimestate.ErrNotFound) {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Local Computer was not found")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local models snapshot is unavailable")
		return
	}
	view, err := localModelsView(record, auth.SponsorActorID, time.Now())
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not project local models list")
		return
	}

	filtered := make([]teamhubagentapi.AgentModelsListItem, 0, min(len(view.Models), limit))
	totalMatching := 0
	for _, row := range view.Models {
		if !matchesAgentModelStateFilter(row.Model.State, stateFilter) {
			continue
		}
		totalMatching++
		if len(filtered) >= limit {
			continue
		}
		filtered = append(filtered, projectAgentModelListItem(row))
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsListResponse{
		ComputerId:    computer.ComputerID,
		Online:        view.Computer.Status == httpapi.LocalModelsComputerOnline,
		StateFilter:   stateFilter,
		TotalCount:    totalMatching,
		ReturnedCount: len(filtered),
		Models:        filtered,
	})
}

func (a *App) refreshAgentModels(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_refresh")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsRefreshRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if !a.executeAgentLocalModelAction(c, computer, auth.SponsorActorID, "refresh", "", nil, false) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsRefreshResponse{
		ComputerId: computer.ComputerID,
		Accepted:   true,
		Action:     teamhubagentapi.AgentModelsRefreshActionRefresh,
	})
}

func (a *App) loadAgentModel(c *gin.Context) {
	var req teamhubagentapi.AgentModelsLoadRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if !localModelIDPattern.MatchString(modelID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is invalid")
		return
	}
	var unloadFirst []string
	if req.UnloadFirst != nil {
		for _, id := range *req.UnloadFirst {
			trimmed := strings.TrimSpace(id)
			if !localModelIDPattern.MatchString(trimmed) {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "unload_first contains an invalid model_id")
				return
			}
			unloadFirst = append(unloadFirst, trimmed)
		}
	}
	force := derefBool(req.Force)
	action := "models_load"
	if force {
		action = "models_load_force"
	}
	auth, ok := a.authorizeCliFacadeAction(c, action)
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if force {
		params, err := json.Marshal(modelsActionConfirmParams{
			Action:      "load",
			ModelID:     modelID,
			UnloadFirst: unloadFirst,
			Force:       true,
		})
		if err != nil {
			a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode force-load confirmation payload")
			return
		}
		a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
			ActionCode: cliActionCodeModelsLoadForce,
			Domain:     "models",
			RiskLevel:  "high",
			ComputerID: computer.ComputerID,
			Params:     params,
			FrozenDiff: []typedcard.CliActionDiffItem{
				{Field: "model_id", After: modelID},
				{Field: "memory_guard", Before: "enforced", After: "override"},
			},
			AgentRationale: derefString(req.Reason),
			TargetSummary:  fmt.Sprintf("Force-load model %s overriding memory headroom guard on %s", modelID, computer.DisplayName),
			ActionSummary:  fmt.Sprintf("Force-load local model %s (memory guard override)", modelID),
			CommandPreview: fmt.Sprintf("teamhub models load %s --force", modelID),
			RiskFlags:      []string{typedcard.CliActionRiskFlagSecurityDowngrade},
			OperationID:    derefString(req.OperationId),
		})
		return
	}

	if !a.executeAgentLocalModelAction(c, computer, auth.SponsorActorID, "load", modelID, unloadFirst, false) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsActionAppliedResponse{
		Applied:    true,
		ComputerId: computer.ComputerID,
		ModelId:    modelID,
		Action:     "load",
	})
}

func (a *App) unloadAgentModel(c *gin.Context) {
	a.handleSimpleAgentModelAction(c, "models_unload", "unload")
}

func (a *App) cancelAgentModelJob(c *gin.Context) {
	a.handleSimpleAgentModelAction(c, "models_cancel", "cancel")
}

func (a *App) handleSimpleAgentModelAction(c *gin.Context, policyAction, modelAction string) {
	auth, ok := a.authorizeCliFacadeAction(c, policyAction)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsSimpleActionRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if !localModelIDPattern.MatchString(modelID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is invalid")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if !a.executeAgentLocalModelAction(c, computer, auth.SponsorActorID, modelAction, modelID, nil, false) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsActionAppliedResponse{
		Applied:    true,
		ComputerId: computer.ComputerID,
		ModelId:    modelID,
		Action:     modelAction,
	})
}

func (a *App) downloadAgentModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_download")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsConfirmActionRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if !localModelIDPattern.MatchString(modelID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is invalid")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, err := json.Marshal(modelsActionConfirmParams{
		Action:  "download",
		ModelID: modelID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode download confirmation payload")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode: cliActionCodeModelsDownload,
		Domain:     "models",
		RiskLevel:  "high",
		ComputerID: computer.ComputerID,
		Params:     params,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "model_id", After: modelID},
			{Field: "action", After: "download"},
		},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Download local model %s onto %s", modelID, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Download local model %s", modelID),
		CommandPreview: fmt.Sprintf("teamhub models download %s", modelID),
		OperationID:    derefString(req.OperationId),
	})
}

func (a *App) removeAgentModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_remove")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsConfirmActionRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if !localModelIDPattern.MatchString(modelID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is invalid")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, err := json.Marshal(modelsActionConfirmParams{
		Action:  "remove",
		ModelID: modelID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode remove confirmation payload")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode: cliActionCodeModelsRemove,
		Domain:     "models",
		RiskLevel:  "critical",
		ComputerID: computer.ComputerID,
		Params:     params,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "model_id", Before: modelID, After: "removed"},
			{Field: "action", After: "remove"},
		},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Permanently remove local model weights %s from %s", modelID, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Remove local model %s", modelID),
		CommandPreview: fmt.Sprintf("teamhub models remove %s", modelID),
		RiskFlags:      []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:    derefString(req.OperationId),
	})
}

func (a *App) getAgentModelsMirror(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_mirror_get")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	resp := teamhubagentapi.AgentModelsMirrorResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Preference: teamhubagentapi.AgentModelsMirrorPreferenceAuto,
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, resp)
		return
	}
	management, ok := a.localComputers.(roomagent.DownloadSourceManagement)
	if !ok || management == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Download mirror service is unavailable")
		return
	}
	state, err := management.LocalComputerDownloadSource(c.Request.Context(), modelSourceTarget(computer))
	if err != nil {
		if errors.Is(err, roomagent.ErrLocalComputerOffline) {
			resp.Online = false
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, resp)
			return
		}
		a.writeAgentDownloadSourceError(c, err)
		return
	}
	applyAgentMirrorState(&resp, state)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) setAgentModelsMirror(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_mirror_set")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsMirrorSetRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	switch req.Preference {
	case teamhubagentapi.AgentModelsMirrorPreferenceAuto,
		teamhubagentapi.AgentModelsMirrorPreferenceCn,
		teamhubagentapi.AgentModelsMirrorPreferenceGlobal:
	default:
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "preference must be auto, cn, or global")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return
	}
	management, ok := a.localComputers.(roomagent.DownloadSourceManagement)
	if !ok || management == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Download mirror service is unavailable")
		return
	}
	state, err := management.SetLocalComputerDownloadSource(
		c.Request.Context(),
		modelSourceTarget(computer),
		nodeservicesinternal.DownloadSourcePreference(req.Preference),
	)
	if err != nil {
		a.writeAgentDownloadSourceError(c, err)
		return
	}
	resp := teamhubagentapi.AgentModelsMirrorResponse{
		ComputerId: computer.ComputerID,
		Online:     true,
		Preference: req.Preference,
	}
	applyAgentMirrorState(&resp, state)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) redetectAgentModelsMirror(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_mirror_redetect")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsMirrorRedetectRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return
	}
	management, ok := a.localComputers.(roomagent.DownloadSourceManagement)
	if !ok || management == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Download mirror service is unavailable")
		return
	}
	state, err := management.RedetectLocalComputerDownloadSource(c.Request.Context(), modelSourceTarget(computer))
	if err != nil {
		a.writeAgentDownloadSourceError(c, err)
		return
	}
	resp := teamhubagentapi.AgentModelsMirrorResponse{
		ComputerId: computer.ComputerID,
		Online:     true,
		Preference: teamhubagentapi.AgentModelsMirrorPreferenceAuto,
	}
	applyAgentMirrorState(&resp, state)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getAgentModelsKitStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_kit_status")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	resp := teamhubagentapi.AgentModelsKitStatusResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Supported:  false,
	}
	if a.agentRuntimeState != nil {
		if record, err := a.agentRuntimeState.LocalModelsKit(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID); err == nil {
			if view, err := localModelsKitUpdateView(record, auth.SponsorActorID, time.Now()); err == nil {
				resp.Online = view.Online
				resp.Supported = view.Supported
				if view.Status != nil {
					st := string(view.Status.State)
					resp.State = &st
					resp.CurrentVersion = view.Status.CurrentVersion
					resp.AvailableVersion = view.Status.AvailableVersion
					resp.Channel = view.Status.Channel
				}
			}
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) applyAgentModelsKitUpdate(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_kit_apply")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsKitApplyRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	channel := ""
	if req.Channel != nil {
		switch *req.Channel {
		case teamhubagentapi.AgentModelsKitChannelStable, teamhubagentapi.AgentModelsKitChannelBeta:
			channel = string(*req.Channel)
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "channel must be stable or beta")
			return
		}
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	currentVersion := ""
	availableVersion := ""
	if a.agentRuntimeState != nil {
		if record, err := a.agentRuntimeState.LocalModelsKit(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID); err == nil {
			if view, err := localModelsKitUpdateView(record, auth.SponsorActorID, time.Now()); err == nil && view.Status != nil {
				currentVersion = derefString(view.Status.CurrentVersion)
				availableVersion = derefString(view.Status.AvailableVersion)
			}
		}
	}
	params, err := json.Marshal(modelsKitApplyParams{
		Channel:    channel,
		ForceRetry: derefBool(req.ForceRetry),
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode kit apply confirmation payload")
		return
	}
	diff := []typedcard.CliActionDiffItem{
		{Field: "action", After: "apply"},
	}
	if currentVersion != "" || availableVersion != "" {
		diff = append(diff, typedcard.CliActionDiffItem{
			Field:  "kit_version",
			Before: currentVersion,
			After:  availableVersion,
		})
	}
	if channel != "" {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "channel", After: channel})
	}
	cmdPreview := "teamhub models kit apply"
	if channel != "" {
		cmdPreview += " --channel " + channel
	}
	if derefBool(req.ForceRetry) {
		cmdPreview += " --force-retry"
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeModelsKitApply,
		Domain:         "models",
		RiskLevel:      "high",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     diff,
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Apply local models kit update on %s", computer.DisplayName),
		ActionSummary:  "Apply local models kit update",
		CommandPreview: cmdPreview,
		OperationID:    derefString(req.OperationId),
	})
}

func (a *App) switchAgentModelSource(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_source_switch")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsSwitchRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	switch req.Mode {
	case teamhubagentapi.AgentModelsSourceModeLocal,
		teamhubagentapi.AgentModelsSourceModeSubscription,
		teamhubagentapi.AgentModelsSourceModeByok:
	default:
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "mode must be local, subscription, or byok")
		return
	}
	if req.Runtime != nil {
		if !httpapi.ModelSourceRuntime(*req.Runtime).Valid() {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "runtime is invalid")
			return
		}
	}
	if req.Mode == teamhubagentapi.AgentModelsSourceModeSubscription {
		if req.Runtime == nil || *req.Runtime == teamhubagentapi.AgentModelsRuntimePi {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "subscription mode requires a non-pi runtime")
			return
		}
		if req.LocalModelId != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "local_model_id is only valid for local mode")
			return
		}
	}
	if req.Mode == teamhubagentapi.AgentModelsSourceModeLocal {
		if req.Runtime != nil && *req.Runtime != teamhubagentapi.AgentModelsRuntimePi {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "local mode only supports pi runtime")
			return
		}
		if req.LocalModelId != nil && !localModelIDPattern.MatchString(strings.TrimSpace(*req.LocalModelId)) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "local_model_id is invalid")
			return
		}
		if req.Model != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model is not valid for local mode; use local_model_id")
			return
		}
	}

	rawModel := strings.TrimSpace(derefString(req.Model))
	rawModelID := strings.TrimSpace(derefString(req.ModelId))
	if rawModel != "" && rawModelID != "" && rawModel != rawModelID {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model and model_id must match when both are provided")
		return
	}
	effectiveRequestedModel := rawModel
	if effectiveRequestedModel == "" {
		effectiveRequestedModel = rawModelID
	}
	if req.Mode == teamhubagentapi.AgentModelsSourceModeSubscription && len(effectiveRequestedModel) > 120 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model must be at most 120 characters")
		return
	}

	var effortValue string
	if req.ReasoningEffort != nil {
		if !isValidReasoningEffortInput(*req.ReasoningEffort) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "reasoning_effort is invalid")
			return
		}
		effortValue = strings.TrimSpace(*req.ReasoningEffort)
	}

	var onBusy string
	if req.OnBusy != nil {
		switch *req.OnBusy {
		case teamhubagentapi.AgentModelsSwitchOnBusyDefer,
			teamhubagentapi.AgentModelsSwitchOnBusySkip,
			teamhubagentapi.AgentModelsSwitchOnBusyTerminate:
			onBusy = string(*req.OnBusy)
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "on_busy must be defer, skip, or terminate")
			return
		}
	}
	if derefBool(req.ForceTerminate) {
		if onBusy != "" && onBusy != string(teamhubagentapi.AgentModelsSwitchOnBusyTerminate) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "force_terminate conflicts with on_busy")
			return
		}
		onBusy = string(teamhubagentapi.AgentModelsSwitchOnBusyTerminate)
	}
	if onBusy == "" {
		onBusy = string(teamhubagentapi.AgentModelsSwitchOnBusyDefer)
	}

	var agentScope string
	if req.AgentScope != nil {
		switch *req.AgentScope {
		case teamhubagentapi.AgentModelsSwitchScopeAll,
			teamhubagentapi.AgentModelsSwitchScopeFollowDefault,
			teamhubagentapi.AgentModelsSwitchScopeSelected:
			agentScope = string(*req.AgentScope)
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "agent_scope must be all, follow_default, or selected")
			return
		}
	}
	var agentIDs []string
	if req.AgentIds != nil {
		if len(*req.AgentIds) == 0 || len(*req.AgentIds) > 200 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "agent_ids must contain 1 to 200 entries")
			return
		}
		if agentScope != "" && agentScope != string(teamhubagentapi.AgentModelsSwitchScopeSelected) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "agent_ids requires agent_scope=selected")
			return
		}
		agentScope = string(teamhubagentapi.AgentModelsSwitchScopeSelected)
		for _, id := range *req.AgentIds {
			trimmed := strings.TrimSpace(id)
			if trimmed == "" || len(trimmed) > 128 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "agent_ids contains an invalid entry")
				return
			}
			agentIDs = append(agentIDs, trimmed)
		}
	} else if agentScope == string(teamhubagentapi.AgentModelsSwitchScopeSelected) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "agent_ids is required when agent_scope=selected")
		return
	}

	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return
	}
	management, ok := a.localComputers.(roomagent.ModelSourceManagement)
	if !ok || management == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Model source service is unavailable")
		return
	}
	currentRaw, err := management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer))
	if err != nil {
		a.writeAgentModelSourceError(c, err)
		return
	}
	currentPub, err := publicModelSourceStatus(currentRaw)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Current model source status is invalid")
		return
	}
	currentPub = resolveDefaultSubscriptionRuntime(currentPub, computer)

	if req.Mode == teamhubagentapi.AgentModelsSourceModeSubscription && req.Runtime != nil {
		var effortPtr *string
		if effortValue != "" {
			effortPtr = &effortValue
		}
		if _, _, resolveErr := agentregistry.ResolveSubscriptionModelTarget(
			computer.RuntimeDiagnostics,
			string(*req.Runtime),
			effectiveRequestedModel,
			"",
			effortPtr,
		); resolveErr != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, resolveErr.Error())
			return
		}
	}

	confirmParams := modelsSourceSwitchParams{
		Mode:            string(req.Mode),
		Runtime:         derefRuntimeString(req.Runtime),
		LocalModelID:    strings.TrimSpace(derefString(req.LocalModelId)),
		ModelID:         effectiveRequestedModel,
		Model:           effectiveRequestedModel,
		ReasoningEffort: effortValue,
		AgentScope:      agentScope,
		AgentIDs:        agentIDs,
		OnBusy:          onBusy,
		ForceTerminate:  onBusy == string(teamhubagentapi.AgentModelsSwitchOnBusyTerminate),
	}

	// For BYOK mode, strictly reuse the saved Computer BYOK endpoint & key
	// after validating its base_url against SSRF/DNS-rebinding rules.
	if req.Mode == teamhubagentapi.AgentModelsSourceModeByok {
		if !currentPub.Byok.Configured || !currentPub.Byok.KeySaved || currentPub.Byok.BaseUrl == nil || currentPub.Byok.Protocol == nil {
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "No saved BYOK endpoint with stored API key is configured on this Computer")
			return
		}
		if err := validateByokProbeBaseURL(c.Request.Context(), *currentPub.Byok.BaseUrl); err != nil {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Saved BYOK endpoint URL is blocked by SSRF policy")
			return
		}
		if confirmParams.ModelID == "" {
			confirmParams.ModelID = strings.TrimSpace(derefString(currentPub.Byok.ModelId))
			confirmParams.Model = confirmParams.ModelID
		}
		if confirmParams.ModelID == "" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is required when saved BYOK configuration has no default model")
			return
		}
	}

	params, err := json.Marshal(confirmParams)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode model source switch payload")
		return
	}
	riskFlags := []string{typedcard.CliActionRiskFlagSecurityDowngrade}
	if confirmParams.OnBusy == string(teamhubagentapi.AgentModelsSwitchOnBusyTerminate) {
		riskFlags = append(riskFlags, typedcard.CliActionRiskFlagIrreversible)
	}
	afterModel := confirmParams.LocalModelID
	if afterModel == "" {
		afterModel = confirmParams.Model
	}
	diff := []typedcard.CliActionDiffItem{
		{Field: "mode", Before: string(currentPub.Mode), After: confirmParams.Mode},
		{Field: "runtime", Before: string(currentPub.Runtime), After: confirmParams.Runtime},
	}
	if currentPub.RuntimeModel != "" || afterModel != "" {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "model", Before: currentPub.RuntimeModel, After: afterModel})
	}
	if confirmParams.ReasoningEffort != "" {
		diff = append(diff, typedcard.CliActionDiffItem{
			Field:  "reasoning_effort",
			Before: derefString(currentPub.ReasoningEffort),
			After:  confirmParams.ReasoningEffort,
		})
	}
	if confirmParams.AgentScope != "" && confirmParams.AgentScope != string(teamhubagentapi.AgentModelsSwitchScopeAll) {
		afterScope := confirmParams.AgentScope
		if len(confirmParams.AgentIDs) > 0 {
			afterScope = fmt.Sprintf("selected (%d agents)", len(confirmParams.AgentIDs))
		}
		diff = append(diff, typedcard.CliActionDiffItem{Field: "agent_scope", Before: "all", After: afterScope})
	}
	diff = append(diff, typedcard.CliActionDiffItem{Field: "on_busy", Before: "", After: confirmParams.OnBusy})
	if confirmParams.ForceTerminate {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "force_terminate", Before: "false", After: "true"})
	}
	cmdPreview := fmt.Sprintf("teamhub models switch --mode %s", confirmParams.Mode)
	if confirmParams.Runtime != "" {
		cmdPreview += " --runtime " + confirmParams.Runtime
	}
	if confirmParams.LocalModelID != "" {
		cmdPreview += " --local-model-id " + confirmParams.LocalModelID
	}
	if confirmParams.Model != "" {
		cmdPreview += " --model " + confirmParams.Model
	}
	if confirmParams.ReasoningEffort != "" {
		cmdPreview += " --effort " + confirmParams.ReasoningEffort
	}
	if confirmParams.AgentScope != "" && confirmParams.AgentScope != string(teamhubagentapi.AgentModelsSwitchScopeAll) {
		cmdPreview += " --scope " + confirmParams.AgentScope
	}
	if len(confirmParams.AgentIDs) > 0 {
		cmdPreview += " --agent-ids " + strings.Join(confirmParams.AgentIDs, ",")
	}
	cmdPreview += " --on-busy " + confirmParams.OnBusy

	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeModelsSourceSwitch,
		Domain:               "models",
		RiskLevel:            "critical",
		ComputerID:           computer.ComputerID,
		ExpectedStateVersion: modelSourceStateFingerprint(currentPub),
		Params:               params,
		FrozenDiff:           diff,
		AgentRationale:       derefString(req.Reason),
		TargetSummary:        fmt.Sprintf("Switch model source on %s (%s -> %s)", computer.DisplayName, currentPub.Mode, confirmParams.Mode),
		ActionSummary:        fmt.Sprintf("Switch model source (%s -> %s)", currentPub.Mode, confirmParams.Mode),
		CommandPreview:       cmdPreview,
		RiskFlags:            riskFlags,
		OperationID:          derefString(req.OperationId),
	})
}

func (a *App) listAgentByokModels(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_byok_list")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsByokListRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	limit := 20
	if req.Limit != nil {
		if *req.Limit < 1 || *req.Limit > 100 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 100")
			return
		}
		limit = *req.Limit
	}
	computer, savedByok, management, ok := a.resolveSavedByokForProbe(c, auth)
	if !ok {
		return
	}
	reuse := true
	endpoint := nodeservicesinternal.ByokEndpointInput{
		BaseUrl:       *savedByok.BaseUrl,
		Path:          derefString(savedByok.Path),
		Endpoint:      derefString(savedByok.Endpoint),
		Protocol:      nodeservicesinternal.ByokProtocol(*savedByok.Protocol),
		ReuseSavedKey: &reuse,
	}
	list, err := management.ListLocalComputerByokModels(c.Request.Context(), modelSourceTarget(computer), endpoint)
	if err != nil {
		a.writeAgentModelSourceError(c, err)
		return
	}
	total := len(list.Models)
	models := make([]teamhubagentapi.AgentModelsByokModelItem, 0, min(total, limit))
	for _, m := range list.Models {
		if len(models) >= limit {
			break
		}
		models = append(models, teamhubagentapi.AgentModelsByokModelItem{
			Id:            m.Id,
			Name:          m.Name,
			ContextWindow: m.ContextWindow,
		})
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsByokListResponse{
		ComputerId: computer.ComputerID,
		Url:        sanitizeByokDisplayURL(list.Url),
		Total:      total,
		Truncated:  total > len(models),
		Models:     models,
	})
}

func (a *App) testAgentByokModelSource(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_byok_test")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsByokTestRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	computer, savedByok, management, ok := a.resolveSavedByokForProbe(c, auth)
	if !ok {
		return
	}
	modelID := strings.TrimSpace(derefString(req.ModelId))
	if modelID == "" {
		modelID = strings.TrimSpace(derefString(savedByok.ModelId))
	}
	if modelID == "" || len(modelID) > 256 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is required when no default BYOK model is configured")
		return
	}
	reuse := true
	testReq := nodeservicesinternal.ByokTestRequest{
		Byok: nodeservicesinternal.ByokInput{
			BaseUrl:       *savedByok.BaseUrl,
			Path:          derefString(savedByok.Path),
			Endpoint:      derefString(savedByok.Endpoint),
			Protocol:      nodeservicesinternal.ByokProtocol(*savedByok.Protocol),
			ModelId:       modelID,
			ContextWindow: savedByok.ContextWindow,
			ReuseSavedKey: &reuse,
		},
	}
	res, err := management.TestLocalComputerByok(c.Request.Context(), modelSourceTarget(computer), testReq)
	if err != nil {
		a.writeAgentModelSourceError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsByokTestResponse{
		ComputerId:    computer.ComputerID,
		Ok:            res.Ok,
		Protocol:      string(res.Protocol),
		Url:           sanitizeByokDisplayURL(res.Url),
		ModelId:       res.ModelId,
		ContextWindow: res.ContextWindow,
	})
}

func (a *App) resolveSavedByokForProbe(
	c *gin.Context,
	auth agentauth.Authorization,
) (agentruntimestate.LocalComputer, httpapi.ByokSummary, roomagent.ModelSourceManagement, bool) {
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	management, ok := a.localComputers.(roomagent.ModelSourceManagement)
	if !ok || management == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Model source service is unavailable")
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	status, err := management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer))
	if err != nil {
		a.writeAgentModelSourceError(c, err)
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	pub, err := publicModelSourceStatus(status)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Model source status is invalid")
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	if !pub.Byok.Configured || !pub.Byok.KeySaved || pub.Byok.BaseUrl == nil || pub.Byok.Protocol == nil {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "No saved BYOK source with stored API key is configured on this Computer")
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	if err := validateByokProbeBaseURL(c.Request.Context(), *pub.Byok.BaseUrl); err != nil {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Saved BYOK endpoint URL is blocked by SSRF policy")
		return agentruntimestate.LocalComputer{}, httpapi.ByokSummary{}, nil, false
	}
	return computer, pub.Byok, management, true
}

func (a *App) getAgentMagpieStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_magpie_status")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	resp := teamhubagentapi.AgentModelsMagpieStatusResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Supported:  false,
		Runtimes:   []string{},
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, resp)
		return
	}
	var payload map[string]any
	if strings.EqualFold(strings.TrimSpace(c.Query("force")), "true") {
		payload = map[string]any{"force": true}
	}
	status, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_gateway_status", payload)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, resp)
			return
		}
		a.writeAgentMagpieError(c, err)
		return
	}
	resp = projectAgentMagpieStatus(computer.ComputerID, status)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) listAgentMagpieModels(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_magpie_models")
	if !ok {
		return
	}
	limit := 20
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > 100 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 100")
			return
		}
		limit = parsed
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return
	}
	result, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_gateway_models", nil)
	if err != nil {
		a.writeAgentMagpieError(c, err)
		return
	}
	items := []teamhubagentapi.AgentModelsMagpieModelItem{}
	totalValid := 0
	if rawModels, ok := result["models"].([]any); ok {
		for _, entry := range rawModels {
			obj, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			id := strings.TrimSpace(StripHostPaths(localAiString(obj, "id")))
			if id == "" {
				continue
			}
			totalValid++
			if len(items) >= limit {
				continue
			}
			item := teamhubagentapi.AgentModelsMagpieModelItem{
				Id:        clampUTF8(id, 256),
				Reasoning: localAiBool(obj, "reasoning"),
			}
			if dn := strings.TrimSpace(StripHostPaths(localAiString(obj, "display_name"))); dn != "" {
				cdn := clampUTF8(dn, 120)
				item.DisplayName = &cdn
			}
			if ob := strings.TrimSpace(StripHostPaths(localAiString(obj, "owned_by"))); ob != "" {
				cob := clampUTF8(ob, 120)
				item.OwnedBy = &cob
			}
			if cw, exists := localAiOptNonNegInt(obj, "context_window"); exists {
				item.ContextWindow = &cw
			}
			if lh, exists := obj["is_local_hint"].(bool); exists {
				item.IsLocalHint = &lh
			}
			if lb := strings.TrimSpace(StripHostPaths(localAiString(obj, "local_backend"))); lb != "" {
				clb := clampUTF8(lb, 32)
				item.LocalBackend = &clb
			}
			items = append(items, item)
		}
	}
	total := totalValid
	if upstreamTotal, exists := localAiOptNonNegInt(result, "total"); exists && upstreamTotal > total {
		total = upstreamTotal
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsMagpieModelsResponse{
		ComputerId: computer.ComputerID,
		Total:      total,
		Truncated:  total > len(items),
		Models:     items,
	})
}

func (a *App) takeoverAgentMagpieGateway(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_magpie_takeover")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsMagpieTakeoverRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	var runtimes []string
	if req.Runtimes != nil {
		for _, rt := range *req.Runtimes {
			if !httpapi.ModelSourceRuntime(rt).Valid() {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "runtimes contains an unsupported runtime")
				return
			}
			runtimes = append(runtimes, string(rt))
		}
	}
	var fallbackPolicy string
	if req.FallbackPolicy != nil {
		switch *req.FallbackPolicy {
		case teamhubagentapi.AgentModelsMagpieFallbackFailFast,
			teamhubagentapi.AgentModelsMagpieFallbackLocalOmlx,
			teamhubagentapi.AgentModelsMagpieFallbackDirect:
			fallbackPolicy = string(*req.FallbackPolicy)
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "fallback_policy must be fail_fast, local_omlx, or direct")
			return
		}
	}
	if req.Port != nil && (*req.Port < 1024 || *req.Port > 65535) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "port must be between 1024 and 65535")
		return
	}

	paramsObj := modelsMagpieTakeoverParams{
		Runtimes:       runtimes,
		Port:           req.Port,
		FallbackPolicy: fallbackPolicy,
		DefaultModelID: strings.TrimSpace(derefString(req.DefaultModelId)),
		SetPiDefault:   req.SetPiDefault,
	}
	params, err := json.Marshal(paramsObj)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode magpie takeover payload")
		return
	}
	diff := []typedcard.CliActionDiffItem{{Field: "magpie_takeover", Before: "inactive", After: "active"}}
	cmdParts := []string{"teamhub models magpie takeover"}
	if len(runtimes) > 0 {
		joined := strings.Join(runtimes, ",")
		diff = append(diff, typedcard.CliActionDiffItem{Field: "runtimes", After: joined})
		cmdParts = append(cmdParts, "--runtimes "+joined)
	}
	if req.Port != nil {
		portStr := strconv.Itoa(*req.Port)
		diff = append(diff, typedcard.CliActionDiffItem{Field: "gateway_port", After: portStr})
		cmdParts = append(cmdParts, "--port "+portStr)
	}
	if fallbackPolicy != "" {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "fallback_policy", After: fallbackPolicy})
		cmdParts = append(cmdParts, "--fallback-policy "+fallbackPolicy)
	}
	if paramsObj.DefaultModelID != "" {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "default_model_id", After: paramsObj.DefaultModelID})
		cmdParts = append(cmdParts, "--default-model-id "+paramsObj.DefaultModelID)
	}
	if req.SetPiDefault != nil && *req.SetPiDefault {
		cmdParts = append(cmdParts, "--set-pi-default")
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeModelsMagpieTakeover,
		Domain:         "models",
		RiskLevel:      "high",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     diff,
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Enable Magpie local gateway takeover on %s", computer.DisplayName),
		ActionSummary:  "Enable Magpie local gateway takeover",
		CommandPreview: strings.Join(cmdParts, " "),
		OperationID:    derefString(req.OperationId),
	})
}

func (a *App) restoreAgentMagpieGateway(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_magpie_restore")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsMagpieRestoreRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, _ := json.Marshal(map[string]any{"restore": true})
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeModelsMagpieRestore,
		Domain:         "models",
		RiskLevel:      "high",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     []typedcard.CliActionDiffItem{{Field: "magpie_takeover", Before: "active", After: "restored"}},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Restore runtime configs from Magpie gateway takeover on %s", computer.DisplayName),
		ActionSummary:  "Restore runtime configs after Magpie takeover",
		CommandPreview: "teamhub models magpie restore",
		OperationID:    derefString(req.OperationId),
	})
}

// validateByokProbeBaseURL enforces strict SSRF and DNS-rebinding defenses on
// BYOK base URLs before any Agent-initiated outbound probe is forwarded to a
// Local Computer.
func validateByokProbeBaseURL(ctx context.Context, rawBaseURL string) error {
	trimmed := strings.TrimSpace(rawBaseURL)
	if trimmed == "" || len(trimmed) > 2048 {
		return errByokSSRFBlocked
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil {
		return errByokSSRFBlocked
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(parsed.Hostname()), "."))
	if host == "" {
		return errByokSSRFBlocked
	}
	if host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".localdomain") ||
		host == "instance-data" ||
		host == "metadata.goog" {
		return errByokSSRFBlocked
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if !isPublicRoutableByokAddr(addr) {
			return errByokSSRFBlocked
		}
		return nil
	}
	addrs, err := lookupByokHostIPs(ctx, host)
	if err != nil || len(addrs) == 0 {
		return errByokSSRFBlocked
	}
	for _, addr := range addrs {
		if !isPublicRoutableByokAddr(addr) {
			return errByokSSRFBlocked
		}
	}
	return nil
}

func isPublicRoutableByokAddr(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	addr = addr.Unmap()
	if addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() ||
		addr.IsInterfaceLocalMulticast() {
		return false
	}
	for _, prefix := range byokBlockedPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func sanitizeByokDisplayURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return StripHostPaths(raw)
	}
	clean := url.URL{
		Scheme: parsed.Scheme,
		Host:   parsed.Host,
		Path:   parsed.Path,
	}
	return StripHostPaths(clean.String())
}

func (a *App) executeAgentLocalModelAction(
	c *gin.Context,
	computer agentruntimestate.LocalComputer,
	ownerActorID, action, modelID string,
	unloadFirst []string,
	force bool,
) bool {
	if a.localComputers == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local models service is unavailable")
		return false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return false
	}
	command := roomagent.LocalModelActionCommand{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: ownerActorID,
		ComputerID:   computer.ComputerID,
		RequestID:    ids.New("local_model_action"),
		Action:       action,
		ModelID:      modelID,
		UnloadFirst:  unloadFirst,
		Force:        force,
		ExpiresAt:    time.Now().UTC().Add(localModelActionLifetime),
	}
	refusal, err := a.localComputers.ActOnLocalModels(c.Request.Context(), command)
	switch {
	case err == nil && refusal == nil:
		return true
	case err == nil:
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeToolExecutionFailed, "Local Computer refused model action: "+StripHostPaths(refusal.Code))
		return false
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Local Computer was not found")
		return false
	case errors.Is(err, roomagent.ErrLocalComputerOffline), errors.Is(err, roomagent.ErrLocalModelsTimeout), errors.Is(err, roomagent.ErrLocalModelsUnsupported):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer model action is unavailable")
		return false
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local models action failed")
		return false
	}
}

func (a *App) writeAgentDownloadSourceError(c *gin.Context, err error) {
	var refusal *roomagent.DownloadSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
	case errors.As(err, &refusal):
		switch refusal.Code {
		case "env_forced", "ENV_FORCED":
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Download mirror is locked by environment variable")
		case "invalid_download_source":
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Download mirror preference is invalid")
		default:
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Download mirror action is unavailable")
		}
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Download mirror service failed")
	}
}

func (a *App) writeAgentModelSourceError(c *gin.Context, err error) {
	var refusal *roomagent.ModelSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
	case errors.As(err, &refusal):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeToolExecutionFailed, "Model source request refused: "+StripHostPaths(refusal.Code))
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Model source service is temporarily unavailable")
	}
}

func (a *App) writeAgentMagpieError(c *gin.Context, err error) {
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		switch upErr.Status {
		case http.StatusBadRequest:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, StripHostPaths(upErr.Message))
		case http.StatusForbidden:
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, StripHostPaths(upErr.Message))
		case http.StatusConflict:
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeToolExecutionFailed, StripHostPaths(upErr.Message))
		default:
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, StripHostPaths(upErr.Message))
		}
		return
	}
	a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Magpie local gateway is temporarily unavailable")
}

func applyAgentMirrorState(resp *teamhubagentapi.AgentModelsMirrorResponse, state nodeservicesinternal.DownloadSourceState) {
	resp.Preference = teamhubagentapi.AgentModelsMirrorPreference(state.Preference)
	resp.EnvForced = state.EnvForced
	if state.EffectiveRegion != nil {
		region := string(*state.EffectiveRegion)
		resp.EffectiveRegion = &region
	}
	if state.Method != nil {
		method := string(*state.Method)
		resp.Method = &method
	}
}

func matchesAgentModelStateFilter(state httpapi.LocalModelState, filter teamhubagentapi.AgentModelsListStateFilter) bool {
	switch filter {
	case teamhubagentapi.AgentModelsListStateFilterAll:
		return true
	case teamhubagentapi.AgentModelsListStateFilterLoaded:
		return state == httpapi.LocalModelStateLoaded || state == httpapi.LocalModelStateLoading
	case teamhubagentapi.AgentModelsListStateFilterDownloaded:
		return state == httpapi.LocalModelStateLoaded || state == httpapi.LocalModelStateLoading || state == httpapi.LocalModelStateIdle
	case teamhubagentapi.AgentModelsListStateFilterAvailable:
		return state == httpapi.LocalModelStateAbsent
	default: // active: loaded, loading, downloading, idle (downloaded on host)
		return state == httpapi.LocalModelStateLoaded ||
			state == httpapi.LocalModelStateLoading ||
			state == httpapi.LocalModelStateDownloading ||
			state == httpapi.LocalModelStateIdle
	}
}

func projectAgentModelListItem(row httpapi.LocalModelView) teamhubagentapi.AgentModelsListItem {
	m := row.Model
	displayName := strings.TrimSpace(derefString(m.DisplayName))
	if displayName == "" {
		displayName = strings.TrimSpace(m.Name)
	}
	if displayName == "" {
		displayName = m.Id
	}
	engine := ""
	if m.Engine != nil {
		engine = string(*m.Engine)
	} else if m.EngineDisplayName != nil {
		engine = string(*m.EngineDisplayName)
	}
	sizeBytes := m.DownloadBytes
	if sizeBytes <= 0 {
		sizeBytes = m.MemoryBytes
	}
	ctxLen := 0
	if m.ContextTokens > 0 {
		ctxLen = int(m.ContextTokens)
	}
	return teamhubagentapi.AgentModelsListItem{
		Id:                m.Id,
		DisplayName:       clampUTF8(StripHostPaths(displayName), 200),
		State:             string(m.State),
		Quantization:      clampUTF8(strings.TrimSpace(m.Quant), 64),
		SizeGb:            bytesToGB1(sizeBytes),
		ContextLength:     ctxLen,
		FitStatus:         string(m.Fit),
		Engine:            clampUTF8(engine, 64),
		ActiveAgentsCount: len(row.UsedBy),
	}
}

func projectAgentMagpieStatus(computerID string, raw map[string]any) teamhubagentapi.AgentModelsMagpieStatusResponse {
	var probeReady bool
	var probeCode string
	var probePort int
	if probeObj, ok := raw["probe"].(map[string]any); ok {
		probeReady = localAiBool(probeObj, "ready")
		probeCode = strings.TrimSpace(StripHostPaths(localAiString(probeObj, "code")))
		if p, ok := localAiOptNonNegInt(probeObj, "port"); ok && p > 0 && p <= 65535 {
			probePort = p
		}
	}
	resp := teamhubagentapi.AgentModelsMagpieStatusResponse{
		ComputerId:     computerID,
		Online:         true,
		Supported:      true,
		Running:        localAiBool(raw, "proxy_running") || probeReady,
		ActiveTakeover: localAiBool(raw, "enabled"),
		Runtimes:       []string{},
	}
	if port, ok := localAiOptNonNegInt(raw, "port"); ok && port > 0 && port <= 65535 {
		resp.Port = &port
	} else if probePort > 0 {
		resp.Port = &probePort
	}
	if fp := strings.TrimSpace(StripHostPaths(localAiString(raw, "fallback_policy"))); fp != "" {
		cfp := clampUTF8(fp, 64)
		resp.FallbackPolicy = &cfp
	}
	if airlock, exists := raw["airlock_active"].(bool); exists {
		resp.AirlockActive = &airlock
	}
	if mc, exists := localAiOptNonNegInt(raw, "model_count"); exists {
		resp.ModelCount = &mc
	}
	if probeCode != "" {
		cpc := clampUTF8(probeCode, 64)
		resp.ProbeCode = &cpc
	}
	if dm := strings.TrimSpace(StripHostPaths(localAiString(raw, "default_model_id"))); dm != "" {
		cdm := clampUTF8(dm, 256)
		resp.DefaultModelId = &cdm
	}
	if rts := localAiOptStringSlice(raw, "taken_over_runtimes", 32, 64); rts != nil {
		cleaned := make([]string, 0, len(*rts))
		for _, rt := range *rts {
			cleaned = append(cleaned, StripHostPaths(rt))
		}
		slices.Sort(cleaned)
		resp.Runtimes = cleaned
	}
	return resp
}

func modelSourceStateFingerprint(pub httpapi.ModelSourceStatus) string {
	sum := sha256.Sum256([]byte(string(pub.Mode) + "|" + string(pub.Runtime) + "|" + pub.RuntimeModel))
	return hex.EncodeToString(sum[:])
}

func derefRuntimeString(rt *teamhubagentapi.AgentModelsRuntime) string {
	if rt == nil {
		return ""
	}
	return string(*rt)
}
