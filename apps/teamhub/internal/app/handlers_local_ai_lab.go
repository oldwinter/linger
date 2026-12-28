package app

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	localAiProxyMaxBodyBytes = 12 << 20 // 12 MiB to cover 10-second base64 WAV clips.
	localAiControlTimeout    = 12 * time.Second
	localAiProxyTimeout      = 120 * time.Second
	localAiStreamTimeout     = 10 * time.Minute
)

var (
	errLocalAiComputersUnavailable      = errors.New("local computers service is unavailable")
	errLocalAiHostOwnerUnavailable      = errors.New("host owner lookup is unavailable")
	errLocalAiRedirectsDisabled         = errors.New("local AI upstream redirects are disabled")
	errLocalAiNodeServicesNotConfigured = errors.New("node services not configured")

	// forbiddenRawLocalAiPathEncodings rejects percent-encoded traversal,
	// path/query/fragment delimiters, and ASCII control bytes before decoding.
	forbiddenRawLocalAiPathEncodings = regexp.MustCompile(`(?i)%(?:2e|2f|5c|3f|23|0[0-9a-f]|1[0-9a-f]|7f)`)

	lookupLocalAiComputer = func(ctx context.Context, a *App, computerID string) (agentruntimestate.LocalComputer, error) {
		if a.localComputerGetter != nil {
			return a.localComputerGetter(ctx, computerID)
		}
		if a.agentRuntimeState == nil {
			return agentruntimestate.LocalComputer{}, errLocalAiComputersUnavailable
		}
		return a.agentRuntimeState.GetLocalComputer(ctx, computerID)
	}

	lookupLocalAiHostOwnerAccount = func(ctx context.Context, a *App) (string, error) {
		if a.sessions == nil {
			return "", errLocalAiHostOwnerUnavailable
		}
		return a.sessions.OwnerAccountID(ctx)
	}

	readHardwareAccelVoiceUseGPU = func(ctx context.Context, a *App, accountID, tenantID string) (bool, bool) {
		if a == nil || a.voice == nil || strings.TrimSpace(accountID) == "" || strings.TrimSpace(tenantID) == "" {
			return true, false
		}
		settings, err := a.voice.VoiceSettings(ctx, accountID, tenantID)
		if err != nil {
			return true, false
		}
		return settings.UseGPU, true
	}

	syncHardwareAccelVoiceUseGPU = func(ctx context.Context, a *App, accountID, tenantID string, enabled bool) bool {
		if a == nil || a.voice == nil || strings.TrimSpace(accountID) == "" || strings.TrimSpace(tenantID) == "" {
			return false
		}
		_, err := a.voice.UpdateVoiceSettings(ctx, accountID, tenantID, voice.SettingsUpdate{
			UseGPU: &enabled,
		})
		if err != nil {
			if a.logger != nil {
				a.logger.Warn("local_models.hardware_accel_voice_sync_failed", "tenant_id", tenantID, "error", err)
			}
			return false
		}
		return true
	}
)

func (a *App) localBenchmarkHandler() *benchmark.Handler {
	if a.benchmarkHandler != nil {
		return a.benchmarkHandler
	}
	return benchmark.NewHandler(benchmark.NewService(benchmark.NewMemoryRepository()))
}

func (a *App) localAiLabService() *localailab.Service {
	if a.localAiLab != nil {
		return a.localAiLab
	}
	return localailab.NewService(nil)
}

func (a *App) submitLocalBenchmark(c *gin.Context) {
	a.localBenchmarkHandler().HandleSubmit(c)
}

func (a *App) getLocalBenchmarkLeaderboard(c *gin.Context) {
	a.localBenchmarkHandler().HandleLeaderboard(c)
}

func (a *App) getLocalBenchmarkRecommendations(c *gin.Context) {
	a.localBenchmarkHandler().HandleRecommendations(c)
}

func (a *App) getLocalComputerComputeMesh(c *gin.Context) {
	computerID := strings.TrimSpace(c.Param("computerId"))
	computer, online, ok := a.authorizeOwnedLocalComputer(c, "", computerID)
	if !ok {
		return
	}
	cfg, err := a.localAiLabService().GetComputeMeshConfig(c.Request.Context(), computer.ComputerID)
	if err != nil {
		a.internalError(c, "read compute mesh config", err)
		return
	}

	if online {
		if result, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "mesh_status", nil); liveErr == nil {
			a.reconcileComputeMeshGameMode(c, computer, cfg, result)
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, result)
			return
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{
		"computer_id": computer.ComputerID,
		"peers":       []any{},
		"game_mode": map[string]any{
			"enabled":       cfg.GameModeEnabled,
			"state":         gameModeStateForEnabled(cfg.GameModeEnabled),
			"active_action": "none",
		},
		"is_local_fallback": true,
		"online":            false,
		"supported":         true,
	})
}

func (a *App) decodeLocalAiLabJSON(c *gin.Context, target any, invalidMessage string) bool {
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", invalidMessage)
		return false
	}
	if err := decodeJSON(c, target); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body exceeds maximum allowed size")
			return false
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", invalidMessage)
		return false
	}
	return true
}

func (a *App) writeLocalAiLabSaveError(c *gin.Context, action string, err error) {
	if errors.Is(err, localailab.ErrInvalidInput) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	a.internalError(c, action, err)
}

func (a *App) setLocalComputerComputeMeshGameMode(c *gin.Context) {
	computerID := strings.TrimSpace(c.Param("computerId"))
	computer, online, ok := a.authorizeOwnedLocalComputer(c, "", computerID)
	if !ok {
		return
	}
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "invalid JSON payload") {
		return
	}
	if _, err := a.localAiLabService().SetComputeMeshGameMode(c.Request.Context(), computer.ComputerID, req.Enabled); err != nil {
		a.internalError(c, "save compute mesh game mode", err)
		return
	}
	if online {
		result, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "set_game_mode", map[string]any{
			"enabled": req.Enabled,
		})
		if liveErr == nil {
			c.JSON(http.StatusOK, result)
			return
		}
		if a.logger != nil {
			a.logger.Warn("local_ai_lab.daemon_sync_failed", "action", "set_game_mode", "computer_id", computer.ComputerID, "error", liveErr)
		}
		if !errors.Is(liveErr, errLocalAiNodeServicesNotConfigured) {
			a.writeError(c, http.StatusServiceUnavailable, "COMPUTE_MESH_DAEMON_SYNC_FAILED", "Game Mode setting saved, but failed to sync to the online Local Computer daemon.")
			return
		}
		c.Header("X-Mesh-Daemon-Synced", "false")
		c.JSON(http.StatusOK, map[string]any{
			"enabled":       req.Enabled,
			"state":         gameModeStateForEnabled(req.Enabled),
			"active_action": "none",
			"daemon_synced": false,
		})
		return
	}
	c.JSON(http.StatusOK, map[string]any{
		"enabled":       req.Enabled,
		"state":         gameModeStateForEnabled(req.Enabled),
		"active_action": "none",
	})
}

