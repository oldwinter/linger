package daemon

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// serviceFeatureLocalGatewayV1 is the Runner Gateway welcome capability flag
// advertising support for local_gateway_* actions over local_ai_control.
const serviceFeatureLocalGatewayV1 = "local_gateway_v1"

const defaultExternalGatewayControlTimeout = 5 * time.Second

// ExternalGatewayActionError carries a structured machine-readable error code
// from local_gateway_* control actions without exposing raw secrets or paths.
type ExternalGatewayActionError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *ExternalGatewayActionError) Error() string { return e.Message }

// ExternalGatewayServiceOptions configures ExternalGatewayService.
type ExternalGatewayServiceOptions struct {
	StateDir          string
	HostHome          string
	Env               map[string]string
	Airlock           localmodels.AirlockProvider
	Prober            *localmodels.ExternalGatewayProber
	StopResidents     func() (int, error)
	OnStateChanged    func(ctx context.Context)
	Logger            *slog.Logger
	RequireLiveOnTake *bool
}

// ExternalGatewayService owns the Local Computer's orthogonal Magpie external
// gateway overlay, strict loopback prober, and Airlock Plan B multi-protocol
// loopback proxy. It never writes to ~/.config/magpie/settings.json, never
// mutates model-source.json or byok.json, and never unloads hot local oMLX models.
type ExternalGatewayService struct {
	stateDir          string
	hostHome          string
	env               map[string]string
	airlock           localmodels.AirlockProvider
	prober            *localmodels.ExternalGatewayProber
	stopResidents     func() (int, error)
	onStateChanged    func(ctx context.Context)
	logger            *slog.Logger
	requireLiveOnTake bool

	stateMu      sync.Mutex
	mu           sync.Mutex
	proxy        *localmodels.ExternalGatewayProxy
	portProber   *localmodels.ExternalGatewayProber
	portProberAt int
	closed       bool
}

// NewExternalGatewayService creates a daemon-scoped external gateway coordinator.
func NewExternalGatewayService(opts ExternalGatewayServiceOptions) *ExternalGatewayService {
	hostHome := strings.TrimSpace(opts.HostHome)
	if hostHome == "" {
		if h, err := os.UserHomeDir(); err == nil {
			hostHome = h
		}
	}
	envCopy := make(map[string]string, len(opts.Env))
	for k, v := range opts.Env {
		envCopy[k] = v
	}
	if _, ok := envCopy["XDG_CONFIG_HOME"]; !ok {
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			envCopy["XDG_CONFIG_HOME"] = xdg
		}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	prober := opts.Prober
	if prober == nil {
		prober = localmodels.NewExternalGatewayProber(localmodels.ExternalGatewayProberOptions{
			HostHome: hostHome,
			Env:      envCopy,
			Logger:   logger,
		})
	}
	stopResidents := opts.StopResidents
	if stopResidents == nil {
		stopResidents = native.StopAllParkedResidents
	}
	requireLive := true
	if opts.RequireLiveOnTake != nil {
		requireLive = *opts.RequireLiveOnTake
	}
	return &ExternalGatewayService{
		stateDir:          strings.TrimSpace(opts.StateDir),
		hostHome:          hostHome,
		env:               envCopy,
		airlock:           opts.Airlock,
		prober:            prober,
		stopResidents:     stopResidents,
		onStateChanged:    opts.OnStateChanged,
		logger:            logger,
		requireLiveOnTake: requireLive,
	}
}

// Close shuts down the active multi-protocol loopback proxy (revoking all
// per-Operation capability leases and purging their Vault sessions).
func (s *ExternalGatewayService) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.closed = true
	proxy := s.proxy
	s.proxy = nil
	s.portProber = nil
	s.portProberAt = 0
	s.mu.Unlock()
	proxy.Close()
}

func (s *ExternalGatewayService) newPortProber(port int) *localmodels.ExternalGatewayProber {
	return localmodels.NewExternalGatewayProber(localmodels.ExternalGatewayProberOptions{
		HostHome:     s.hostHome,
		Env:          s.env,
		PortOverride: port,
		Logger:       s.logger,
	})
}

