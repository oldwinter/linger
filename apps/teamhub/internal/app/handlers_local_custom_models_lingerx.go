package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	cliActionCodeModelsMultimodalInstall = "models.multimodal.install"
	cliActionCodeModelsMultimodalRemove  = "models.multimodal.remove"
	cliActionCodeModelsCustomInstall     = "models.custom.install"
	cliActionCodeModelsCustomRemove      = "models.custom.remove"

	customModelProbeTimeout   = 30 * time.Second
	customModelInstallTimeout = 45 * time.Second

	localModelOpIdemTTL        = 15 * time.Minute
	localModelOpIdemMaxEntries = 4096
)

type localModelOpIdemEntry struct {
	payloadHash [32]byte
	inFlight    bool
	done        chan struct{}
	completed   bool
	status      int
	body        []byte
	expiresAt   time.Time
}

type localModelOpIdempotencyStore struct {
	mu      sync.Mutex
	entries map[string]*localModelOpIdemEntry
}

type localModelOpIdemClaim struct {
	store *localModelOpIdempotencyStore
	key   string
	entry *localModelOpIdemEntry
	done  bool
}

func (c *localModelOpIdemClaim) Commit(status int, payload any) ([]byte, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		c.Abort()
		return nil, err
	}
	if c == nil || c.store == nil || c.entry == nil {
		return encoded, nil
	}
	c.store.mu.Lock()
	if !c.done {
		c.done = true
		c.entry.inFlight = false
		c.entry.completed = true
		c.entry.status = status
		c.entry.body = encoded
		c.entry.expiresAt = time.Now().Add(localModelOpIdemTTL)
		close(c.entry.done)
	}
	c.store.mu.Unlock()
	return encoded, nil
}

func (c *localModelOpIdemClaim) Abort() {
	if c == nil || c.store == nil || c.entry == nil {
		return
	}
	c.store.mu.Lock()
	if !c.done {
		c.done = true
		if cur, ok := c.store.entries[c.key]; ok && cur == c.entry {
			delete(c.store.entries, c.key)
		}
		c.entry.inFlight = false
		close(c.entry.done)
	}
	c.store.mu.Unlock()
}

func (s *localModelOpIdempotencyStore) pruneLocked(now time.Time) {
	for k, e := range s.entries {
		if !e.inFlight && !e.expiresAt.IsZero() && now.After(e.expiresAt) {
			delete(s.entries, k)
		}
	}
	if len(s.entries) < localModelOpIdemMaxEntries {
		return
	}
	// Evict oldest completed entry when at capacity.
	var oldestKey string
	var oldestExp time.Time
	for k, e := range s.entries {
		if e.inFlight {
			continue
		}
		if oldestKey == "" || e.expiresAt.Before(oldestExp) {
			oldestKey = k
			oldestExp = e.expiresAt
		}
	}
	if oldestKey != "" {
		delete(s.entries, oldestKey)
	}
}

// Claim atomically deduplicates a mutating local-model operation by key + payloadHash.
//   - replayStatus > 0: replay cached response without re-dispatching upstream.
//   - conflict == true: same operation_id reused with different inputs -> 409 idempotency_conflict.
//   - claim != nil: caller owns execution and MUST call Commit or Abort.
func (s *localModelOpIdempotencyStore) Claim(
	ctx context.Context,
	key string,
	payloadHash [32]byte,
) (claim *localModelOpIdemClaim, replayStatus int, replayBody []byte, conflict bool, err error) {
	if s == nil || key == "" {
		return &localModelOpIdemClaim{}, 0, nil, false, nil
	}
	for {
		now := time.Now()
		s.mu.Lock()
		if s.entries == nil {
			s.entries = make(map[string]*localModelOpIdemEntry)
		}
		s.pruneLocked(now)
		existing, ok := s.entries[key]
		if !ok {
			entry := &localModelOpIdemEntry{
				payloadHash: payloadHash,
				inFlight:    true,
				done:        make(chan struct{}),
			}
			s.entries[key] = entry
			s.mu.Unlock()
			return &localModelOpIdemClaim{store: s, key: key, entry: entry}, 0, nil, false, nil
		}
		if existing.payloadHash != payloadHash {
			s.mu.Unlock()
			return nil, 0, nil, true, nil
		}
		if existing.completed && !now.After(existing.expiresAt) {
			st := existing.status
			body := append([]byte(nil), existing.body...)
			s.mu.Unlock()
			return nil, st, body, false, nil
		}
		if !existing.inFlight {
			// Expired entry: replace atomically.
			entry := &localModelOpIdemEntry{
				payloadHash: payloadHash,
				inFlight:    true,
				done:        make(chan struct{}),
			}
			s.entries[key] = entry
			s.mu.Unlock()
			return &localModelOpIdemClaim{store: s, key: key, entry: entry}, 0, nil, false, nil
		}
		waitCh := existing.done
		s.mu.Unlock()

		select {
		case <-waitCh:
			// Loop to observe either the committed cached result or retry if the owner aborted on error.
		case <-ctx.Done():
			return nil, 0, nil, false, ctx.Err()
		}
	}
}