func (a *App) getLocalComputerMultimodalStatus(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	view := httpapi.LocalMultimodalStatusView{
		ComputerId: computer.ComputerID,
		Online:     online,
		Available:  false,
	}
	if online {
		if raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "local_media_status", nil); err == nil {
			view = projectLocalMultimodalStatusView(computer.ComputerID, true, raw)
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) actOnLocalComputerMultimodal(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "local_computer_offline", "This computer is offline.")
		return
	}

	var req httpapi.LocalMultimodalActionRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid multimodal management payload.") {
		return
	}
	targetType := strings.ToLower(strings.TrimSpace(string(req.TargetType)))
	targetID := strings.TrimSpace(req.TargetId)
	action := strings.ToLower(strings.TrimSpace(string(req.Action)))
	if !validMultimodalActionRequest(targetType, targetID, action) {
		a.writeError(c, http.StatusBadRequest, "invalid_request", "Unsupported multimodal target or action.")
		return
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_media_manage", map[string]any{
		"target_type": targetType,
		"target_id":   targetID,
		"action":      action,
	})
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			a.writeError(c, http.StatusConflict, "local_multimodal_manage_unsupported", "Update LingerX on this computer to manage local multimodal engines and models.")
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}

	accepted := true
	if val, ok := raw["accepted"].(bool); ok {
		accepted = val
	}
	statusRaw := raw
	if nested, ok := raw["status"].(map[string]any); ok {
		statusRaw = nested
	}
	resp := httpapi.LocalMultimodalActionResponse{
		Accepted: accepted,
		Status:   projectLocalMultimodalStatusView(computer.ComputerID, true, statusRaw),
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

const hardwareAccelReconcileTimeout = 5 * time.Second

type hardwareAccelComputerEntry struct {
	sem        chan struct{}
	hasPending bool
	pendingVal bool
	pendingSeq int64
	lastSeq    int64
	generation uint64
}

type hardwareAccelPendingStore struct {
	mu      sync.Mutex
	entries map[string]*hardwareAccelComputerEntry
}

func hardwareAccelPendingKey(tenantID, computerID string) string {
	return strings.TrimSpace(tenantID) + "\x00" + strings.TrimSpace(computerID)
}

func (s *hardwareAccelPendingStore) entryLocked(key string) *hardwareAccelComputerEntry {
	if s.entries == nil {
		s.entries = make(map[string]*hardwareAccelComputerEntry)
	}
	entry, ok := s.entries[key]
	if !ok {
		entry = &hardwareAccelComputerEntry{
			sem: make(chan struct{}, 1),
		}
		s.entries[key] = entry
	}
	return entry
}

func (e *hardwareAccelComputerEntry) nextSeqLocked() int64 {
	nowSeq := time.Now().UTC().UnixMicro()
	if nowSeq <= e.lastSeq {
		nowSeq = e.lastSeq + 1
	}
	if nowSeq <= 0 {
		nowSeq = 1
	}
	e.lastSeq = nowSeq
	return nowSeq
}

// Acquire serializes PUT and GET auto-reconciliation for one (tenant, computer)
// pair while respecting request cancellation.
func (s *hardwareAccelPendingStore) Acquire(ctx context.Context, tenantID, computerID string) (func(), error) {
	if s == nil {
		return func() {}, nil
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	entry := s.entryLocked(key)
	s.mu.Unlock()
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case entry.sem <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() {
				<-entry.sem
			})
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *hardwareAccelPendingStore) NextSeq(tenantID, computerID string) int64 {
	if s == nil {
		return time.Now().UTC().UnixMicro()
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.entryLocked(key).nextSeqLocked()
}

func (s *hardwareAccelPendingStore) CurrentSeq(tenantID, computerID string) int64 {
	if s == nil {
		return 0
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[key]
	if !ok {
		return 0
	}
	return entry.lastSeq
}

func (s *hardwareAccelPendingStore) ObserveSeq(tenantID, computerID string, seq int64) {
	if s == nil || seq <= 0 {
		return
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	entry := s.entryLocked(key)
	if seq > entry.lastSeq {
		entry.lastSeq = seq
	}
}

func (s *hardwareAccelPendingStore) Set(tenantID, computerID string, enabled bool) uint64 {
	if s == nil {
		return 0
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	entry := s.entryLocked(key)
	entry.generation++
	entry.hasPending = true
	entry.pendingVal = enabled
	entry.pendingSeq = entry.nextSeqLocked()
	return entry.generation
}

func (s *hardwareAccelPendingStore) Get(tenantID, computerID string) (bool, bool, uint64) {
	val, ok, gen, _ := s.GetWithSeq(tenantID, computerID)
	return val, ok, gen
}

func (s *hardwareAccelPendingStore) GetWithSeq(tenantID, computerID string) (bool, bool, uint64, int64) {
	if s == nil {
		return false, false, 0, 0
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[key]
	if !ok {
		return false, false, 0, 0
	}
	return entry.pendingVal, entry.hasPending, entry.generation, entry.pendingSeq
}

func (s *hardwareAccelPendingStore) Clear(tenantID, computerID string) uint64 {
	if s == nil {
		return 0
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	entry := s.entryLocked(key)
	entry.generation++
	entry.hasPending = false
	entry.pendingSeq = 0
	return entry.generation
}

func (s *hardwareAccelPendingStore) ClearIfGen(tenantID, computerID string, expectedGen uint64) bool {
	if s == nil {
		return false
	}
	key := hardwareAccelPendingKey(tenantID, computerID)
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[key]
	if !ok || entry.generation != expectedGen {
		return false
	}
	entry.generation++
	entry.hasPending = false
	entry.pendingSeq = 0
	return true
}

func parseHardwareAccelRawSeq(raw map[string]any) int64 {
	if raw == nil {
		return 0
	}
	switch v := raw["seq"].(type) {
	case float64:
		if v > 0 {
			return int64(v)
		}
	case int64:
		if v > 0 {
			return v
		}
	case int:
		if v > 0 {
			return int64(v)
		}
	}
	return 0
}

func (a *App) getLocalComputerHardwareAccel(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	release, lockErr := a.hardwareAccelPendingSync.Acquire(c.Request.Context(), tenantID, computer.ComputerID)
	if lockErr != nil {
		a.writeError(c, http.StatusServiceUnavailable, "REQUEST_CANCELLED", "Request cancelled while synchronizing hardware acceleration.")
		return
	}
	defer release()

	accountID := currentPrincipal(c).Session.AccountID
	// Re-read VoiceSettings and pending state AFTER acquiring the per-computer
	// lock so a concurrent PUT that settled before us is always observed fresh.
	voiceEnabled, hasVoice := readHardwareAccelVoiceUseGPU(c.Request.Context(), a, accountID, tenantID)
	pendingEnabled, hasPending, pendingGen, pendingSeq := a.hardwareAccelPendingSync.GetWithSeq(tenantID, computer.ComputerID)

	effectiveFallback := voiceEnabled
	if hasPending {
		effectiveFallback = pendingEnabled
	}
	view := defaultLocalHardwareAccelView(computer.ComputerID, online, effectiveFallback)
	daemonSynced := false
	voiceSynced := hasVoice
	syncState := httpapi.LocalHardwareAccelSyncPendingReconnect

	if online {
		if hasPending {
			// Automatically reconcile any pending offline preference once the
			// Local Computer reconnects. Use WithoutCancel + bounded timeout so
			// client cancellation (e.g. Web cancelQueries) never releases the
			// per-computer lock while an in-flight daemon set RPC is still running.
			if pendingSeq <= 0 {
				pendingSeq = a.hardwareAccelPendingSync.NextSeq(tenantID, computer.ComputerID)
			}
			reconcileCtx, reconcileCancel := context.WithTimeout(
				context.WithoutCancel(c.Request.Context()),
				hardwareAccelReconcileTimeout,
			)
			raw, err := a.dispatchLocalGatewayControl(reconcileCtx, computer, "hardware_accel_set", map[string]any{
				"enabled": pendingEnabled,
				"seq":     pendingSeq,
			})
			reconcileCancel()
			if err == nil {
				a.hardwareAccelPendingSync.ObserveSeq(tenantID, computer.ComputerID, parseHardwareAccelRawSeq(raw))
				a.hardwareAccelPendingSync.ClearIfGen(tenantID, computer.ComputerID, pendingGen)
				view = projectLocalHardwareAccelView(computer.ComputerID, true, raw, pendingEnabled)
				daemonSynced = true
				a.pushLocalSpeechHardwareAccelBestEffort(context.WithoutCancel(c.Request.Context()), tenantID, viewerID, computer.ComputerID, view.Enabled)
				if !hasVoice || voiceEnabled != view.Enabled {
					voiceSynced = false
					syncState = httpapi.LocalHardwareAccelSyncPartial
				} else {
					voiceSynced = true
					syncState = httpapi.LocalHardwareAccelSyncSynced
				}
			} else {
				// Still unable to reconcile with daemon; preserve pending state.
				daemonSynced = false
				voiceSynced = hasVoice
				syncState = httpapi.LocalHardwareAccelSyncPendingReconnect
			}
		} else if raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "hardware_accel_get", nil); err == nil {
			a.hardwareAccelPendingSync.ObserveSeq(tenantID, computer.ComputerID, parseHardwareAccelRawSeq(raw))
			view = projectLocalHardwareAccelView(computer.ComputerID, true, raw, effectiveFallback)
			daemonSynced = true
			if !hasVoice || voiceEnabled != view.Enabled {
				voiceSynced = false
				syncState = httpapi.LocalHardwareAccelSyncPartial
			} else {
				voiceSynced = true
				syncState = httpapi.LocalHardwareAccelSyncSynced
			}
		} else if !hasVoice {
			syncState = httpapi.LocalHardwareAccelSyncPartial
		}
	}
	view.DaemonSynced = &daemonSynced
	view.VoiceUseGpuSynced = &voiceSynced
	view.SyncState = &syncState

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) pushLocalSpeechHardwareAccelBestEffort(ctx context.Context, tenantID, viewerID, computerID string, enabled bool) {
	if !a.voiceLocalSpeech {
		return
	}
	speechGateway, hasGateway := a.localComputers.(roomagent.LocalSpeechManagement)
	if !hasGateway {
		return
	}
	pushCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, _ = speechGateway.ActOnLocalSpeech(pushCtx, roomagent.LocalSpeechActionCommand{
		TenantID:     tenantID,
		OwnerActorID: viewerID,
		ComputerID:   computerID,
		RequestID:    ids.New("local_speech_action"),
		ExpiresAt:    time.Now().UTC().Add(localSpeechActionLifetime),
		Action:       "configure",
		UseGPU:       &enabled,
	})
}

func (a *App) setLocalComputerHardwareAccel(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid hardware acceleration payload.") || req.Enabled == nil {
		if req.Enabled == nil && !c.IsAborted() && c.Writer.Status() < 400 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "enabled boolean is required")
		}
		return
	}
	enabled := *req.Enabled
	accountID := currentPrincipal(c).Session.AccountID

	release, lockErr := a.hardwareAccelPendingSync.Acquire(c.Request.Context(), tenantID, computer.ComputerID)
	if lockErr != nil {
		a.writeError(c, http.StatusServiceUnavailable, "REQUEST_CANCELLED", "Request cancelled while synchronizing hardware acceleration.")
		return
	}
	defer release()

	if online {
		writeSeq := a.hardwareAccelPendingSync.NextSeq(tenantID, computer.ComputerID)
		raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "hardware_accel_set", map[string]any{
			"enabled": enabled,
			"seq":     writeSeq,
		})
		if err != nil {
			var upErr *localGatewayUpstreamError
			if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
				// Older daemon without hardware_accel_set: only succeed if VoiceSettings persists.
				voiceSynced := syncHardwareAccelVoiceUseGPU(c.Request.Context(), a, accountID, tenantID, enabled)
				if !voiceSynced {
					a.writeError(c, http.StatusServiceUnavailable, "HARDWARE_ACCEL_SAVE_FAILED", "Could not persist hardware acceleration preference to the computer or voice settings.")
					return
				}
				a.hardwareAccelPendingSync.Set(tenantID, computer.ComputerID, enabled)
				daemonSynced := false
				syncState := httpapi.LocalHardwareAccelSyncPartial
				view := defaultLocalHardwareAccelView(computer.ComputerID, true, enabled)
				view.DaemonSynced = &daemonSynced
				view.VoiceUseGpuSynced = &voiceSynced
				view.SyncState = &syncState
				c.Header("Cache-Control", "no-store")
				c.JSON(http.StatusOK, view)
				return
			}
			// Daemon returned a real error: never mutate VoiceSettings out of sync.
			a.writeLocalGatewayError(c, err)
			return
		}

		observedSeq := parseHardwareAccelRawSeq(raw)
		a.hardwareAccelPendingSync.ObserveSeq(tenantID, computer.ComputerID, observedSeq)
		view := projectLocalHardwareAccelView(computer.ComputerID, true, raw, enabled)
		if observedSeq > writeSeq && view.Enabled != enabled {
			// TeamHub restarted with a seq behind the daemon's persisted seq:
			// catch up and re-apply the user's explicit PUT once so the newer
			// preference takes effect cleanly.
			retrySeq := a.hardwareAccelPendingSync.NextSeq(tenantID, computer.ComputerID)
			retryRaw, retryErr := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "hardware_accel_set", map[string]any{
				"enabled": enabled,
				"seq":     retrySeq,
			})
			if retryErr != nil {
				a.writeLocalGatewayError(c, retryErr)
				return
			}
			a.hardwareAccelPendingSync.ObserveSeq(tenantID, computer.ComputerID, parseHardwareAccelRawSeq(retryRaw))
			view = projectLocalHardwareAccelView(computer.ComputerID, true, retryRaw, enabled)
		}

		a.hardwareAccelPendingSync.Clear(tenantID, computer.ComputerID)
		effectiveEnabled := view.Enabled
		voiceSynced := syncHardwareAccelVoiceUseGPU(c.Request.Context(), a, accountID, tenantID, effectiveEnabled)
		a.pushLocalSpeechHardwareAccelBestEffort(c.Request.Context(), tenantID, viewerID, computer.ComputerID, effectiveEnabled)

		daemonSynced := true
		syncState := httpapi.LocalHardwareAccelSyncSynced
		if !voiceSynced {
			syncState = httpapi.LocalHardwareAccelSyncPartial
		}
		view.DaemonSynced = &daemonSynced
		view.VoiceUseGpuSynced = &voiceSynced
		view.SyncState = &syncState
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}

	// Computer is offline: only succeed when VoiceSettings persists (pending daemon reconnect).
	voiceSynced := syncHardwareAccelVoiceUseGPU(c.Request.Context(), a, accountID, tenantID, enabled)
	if !voiceSynced {
		a.writeError(c, http.StatusServiceUnavailable, "HARDWARE_ACCEL_SAVE_FAILED", "Computer is offline and voice settings could not be persisted.")
		return
	}
	a.hardwareAccelPendingSync.Set(tenantID, computer.ComputerID, enabled)
	daemonSynced := false
	syncState := httpapi.LocalHardwareAccelSyncPendingReconnect
	view := defaultLocalHardwareAccelView(computer.ComputerID, false, enabled)
	view.DaemonSynced = &daemonSynced
	view.VoiceUseGpuSynced = &voiceSynced
	view.SyncState = &syncState

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func defaultLocalHardwareAccelView(computerID string, online, enabled bool) httpapi.LocalHardwareAccelView {
	appliesTo := []string{"voice_asr", "voice_tts", "onnx_extensions"}
	return httpapi.LocalHardwareAccelView{
		ComputerId:         computerID,
		Online:             online,
		Enabled:            enabled,
		DetectedBackend:    httpapi.LocalHardwareAccelBackendCpu,
		EffectiveBackend:   httpapi.LocalHardwareAccelEffectiveCpu,
		AvailableProviders: []string{"cpu"},
		DeviceLabel:        "CPU",
		AppliesTo:          &appliesTo,
	}
}

func parseHardwareAccelDetectedBackend(raw string) httpapi.LocalHardwareAccelViewDetectedBackend {
	val := httpapi.LocalHardwareAccelViewDetectedBackend(strings.ToLower(strings.TrimSpace(raw)))
	if val.Valid() {
		return val
	}
	return httpapi.LocalHardwareAccelBackendCpu
}

func parseHardwareAccelEffectiveBackend(raw string, enabled bool, detected httpapi.LocalHardwareAccelViewDetectedBackend) httpapi.LocalHardwareAccelViewEffectiveBackend {
	val := httpapi.LocalHardwareAccelViewEffectiveBackend(strings.ToLower(strings.TrimSpace(raw)))
	if val.Valid() {
		return val
	}
	if !enabled {
		return httpapi.LocalHardwareAccelEffectiveCpu
	}
	fallback := httpapi.LocalHardwareAccelViewEffectiveBackend(detected)
	if fallback.Valid() {
		return fallback
	}
	return httpapi.LocalHardwareAccelEffectiveCpu
}

func projectLocalHardwareAccelView(
	computerID string,
	online bool,
	raw map[string]any,
	fallbackEnabled bool,
) httpapi.LocalHardwareAccelView {
	enabled := fallbackEnabled
	if v, ok := raw["enabled"].(bool); ok {
		enabled = v
	}
	detected := parseHardwareAccelDetectedBackend(localAiTrimmedString(raw, "detected_backend", 32))
	effective := parseHardwareAccelEffectiveBackend(localAiTrimmedString(raw, "effective_backend", 32), enabled, detected)
	providers := []string{"cpu"}
	if parsed := localAiOptStringSlice(raw, "available_providers", 8, 32); parsed != nil && len(*parsed) > 0 {
		providers = *parsed
	}
	label := localAiTrimmedString(raw, "device_label", 128)
	if label == "" {
		label = "CPU"
	}
	appliesTo := localAiOptStringSlice(raw, "applies_to", 8, 32)
	if appliesTo == nil {
		def := []string{"voice_asr", "voice_tts", "onnx_extensions"}
		appliesTo = &def
	}
	return httpapi.LocalHardwareAccelView{
		ComputerId:         computerID,
		Online:             online,
		Enabled:            enabled,
		DetectedBackend:    detected,
		EffectiveBackend:   effective,
		AvailableProviders: providers,
		DeviceLabel:        label,
		AppliesTo:          appliesTo,
		ExcludedEngines:    localAiOptStringSlice(raw, "excluded_engines", 8, 32),
		UpdatedAt:          localAiOptString(raw, "updated_at", 64),
	}
}

func validMultimodalActionRequest(targetType, targetID, action string) bool {
	switch targetType {
	case "engine":
		switch targetID {
		case "omlx", "mflux", "mlx-video", "onnx-runtime", "sherpa-onnx", "mlx-audio":
		default:
			return false
		}
		switch action {
		case "install", "uninstall", "cancel":
			return true
		case "start", "stop":
			return targetID == "omlx"
		default:
			return false
		}
	case "model":
		switch targetID {
		case "qwen3-embedding-0.6b", "qwen3-reranker-0.6b",
			"qwen3-embedding-0.6b-onnx", "qwen3-reranker-0.6b-onnx", "pp-ocrv6-medium",
			"flux2-klein-4b", "z-image-turbo", "wan2.1-t2v-1.3b",
			"lx-kokoro-v1.1-multi", "lx-funasr-nano-int8",
			"lx-qwen3-asr-1.7b-8bit", "lx-qwen3-tts-0.6b-customvoice":
		default:
			return false
		}
		switch action {
		case "download", "remove", "cancel":
			return true
		default:
			return false
		}
	default:
		return false
	}
}

func projectLocalMultimodalStatusView(
	computerID string,
	online bool,
	raw map[string]any,
) httpapi.LocalMultimodalStatusView {
	view := httpapi.LocalMultimodalStatusView{
		ComputerId: computerID,
		Online:     online,
		Available:  localAiBool(raw, "available"),
	}
	if !view.Available {
		return view
	}
	if v, ok := raw["management_available"].(bool); ok {
		view.ManagementAvailable = &v
	}
	if v, ok := raw["platform_supported"].(bool); ok {
		view.PlatformSupported = &v
	}

	img := &httpapi.LocalMultimodalImageStatus{
		Installed:   localAiBool(raw, "installed"),
		Running:     localAiBool(raw, "running"),
		Attached:    localAiBool(raw, "attached"),
		ActiveModel: localAiOptString(raw, "active_model", 128),
	}
	if ttl, ok := localAiOptNonNegInt(raw, "idle_ttl_seconds"); ok {
		img.IdleTtlSeconds = &ttl
	}
	if presets := localAiBoolMap(raw, "preset_availability"); len(presets) > 0 {
		img.PresetAvailability = &presets
	}
	view.Image = img

	if rawVideo, ok := raw["video"].(map[string]any); ok {
		view.Video = &httpapi.LocalMultimodalVideoStatus{
			Installed:   localAiBool(rawVideo, "installed"),
			Running:     localAiBool(rawVideo, "running"),
			Attached:    localAiBool(rawVideo, "attached"),
			ActiveModel: localAiOptString(rawVideo, "active_model", 128),
		}
	}

	if rawOcr, ok := raw["ocr"].(map[string]any); ok {
		view.Ocr = &httpapi.LocalMultimodalOcrStatus{
			Installed:      localAiBool(rawOcr, "installed"),
			EngineReady:    localAiBool(rawOcr, "engine_ready"),
			ModelInstalled: localAiBool(rawOcr, "model_installed"),
			Running:        localAiBool(rawOcr, "running"),
			ActiveProvider: localAiOptString(rawOcr, "active_provider", 64),
			Model:          localAiOptString(rawOcr, "model", 128),
		}
	}

	if rawArbiter, ok := raw["arbiter"].(map[string]any); ok {
		arb := &httpapi.LocalMultimodalArbiterStatus{
			SafeBudgetBytes:       localAiNonNegInt64(rawArbiter, "safe_budget_bytes"),
			HostTotalMemoryBytes:  localAiNonNegInt64(rawArbiter, "host_total_memory_bytes"),
			PinnedBytes:           localAiNonNegInt64(rawArbiter, "pinned_bytes"),
			LoadedLlmBytes:        localAiNonNegInt64(rawArbiter, "loaded_llm_bytes"),
			ActiveMultimodalBytes: localAiNonNegInt64(rawArbiter, "active_multimodal_bytes"),
			ActiveModality:        localAiOptString(rawArbiter, "active_modality", 32),
			OnnxActiveModels:      localAiOptStringSlice(rawArbiter, "onnx_active_models", 16, 128),
			AudioActiveModels:     localAiOptStringSlice(rawArbiter, "audio_active_models", 16, 128),
			YieldedToModality:     localAiOptString(rawArbiter, "yielded_to_modality", 64),
			YieldedModels:         localAiOptStringSlice(rawArbiter, "yielded_models", 64, 256),
			ActiveLeases:          localAiNonNegInt(rawArbiter, "active_leases"),
			ExclusiveActive:       localAiBool(rawArbiter, "exclusive_active"),
			QueuedWaiters:         localAiNonNegInt(rawArbiter, "queued_waiters"),
		}
		rawBasis, hasBasis := rawArbiter["pinned_resident_basis"]
		rawBytes, hasBytes := rawArbiter["pinned_resident_bytes"]
		unavailableBasis := httpapi.LocalMultimodalArbiterPinnedResidentBasisUnavailable
		basisInvalid := false
		if hasBasis {
			if s, ok := rawBasis.(string); ok {
				trimmed := strings.TrimSpace(s)
				basis := httpapi.LocalMultimodalArbiterStatusPinnedResidentBasis(trimmed)
				if trimmed != "" && basis.Valid() {
					arb.PinnedResidentBasis = &basis
				} else {
					basisInvalid = true
				}
			} else {
				basisInvalid = true
			}
		}
		bytesInvalid := false
		if hasBytes {
			if v, ok := localAiStrictNonNegInt64(rawBytes); ok {
				arb.PinnedResidentBytes = &v
			} else {
				bytesInvalid = true
			}
		}
		if basisInvalid || bytesInvalid {
			arb.PinnedResidentBasis = &unavailableBasis
			arb.PinnedResidentBytes = nil
		} else if arb.PinnedResidentBasis != nil && *arb.PinnedResidentBasis == unavailableBasis {
			arb.PinnedResidentBytes = nil
		}
		if models := localAiOptStringSlice(rawArbiter, "pinned_active_models", 16, 128); models != nil {
			arb.PinnedActiveModels = models
		}
		if _, exists := rawArbiter["onnx_resident_bytes"]; exists && rawArbiter["onnx_resident_bytes"] != nil {
			v := localAiNonNegInt64(rawArbiter, "onnx_resident_bytes")
			arb.OnnxResidentBytes = &v
		}
		if _, exists := rawArbiter["onnx_retrieval_resident_bytes"]; exists && rawArbiter["onnx_retrieval_resident_bytes"] != nil {
			v := localAiNonNegInt64(rawArbiter, "onnx_retrieval_resident_bytes")
			arb.OnnxRetrievalResidentBytes = &v
		}
		if _, exists := rawArbiter["audio_resident_bytes"]; exists && rawArbiter["audio_resident_bytes"] != nil {
			v := localAiNonNegInt64(rawArbiter, "audio_resident_bytes")
			arb.AudioResidentBytes = &v
		}
		if est, ok := rawArbiter["resident_memory_estimated"].(bool); ok {
			arb.ResidentMemoryEstimated = &est
		}
		view.Arbiter = arb
	}

	if engines := projectLocalMultimodalEngines(raw["managed_engines"]); len(engines) > 0 {
		view.Engines = &engines
	}
	if models := projectLocalMultimodalModels(raw["managed_models"]); len(models) > 0 {
		view.Models = &models
	}
	if customModels := projectLocalCustomModels(raw["custom_models"]); len(customModels) > 0 {
		view.CustomModels = &customModels
	}

	return view
}

func projectLocalMultimodalJob(raw any) *httpapi.LocalMultimodalJobStatus {
	m, ok := raw.(map[string]any)
	if !ok || m == nil {
		return nil
	}
	id := strings.TrimSpace(localAiTrimmedString(m, "id", 64))
	action := strings.TrimSpace(localAiTrimmedString(m, "action", 32))
	statusRaw := strings.TrimSpace(localAiTrimmedString(m, "status", 32))
	phase := strings.TrimSpace(localAiTrimmedString(m, "phase", 64))
	if id == "" || action == "" || phase == "" {
		return nil
	}
	var status httpapi.LocalMultimodalJobStatusStatus
	switch httpapi.LocalMultimodalJobStatusStatus(statusRaw) {
	case httpapi.LocalMultimodalJobStatusStatusRunning,
		httpapi.LocalMultimodalJobStatusStatusCompleted,
		httpapi.LocalMultimodalJobStatusStatusFailed:
		status = httpapi.LocalMultimodalJobStatusStatus(statusRaw)
	default:
		status = httpapi.LocalMultimodalJobStatusStatusRunning
	}
	job := &httpapi.LocalMultimodalJobStatus{
		Id:        id,
		Action:    action,
		Status:    status,
		Phase:     phase,
		Message:   localAiOptString(m, "message", 256),
		Source:    localAiOptString(m, "source", 64),
		StartedAt: localAiOptString(m, "started_at", 64),
	}
	if _, exists := m["done_bytes"]; exists && m["done_bytes"] != nil {
		v := localAiNonNegInt64(m, "done_bytes")
		job.DoneBytes = &v
	}
	if _, exists := m["total_bytes"]; exists && m["total_bytes"] != nil {
		v := localAiNonNegInt64(m, "total_bytes")
		job.TotalBytes = &v
	}
	if _, exists := m["bytes_per_second"]; exists && m["bytes_per_second"] != nil {
		v := localAiNonNegInt64(m, "bytes_per_second")
		job.BytesPerSecond = &v
	}
	return job
}

func projectLocalMultimodalError(raw any) *httpapi.LocalMultimodalError {
	m, ok := raw.(map[string]any)
	if !ok || m == nil {
		return nil
	}
	code := strings.TrimSpace(localAiTrimmedString(m, "code", 64))
	msg := strings.TrimSpace(localAiTrimmedString(m, "message", 512))
	if code == "" && msg == "" {
		return nil
	}
	if code == "" {
		code = "ACTION_FAILED"
	}
	return &httpapi.LocalMultimodalError{Code: code, Message: msg}
}

func projectLocalMultimodalEngines(raw any) []httpapi.LocalMultimodalEngineView {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil
	}
	out := make([]httpapi.LocalMultimodalEngineView, 0, min(len(items), 16))
	for _, entry := range items {
		if len(out) >= 16 {
			break
		}
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id := httpapi.LocalMultimodalEngineViewId(strings.TrimSpace(localAiTrimmedString(m, "id", 32)))
		switch id {
		case httpapi.LocalMultimodalEngineViewIdOmlx,
			httpapi.LocalMultimodalEngineViewIdMflux,
			httpapi.LocalMultimodalEngineViewIdMlxVideo,
			httpapi.LocalMultimodalEngineViewIdOnnxRuntime,
			httpapi.LocalMultimodalEngineViewIdSherpaOnnx,
			httpapi.LocalMultimodalEngineViewIdMlxAudio:
		default:
			continue
		}
		modality := httpapi.LocalMultimodalEngineViewModality(strings.TrimSpace(localAiTrimmedString(m, "modality", 32)))
		switch modality {
		case httpapi.LocalMultimodalEngineViewModalityRetrieval,
			httpapi.LocalMultimodalEngineViewModalityImage,
			httpapi.LocalMultimodalEngineViewModalityVideo,
			httpapi.LocalMultimodalEngineViewModalityOcr,
			httpapi.LocalMultimodalEngineViewModalityOnnx,
			httpapi.LocalMultimodalEngineViewModalityAudio:
		default:
			continue
		}
		state := httpapi.LocalMultimodalEngineViewState(strings.TrimSpace(localAiTrimmedString(m, "state", 32)))
		switch state {
		case httpapi.LocalMultimodalEngineViewStateAbsent,
			httpapi.LocalMultimodalEngineViewStateInstalling,
			httpapi.LocalMultimodalEngineViewStateInstalled,
			httpapi.LocalMultimodalEngineViewStateUninstalling,
			httpapi.LocalMultimodalEngineViewStateFailed:
		default:
			state = httpapi.LocalMultimodalEngineViewStateAbsent
		}
		origin := httpapi.LocalMultimodalEngineViewOrigin(strings.TrimSpace(localAiTrimmedString(m, "origin", 32)))
		switch origin {
		case httpapi.LocalMultimodalEngineViewOriginNone,
			httpapi.LocalMultimodalEngineViewOriginManaged,
			httpapi.LocalMultimodalEngineViewOriginExternal:
		default:
			origin = httpapi.LocalMultimodalEngineViewOriginNone
		}
		engineView := httpapi.LocalMultimodalEngineView{
			Id:                     id,
			Name:                   localAiTrimmedString(m, "name", 64),
			Modality:               modality,
			State:                  state,
			Origin:                 origin,
			Installed:              localAiBool(m, "installed"),
			Running:                localAiBool(m, "running"),
			CanInstall:             localAiBool(m, "can_install"),
			CanUninstall:           localAiBool(m, "can_uninstall"),
			SupportsServiceControl: localAiBool(m, "supports_service_control"),
			Version:                localAiOptString(m, "version", 64),
			InstallHint:            localAiOptString(m, "install_hint", 512),
			Description:            localAiOptString(m, "description", 512),
			UnsupportedReason:      localAiOptString(m, "unsupported_reason", 256),
			SupportedPlatforms:     localAiOptStringSlice(m, "supported_platforms", 16, 32),
			Job:                    projectLocalMultimodalJob(m["job"]),
			Error:                  projectLocalMultimodalError(m["error"]),
		}
		if v, ok := m["supported"].(bool); ok {
			engineView.Supported = &v
		}
		out = append(out, engineView)
	}
	return out
}