func (s *ExternalGatewayService) cachedProberForPort(port int) *localmodels.ExternalGatewayProber {
	if !localmodels.ValidExternalGatewayPort(port) {
		return s.prober
	}
	if s.prober != nil && s.prober.PortOverride() == port {
		return s.prober
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.portProber != nil && s.portProberAt == port {
		return s.portProber
	}
	prober := s.newPortProber(port)
	s.portProber = prober
	s.portProberAt = port
	return prober
}

func (s *ExternalGatewayService) setCachedPortProberLocked(port int, prober *localmodels.ExternalGatewayProber) {
	if prober == nil || !localmodels.ValidExternalGatewayPort(port) {
		s.portProber = nil
		s.portProberAt = 0
		return
	}
	if s.prober != nil && s.prober.PortOverride() == port {
		s.portProber = nil
		s.portProberAt = 0
		return
	}
	s.portProber = prober
	s.portProberAt = port
}

func (s *ExternalGatewayService) proberForState(state *localmodels.ExternalGatewayState) *localmodels.ExternalGatewayProber {
	if state != nil && state.Enabled && localmodels.ValidExternalGatewayPort(state.Port) {
		return s.cachedProberForPort(state.Port)
	}
	return s.prober
}

func (s *ExternalGatewayService) airlockActive() bool {
	return s != nil && s.airlock != nil && s.airlock.AirlockActive()
}

func (s *ExternalGatewayService) ensureProxyLocked(port int) (*localmodels.ExternalGatewayProxy, error) {
	if s.closed {
		return nil, localmodels.ErrExternalGatewayProxyClosed
	}
	if !localmodels.ValidExternalGatewayPort(port) {
		port = localmodels.ExternalGatewayDefaultPort
	}
	if s.proxy != nil {
		if err := s.proxy.SetUpstreamPort(port); err != nil {
			return nil, err
		}
		return s.proxy, nil
	}
	proxy, err := localmodels.StartExternalGatewayProxy(localmodels.ExternalGatewayProxyOptions{
		UpstreamPort: port,
		Airlock:      s.airlock,
	})
	if err != nil {
		return nil, err
	}
	s.proxy = proxy
	return proxy, nil
}

// StatusPayload builds the response payload for local_gateway_status.
func (s *ExternalGatewayService) StatusPayload(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.stateDir == "" {
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_UNAVAILABLE",
			Message: "Local gateway state directory is not configured on this Computer.",
		}
	}
	var req struct {
		Force bool `json:"force"`
	}
	if len(rawPayload) > 0 {
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &ExternalGatewayActionError{
				Code:    "EXTGW_INVALID_REQUEST",
				Message: "Invalid local_gateway_status payload.",
			}
		}
	}
	state, stateErr := localmodels.ReadExternalGatewayState(s.stateDir)
	if stateErr != nil {
		s.logger.Warn("external_gateway.state_read_failed", "error", redact.Text(stateErr.Error()))
		state = nil
	}
	activeProber := s.proberForState(state)

	probeCtx, cancel := context.WithTimeout(ctx, defaultExternalGatewayControlTimeout)
	defer cancel()

	var probe localmodels.ExternalGatewayProbeResult
	if req.Force {
		probe = activeProber.ForceProbe(probeCtx)
	} else {
		probe = activeProber.Probe(probeCtx)
	}

	modelCount := 0
	if probe.Ready {
		if models, err := activeProber.ListModels(probeCtx); err == nil {
			modelCount = len(models)
		}
	}

	return s.buildStatusMap(probe, state, modelCount), nil
}