func resolveAgentOperationID(c *gin.Context, bodyOpID *string) string {
	if bodyOpID != nil {
		if trimmed := strings.TrimSpace(*bodyOpID); trimmed != "" {
			return trimmed
		}
	}
	if c != nil && c.Request != nil {
		if hdr := strings.TrimSpace(c.GetHeader("X-Teamhub-Operation-Id")); hdr != "" {
			return hdr
		}
	}
	return ""
}

func hashLocalModelOpPayload(payload any) [32]byte {
	encoded, _ := json.Marshal(payload)
	return sha256.Sum256(encoded)
}

var (
	customModelIDPattern   = regexp.MustCompile(`^custom-[a-z0-9][a-z0-9._-]{1,62}$`)
	customRepoOwnerPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$`)
	customRepoNamePattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

type modelsMultimodalConfirmParams struct {
	TargetType string `json:"target_type"`
	TargetID   string `json:"target_id"`
}

type modelsCustomInstallParams struct {
	RepoID   string `json:"repo_id"`
	Source   string `json:"source,omitempty"`
	Category string `json:"category,omitempty"`
	Name     string `json:"name,omitempty"`
	ModelID  string `json:"model_id,omitempty"`
}

type modelsCustomRemoveParams struct {
	ModelID string `json:"model_id"`
}

func isBuiltinMultimodalTargetID(id string) bool {
	return validMultimodalActionRequest("engine", id, "install") ||
		validMultimodalActionRequest("model", id, "download")
}

func inferMultimodalTargetType(targetID string) (string, bool) {
	id := strings.TrimSpace(targetID)
	if validMultimodalActionRequest("engine", id, "install") {
		return "engine", true
	}
	if validMultimodalActionRequest("model", id, "download") {
		return "model", true
	}
	return "", false
}

func isValidCustomModelID(id string) bool {
	id = strings.TrimSpace(id)
	return customModelIDPattern.MatchString(id) && !isBuiltinMultimodalTargetID(id)
}

func isValidCustomRepoID(repoID string) bool {
	repoID = strings.TrimSpace(repoID)
	if repoID == "" || len(repoID) > 256 {
		return false
	}
	if strings.Contains(repoID, "://") || strings.Contains(repoID, "@") || strings.Contains(repoID, "\\") || strings.Contains(repoID, "..") {
		return false
	}
	parts := strings.Split(repoID, "/")
	if len(parts) != 2 {
		return false
	}
	return customRepoOwnerPattern.MatchString(parts[0]) && customRepoNamePattern.MatchString(parts[1])
}

func normalizeCustomModelCategory(raw string) (httpapi.LocalCustomModelCategory, bool) {
	cat := httpapi.LocalCustomModelCategory(strings.ToLower(strings.TrimSpace(raw)))
	if cat == "" {
		return httpapi.LocalCustomModelCategoryOther, true
	}
	if !cat.Valid() {
		return "", false
	}
	return cat, true
}

func normalizeCustomModelSource(raw string) (httpapi.LocalCustomModelSource, bool) {
	src := httpapi.LocalCustomModelSource(strings.ToLower(strings.TrimSpace(raw)))
	if src == "" {
		return httpapi.LocalCustomModelSourceAuto, true
	}
	if !src.Valid() {
		return "", false
	}
	return src, true
}

func (a *App) listLocalComputerCustomModels(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	view := httpapi.LocalCustomModelListResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Models:     []httpapi.LocalCustomModelView{},
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_custom_models_list", nil)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, view)
			return
		}
		if errors.As(err, &upErr) && upErr.Code == "LOCAL_COMPUTER_OFFLINE" {
			view.Online = false
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, view)
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}
	if models := projectLocalCustomModels(raw["models"]); models != nil {
		view.Models = models
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) probeLocalComputerCustomModel(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "This computer is offline.")
		return
	}

	var req httpapi.LocalCustomModelProbeRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid custom model probe payload.") {
		return
	}
	repoID := strings.TrimSpace(req.RepoId)
	if !isValidCustomRepoID(repoID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REPO_ID", "repo_id must use the safe owner/name format without URLs or credentials.")
		return
	}
	source := httpapi.LocalCustomModelSourceAuto
	if req.Source != nil {
		var valid bool
		source, valid = normalizeCustomModelSource(string(*req.Source))
		if !valid {
			a.writeError(c, http.StatusBadRequest, "INVALID_SOURCE", "source must be huggingface, modelscope, or auto.")
			return
		}
	}

	raw, err := a.dispatchLocalGatewayControlWithTimeout(c.Request.Context(), computer, "local_custom_models_probe", map[string]any{
		"repo_id": repoID,
		"source":  string(source),
	}, customModelProbeTimeout)
	if err != nil {
		a.writeLocalGatewayError(c, err)
		return
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectLocalCustomModelProbeResponse(computer.ComputerID, raw))
}

func (a *App) installLocalComputerCustomModel(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "This computer is offline.")
		return
	}

	var req httpapi.LocalCustomModelInstallRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid custom model install payload.") {
		return
	}
	if !req.Mode.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "mode must be remote or local_import.")
		return
	}

	payload := map[string]any{
		"mode": string(req.Mode),
	}
	if req.Mode == httpapi.LocalCustomModelOriginRemote {
		repoID := strings.TrimSpace(derefString(req.RepoId))
		if !isValidCustomRepoID(repoID) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REPO_ID", "repo_id must use the safe owner/name format.")
			return
		}
		payload["repo_id"] = repoID
		if req.Source != nil {
			source, valid := normalizeCustomModelSource(string(*req.Source))
			if !valid {
				a.writeError(c, http.StatusBadRequest, "INVALID_SOURCE", "source must be huggingface, modelscope, or auto.")
				return
			}
			payload["source"] = string(source)
		}
	} else {
		localPath := strings.TrimSpace(derefString(req.LocalPath))
		if localPath == "" || len(localPath) > 4096 || strings.ContainsRune(localPath, '\x00') {
			a.writeError(c, http.StatusBadRequest, "INVALID_LOCAL_PATH", "local_path is required for local directory import.")
			return
		}
		payload["local_path"] = localPath
	}

	if req.Category != nil {
		category, valid := normalizeCustomModelCategory(string(*req.Category))
		if !valid {
			a.writeError(c, http.StatusBadRequest, "INVALID_CATEGORY", "category is unsupported.")
			return
		}
		payload["category"] = string(category)
	}
	if name := strings.TrimSpace(derefString(req.Name)); name != "" {
		if len(name) > 128 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "name must be at most 128 characters.")
			return
		}
		payload["name"] = name
	}
	if modelID := strings.TrimSpace(derefString(req.ModelId)); modelID != "" {
		if isBuiltinMultimodalTargetID(modelID) {
			a.writeError(c, http.StatusConflict, "BUILTIN_MODEL_PROTECTED", "Built-in model IDs cannot be overwritten by custom models.")
			return
		}
		if !isValidCustomModelID(modelID) {
			a.writeError(c, http.StatusBadRequest, "INVALID_CUSTOM_MODEL_ID", "model_id must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$.")
			return
		}
		payload["model_id"] = modelID
	}

	raw, err := a.dispatchLocalGatewayControlWithTimeout(c.Request.Context(), computer, "local_custom_models_install", payload, customModelInstallTimeout)
	if err != nil {
		a.writeLocalGatewayError(c, err)
		return
	}

	resp := httpapi.LocalCustomModelInstallResponse{
		Accepted:   localAiBool(raw, "accepted"),
		ComputerId: computer.ComputerID,
		Models:     []httpapi.LocalCustomModelView{},
	}
	if rawModel, ok := raw["model"].(map[string]any); ok {
		if projected, valid := projectLocalCustomModelView(rawModel); valid {
			resp.Model = &projected
		}
	}
	if models := projectLocalCustomModels(raw["models"]); models != nil {
		resp.Models = models
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) removeLocalComputerCustomModel(c *gin.Context) {
	tenantID, computerID, modelID := c.Param("tenantId"), c.Param("computerId"), strings.TrimSpace(c.Param("modelId"))
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if isBuiltinMultimodalTargetID(modelID) {
		a.writeError(c, http.StatusConflict, "BUILTIN_MODEL_PROTECTED", "Built-in models cannot be removed through the custom models API.")
		return
	}
	if !isValidCustomModelID(modelID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_CUSTOM_MODEL_ID", "modelId must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$.")
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "This computer is offline.")
		return
	}

	cancelOnly := strings.EqualFold(strings.TrimSpace(c.Query("cancel")), "true")
	mode := "remove"
	if cancelOnly {
		mode = "cancel"
	}
	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_custom_models_remove", map[string]any{
		"model_id":    modelID,
		"mode":        mode,
		"cancel_only": cancelOnly,
	})
	if err != nil {
		a.writeLocalGatewayError(c, err)
		return
	}

	resp := httpapi.LocalCustomModelRemoveResponse{
		ComputerId:   computer.ComputerID,
		Id:           modelID,
		Origin:       localAiOptString(raw, "origin", 32),
		Removed:      localAiBool(raw, "removed"),
		DeletedFiles: localAiBool(raw, "deleted_files"),
		Models:       []httpapi.LocalCustomModelView{},
	}
	if cancelledVal, ok := raw["cancelled"].(bool); ok {
		resp.Cancelled = &cancelledVal
	}
	if alreadyVal, ok := raw["already_installed"].(bool); ok {
		resp.AlreadyInstalled = &alreadyVal
	}
	if id := localAiTrimmedString(raw, "id", 80); id != "" {
		resp.Id = id
	}
	if models := projectLocalCustomModels(raw["models"]); models != nil {
		resp.Models = models
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func projectLocalCustomModels(raw any) []httpapi.LocalCustomModelView {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil
	}
	out := make([]httpapi.LocalCustomModelView, 0, min(len(items), 128))
	for _, entry := range items {
		if len(out) >= 128 {
			break
		}
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		if view, valid := projectLocalCustomModelView(m); valid {
			out = append(out, view)
		}
	}
	return out
}

func projectLocalCustomModelView(m map[string]any) (httpapi.LocalCustomModelView, bool) {
	if m == nil {
		return httpapi.LocalCustomModelView{}, false
	}
	id := localAiTrimmedString(m, "id", 80)
	if id == "" {
		return httpapi.LocalCustomModelView{}, false
	}
	origin := httpapi.LocalCustomModelOrigin(strings.ToLower(localAiTrimmedString(m, "origin", 32)))
	if !origin.Valid() {
		origin = httpapi.LocalCustomModelOriginRemote
	}
	category, ok := normalizeCustomModelCategory(localAiTrimmedString(m, "category", 32))
	if !ok {
		category = httpapi.LocalCustomModelCategoryOther
	}
	state := httpapi.LocalCustomModelViewState(strings.ToLower(localAiTrimmedString(m, "state", 32)))
	if !state.Valid() {
		state = httpapi.LocalCustomModelStateAbsent
	}
	name := localAiTrimmedString(m, "name", 128)
	if name == "" {
		name = id
	}
	format := localAiTrimmedString(m, "format", 32)
	if format == "" {
		format = "unknown"
	}
	engine := localAiTrimmedString(m, "engine", 64)
	if engine == "" {
		engine = "custom"
	}
	view := httpapi.LocalCustomModelView{
		Id:                 id,
		Name:               name,
		Origin:             origin,
		Category:           category,
		Format:             format,
		Engine:             engine,
		RepoId:             localAiOptString(m, "repo_id", 256),
		Source:             localAiOptString(m, "source", 32),
		LocalPath:          localAiOptString(m, "local_path", 4096),
		EstimatedDiskBytes: localAiNonNegInt64(m, "estimated_disk_bytes"),
		DiskBytes:          localAiNonNegInt64(m, "disk_bytes"),
		State:              state,
		Installed:          localAiBool(m, "installed"),
		CanRemove:          localAiBool(m, "can_remove"),
		CreatedAt:          localAiOptString(m, "created_at", 64),
		Job:                projectLocalMultimodalJob(m["job"]),
		Error:              projectLocalMultimodalError(m["error"]),
	}
	if _, exists := m["estimated_peak_bytes"]; exists && m["estimated_peak_bytes"] != nil {
		v := localAiNonNegInt64(m, "estimated_peak_bytes")
		view.EstimatedPeakBytes = &v
	}
	if fc, exists := localAiOptNonNegInt(m, "file_count"); exists {
		view.FileCount = &fc
	}
	if del, ok := m["deletes_files_on_remove"].(bool); ok {
		view.DeletesFilesOnRemove = &del
	}
	return view, true
}

func projectLocalCustomModelProbeResponse(computerID string, raw map[string]any) httpapi.LocalCustomModelProbeResponse {
	category, ok := normalizeCustomModelCategory(localAiTrimmedString(raw, "suggested_category", 32))
	if !ok {
		category = httpapi.LocalCustomModelCategoryOther
	}
	resp := httpapi.LocalCustomModelProbeResponse{
		ComputerId:         computerID,
		RepoId:             localAiTrimmedString(raw, "repo_id", 256),
		Source:             localAiTrimmedString(raw, "source", 32),
		SourceHost:         localAiOptString(raw, "source_host", 128),
		SuggestedId:        localAiTrimmedString(raw, "suggested_id", 80),
		SuggestedName:      localAiTrimmedString(raw, "suggested_name", 128),
		DetectedFormat:     localAiTrimmedString(raw, "detected_format", 32),
		SuggestedCategory:  category,
		SuggestedEngine:    localAiTrimmedString(raw, "suggested_engine", 64),
		EstimatedDiskBytes: localAiNonNegInt64(raw, "estimated_disk_bytes"),
		EstimatedPeakBytes: localAiNonNegInt64(raw, "estimated_peak_bytes"),
		FileCount:          localAiNonNegInt(raw, "file_count"),
		WeightFileCount:    localAiNonNegInt(raw, "weight_file_count"),
		HasWeights:         localAiBool(raw, "has_weights"),
		SampleFiles:        localAiOptStringSlice(raw, "sample_files", 16, 256),
	}
	if fitRaw := strings.ToLower(localAiTrimmedString(raw, "fit", 32)); fitRaw != "" {
		fit := httpapi.HubSearchFitGrade(fitRaw)
		if fit.Valid() {
			resp.Fit = &fit
		}
	}
	return resp
}

// --- Agent Business API (teamhub-cli parity for accel, multimodal, custom) ---

func (a *App) writeAgentLocalCustomError(c *gin.Context, err error) {
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		msg := StripHostPaths(upErr.Message)
		if upErr.Code == "AIRGAP_BLOCKED" || upErr.Code == "HUB_SEARCH_AIRGAP_BLOCKED" {
			reason := teamhubagentapi.AgentApiErrorDetailsReasonAirgapBlocked
			a.writeAgentAPIErrorWithDetails(
				c,
				http.StatusConflict,
				teamhubagentapi.AgentApiErrorCodeOperationForbidden,
				msg,
				&teamhubagentapi.AgentApiErrorDetails{Reason: &reason},
			)
			return
		}
		if upErr.Status == http.StatusGatewayTimeout ||
			upErr.Code == "LOCAL_MEDIA_TIMEOUT" ||
			upErr.Code == "LOCAL_AI_CONTROL_TIMEOUT" ||
			upErr.Code == "HUB_SEARCH_TIMEOUT" {
			a.writeAgentAPIError(c, http.StatusGatewayTimeout, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, msg)
			return
		}
		switch upErr.Status {
		case http.StatusBadRequest:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, msg)
		case http.StatusForbidden:
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, msg)
		case http.StatusConflict:
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeToolExecutionFailed, msg)
		default:
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, msg)
		}
		return
	}
	if errors.Is(err, context.DeadlineExceeded) {
		a.writeAgentAPIError(c, http.StatusGatewayTimeout, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer request timed out")
		return
	}
	a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local models service is temporarily unavailable")
}

func (a *App) getAgentModelsAccel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_accel_get")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	voiceEnabled, hasVoice := readHardwareAccelVoiceUseGPU(c.Request.Context(), a, auth.SponsorAccountID, auth.TenantID)
	view := defaultLocalHardwareAccelView(computer.ComputerID, online, voiceEnabled)

	if online {
		raw, ctrlErr := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "hardware_accel_get", nil)
		if ctrlErr != nil {
			var upErr *localGatewayUpstreamError
			if errors.As(ctrlErr, &upErr) && upErr.Code == "LOCAL_COMPUTER_OFFLINE" {
				online = false
				view = defaultLocalHardwareAccelView(computer.ComputerID, false, voiceEnabled)
			} else {
				a.writeAgentLocalCustomError(c, ctrlErr)
				return
			}
		} else {
			view = projectLocalHardwareAccelView(computer.ComputerID, true, raw, voiceEnabled)
		}
	}

	providers := append([]string(nil), view.AvailableProviders...)
	voiceSynced := hasVoice && voiceEnabled == view.Enabled
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsAccelResponse{
		ComputerId:         computer.ComputerID,
		Online:             online,
		Enabled:            view.Enabled,
		DetectedBackend:    string(view.DetectedBackend),
		EffectiveBackend:   string(view.EffectiveBackend),
		DeviceLabel:        view.DeviceLabel,
		AvailableProviders: &providers,
		VoiceUseGpuSynced:  &voiceSynced,
	})
}

func (a *App) setAgentModelsAccel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_accel_set")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsAccelSetRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}

	var claim *localModelOpIdemClaim
	if opID := resolveAgentOperationID(c, req.OperationId); opID != "" {
		idemKey := fmt.Sprintf("%s|%s|%s|models_accel_set|%s", auth.TenantID, auth.AgentActorID, computer.ComputerID, opID)
		payloadHash := hashLocalModelOpPayload(struct {
			Enabled bool `json:"enabled"`
		}{Enabled: req.Enabled})
		var (
			replayStatus int
			replayBody   []byte
			conflict     bool
			claimErr     error
		)
		claim, replayStatus, replayBody, conflict, claimErr = a.localModelOpIdem.Claim(c.Request.Context(), idemKey, payloadHash)
		if claimErr != nil {
			a.writeAgentLocalCustomError(c, claimErr)
			return
		}
		if conflict {
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "operation_id already used with different hardware acceleration parameters")
			return
		}
		if replayStatus > 0 {
			c.Header("Cache-Control", "no-store")
			c.Data(replayStatus, "application/json; charset=utf-8", replayBody)
			return
		}
		defer claim.Abort()
	}

	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())

	release, lockErr := a.hardwareAccelPendingSync.Acquire(c.Request.Context(), auth.TenantID, computer.ComputerID)
	if lockErr != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Request cancelled while updating hardware acceleration")
		return
	}
	defer release()

	var view httpapi.LocalHardwareAccelView
	var voiceSynced bool
	if online {
		writeSeq := a.hardwareAccelPendingSync.NextSeq(auth.TenantID, computer.ComputerID)
		raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "hardware_accel_set", map[string]any{
			"enabled": req.Enabled,
			"seq":     writeSeq,
		})
		if err != nil {
			a.writeAgentLocalCustomError(c, err)
			return
		}
		a.hardwareAccelPendingSync.ObserveSeq(auth.TenantID, computer.ComputerID, parseHardwareAccelRawSeq(raw))
		a.hardwareAccelPendingSync.Clear(auth.TenantID, computer.ComputerID)
		view = projectLocalHardwareAccelView(computer.ComputerID, true, raw, req.Enabled)
		voiceSynced = syncHardwareAccelVoiceUseGPU(c.Request.Context(), a, auth.SponsorAccountID, auth.TenantID, view.Enabled)
		a.pushLocalSpeechHardwareAccelBestEffort(c.Request.Context(), auth.TenantID, auth.SponsorActorID, computer.ComputerID, view.Enabled)
	} else {
		voiceSynced = syncHardwareAccelVoiceUseGPU(c.Request.Context(), a, auth.SponsorAccountID, auth.TenantID, req.Enabled)
		a.hardwareAccelPendingSync.Set(auth.TenantID, computer.ComputerID, req.Enabled)
		view = defaultLocalHardwareAccelView(computer.ComputerID, false, req.Enabled)
	}

	providers := append([]string(nil), view.AvailableProviders...)
	resp := teamhubagentapi.AgentModelsAccelResponse{
		ComputerId:         computer.ComputerID,
		Online:             online,
		Enabled:            view.Enabled,
		DetectedBackend:    string(view.DetectedBackend),
		EffectiveBackend:   string(view.EffectiveBackend),
		DeviceLabel:        view.DeviceLabel,
		AvailableProviders: &providers,
		VoiceUseGpuSynced:  &voiceSynced,
	}
	if claim != nil {
		if encoded, commitErr := claim.Commit(http.StatusOK, resp); commitErr == nil {
			c.Header("Cache-Control", "no-store")
			c.Data(http.StatusOK, "application/json; charset=utf-8", encoded)
			return
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) listAgentMultimodalModels(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_multimodal_list")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	resp := teamhubagentapi.AgentModelsMultimodalListResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Available:  false,
		Engines:    []teamhubagentapi.AgentModelsMultimodalItem{},
		Models:     []teamhubagentapi.AgentModelsMultimodalItem{},
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, resp)
		return
	}
	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_media_status", nil)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, resp)
			return
		}
		a.writeAgentLocalCustomError(c, err)
		return
	}
	statusView := projectLocalMultimodalStatusView(computer.ComputerID, true, raw)
	resp.Available = statusView.Available
	if statusView.Arbiter != nil {
		resp.OnnxResidentBytes = statusView.Arbiter.OnnxResidentBytes
		resp.AudioResidentBytes = statusView.Arbiter.AudioResidentBytes
	}
	if statusView.Engines != nil {
		for _, eng := range *statusView.Engines {
			resp.Engines = append(resp.Engines, teamhubagentapi.AgentModelsMultimodalItem{
				Id:        string(eng.Id),
				Name:      eng.Name,
				Kind:      teamhubagentapi.AgentModelsMultimodalItemKindEngine,
				Modality:  string(eng.Modality),
				State:     string(eng.State),
				Installed: eng.Installed,
				Supported: eng.Supported,
			})
		}
	}
	if statusView.Models != nil {
		for _, mdl := range *statusView.Models {
			engName := string(mdl.Engine)
			disk := mdl.DiskBytes
			resp.Models = append(resp.Models, teamhubagentapi.AgentModelsMultimodalItem{
				Id:        mdl.Id,
				Name:      mdl.Name,
				Kind:      teamhubagentapi.AgentModelsMultimodalItemKindModel,
				Engine:    &engName,
				Modality:  string(mdl.Modality),
				State:     string(mdl.State),
				Installed: mdl.Installed,
				Supported: mdl.Supported,
				DiskBytes: &disk,
			})
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) installAgentMultimodalModel(c *gin.Context) {
	a.confirmAgentMultimodalAction(c, "models_multimodal_install", cliActionCodeModelsMultimodalInstall, "install")
}

func (a *App) removeAgentMultimodalModel(c *gin.Context) {
	a.confirmAgentMultimodalAction(c, "models_multimodal_remove", cliActionCodeModelsMultimodalRemove, "remove")
}

func (a *App) confirmAgentMultimodalAction(c *gin.Context, policyAction, actionCode, op string) {
	auth, ok := a.authorizeCliFacadeAction(c, policyAction)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsMultimodalTargetRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	targetID := strings.TrimSpace(req.TargetId)
	if targetID == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "target_id is required")
		return
	}
	var targetType string
	if req.TargetType != nil && strings.TrimSpace(string(*req.TargetType)) != "" {
		targetType = strings.ToLower(strings.TrimSpace(string(*req.TargetType)))
	} else {
		inferred, valid := inferMultimodalTargetType(targetID)
		if !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Unknown multimodal engine or model id")
			return
		}
		targetType = inferred
	}
	daemonAction := op
	if targetType == "model" && op == "install" {
		daemonAction = "download"
	} else if targetType == "engine" && op == "remove" {
		daemonAction = "uninstall"
	}
	if !validMultimodalActionRequest(targetType, targetID, daemonAction) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Unsupported multimodal target or action")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, err := json.Marshal(modelsMultimodalConfirmParams{
		TargetType: targetType,
		TargetID:   targetID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode multimodal action payload")
		return
	}
	verb := "Install"
	afterVal := "installed"
	if op == "remove" {
		verb = "Remove"
		afterVal = "removed"
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     actionCode,
		Domain:         "models",
		RiskLevel:      "medium",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     []typedcard.CliActionDiffItem{{Field: targetType + ":" + targetID, After: afterVal}},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("%s local multimodal %s %s on %s", verb, targetType, targetID, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("%s local multimodal %s %s", verb, targetType, targetID),
		CommandPreview: fmt.Sprintf("teamhub models multimodal %s %s", op, targetID),
		OperationID:    resolveAgentOperationID(c, req.OperationId),
	})
}

func projectAgentCustomItem(item httpapi.LocalCustomModelView) teamhubagentapi.AgentModelsCustomItem {
	return teamhubagentapi.AgentModelsCustomItem{
		Id:                   item.Id,
		Name:                 item.Name,
		Origin:               teamhubagentapi.AgentModelsCustomItemOrigin(item.Origin),
		Category:             string(item.Category),
		Format:               item.Format,
		Engine:               item.Engine,
		RepoId:               item.RepoId,
		LocalPath:            item.LocalPath,
		State:                string(item.State),
		Installed:            item.Installed,
		DiskBytes:            item.DiskBytes,
		DeletesFilesOnRemove: item.DeletesFilesOnRemove,
	}
}

func (a *App) listAgentCustomModels(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_custom_list")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	resp := teamhubagentapi.AgentModelsCustomListResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Models:     []teamhubagentapi.AgentModelsCustomItem{},
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, resp)
		return
	}
	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_custom_models_list", nil)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, resp)
			return
		}
		a.writeAgentLocalCustomError(c, err)
		return
	}
	for _, m := range projectLocalCustomModels(raw["models"]) {
		resp.Models = append(resp.Models, projectAgentCustomItem(m))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) probeAgentCustomModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_custom_probe")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsCustomProbeRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	repoID := strings.TrimSpace(req.RepoId)
	if !isValidCustomRepoID(repoID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "repo_id must use the safe owner/name format")
		return
	}
	source := "auto"
	if req.Source != nil {
		norm, valid := normalizeCustomModelSource(string(*req.Source))
		if !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "source must be huggingface, modelscope, or auto")
			return
		}
		source = string(norm)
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
	raw, err := a.dispatchLocalGatewayControlWithTimeout(c.Request.Context(), computer, "local_custom_models_probe", map[string]any{
		"repo_id": repoID,
		"source":  source,
	}, customModelProbeTimeout)
	if err != nil {
		a.writeAgentLocalCustomError(c, err)
		return
	}
	projected := projectLocalCustomModelProbeResponse(computer.ComputerID, raw)
	peak := projected.EstimatedPeakBytes
	name := projected.SuggestedName
	var fitStr *string
	if projected.Fit != nil {
		s := string(*projected.Fit)
		fitStr = &s
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentModelsCustomProbeResponse{
		ComputerId:         computer.ComputerID,
		RepoId:             projected.RepoId,
		Source:             projected.Source,
		SuggestedId:        projected.SuggestedId,
		SuggestedName:      &name,
		DetectedFormat:     projected.DetectedFormat,
		SuggestedCategory:  string(projected.SuggestedCategory),
		SuggestedEngine:    projected.SuggestedEngine,
		EstimatedDiskBytes: projected.EstimatedDiskBytes,
		EstimatedPeakBytes: &peak,
		FileCount:          projected.FileCount,
		HasWeights:         projected.HasWeights,
		Fit:                fitStr,
	})
}

func (a *App) installAgentCustomModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_custom_install")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsCustomInstallRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	repoID := strings.TrimSpace(req.RepoId)
	if !isValidCustomRepoID(repoID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "repo_id must use the safe owner/name format")
		return
	}
	paramsObj := modelsCustomInstallParams{
		RepoID: repoID,
		Name:   strings.TrimSpace(derefString(req.Name)),
	}
	if req.Source != nil {
		norm, valid := normalizeCustomModelSource(string(*req.Source))
		if !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "source must be huggingface, modelscope, or auto")
			return
		}
		paramsObj.Source = string(norm)
	}
	if req.Category != nil {
		norm, valid := normalizeCustomModelCategory(string(*req.Category))
		if !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "unsupported category")
			return
		}
		paramsObj.Category = string(norm)
	}
	if modelID := strings.TrimSpace(derefString(req.ModelId)); modelID != "" {
		if !isValidCustomModelID(modelID) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$ and cannot override built-in models")
			return
		}
		paramsObj.ModelID = modelID
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, err := json.Marshal(paramsObj)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode custom model install payload")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeModelsCustomInstall,
		Domain:         "models",
		RiskLevel:      "medium",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     []typedcard.CliActionDiffItem{{Field: "custom_repo", After: repoID}},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Install custom model %s on %s", repoID, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Install custom model %s", repoID),
		CommandPreview: fmt.Sprintf("teamhub models custom install %s", repoID),
		OperationID:    resolveAgentOperationID(c, req.OperationId),
	})
}

func (a *App) importAgentCustomModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_custom_import")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsCustomImportRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	localPath := strings.TrimSpace(req.LocalPath)
	if localPath == "" || len(localPath) > 4096 || strings.ContainsRune(localPath, '\x00') {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "local_path is required")
		return
	}
	payload := map[string]any{
		"mode":       "local_import",
		"local_path": localPath,
	}
	if req.Category != nil {
		norm, valid := normalizeCustomModelCategory(string(*req.Category))
		if !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "unsupported category")
			return
		}
		payload["category"] = string(norm)
	}
	if name := strings.TrimSpace(derefString(req.Name)); name != "" {
		payload["name"] = name
	}
	if modelID := strings.TrimSpace(derefString(req.ModelId)); modelID != "" {
		if !isValidCustomModelID(modelID) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$ and cannot override built-in models")
			return
		}
		payload["model_id"] = modelID
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}

	var claim *localModelOpIdemClaim
	if opID := resolveAgentOperationID(c, req.OperationId); opID != "" {
		idemKey := fmt.Sprintf("%s|%s|%s|models_custom_import|%s", auth.TenantID, auth.AgentActorID, computer.ComputerID, opID)
		payloadHash := hashLocalModelOpPayload(payload)
		var (
			replayStatus int
			replayBody   []byte
			conflict     bool
			claimErr     error
		)
		claim, replayStatus, replayBody, conflict, claimErr = a.localModelOpIdem.Claim(c.Request.Context(), idemKey, payloadHash)
		if claimErr != nil {
			a.writeAgentLocalCustomError(c, claimErr)
			return
		}
		if conflict {
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "operation_id already used with different custom import parameters")
			return
		}
		if replayStatus > 0 {
			c.Header("Cache-Control", "no-store")
			c.Data(replayStatus, "application/json; charset=utf-8", replayBody)
			return
		}
		defer claim.Abort()
	}

	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer is offline")
		return
	}
	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_custom_models_install", payload)
	if err != nil {
		a.writeAgentLocalCustomError(c, err)
		return
	}
	var item teamhubagentapi.AgentModelsCustomItem
	if rawModel, ok := raw["model"].(map[string]any); ok {
		if projected, valid := projectLocalCustomModelView(rawModel); valid {
			item = projectAgentCustomItem(projected)
		}
	}
	resp := teamhubagentapi.AgentModelsCustomImportResponse{
		ComputerId: computer.ComputerID,
		Accepted:   localAiBool(raw, "accepted"),
		Model:      item,
	}
	if claim != nil {
		if encoded, commitErr := claim.Commit(http.StatusOK, resp); commitErr == nil {
			c.Header("Cache-Control", "no-store")
			c.Data(http.StatusOK, "application/json; charset=utf-8", encoded)
			return
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) removeAgentCustomModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "models_custom_remove")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentModelsCustomRemoveRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if !isValidCustomModelID(modelID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$ and cannot remove built-in models")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, err := json.Marshal(modelsCustomRemoveParams{ModelID: modelID})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode custom model remove payload")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeModelsCustomRemove,
		Domain:         "models",
		RiskLevel:      "medium",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     []typedcard.CliActionDiffItem{{Field: "custom_model", Before: modelID, After: "removed"}},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Remove custom model %s from %s", modelID, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Remove custom model %s", modelID),
		CommandPreview: fmt.Sprintf("teamhub models custom remove %s", modelID),
		OperationID:    resolveAgentOperationID(c, req.OperationId),
	})
}

// --- Tier C Confirmation Executors ---

func (a *App) modelsMultimodalConfirmExecutor(op string) CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsMultimodalConfirmParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid multimodal action parameters")
			}
			daemonAction := op
			if params.TargetType == "model" && op == "install" {
				daemonAction = "download"
			} else if params.TargetType == "engine" && op == "remove" {
				daemonAction = "uninstall"
			}
			if !validMultimodalActionRequest(params.TargetType, params.TargetID, daemonAction) {
				return cliActionFailed("unsupported multimodal target or action")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			result, err := a.dispatchLocalGatewayControl(ctx, computer, "local_media_manage", map[string]any{
				"target_type": params.TargetType,
				"target_id":   params.TargetID,
				"action":      daemonAction,
			})
			if err != nil {
				return cliActionFailed("multimodal action failed")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data: map[string]any{
					"computer_id": computer.ComputerID,
					"target_type": params.TargetType,
					"target_id":   params.TargetID,
					"action":      daemonAction,
					"accepted":    localAiBool(result, "accepted"),
				},
			}, nil
		},
	}
}

func (a *App) modelsCustomInstallExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsCustomInstallParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid custom model install parameters")
			}
			if !isValidCustomRepoID(params.RepoID) {
				return cliActionFailed("invalid custom repository id")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			payload := map[string]any{
				"mode":    "remote",
				"repo_id": params.RepoID,
			}
			if params.Source != "" {
				payload["source"] = params.Source
			}
			if params.Category != "" {
				payload["category"] = params.Category
			}
			if params.Name != "" {
				payload["name"] = params.Name
			}
			if params.ModelID != "" {
				payload["model_id"] = params.ModelID
			}
			result, err := a.dispatchLocalGatewayControlWithTimeout(ctx, computer, "local_custom_models_install", payload, customModelInstallTimeout)
			if err != nil {
				return cliActionFailed("custom model install failed")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   result,
			}, nil
		},
	}
}

func (a *App) modelsCustomRemoveExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsCustomRemoveParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid custom model remove parameters")
			}
			if !isValidCustomModelID(params.ModelID) {
				return cliActionFailed("invalid custom model id")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			result, err := a.dispatchLocalGatewayControl(ctx, computer, "local_custom_models_remove", map[string]any{
				"model_id":    params.ModelID,
				"mode":        "remove",
				"cancel_only": false,
			})
			if err != nil {
				return cliActionFailed("custom model remove failed")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   result,
			}, nil
		},
	}
}