func projectLocalMultimodalModels(raw any) []httpapi.LocalMultimodalModelView {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil
	}
	out := make([]httpapi.LocalMultimodalModelView, 0, min(len(items), 32))
	for _, entry := range items {
		if len(out) >= 32 {
			break
		}
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id := strings.TrimSpace(localAiTrimmedString(m, "id", 64))
		if id == "" {
			continue
		}
		engine := httpapi.LocalMultimodalModelViewEngine(strings.TrimSpace(localAiTrimmedString(m, "engine", 32)))
		switch engine {
		case httpapi.LocalMultimodalModelViewEngineOmlx,
			httpapi.LocalMultimodalModelViewEngineMflux,
			httpapi.LocalMultimodalModelViewEngineMlxVideo,
			httpapi.LocalMultimodalModelViewEngineOnnxRuntime,
			httpapi.LocalMultimodalModelViewEngineSherpaOnnx,
			httpapi.LocalMultimodalModelViewEngineMlxAudio:
		default:
			continue
		}
		modality := httpapi.LocalMultimodalModelViewModality(strings.TrimSpace(localAiTrimmedString(m, "modality", 32)))
		switch modality {
		case httpapi.LocalMultimodalModelViewModalityRetrieval,
			httpapi.LocalMultimodalModelViewModalityImage,
			httpapi.LocalMultimodalModelViewModalityVideo,
			httpapi.LocalMultimodalModelViewModalityOcr,
			httpapi.LocalMultimodalModelViewModalityAudio:
		default:
			continue
		}
		state := httpapi.LocalMultimodalModelViewState(strings.TrimSpace(localAiTrimmedString(m, "state", 32)))
		switch state {
		case httpapi.LocalMultimodalModelViewStateAbsent,
			httpapi.LocalMultimodalModelViewStateDownloading,
			httpapi.LocalMultimodalModelViewStateInstalled,
			httpapi.LocalMultimodalModelViewStateRemoving,
			httpapi.LocalMultimodalModelViewStateFailed:
		default:
			state = httpapi.LocalMultimodalModelViewStateAbsent
		}
		origin := httpapi.LocalMultimodalModelViewOrigin(strings.TrimSpace(localAiTrimmedString(m, "origin", 32)))
		switch origin {
		case httpapi.LocalMultimodalModelViewOriginNone,
			httpapi.LocalMultimodalModelViewOriginManaged,
			httpapi.LocalMultimodalModelViewOriginExternal:
		default:
			origin = httpapi.LocalMultimodalModelViewOriginNone
		}
		modelView := httpapi.LocalMultimodalModelView{
			Id:                     id,
			Name:                   localAiTrimmedString(m, "name", 128),
			Engine:                 engine,
			Modality:               modality,
			Role:                   localAiTrimmedString(m, "role", 64),
			License:                localAiTrimmedString(m, "license", 64),
			Quantization:           localAiTrimmedString(m, "quantization", 64),
			RepoId:                 localAiTrimmedString(m, "repo_id", 256),
			UpstreamRepoId:         localAiOptString(m, "upstream_repo_id", 256),
			ArtifactRepoId:         localAiOptString(m, "artifact_repo_id", 256),
			UnsupportedReason:      localAiOptString(m, "unsupported_reason", 256),
			SupportedPlatforms:     localAiOptStringSlice(m, "supported_platforms", 16, 32),
			Description:            localAiOptString(m, "description", 512),
			EstimatedDiskBytes:     localAiNonNegInt64(m, "estimated_disk_bytes"),
			EstimatedPeakBytes:     localAiNonNegInt64(m, "estimated_peak_bytes"),
			DiskBytes:              localAiNonNegInt64(m, "disk_bytes"),
			State:                  state,
			Origin:                 origin,
			Installed:              localAiBool(m, "installed"),
			CanDownload:            localAiBool(m, "can_download"),
			CanRemove:              localAiBool(m, "can_remove"),
			Resident:               localAiBool(m, "resident"),
			SupportsEdit:           localAiBool(m, "supports_edit"),
			RequiresExclusiveLease: localAiBool(m, "requires_exclusive_lease"),
			Job:                    projectLocalMultimodalJob(m["job"]),
			Error:                  projectLocalMultimodalError(m["error"]),
		}
		if v, ok := m["supported"].(bool); ok {
			modelView.Supported = &v
		}
		if count, ok := localAiOptNonNegInt(m, "artifacts_count"); ok && count >= 1 {
			modelView.ArtifactsCount = &count
		}
		out = append(out, modelView)
	}
	return out
}