func (s *ExternalGatewayService) buildStatusMap(
	probe localmodels.ExternalGatewayProbeResult,
	state *localmodels.ExternalGatewayState,
	modelCount int,
) map[string]any {
	airlockOn := s.airlockActive()
	enabled := state != nil && state.Enabled
	takenOver := []string{}
	fallbackPolicy := localmodels.ExternalGatewayFallbackFailFast
	configuredPort := probe.Port
	var updatedAt string
	if state != nil {
		if len(state.TakenOverRuntimes) > 0 {
			takenOver = slices.Clone(state.TakenOverRuntimes)
		}
		if state.FallbackPolicy != "" {
			fallbackPolicy = state.FallbackPolicy
		}
		if localmodels.ValidExternalGatewayPort(state.Port) && enabled {
			configuredPort = state.Port
		}
		updatedAt = state.UpdatedAt
	}
	s.mu.Lock()
	proxyRunning := s.proxy != nil
	activeLeases := s.proxy.ActiveLeaseCount()
	s.mu.Unlock()

	probeMap := map[string]any{
		"ready":       probe.Ready,
		"code":        string(probe.Code),
		"port":        probe.Port,
		"port_source": probe.PortSource,
		"cached":      probe.Cached,
		"attempt":     probe.Attempt,
		"duration_ms": probe.DurationMS,
		"timeout_ms":  probe.TimeoutMS,
		"observed_at": probe.ObservedAt.UTC().Format(time.RFC3339Nano),
	}
	if probe.Version != "" {
		probeMap["version"] = probe.Version
	}
	if probe.Message != "" {
		probeMap["message"] = probe.Message
	}
	if !probe.NextRetryAt.IsZero() {
		probeMap["next_retry_at"] = probe.NextRetryAt.UTC().Format(time.RFC3339Nano)
	}

	out := map[string]any{
		"provider":            localmodels.ExternalGatewayProviderMagpie,
		"enabled":             enabled,
		"port":                configuredPort,
		"port_source":         probe.PortSource,
		"taken_over_runtimes": takenOver,
		"fallback_policy":     fallbackPolicy,
		"airlock_active":      airlockOn,
		"proxy_running":       proxyRunning,
		"active_leases":       activeLeases,
		"model_count":         modelCount,
		"probe":               probeMap,
		"capabilities":        localmodels.ExternalGatewayRuntimeCapabilities(state, airlockOn),
		"install":             localmodels.DefaultMagpieInstallSpec(),
	}
	if updatedAt != "" {
		out["updated_at"] = updatedAt
	}
	if state != nil && state.PreTakeover != nil {
		out["has_pre_takeover_snapshot"] = true
	} else {
		out["has_pre_takeover_snapshot"] = false
	}
	return out
}

// ModelsPayload builds the response payload for local_gateway_models (strictly
// chat-only catalog without ?kind=all, capped at 1000 models).
func (s *ExternalGatewayService) ModelsPayload(ctx context.Context) (map[string]any, error) {
	if s == nil || s.stateDir == "" {
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_UNAVAILABLE",
			Message: "Local gateway state directory is not configured on this Computer.",
		}
	}
	state, stateErr := localmodels.ReadExternalGatewayState(s.stateDir)
	if stateErr != nil {
		s.logger.Warn("external_gateway.state_read_failed", "error", redact.Text(stateErr.Error()))
		state = nil
	}
	activeProber := s.proberForState(state)

	probeCtx, cancel := context.WithTimeout(ctx, defaultExternalGatewayControlTimeout)
	defer cancel()

	probe := activeProber.Probe(probeCtx)
	if !probe.Ready {
		return nil, &ExternalGatewayActionError{
			Code:      localmodels.ExternalGatewayErrUpstreamUnavailable,
			Message:   cmp.Or(probe.Message, "Magpie local gateway is not running on loopback."),
			Retryable: true,
		}
	}
	models, err := activeProber.ListModels(probeCtx)
	if err != nil {
		return nil, &ExternalGatewayActionError{
			Code:      localmodels.ExternalGatewayErrUpstreamUnavailable,
			Message:   "Could not fetch chat models from local Magpie gateway.",
			Retryable: true,
		}
	}
	if models == nil {
		models = []localmodels.ExternalGatewayModel{}
	}
	return map[string]any{
		"provider":    localmodels.ExternalGatewayProviderMagpie,
		"port":        probe.Port,
		"port_source": probe.PortSource,
		"version":     probe.Version,
		"models":      models,
		"total":       len(models),
	}, nil
}