func localAiTrimmedString(m map[string]any, key string, maxLen int) string {
	s, _ := m[key].(string)
	s = strings.TrimSpace(s)
	if maxLen > 0 && len(s) > maxLen {
		return s[:maxLen]
	}
	return s
}

func localAiBool(m map[string]any, key string) bool {
	v, _ := m[key].(bool)
	return v
}

func localAiStrictNonNegInt64(raw any) (int64, bool) {
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > float64(math.MaxInt64) || math.Trunc(v) != v {
			return 0, false
		}
		return int64(v), true
	case int64:
		if v < 0 {
			return 0, false
		}
		return v, true
	case int:
		if v < 0 {
			return 0, false
		}
		return int64(v), true
	case uint64:
		if v > math.MaxInt64 {
			return 0, false
		}
		return int64(v), true
	case json.Number:
		if n, err := v.Int64(); err == nil {
			if n < 0 {
				return 0, false
			}
			return n, true
		}
		if f, err := v.Float64(); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0 && f <= float64(math.MaxInt64) && math.Trunc(f) == f {
			return int64(f), true
		}
		return 0, false
	default:
		return 0, false
	}
}

func localAiNonNegInt64(m map[string]any, key string) int64 {
	switch v := m[key].(type) {
	case float64:
		if v <= 0 {
			return 0
		}
		return int64(v)
	case int64:
		if v <= 0 {
			return 0
		}
		return v
	case int:
		if v <= 0 {
			return 0
		}
		return int64(v)
	case json.Number:
		if n, err := v.Int64(); err == nil && n > 0 {
			return n
		}
	}
	return 0
}

func localAiNonNegInt(m map[string]any, key string) int {
	return int(localAiNonNegInt64(m, key))
}

func localAiOptNonNegInt(m map[string]any, key string) (int, bool) {
	if _, exists := m[key]; !exists || m[key] == nil {
		return 0, false
	}
	return localAiNonNegInt(m, key), true
}

func localAiOptString(m map[string]any, key string, maxLen int) *string {
	s, ok := m[key].(string)
	if !ok {
		return nil
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	if maxLen > 0 && len(s) > maxLen {
		s = s[:maxLen]
	}
	return &s
}

func localAiOptStringSlice(m map[string]any, key string, maxItems, maxLen int) *[]string {
	raw, ok := m[key].([]any)
	if !ok || len(raw) == 0 {
		return nil
	}
	out := make([]string, 0, min(len(raw), maxItems))
	for _, entry := range raw {
		if len(out) >= maxItems {
			break
		}
		s, ok := entry.(string)
		if !ok {
			continue
		}
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if maxLen > 0 && len(s) > maxLen {
			s = s[:maxLen]
		}
		out = append(out, s)
	}
	if len(out) == 0 {
		return nil
	}
	return &out
}

func localAiBoolMap(m map[string]any, key string) map[string]bool {
	raw, ok := m[key].(map[string]any)
	if !ok || len(raw) == 0 {
		return nil
	}
	out := make(map[string]bool, len(raw))
	for k, v := range raw {
		trimmed := strings.TrimSpace(k)
		if trimmed == "" {
			continue
		}
		if b, ok := v.(bool); ok {
			out[trimmed] = b
		}
	}
	return out
}

func (a *App) getPrivacyRouterOverview(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computer.ComputerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}

	effectiveCfg, orgRegexRules, enterpriseMeta := a.mergeEnterprisePrivacyRouterConfig(c.Request.Context(), tenantID, cfg)
	overview := map[string]any{
		"computer_id":       computer.ComputerID,
		"policy":            effectiveCfg.Policy,
		"glossary":          effectiveCfg.Glossary,
		"session_audit":     defaultSessionAudit(),
		"pending_decisions": []any{},
		"recent_events":     []any{},
		"savings":           defaultSavingsSnapshot(cfg.ReferenceModelID),
		"pricing_models":    defaultPricingModels(),
	}
	attachEnterprisePrivacyOverviewMeta(overview, enterpriseMeta, orgRegexRules)

	if online {
		if airlock, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "airlock_status", nil); liveErr == nil {
			if audit, exists := airlock["session_audit"]; exists {
				overview["session_audit"] = audit
			}
			if pending, exists := airlock["pending_decisions"]; exists {
				overview["pending_decisions"] = pending
			}
			if recent, exists := airlock["recent_events"]; exists {
				overview["recent_events"] = recent
			}
			if clfStatus, exists := airlock["classifier_status"]; exists {
				overview["classifier_status"] = clfStatus
			}
			if syncErr := a.reconcileDaemonAirlockConfig(c.Request.Context(), computer, effectiveCfg, airlock); syncErr != nil {
				overview["daemon_sync_error"] = syncErr.Error()
				c.Header("X-Airlock-Daemon-Synced", "false")
			}
		}
	}

	if hostOwner, _ := a.isLocalAiLabHostOwner(c); hostOwner {
		queryPath := "/internal/v1/hybrid-router/overview?reference_model_id=" + url.QueryEscape(cfg.ReferenceModelID)
		if routerSnap, liveErr := a.fetchNodeServicesJSON(c.Request.Context(), http.MethodGet, queryPath, nil, localAiControlTimeout); liveErr == nil {
			if savings, exists := routerSnap["savings"]; exists {
				overview["savings"] = savings
			}
			if models, exists := routerSnap["pricing_models"]; exists {
				overview["pricing_models"] = models
			}
			if avail, exists := routerSnap["runtime_availability"]; exists {
				overview["runtime_availability"] = avail
			}
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, overview)
}

func (a *App) updatePrivacyRouterPolicy(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var patch struct {
		Mode                   *string  `json:"mode"`
		BlockCategories        []string `json:"block_categories"`
		MaxHighRiskBeforeBlock *int     `json:"max_high_risk_before_block"`
		LocalClassifierEnabled *bool    `json:"local_classifier_enabled"`
		ClassifierEngine       *string  `json:"classifier_engine"`
	}
	if !a.decodeLocalAiLabJSON(c, &patch, "invalid policy JSON payload") {
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computer.ComputerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	if patch.Mode != nil && strings.TrimSpace(*patch.Mode) != "" {
		cfg.Policy.Mode = strings.TrimSpace(*patch.Mode)
	}
	if patch.BlockCategories != nil {
		cfg.Policy.BlockCategories = patch.BlockCategories
	}
	if patch.MaxHighRiskBeforeBlock != nil && *patch.MaxHighRiskBeforeBlock >= 0 {
		cfg.Policy.MaxHighRiskBeforeBlock = *patch.MaxHighRiskBeforeBlock
	}
	if patch.ClassifierEngine != nil {
		trimmedEngine := strings.TrimSpace(*patch.ClassifierEngine)
		if trimmedEngine == "" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "classifier_engine must not be empty")
			return
		}
		cfg.Policy.ClassifierEngine = trimmedEngine
		cfg.Policy.LocalClassifierEnabled = trimmedEngine != "l1_only"
	} else if patch.LocalClassifierEnabled != nil {
		cfg.Policy.LocalClassifierEnabled = *patch.LocalClassifierEnabled
		if !*patch.LocalClassifierEnabled {
			cfg.Policy.ClassifierEngine = "l1_only"
		} else if cfg.Policy.ClassifierEngine == "" || cfg.Policy.ClassifierEngine == "l1_only" {
			cfg.Policy.ClassifierEngine = "hot_llm"
		}
	}
	if !a.enforceEnterprisePrivacyPolicyPatch(c, tenantID, cfg, patch.Mode, patch.BlockCategories) {
		return
	}
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		a.writeLocalAiLabSaveError(c, "save privacy router policy", err)
		return
	}
	if online {
		daemonPayload := a.buildDaemonPrivacyPolicyPayload(c.Request.Context(), tenantID, saved)
		if _, syncErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "update_policy", daemonPayload); syncErr != nil {
			if a.logger != nil {
				a.logger.Warn("local_ai_lab.daemon_sync_failed", "action", "update_policy", "computer_id", computer.ComputerID, "error", syncErr)
			}
			if !errors.Is(syncErr, errLocalAiNodeServicesNotConfigured) {
				a.writeError(c, http.StatusServiceUnavailable, "PRIVACY_DAEMON_SYNC_FAILED", "Privacy policy saved, but failed to sync to the online Local Computer daemon.")
				return
			}
			c.Header("X-Airlock-Daemon-Synced", "false")
		}
	}
	c.JSON(http.StatusOK, saved.Policy)
}

func (a *App) comparePrivacyRouterClassifiers(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req struct {
		Text string `json:"text"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "invalid privacy compare JSON payload") {
		return
	}
	if strings.TrimSpace(req.Text) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "text is required for privacy classifier comparison")
		return
	}
	if len(req.Text) > 16*1024 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "comparison text exceeds maximum size of 16 KiB")
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline; connect it to run live privacy classifier comparison.")
		return
	}
	result, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "privacy_compare", map[string]any{
		"text": req.Text,
	})
	if err != nil {
		a.writeError(c, http.StatusServiceUnavailable, "PRIVACY_COMPARE_UNAVAILABLE", "Unable to run live privacy classifier comparison on the Local Computer right now.")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) updatePrivacyRouterGlossary(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req struct {
		Entries []struct {
			Term          string `json:"term"`
			Category      string `json:"category"`
			CaseSensitive bool   `json:"case_sensitive,omitempty"`
			WholeWord     bool   `json:"whole_word,omitempty"`
			Placeholder   string `json:"placeholder,omitempty"`
		} `json:"entries"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "invalid glossary JSON payload") {
		return
	}
	if len(req.Entries) > localailab.MaxGlossaryEntries {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", fmt.Sprintf("glossary exceeds maximum of %d entries", localailab.MaxGlossaryEntries))
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computer.ComputerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	entries := make([]localailab.GlossaryEntry, 0, len(req.Entries))
	for _, item := range req.Entries {
		entries = append(entries, localailab.GlossaryEntry{
			Term:          item.Term,
			Category:      item.Category,
			CaseSensitive: item.CaseSensitive,
			WholeWord:     item.WholeWord,
		})
	}
	cfg.Glossary = entries
	if !a.enforceEnterprisePrivacyGlossaryUpdate(c, tenantID, cfg, entries) {
		return
	}
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		a.writeLocalAiLabSaveError(c, "save privacy router glossary", err)
		return
	}
	if online {
		effectiveSaved, _, _ := a.mergeEnterprisePrivacyRouterConfig(c.Request.Context(), tenantID, saved)
		if _, syncErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "update_glossary", map[string]any{
			"entries": effectiveSaved.Glossary,
		}); syncErr != nil {
			if a.logger != nil {
				a.logger.Warn("local_ai_lab.daemon_sync_failed", "action", "update_glossary", "computer_id", computer.ComputerID, "error", syncErr)
			}
			if !errors.Is(syncErr, errLocalAiNodeServicesNotConfigured) {
				a.writeError(c, http.StatusServiceUnavailable, "PRIVACY_DAEMON_SYNC_FAILED", "Privacy glossary saved, but failed to sync to the online Local Computer daemon.")
				return
			}
			c.Header("X-Airlock-Daemon-Synced", "false")
		}
	}
	c.JSON(http.StatusOK, saved.Glossary)
}