type localGatewayTakeoverRequest struct {
	Runtimes       []string `json:"runtimes"`
	Port           int      `json:"port,omitempty"`
	FallbackPolicy string   `json:"fallback_policy,omitempty"`
	DefaultModelID string   `json:"default_model_id,omitempty"`
	SetPiDefault   bool     `json:"set_pi_default,omitempty"`
}

// TakeoverPayload enables or updates the orthogonal Magpie gateway overlay for
// eligible Tier 1 runtimes, starts the Airlock-aware multi-protocol loopback
// proxy, syncs extgw-magpie into managed pi-home when Pi is selected, and
// immediately recycles all parked resident CLI processes. Never runs brew install.
func (s *ExternalGatewayService) TakeoverPayload(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.stateDir == "" {
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_UNAVAILABLE",
			Message: "Local gateway state directory is not configured on this Computer.",
		}
	}
	var req localGatewayTakeoverRequest
	if len(rawPayload) > 0 {
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &ExternalGatewayActionError{
				Code:    "EXTGW_INVALID_REQUEST",
				Message: "Invalid local_gateway_takeover payload.",
			}
		}
	}
	if req.Port != 0 && !localmodels.ValidExternalGatewayPort(req.Port) {
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_INVALID_PORT",
			Message: "Port must be an integer between 1 and 65535.",
		}
	}
	if !localmodels.ValidExternalGatewayFallbackPolicy(req.FallbackPolicy) {
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_INVALID_REQUEST",
			Message: localmodels.ErrExternalGatewayInvalidFallback.Error(),
		}
	}
	airlockOn := s.airlockActive()

	// Default to all currently eligible Tier 1 runtimes when caller omits runtimes.
	requestedRuntimes := req.Runtimes
	if len(requestedRuntimes) == 0 {
		for _, cap := range localmodels.ExternalGatewayRuntimeCapabilities(nil, airlockOn) {
			if cap.TakeoverEligible {
				requestedRuntimes = append(requestedRuntimes, cap.Runtime)
			}
		}
	}
	for _, rawRT := range requestedRuntimes {
		rt := strings.ToLower(strings.TrimSpace(rawRT))
		if rt == "gemini" {
			code := localmodels.ExternalGatewayErrUnsupportedProtocol
			msg := "Gemini CLI is kept direct until the local gateway proxy supports Gemini wire protocol inspection."
			if airlockOn {
				code = localmodels.ExternalGatewayErrAirlockUnsupportedProtocol
				msg = "Privacy Airlock does not yet support the Gemini wire protocol; Gemini CLI takeover is blocked fail-closed."
			}
			return nil, &ExternalGatewayActionError{Code: code, Message: msg}
		}
		if rt == "hermes" {
			return nil, &ExternalGatewayActionError{
				Code:    "EXTGW_HERMES_IGNORE_USER_CONFIG",
				Message: "Hermes ACP under --ignore-user-config skips isolated config.yaml and requires per-home bootstrap; kept direct.",
			}
		}
		if localmodels.ExternalGatewayTierForRuntime(rt) != localmodels.ExternalGatewayTier1 {
			return nil, &ExternalGatewayActionError{
				Code:    "EXTGW_INVALID_RUNTIME",
				Message: fmt.Sprintf("Runtime %q is direct-only or unsupported for local gateway takeover.", rt),
			}
		}
	}

	existingState, existingErr := localmodels.ReadExternalGatewayState(s.stateDir)
	if existingErr != nil {
		s.logger.Warn("external_gateway.state_read_failed", "phase", "takeover", "error", redact.Text(existingErr.Error()))
		existingState = nil
	}

	probeCtx, cancel := context.WithTimeout(ctx, defaultExternalGatewayControlTimeout)
	defer cancel()

	activeProber := s.prober
	if req.Port != 0 {
		if s.prober != nil && s.prober.PortOverride() == req.Port {
			activeProber = s.prober
		} else if existingState != nil && existingState.Enabled && existingState.Port == req.Port {
			activeProber = s.cachedProberForPort(req.Port)
		} else {
			activeProber = s.newPortProber(req.Port)
		}
	} else if existingState != nil && existingState.Enabled && localmodels.ValidExternalGatewayPort(existingState.Port) {
		activeProber = s.cachedProberForPort(existingState.Port)
	}
	probe := activeProber.ForceProbe(probeCtx)
	if s.requireLiveOnTake && !probe.Ready {
		return nil, &ExternalGatewayActionError{
			Code:      localmodels.ExternalGatewayErrUpstreamUnavailable,
			Message:   cmp.Or(probe.Message, "Magpie must be running on loopback before takeover."),
			Retryable: true,
		}
	}
	port := probe.Port
	if req.Port != 0 {
		port = req.Port
	}
	if !localmodels.ValidExternalGatewayPort(port) {
		port = localmodels.ExternalGatewayDefaultPort
	}

	var models []localmodels.ExternalGatewayModel
	if probe.Ready {
		if listed, listErr := activeProber.ListModels(probeCtx); listErr == nil {
			models = listed
		}
	}

	// Persist validated state before touching the live loopback proxy so invalid
	// takeover requests can never leak a new listener or mutate an active port.
	s.stateMu.Lock()
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		s.stateMu.Unlock()
		return nil, &ExternalGatewayActionError{
			Code:      "EXTGW_PROXY_FAILED",
			Message:   "Could not start the local multi-protocol gateway proxy.",
			Retryable: true,
		}
	}
	prevState, prevReadErr := localmodels.ReadExternalGatewayState(s.stateDir)
	state, err := localmodels.TakeoverExternalGateway(s.stateDir, port, requestedRuntimes, req.FallbackPolicy)
	if err != nil {
		s.stateMu.Unlock()
		var msErr *localmodels.ModelSourceError
		if errors.As(err, &msErr) {
			return nil, &ExternalGatewayActionError{Code: msErr.Code, Message: msErr.Message, Retryable: msErr.Retryable}
		}
		return nil, &ExternalGatewayActionError{Code: "EXTGW_INVALID_REQUEST", Message: err.Error()}
	}

	s.mu.Lock()
	proxy, proxyErr := s.ensureProxyLocked(port)
	if proxyErr == nil {
		if activeProber.PortOverride() == port {
			s.setCachedPortProberLocked(port, activeProber)
		} else {
			s.setCachedPortProberLocked(port, s.newPortProber(port))
		}
	}
	s.mu.Unlock()
	if proxyErr != nil {
		if prevReadErr == nil {
			if prevState != nil {
				if rbErr := localmodels.WriteExternalGatewayState(s.stateDir, *prevState); rbErr != nil {
					s.logger.Warn("external_gateway.state_rollback_failed", "error", redact.Text(rbErr.Error()))
				}
			} else if rbErr := os.Remove(localmodels.ExternalGatewayStatePath(s.stateDir)); rbErr != nil && !errors.Is(rbErr, os.ErrNotExist) {
				s.logger.Warn("external_gateway.state_rollback_failed", "error", redact.Text(rbErr.Error()))
			}
		}
		s.stateMu.Unlock()
		return nil, &ExternalGatewayActionError{
			Code:      "EXTGW_PROXY_FAILED",
			Message:   "Could not start the local multi-protocol gateway proxy.",
			Retryable: true,
		}
	}

	piSyncedCount := 0
	if slices.Contains(state.TakenOverRuntimes, "pi") {
		// Use the proxy's secret-free base address in shared pi-home/models.json
		// so Magpie's real port is never persisted into shared runtime configs.
		// Each live Pi Operation receives an isolated overlay with /p/<opToken>/v1.
		proxyPlaceholderURL := proxy.GatewayURL() + "/v1"
		_, written, syncErr := localmodels.SyncExternalGatewayPiProfile(
			s.stateDir,
			s.hostHome,
			models,
			proxyPlaceholderURL,
			localmodels.ExternalGatewayProxyPlaceholderAPIKey,
			req.SetPiDefault,
			strings.TrimSpace(req.DefaultModelID),
		)
		if syncErr != nil {
			s.logger.Warn("external_gateway.pi_sync_failed", "error", redact.Text(syncErr.Error()))
		} else {
			piSyncedCount = written
		}
	} else if removeErr := localmodels.RemoveExternalGatewayPiProvider(s.stateDir, state.PreTakeover); removeErr != nil {
		s.logger.Warn("external_gateway.pi_cleanup_failed", "error", redact.Text(removeErr.Error()))
	}
	s.stateMu.Unlock()

	recycled, stopErr := s.stopResidents()
	if stopErr != nil {
		s.logger.Warn("external_gateway.resident_recycle_failed", "phase", "takeover", "error", redact.Text(stopErr.Error()))
	}
	if s.onStateChanged != nil {
		s.onStateChanged(probeCtx)
	}
	out := s.buildStatusMap(probe, &state, len(models))
	out["recycled_residents"] = recycled
	out["pi_synced_models"] = piSyncedCount
	return out, nil
}