func (a *App) purgePrivacyRouterSessionVault(c *gin.Context) {
	tenantID, computerID, sessionID := c.Param("tenantId"), c.Param("computerId"), strings.TrimSpace(c.Param("sessionId"))
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !isSafeLocalAiPathSegment(sessionID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "sessionId is invalid")
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline; connect it to purge the Privacy Airlock session vault.")
		return
	}
	if _, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "purge_vault", map[string]any{
		"session_id": sessionID,
	}); err != nil {
		if a.logger != nil {
			a.logger.Warn("privacy_airlock.purge_vault_failed", "computer_id", computer.ComputerID, "error", err)
		}
		a.writeError(c, http.StatusServiceUnavailable, "PRIVACY_VAULT_PURGE_FAILED", "Unable to purge the Privacy Airlock session vault on the Local Computer right now.")
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) submitPrivacyRouterDecision(c *gin.Context) {
	tenantID, computerID, decisionID := c.Param("tenantId"), c.Param("computerId"), strings.TrimSpace(c.Param("decisionId"))
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !isSafeLocalAiPathSegment(decisionID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "decisionId is invalid")
		return
	}
	var req struct {
		Choice string `json:"choice"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "choice is required") {
		return
	}
	choice := strings.TrimSpace(req.Choice)
	if choice == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "choice is required")
		return
	}
	if !a.enforceEnterprisePrivacyDecision(c, tenantID, choice) {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline; connect it to submit a Privacy Airlock decision.")
		return
	}
	result, legacyNoContent, err := a.dispatchDaemonPrivacyDecisionSubmit(c.Request.Context(), computer, decisionID, choice)
	if err != nil {
		if a.logger != nil {
			a.logger.Warn("privacy_airlock.submit_decision_failed", "computer_id", computer.ComputerID, "error", err)
		}
		a.writeError(c, http.StatusServiceUnavailable, "PRIVACY_DECISION_SUBMIT_FAILED", "Unable to submit the Privacy Airlock decision on the Local Computer; it may have expired or been resolved.")
		return
	}
	c.Header("Cache-Control", "no-store")
	if legacyNoContent {
		c.JSON(http.StatusOK, legacyPrivacyDecisionReceipt(decisionID, choice))
		return
	}
	c.JSON(http.StatusOK, normalizePrivacyDecisionReceipt(decisionID, choice, result))
}

const (
	privacyAutoResumeReasonVerifiedOrigin          = "verified_origin"
	privacyAutoResumeReasonInFlightResumedDirectly = "in_flight_resumed_directly"
	privacyAutoResumeReasonMissingOriginContext    = "missing_origin_context"
	privacyAutoResumeReasonDeniedOrAborted         = "denied_or_aborted"
	privacyAutoResumeReasonLegacyNoReceipt         = "legacy_no_receipt"
	privacyAutoResumeReasonInvalidReceipt          = "invalid_receipt"
)

func isExactSafePrivacyReceiptToken(raw string, maxLen int) bool {
	if raw == "" || len(raw) > maxLen {
		return false
	}
	if strings.ContainsFunc(raw, unicode.IsSpace) || !isSafeLocalAiPathSegment(raw) {
		return false
	}
	return true
}

func safePrivacyReceiptDisplayToken(raw string, maxLen int) string {
	trimmed := strings.TrimSpace(raw)
	if !isExactSafePrivacyReceiptToken(trimmed, maxLen) {
		return ""
	}
	return trimmed
}

func hasExactPrivacyReceiptToken(m map[string]any, key, expected string, maxLen int) bool {
	if m == nil || !isExactSafePrivacyReceiptToken(expected, maxLen) {
		return false
	}
	raw, ok := m[key].(string)
	if !ok || !isExactSafePrivacyReceiptToken(raw, maxLen) {
		return false
	}
	return raw == expected
}

func safePrivacyReceiptIdentifier(m map[string]any, key string, maxLen int) string {
	if m == nil {
		return ""
	}
	raw, ok := m[key].(string)
	if !ok || !isExactSafePrivacyReceiptToken(raw, maxLen) {
		return ""
	}
	return raw
}

func parseOptionalPrivacyReceiptBool(m map[string]any, key string) (val bool, present bool, valid bool) {
	raw, exists := m[key]
	if !exists || raw == nil {
		return false, false, true
	}
	b, ok := raw.(bool)
	if !ok {
		return false, true, false
	}
	return b, true, true
}

func hasPrivacyReceiptRejectionFlag(m map[string]any) bool {
	if m == nil {
		return false
	}
	if okVal, hasOK := m["ok"].(bool); hasOK && !okVal {
		return true
	}
	if rejectedVal, hasRejected := m["rejected"].(bool); hasRejected && rejectedVal {
		return true
	}
	if errVal, hasErr := m["error"]; hasErr && errVal != nil {
		if s, ok := errVal.(string); !ok || strings.TrimSpace(s) != "" {
			return true
		}
	}
	return false
}

func sanitizePrivacyAutoResumeReason(raw string) string {
	switch strings.TrimSpace(raw) {
	case privacyAutoResumeReasonVerifiedOrigin,
		privacyAutoResumeReasonInFlightResumedDirectly,
		privacyAutoResumeReasonMissingOriginContext,
		privacyAutoResumeReasonDeniedOrAborted,
		privacyAutoResumeReasonLegacyNoReceipt,
		privacyAutoResumeReasonInvalidReceipt:
		return strings.TrimSpace(raw)
	default:
		return ""
	}
}

func legacyPrivacyDecisionReceipt(decisionID, choice string) map[string]any {
	return map[string]any{
		"decision_id":         safePrivacyReceiptDisplayToken(decisionID, 128),
		"choice":              safePrivacyReceiptDisplayToken(choice, 64),
		"resolved":            true,
		"in_flight":           false,
		"resumed_in_flight":   false,
		"origin_verified":     false,
		"auto_resume_allowed": false,
		"auto_resume_reason":  privacyAutoResumeReasonLegacyNoReceipt,
	}
}

func invalidPrivacyDecisionReceipt(decisionID, choice string) map[string]any {
	return map[string]any{
		"decision_id":         safePrivacyReceiptDisplayToken(decisionID, 128),
		"choice":              safePrivacyReceiptDisplayToken(choice, 64),
		"resolved":            false,
		"in_flight":           false,
		"resumed_in_flight":   false,
		"origin_verified":     false,
		"auto_resume_allowed": false,
		"auto_resume_reason":  privacyAutoResumeReasonInvalidReceipt,
	}
}

// normalizePrivacyDecisionReceipt projects the Daemon's submit_decision JSON
// result into a fail-closed structured receipt. Every JSON receipt must
// strictly echo the exact requested decision_id and choice with resolved=true;
// partial, malformed, mismatched, or unconfirmed receipts always fail closed
// with auto_resume_allowed=false and auto_resume_reason=invalid_receipt.
func normalizePrivacyDecisionReceipt(decisionID, choice string, result map[string]any) map[string]any {
	if result == nil ||
		!hasExactPrivacyReceiptToken(result, "decision_id", decisionID, 128) ||
		!hasExactPrivacyReceiptToken(result, "choice", choice, 64) {
		return invalidPrivacyDecisionReceipt(decisionID, choice)
	}
	resolved, hasResolved := result["resolved"].(bool)
	if !hasResolved || !resolved || hasPrivacyReceiptRejectionFlag(result) {
		return invalidPrivacyDecisionReceipt(decisionID, choice)
	}

	inFlightVal, hasInFlight, inFlightValid := parseOptionalPrivacyReceiptBool(result, "in_flight")
	resumedInFlightVal, hasResumedInFlight, resumedValid := parseOptionalPrivacyReceiptBool(result, "resumed_in_flight")
	if !inFlightValid || !resumedValid || (hasInFlight && hasResumedInFlight && inFlightVal != resumedInFlightVal) {
		return invalidPrivacyDecisionReceipt(decisionID, choice)
	}
	inFlight := inFlightVal || resumedInFlightVal

	originVerified, _, originVerifiedValid := parseOptionalPrivacyReceiptBool(result, "origin_verified")
	rawAllowed, hasExplicitReceipt, rawAllowedValid := parseOptionalPrivacyReceiptBool(result, "auto_resume_allowed")
	if !originVerifiedValid || !rawAllowedValid {
		return invalidPrivacyDecisionReceipt(decisionID, choice)
	}

	rawReason := ""
	hasRawReason := false
	if rawReasonAny, exists := result["auto_resume_reason"]; exists && rawReasonAny != nil {
		s, ok := rawReasonAny.(string)
		if !ok {
			return invalidPrivacyDecisionReceipt(decisionID, choice)
		}
		if strings.TrimSpace(s) != "" {
			hasRawReason = true
			rawReason = sanitizePrivacyAutoResumeReason(s)
		}
	}

	if rawReason == privacyAutoResumeReasonInvalidReceipt {
		return invalidPrivacyDecisionReceipt(decisionID, choice)
	}
	if choice == "pseudonymize_and_send" && rawReason == privacyAutoResumeReasonDeniedOrAborted {
		return invalidPrivacyDecisionReceipt(decisionID, choice)
	}
	if hasExplicitReceipt {
		if choice != "pseudonymize_and_send" && rawAllowed {
			return invalidPrivacyDecisionReceipt(decisionID, choice)
		}
		if rawAllowed && hasRawReason && rawReason != privacyAutoResumeReasonVerifiedOrigin {
			return invalidPrivacyDecisionReceipt(decisionID, choice)
		}
	}

	sessionID := safePrivacyReceiptIdentifier(result, "session_id", 256)
	roomID := safePrivacyReceiptIdentifier(result, "room_id", 128)
	runID := safePrivacyReceiptIdentifier(result, "run_id", 128)
	taskID := safePrivacyReceiptIdentifier(result, "task_id", 128)

	effectiveOriginVerified := originVerified && (roomID != "" || runID != "" || taskID != "")
	autoResumeAllowed := false
	var autoResumeReason string
	switch {
	case choice != "pseudonymize_and_send":
		autoResumeReason = privacyAutoResumeReasonDeniedOrAborted
	case inFlight:
		autoResumeReason = privacyAutoResumeReasonInFlightResumedDirectly
	case !hasExplicitReceipt:
		autoResumeReason = privacyAutoResumeReasonLegacyNoReceipt
	case rawAllowed && effectiveOriginVerified && roomID != "" && runID != "" && sessionID != "":
		autoResumeAllowed = true
		autoResumeReason = privacyAutoResumeReasonVerifiedOrigin
	default:
		if rawReason != "" && rawReason != privacyAutoResumeReasonVerifiedOrigin {
			autoResumeReason = rawReason
		} else {
			autoResumeReason = privacyAutoResumeReasonMissingOriginContext
		}
	}

	receipt := map[string]any{
		"decision_id":         decisionID,
		"choice":              choice,
		"resolved":            true,
		"in_flight":           inFlight,
		"resumed_in_flight":   inFlight,
		"origin_verified":     effectiveOriginVerified,
		"auto_resume_allowed": autoResumeAllowed,
		"auto_resume_reason":  autoResumeReason,
	}
	if sessionID != "" {
		receipt["session_id"] = sessionID
	}
	if effectiveOriginVerified {
		if roomID != "" {
			receipt["room_id"] = roomID
		}
		if runID != "" {
			receipt["run_id"] = runID
		}
		if taskID != "" {
			receipt["task_id"] = taskID
		}
	}
	return receipt
}

func (a *App) setSavingsReferenceModel(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, _, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !a.requireLocalAiLabHostOwner(c) {
		return
	}
	var req struct {
		ModelID string `json:"model_id"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "model_id is required") {
		return
	}
	if strings.TrimSpace(req.ModelID) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "model_id is required")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	live, liveErr := a.fetchNodeServicesJSON(
		c.Request.Context(),
		http.MethodPut,
		"/internal/v1/hybrid-router/savings/reference-model",
		map[string]any{"model_id": modelID},
		localAiControlTimeout,
	)
	if isNodeServicesBadRequest(liveErr) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Unsupported savings reference model_id")
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computer.ComputerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	cfg.ReferenceModelID = modelID
	if _, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg); err != nil {
		a.writeLocalAiLabSaveError(c, "save savings reference model", err)
		return
	}
	if liveErr == nil {
		c.JSON(http.StatusOK, live)
		return
	}
	c.JSON(http.StatusOK, defaultSavingsSnapshot(cfg.ReferenceModelID))
}

// Local Arena (#9) and Offline Voice Companion (#8) proxies.

func (a *App) proxyLocalArenaRoute(c *gin.Context) {
	if !a.requireLocalAiLabHostOwner(c) {
		return
	}
	a.proxyNodeServicesPath(c, "/v0/local-arena", "/internal/v1/local-arena", localAiProxyTimeout)
}

func (a *App) proxyLocalArenaStreamRoute(c *gin.Context) {
	if !a.requireLocalAiLabHostOwner(c) {
		return
	}
	a.proxyNodeServicesPath(c, "/v0/local-arena", "/internal/v1/local-arena", localAiStreamTimeout)
}

func (a *App) proxyVoiceCompanionRoute(c *gin.Context) {
	if !a.requireLocalAiLabHostOwner(c) {
		return
	}
	a.proxyNodeServicesPath(c, "/v1/voice-companion", "/v1/voice-companion", localAiProxyTimeout)
}

// registerLocalAiLabAuxiliaryRoutes mounts authenticated Local AI Lab routes
// proxied to Node Services / Voice Companion outside the generated OpenAPI
// public table.
func (a *App) registerLocalAiLabAuxiliaryRoutes(engine *gin.Engine) {
	engine.POST(
		"/v1/voice-companion/meeting-coach/reset",
		a.requireSession(),
		a.proxyVoiceCompanionRoute,
	)
}

func (a *App) proxyNodeServicesPath(c *gin.Context, publicPrefix, upstreamPrefix string, timeout time.Duration) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		a.writeError(c, http.StatusServiceUnavailable, "NODE_SERVICES_UNAVAILABLE", "Node Services local AI runtime is not configured")
		return
	}
	targetURL, err := buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix, c.Request)
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Local AI proxy path")
		return
	}

	var bodyReader io.Reader
	if c.Request.Body != nil && c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
		raw, err := io.ReadAll(io.LimitReader(c.Request.Body, localAiProxyMaxBodyBytes+1))
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "failed to read request body")
			return
		}
		if len(raw) > localAiProxyMaxBodyBytes {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body exceeds maximum allowed size")
			return
		}
		if len(raw) > 0 {
			bodyReader = bytes.NewReader(raw)
		}
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, c.Request.Method, targetURL, bodyReader)
	if err != nil {
		a.internalError(c, "build node-services proxy request", err)
		return
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if ct := c.GetHeader("Content-Type"); ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	if accept := c.GetHeader("Accept"); accept != "" {
		req.Header.Set("Accept", accept)
	}
	if rangeHeader := c.GetHeader("Range"); rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	if ifRange := c.GetHeader("If-Range"); ifRange != "" {
		req.Header.Set("If-Range", ifRange)
	}
	if reqID := c.GetString("request_id"); reqID != "" {
		req.Header.Set("X-Request-Id", reqID)
	}

	client := newLocalAiHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		a.logger.Warn("local_ai_lab.proxy_failed", "path", upstreamPrefix, "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "NODE_SERVICES_UNAVAILABLE", "Local AI service is unavailable")
		return
	}
	defer resp.Body.Close()

	if acceptRanges := resp.Header.Get("Accept-Ranges"); acceptRanges != "" {
		c.Header("Accept-Ranges", acceptRanges)
	}
	if contentRange := resp.Header.Get("Content-Range"); contentRange != "" {
		c.Header("Content-Range", contentRange)
	}
	if contentDisposition := resp.Header.Get("Content-Disposition"); contentDisposition != "" {
		c.Header("Content-Disposition", contentDisposition)
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")

	contentType := resp.Header.Get("Content-Type")
	lowerContentType := strings.ToLower(strings.TrimSpace(contentType))
	if strings.HasPrefix(lowerContentType, "text/event-stream") {
		c.Header("Content-Type", "text/event-stream; charset=utf-8")
		c.Header("Cache-Control", "no-store")
		c.Header("X-Accel-Buffering", "no")
		c.Status(resp.StatusCode)
		c.Writer.WriteHeaderNow()
		flusher, _ := c.Writer.(http.Flusher)
		if flusher != nil {
			flusher.Flush()
		}
		stopClose := context.AfterFunc(c.Request.Context(), func() {
			_ = resp.Body.Close()
		})
		defer stopClose()

		buf := make([]byte, 4096)
		for {
			if c.Request.Context().Err() != nil {
				return
			}
			n, readErr := resp.Body.Read(buf)
			if n > 0 {
				if _, writeErr := c.Writer.Write(buf[:n]); writeErr != nil {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
			if readErr != nil {
				return
			}
		}
	}
	if strings.HasPrefix(lowerContentType, "audio/") || strings.HasPrefix(lowerContentType, "application/octet-stream") {
		const maxProxyAudioBytes = 24 << 20 // 24 MiB hard cap on streamed audio responses.
		if resp.ContentLength > maxProxyAudioBytes {
			a.writeError(c, http.StatusBadGateway, "UPSTREAM_PAYLOAD_TOO_LARGE", "Local AI audio response exceeds maximum allowed size")
			return
		}
		contentLength := resp.ContentLength
		if contentLength < 0 {
			contentLength = -1
		}
		c.DataFromReader(resp.StatusCode, contentLength, contentType, io.LimitReader(resp.Body, maxProxyAudioBytes), nil)
		return
	}

	if resp.ContentLength > localAiProxyMaxBodyBytes {
		a.writeError(c, http.StatusBadGateway, "UPSTREAM_PAYLOAD_TOO_LARGE", "Local AI service response exceeds maximum allowed size")
		return
	}
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, localAiProxyMaxBodyBytes+1))
	if err != nil {
		a.writeError(c, http.StatusBadGateway, "UPSTREAM_READ_FAILED", "failed to read Local AI service response")
		return
	}
	if len(respBytes) > localAiProxyMaxBodyBytes {
		a.writeError(c, http.StatusBadGateway, "UPSTREAM_PAYLOAD_TOO_LARGE", "Local AI service response exceeds maximum allowed size")
		return
	}
	if contentType == "" {
		contentType = "application/json; charset=utf-8"
	}
	c.Data(resp.StatusCode, contentType, respBytes)
}

func newLocalAiHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errLocalAiRedirectsDisabled
		},
	}
}

func isSafeLocalAiPathSegment(segment string) bool {
	if segment == "" || segment == "." || segment == ".." || strings.Contains(segment, "..") {
		return false
	}
	for i := 0; i < len(segment); i++ {
		ch := segment[i]
		if ch < 0x20 || ch == 0x7f || ch == '?' || ch == '#' || ch == '\\' || ch == '/' {
			return false
		}
	}
	return true
}

func buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix string, req *http.Request) (string, error) {
	parsedBase, err := url.Parse(baseURL)
	if err != nil || parsedBase.Host == "" ||
		(parsedBase.Scheme != "http" && parsedBase.Scheme != "https") ||
		parsedBase.User != nil || parsedBase.RawQuery != "" || parsedBase.Fragment != "" {
		return "", errors.New("invalid node-services base URL")
	}
	if req == nil || req.URL == nil {
		return "", errors.New("missing request URL")
	}
	if rawURI := req.RequestURI; rawURI != "" {
		rawPathPart := rawURI
		if qIdx := strings.IndexByte(rawPathPart, '?'); qIdx >= 0 {
			rawPathPart = rawPathPart[:qIdx]
		}
		if forbiddenRawLocalAiPathEncodings.MatchString(rawPathPart) || strings.ContainsAny(rawPathPart, "\\#") {
			return "", errors.New("disallowed encoded character in request URI")
		}
	}
	if req.URL.RawPath != "" && forbiddenRawLocalAiPathEncodings.MatchString(req.URL.RawPath) {
		return "", errors.New("disallowed encoded character in raw path")
	}
	reqPath := req.URL.Path
	if reqPath != publicPrefix && !strings.HasPrefix(reqPath, publicPrefix+"/") {
		return "", errors.New("request path does not match proxy prefix")
	}
	suffix := strings.TrimPrefix(reqPath, publicPrefix)
	fullPath := upstreamPrefix + suffix
	if !strings.HasPrefix(fullPath, "/") || strings.Contains(fullPath, "//") {
		return "", errors.New("malformed upstream path")
	}
	rawSegments := strings.Split(strings.TrimPrefix(fullPath, "/"), "/")
	if len(rawSegments) == 0 {
		return "", errors.New("empty upstream path")
	}
	escapedSegments := make([]string, len(rawSegments))
	for i, seg := range rawSegments {
		if !isSafeLocalAiPathSegment(seg) {
			return "", errors.New("unsafe path segment")
		}
		escapedSegments[i] = url.PathEscape(seg)
	}
	rawQuery := req.URL.RawQuery
	for i := 0; i < len(rawQuery); i++ {
		ch := rawQuery[i]
		if ch < 0x20 || ch == 0x7f || ch == '#' {
			return "", errors.New("unsafe query string")
		}
	}
	target := &url.URL{
		Scheme:   parsedBase.Scheme,
		Host:     parsedBase.Host,
		Path:     "/" + strings.Join(rawSegments, "/"),
		RawPath:  "/" + strings.Join(escapedSegments, "/"),
		RawQuery: rawQuery,
	}
	if target.Scheme != parsedBase.Scheme || target.Host != parsedBase.Host {
		return "", errors.New("upstream URL host mismatch")
	}
	return target.String(), nil
}

func (a *App) authorizeOwnedLocalComputer(c *gin.Context, tenantID, computerID string) (agentruntimestate.LocalComputer, bool, bool) {
	computerID = strings.TrimSpace(computerID)
	if !isSafeLocalAiPathSegment(computerID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "computerId is required")
		return agentruntimestate.LocalComputer{}, false, false
	}
	p := currentPrincipal(c)
	ownerActorID, humanTenantID := p.Session.HumanActorID, p.Session.HumanTenantID
	if ownerActorID == "" || humanTenantID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return agentruntimestate.LocalComputer{}, false, false
	}
	expectedTenantID := tenantID
	if expectedTenantID == "" {
		expectedTenantID = humanTenantID
	} else if expectedTenantID != humanTenantID {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
		return agentruntimestate.LocalComputer{}, false, false
	}
	computer, err := lookupLocalAiComputer(c.Request.Context(), a, computerID)
	switch {
	case errors.Is(err, errLocalAiComputersUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTERS_UNAVAILABLE", "Local Computers are unavailable")
		return agentruntimestate.LocalComputer{}, false, false
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Status == "removed" || computer.Owner.TenantID != expectedTenantID):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, false, false
	case err != nil:
		a.internalError(c, "read local computer", err)
		return agentruntimestate.LocalComputer{}, false, false
	}
	if computer.Owner.OwnerActorID != ownerActorID {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Computer's owner can access this resource")
		return agentruntimestate.LocalComputer{}, false, false
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	return computer, online, true
}