// RestorePayload disables the orthogonal Magpie overlay, removes extgw-magpie
// from managed pi-home/models.json while preserving localmodels-lib-*,
// localmodels-byok, and user providers, closes active proxy leases (purging
// Vault sessions), and recycles parked resident CLI processes immediately.
func (s *ExternalGatewayService) RestorePayload(ctx context.Context) (map[string]any, error) {
	if s == nil || s.stateDir == "" {
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_UNAVAILABLE",
			Message: "Local gateway state directory is not configured on this Computer.",
		}
	}
	s.stateMu.Lock()
	restored, snapshot, err := localmodels.RestoreExternalGateway(s.stateDir)
	if err != nil {
		s.stateMu.Unlock()
		return nil, &ExternalGatewayActionError{
			Code:    "EXTGW_RESTORE_FAILED",
			Message: "Could not restore previous model provider configuration.",
		}
	}

	// Tear down active proxy leases and purge their Vault sessions immediately.
	s.mu.Lock()
	proxy := s.proxy
	s.proxy = nil
	s.portProber = nil
	s.portProberAt = 0
	s.mu.Unlock()
	s.stateMu.Unlock()
	proxy.Close()

	recycled, stopErr := s.stopResidents()
	if stopErr != nil {
		s.logger.Warn("external_gateway.resident_recycle_failed", "phase", "restore", "error", redact.Text(stopErr.Error()))
	}

	probeCtx, cancel := context.WithTimeout(ctx, defaultExternalGatewayControlTimeout)
	defer cancel()
	if s.onStateChanged != nil {
		s.onStateChanged(probeCtx)
	}
	probe := s.prober.Probe(probeCtx)
	out := s.buildStatusMap(probe, &restored, 0)
	out["recycled_residents"] = recycled
	if snapshot != nil {
		out["restored_snapshot"] = snapshot
	}
	return out, nil
}