func (a *App) isLocalAiLabHostOwner(c *gin.Context) (bool, error) {
	p := currentPrincipal(c)
	if p.Session.AccountID == "" || p.Session.HumanActorID == "" || p.Session.HumanTenantID == "" {
		return false, nil
	}
	ownerAccountID, err := lookupLocalAiHostOwnerAccount(c.Request.Context(), a)
	if err != nil {
		return false, err
	}
	if ownerAccountID == "" {
		return false, nil
	}
	return subtle.ConstantTimeCompare([]byte(p.Session.AccountID), []byte(ownerAccountID)) == 1, nil
}

func (a *App) requireLocalAiLabHostOwner(c *gin.Context) bool {
	p := currentPrincipal(c)
	if p.Session.AccountID == "" || p.Session.HumanActorID == "" || p.Session.HumanTenantID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return false
	}
	ok, err := a.isLocalAiLabHostOwner(c)
	switch {
	case errors.Is(err, errLocalAiHostOwnerUnavailable), errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the deployment host owner can access Local AI Lab controls")
		return false
	case err != nil:
		a.internalError(c, "resolve deployment host owner", err)
		return false
	case !ok:
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the deployment host owner can access Local AI Lab controls")
		return false
	default:
		return true
	}
}

func (a *App) reconcileDaemonAirlockConfig(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	cfg localailab.PrivacyRouterConfig,
	airlock map[string]any,
) error {
	return a.reconcileEnterpriseDaemonAirlockConfig(ctx, computer, cfg, airlock)
}

func privacyPoliciesDiffer(want, got localailab.PrivacyPolicyState) bool {
	if strings.TrimSpace(want.Mode) != strings.TrimSpace(got.Mode) ||
		want.MaxHighRiskBeforeBlock != got.MaxHighRiskBeforeBlock ||
		want.LocalClassifierEnabled != got.LocalClassifierEnabled ||
		localailab.NormalizeClassifierEngine(want.ClassifierEngine, want.LocalClassifierEnabled) !=
			localailab.NormalizeClassifierEngine(got.ClassifierEngine, got.LocalClassifierEnabled) {
		return true
	}
	if len(want.BlockCategories) != len(got.BlockCategories) {
		return true
	}
	for i := range want.BlockCategories {
		if !strings.EqualFold(strings.TrimSpace(want.BlockCategories[i]), strings.TrimSpace(got.BlockCategories[i])) {
			return true
		}
	}
	return false
}

func privacyGlossariesDiffer(want, got []localailab.GlossaryEntry) bool {
	if len(want) != len(got) {
		return true
	}
	for i := range want {
		if strings.TrimSpace(want[i].Term) != strings.TrimSpace(got[i].Term) ||
			!strings.EqualFold(strings.TrimSpace(want[i].Category), strings.TrimSpace(got[i].Category)) ||
			want[i].CaseSensitive != got[i].CaseSensitive ||
			want[i].WholeWord != got[i].WholeWord {
			return true
		}
	}
	return false
}

func (a *App) dispatchDaemonLocalAiControl(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	action string,
	payload map[string]any,
) (map[string]any, error) {
	path := fmt.Sprintf(
		"/v1/tenants/%s/owners/%s/local-computers/%s/local-ai-control",
		url.PathEscape(computer.Owner.TenantID),
		url.PathEscape(computer.Owner.OwnerActorID),
		url.PathEscape(computer.ComputerID),
	)
	body := map[string]any{"action": action}
	if payload != nil {
		body["payload"] = payload
	}
	timeout := localAiControlTimeout
	switch action {
	case "dsh_extensions_install", "dsh_extensions_uninstall":
		timeout = 160 * time.Second
	case "dsh_extensions_set_enabled", "dsh_extensions_probe":
		timeout = 45 * time.Second
	case "dsh_extensions_refresh_market":
		timeout = 30 * time.Second
	case "dsh_extensions_list":
		timeout = 20 * time.Second
	}
	resp, err := a.fetchNodeServicesJSON(ctx, http.MethodPost, path, body, timeout)
	if err != nil {
		return nil, err
	}
	if result, ok := resp["result"].(map[string]any); ok {
		return result, nil
	}
	return resp, nil
}

func (a *App) dispatchDaemonPrivacyDecisionSubmit(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	decisionID string,
	choice string,
) (map[string]any, bool, error) {
	path := fmt.Sprintf(
		"/v1/tenants/%s/owners/%s/local-computers/%s/local-ai-control",
		url.PathEscape(computer.Owner.TenantID),
		url.PathEscape(computer.Owner.OwnerActorID),
		url.PathEscape(computer.ComputerID),
	)
	body := map[string]any{
		"action": "submit_decision",
		"payload": map[string]any{
			"decision_id": decisionID,
			"choice":      choice,
		},
	}
	resp, statusCode, err := a.fetchNodeServicesJSONWithOptions(ctx, http.MethodPost, path, body, localAiControlTimeout, true)
	if err != nil {
		return nil, false, err
	}
	if statusCode == http.StatusNoContent {
		return nil, true, nil
	}
	if hasPrivacyReceiptRejectionFlag(resp) {
		return nil, false, nil
	}
	if rawResult, hasResult := resp["result"]; hasResult {
		if nested, ok := rawResult.(map[string]any); ok {
			return nested, false, nil
		}
		return nil, false, nil
	}
	return resp, false, nil
}

func (a *App) fetchNodeServicesJSON(
	ctx context.Context,
	method string,
	upstreamPath string,
	payload any,
	timeout time.Duration,
) (map[string]any, error) {
	decoded, _, err := a.fetchNodeServicesJSONWithOptions(ctx, method, upstreamPath, payload, timeout, false)
	return decoded, err
}

func (a *App) fetchNodeServicesJSONWithOptions(
	ctx context.Context,
	method string,
	upstreamPath string,
	payload any,
	timeout time.Duration,
	allowNoContent bool,
) (map[string]any, int, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return nil, 0, errLocalAiNodeServicesNotConfigured
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, 0, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, method, baseURL+upstreamPath, bodyReader)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := newLocalAiHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		statusErr := &nodeServicesStatusError{StatusCode: resp.StatusCode}
		var errBody struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Error   *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if rawErr, rErr := io.ReadAll(io.LimitReader(resp.Body, 16*1024)); rErr == nil && len(rawErr) > 0 {
			if json.Unmarshal(rawErr, &errBody) == nil {
				if errBody.Error != nil {
					statusErr.Code = strings.TrimSpace(errBody.Error.Code)
					statusErr.Message = strings.TrimSpace(errBody.Error.Message)
				} else {
					statusErr.Code = strings.TrimSpace(errBody.Code)
					statusErr.Message = strings.TrimSpace(errBody.Message)
				}
			}
		}
		return nil, resp.StatusCode, statusErr
	}
	if allowNoContent && resp.StatusCode == http.StatusNoContent {
		return nil, resp.StatusCode, nil
	}
	var decoded map[string]any
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&decoded); err != nil {
		return nil, resp.StatusCode, err
	}
	return decoded, resp.StatusCode, nil
}

type nodeServicesStatusError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *nodeServicesStatusError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("node services returned HTTP %d (%s): %s", e.StatusCode, e.Code, e.Message)
	}
	return fmt.Sprintf("node services returned HTTP %d", e.StatusCode)
}

func isNodeServicesBadRequest(err error) bool {
	var statusErr *nodeServicesStatusError
	return errors.As(err, &statusErr) && statusErr.StatusCode == http.StatusBadRequest
}

func gameModeStateForEnabled(enabled bool) string {
	if enabled {
		return "normal"
	}
	return "disabled"
}

func defaultSessionAudit() map[string]any {
	return map[string]any{
		"session_id":          "default",
		"total_requests":      0,
		"pseudonymized_count": 0,
		"blocked_count":       0,
		"allowed_count":       0,
		"total_masked":        0,
		"total_rehydrated":    0,
		"entity_counts":       map[string]int{},
		"last_activity":       time.Now().UTC().Format(time.RFC3339),
	}
}

func defaultSavingsSnapshot(referenceModelID string) map[string]any {
	now := time.Now().UTC()
	return map[string]any{
		"monthKey":                now.Format("2006-01"),
		"referenceModelId":        referenceModelID,
		"month_saved_usd":         0.0,
		"total_saved_tokens":      0,
		"local_offload_ratio_pct": 0.0,
		"month_cloud_spent_usd":   0.0,
		"total_local_calls":       0,
		"total_cloud_calls":       0,
		"total_escalated_calls":   0,
		"per_task":                []any{},
		"updated_at":              now.Format(time.RFC3339),
	}
}

func (a *App) getLocalComputerDshSettings(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, httpapi.LocalDshSettingsView{
			ComputerId: computer.ComputerID,
			Online:     false,
		})
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_settings_get", nil)
	if err != nil {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Failed to read DeepSeek Harness settings from this Computer")
		return
	}
	view, valid := projectLocalDshSettingsView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek Harness settings payload")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) setLocalComputerDshSettings(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	var req struct {
		AllowHostPlugins *bool `json:"allow_host_plugins"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid DeepSeek Harness settings payload.") || req.AllowHostPlugins == nil {
		if req.AllowHostPlugins == nil && !c.IsAborted() && c.Writer.Status() < 400 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "allow_host_plugins boolean is required")
		}
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "COMPUTER_OFFLINE", "Computer must be online to update DeepSeek Harness settings")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_settings_set", map[string]any{
		"allow_host_plugins": *req.AllowHostPlugins,
	})
	if err != nil {
		if isNodeServicesBadRequest(err) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid DeepSeek Harness settings update")
			return
		}
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Failed to save DeepSeek Harness settings on this Computer")
		return
	}
	view, valid := projectLocalDshSettingsView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek Harness settings payload")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func projectLocalDshSettingsView(computerID string, online bool, raw map[string]any) (httpapi.LocalDshSettingsView, bool) {
	view := httpapi.LocalDshSettingsView{
		ComputerId: computerID,
		Online:     online,
	}
	if raw == nil {
		return view, false
	}
	allow, ok := raw["allow_host_plugins"].(bool)
	if !ok {
		return view, false
	}
	view.AllowHostPlugins = &allow
	if updatedRaw, ok := raw["updated_at"].(string); ok {
		if parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(updatedRaw)); err == nil {
			ts := parsed.UTC()
			view.UpdatedAt = &ts
		}
	}
	return view, true
}

func defaultPricingModels() []map[string]any {
	return []map[string]any{
		{"modelId": "claude-sonnet-4-5", "displayName": "Claude Sonnet 4.5", "inputUsdPerMillion": 3.0, "outputUsdPerMillion": 15.0},
		{"modelId": "claude-opus-4-1", "displayName": "Claude Opus 4.1", "inputUsdPerMillion": 15.0, "outputUsdPerMillion": 75.0},
		{"modelId": "gpt-5", "displayName": "GPT-5", "inputUsdPerMillion": 2.5, "outputUsdPerMillion": 10.0},
		{"modelId": "gpt-4.1-mini", "displayName": "GPT-4.1 Mini", "inputUsdPerMillion": 0.4, "outputUsdPerMillion": 1.6},
	}
}