// BindOperation attaches an isolated, capability-scoped ExternalGatewayBinding
// to spec when the orthogonal Magpie overlay is enabled for spec.Provider.
// Direct local oMLX (localmodels-lib-*) and BYOK (localmodels-byok/*) Pi models
// bypass Magpie and stay on their direct endpoints.
func (s *ExternalGatewayService) BindOperation(spec *provider.OperationSpec) (failureCode string, err error) {
	if s == nil || spec == nil || s.stateDir == "" {
		return "", nil
	}
	state, readErr := localmodels.ReadExternalGatewayState(s.stateDir)
	if readErr != nil {
		// Fall back to direct runtime execution when local-gateway state cannot be read.
		s.logger.Warn("external_gateway.state_read_failed", "phase", "bind_operation", "error", redact.Text(readErr.Error()))
		return "", nil
	}
	if !localmodels.ExternalGatewayTakesOverRuntime(state, spec.Provider) {
		return "", nil
	}
	if spec.Provider == "pi" && spec.Model != "" {
		norm := localmodels.NormalizeLocalPiModel(spec.Model)
		if localmodels.IsLocalRuntimeModel(norm) || localmodels.IsByokRuntimeModel(norm) {
			return "", nil
		}
	}

	// Enforce Gemini fail-closed even if an older local-gateway.json listed "gemini".
	shortAgentID := localmodels.NormalizeShortAgentID(spec.AgentID)
	if shortAgentID == "" {
		shortAgentID = "agent"
	}
	convSessionID := cmp.Or(strings.TrimSpace(spec.ScopeID), strings.TrimSpace(spec.TaskID))

	var proxy *localmodels.ExternalGatewayProxy
	if spec.Provider != "gemini" {
		s.mu.Lock()
		var proxyErr error
		proxy, proxyErr = s.ensureProxyLocked(state.EffectivePort())
		s.mu.Unlock()
		if proxyErr != nil {
			if s.airlockActive() {
				return localmodels.ExternalGatewayErrAirlockProxyRequired, &localmodels.ModelSourceError{
					Code:      localmodels.ExternalGatewayErrAirlockProxyRequired,
					Message:   "Privacy Airlock is active and requires the local multi-protocol gateway proxy before forwarding to Magpie.",
					Retryable: true,
				}
			}
			return localmodels.ExternalGatewayErrUpstreamUnavailable, &localmodels.ModelSourceError{
				Code:      localmodels.ExternalGatewayErrUpstreamUnavailable,
				Message:   "Local external gateway proxy could not be started.",
				Retryable: true,
			}
		}
	}

	activity := networkactivity.RoomScope(spec.ScopeID, spec.AgentID, spec.ExecutionRunRef)
	target, targetErr := localmodels.ResolveExternalGatewayTarget(localmodels.ExternalGatewayTargetRequest{
		RuntimeName: spec.Provider,
		State:       state,
		Airlock:     s.airlock,
		Proxy:       proxy,
		Operation: localmodels.ExternalGatewayOperationSpec{
			Activity:              activity,
			TaskID:                strings.TrimSpace(spec.TaskID),
			ShortAgentID:          shortAgentID,
			ConversationSessionID: convSessionID,
		},
	})
	if targetErr != nil {
		var msErr *localmodels.ModelSourceError
		if errors.As(targetErr, &msErr) {
			return msErr.Code, msErr
		}
		return "model_gateway_unavailable", targetErr
	}
	if target.Lease == nil {
		return "", nil
	}
	spec.ExternalGateway = &provider.ExternalGatewayBinding{
		ProviderID:             localmodels.ExternalGatewayProviderMagpie,
		CodexProviderKey:       localmodels.ExternalGatewayCodexProviderMagpie,
		OpenAIBaseURL:          target.OpenAIBaseURL,
		TokenlessOpenAIBaseURL: target.TokenlessOpenAIBaseURL,
		AnthropicBaseURL:       target.AnthropicBaseURL,
		AttributionKey:         target.AttributionKey,
		CapabilityToken:        target.CapabilityToken,
		AirlockActive:          target.AirlockActive,
		VaultSessionID:         target.Lease.VaultSessionID(),
		SkipNativeOAuth:        spec.Provider == "gemini" || spec.Provider == "opencode" || spec.Provider == "dsh",
		Release:                target.Lease.Revoke,
	}
	return "", nil
}

func (d *Daemon) bindExternalGatewayForOperation(spec *provider.OperationSpec) (string, error) {
	if d == nil || d.externalGateway == nil {
		return "", nil
	}
	return d.externalGateway.BindOperation(spec)
}
