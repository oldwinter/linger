package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Supported prefix warm-up modes selected from a model's inference engine.
const (
	PrefixWarmupModeNone        = ""
	PrefixWarmupModeStrataPin   = "strata_pin"
	PrefixWarmupModeOMLXPrefill = "omlx_prefill"
)

const (
	polyStrataEffortProbeTimeout      = 2 * time.Second
	defaultPrefixWarmupRetryBaseDelay = 15 * time.Second
	defaultPrefixWarmupMaxRetries     = 3
)

var defaultPolyStrataEffortProbeClient = &http.Client{
	Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// PolyStrataReasoningEffortMeta describes the reasoning_effort placement and
// capabilities reported by a loaded PolyStrata server on GET /v1/status or
// GET /props.
type PolyStrataReasoningEffortMeta struct {
	EffortPosition   string
	DefaultEffort    string
	SupportedEfforts []string
}

// PolyStrataWarmupCapabilities describes the PolyStrata state relevant to
// deciding whether a room prefix warm-up is worthwhile.
type PolyStrataWarmupCapabilities struct {
	AllCached              *bool
	EphemeralTransactional bool
	PromptPerSecond        float64
	RAMTotalGiB            float64
	Probed                 bool
}

// ProbePolyStrataWarmupCapabilities reads warm-up capabilities from a local
// PolyStrata status endpoint and returns empty capabilities on probe failure.
func ProbePolyStrataWarmupCapabilities(ctx context.Context, client *http.Client, baseURL, apiKey string) PolyStrataWarmupCapabilities {
	loopbackBase, ok := parseLoopbackBaseURL(baseURL)
	if !ok {
		return PolyStrataWarmupCapabilities{}
	}
	root := strings.TrimSuffix(strings.TrimRight(loopbackBase, "/"), "/v1")
	safeClient := loopbackProbeClient(client)
	probeCtx, cancel := context.WithTimeout(ctx, polyStrataEffortProbeTimeout)
	defer cancel()
	doc, err := readLoopbackJSON(probeCtx, safeClient, root+"/v1/status", apiKey)
	if err != nil || doc == nil {
		return PolyStrataWarmupCapabilities{}
	}
	return parsePolyStrataWarmupCapabilities(doc)
}

func parsePolyStrataWarmupCapabilities(doc map[string]any) PolyStrataWarmupCapabilities {
	caps := PolyStrataWarmupCapabilities{Probed: true}
	if allCached, ok := doc["all_cached"].(bool); ok {
		v := allCached
		caps.AllCached = &v
	}
	if tx, ok := doc["ephemeral_transactional"].(bool); ok {
		caps.EphemeralTransactional = tx
	}
	if timings, ok := doc["last_timings"].(map[string]any); ok {
		if pps, ok := positiveFiniteFloat64(timings["prompt_per_second"]); ok {
			caps.PromptPerSecond = pps
		}
	}
	if machine, ok := doc["machine"].(map[string]any); ok {
		if ram, ok := machine["ram"].(map[string]any); ok {
			if v, ok := positiveFiniteFloat64(ram["total_gib"]); ok {
				caps.RAMTotalGiB = v
			}
		}
	}
	if caps.RAMTotalGiB <= 0 {
		if hardware, ok := doc["hardware"].(map[string]any); ok {
			if v, ok := positiveFiniteFloat64(hardware["ram_total_gib"]); ok {
				caps.RAMTotalGiB = v
			}
		}
	}
	if caps.RAMTotalGiB <= 0 {
		if v, ok := positiveFiniteFloat64(doc["ram_total_gib"]); ok {
			caps.RAMTotalGiB = v
		}
	}
	return caps
}

func positiveFiniteFloat64(raw any) (float64, bool) {
	v, ok := raw.(float64)
	return v, ok && !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0
}

// ShouldRunRoomPrefixWarmup reports whether the observed capabilities warrant
// room prefix warm-up and identifies the decision reason.
func ShouldRunRoomPrefixWarmup(caps PolyStrataWarmupCapabilities, hostRAMBytes uint64) (bool, string) {
	if !caps.EphemeralTransactional {
		return false, "ephemeral_warmup_unsupported"
	}
	if caps.AllCached != nil && *caps.AllCached {
		return false, "model_all_cached"
	}
	if caps.PromptPerSecond >= 600 && !math.IsNaN(caps.PromptPerSecond) && !math.IsInf(caps.PromptPerSecond, 0) {
		return false, "fast_prefill"
	}
	if caps.AllCached != nil && !*caps.AllCached {
		return true, "expert_offload"
	}
	if caps.PromptPerSecond > 0 && caps.PromptPerSecond < 500 && !math.IsNaN(caps.PromptPerSecond) && !math.IsInf(caps.PromptPerSecond, 0) {
		return true, "slow_prefill"
	}
	ramGiB := caps.RAMTotalGiB
	if math.IsNaN(ramGiB) || math.IsInf(ramGiB, 0) || ramGiB <= 0 {
		if hostRAMBytes > 0 {
			ramGiB = float64(hostRAMBytes) / (1024 * 1024 * 1024)
		}
	}
	if ramGiB > 0 && ramGiB <= 24.5 {
		return true, "low_ram_fallback"
	}
	return false, "sufficient_ram_or_unknown"
}

func loopbackProbeClient(client *http.Client) *http.Client {
	if client == nil {
		return defaultPolyStrataEffortProbeClient
	}
	cloned := *client
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if cloned.Transport == nil {
		cloned.Transport = defaultPolyStrataEffortProbeClient.Transport
	} else if tr, ok := cloned.Transport.(*http.Transport); ok {
		trCopy := tr.Clone()
		trCopy.Proxy = nil
		trCopy.DisableKeepAlives = true
		cloned.Transport = trCopy
	}
	return &cloned
}

// ProbePolyStrataReasoningEffort queries a loopback PolyStrata server's
// GET /v1/status endpoint and falls back to GET /props when /v1/status omits
// reasoning_effort metadata. Older servers without the metadata or unreachable
// endpoints return an empty struct so callers fall back conservatively to a
// single default-effort warm-up.
func ProbePolyStrataReasoningEffort(ctx context.Context, client *http.Client, baseURL, apiKey string) PolyStrataReasoningEffortMeta {
	loopbackBase, ok := parseLoopbackBaseURL(baseURL)
	if !ok {
		return PolyStrataReasoningEffortMeta{}
	}
	root := strings.TrimSuffix(strings.TrimRight(loopbackBase, "/"), "/v1")
	safeClient := loopbackProbeClient(client)
	probeCtx, cancel := context.WithTimeout(ctx, polyStrataEffortProbeTimeout)
	defer cancel()

	statusDoc, err := readLoopbackJSON(probeCtx, safeClient, root+"/v1/status", apiKey)
	if meta := parsePolyStrataReasoningEffortMeta(statusDoc); meta.EffortPosition != "" {
		return meta
	}
	var opErr *net.OpError
	if probeCtx.Err() != nil || isConnectionRefused(err) || (errors.As(err, &opErr) && opErr.Op == "dial") {
		return PolyStrataReasoningEffortMeta{}
	}
	propsDoc, _ := readLoopbackJSON(probeCtx, safeClient, root+"/props", apiKey)
	return parsePolyStrataReasoningEffortMeta(propsDoc)
}

func readLoopbackJSON(ctx context.Context, client *http.Client, targetURL, apiKey string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxProbeResponseBytes+1))
	if err != nil || len(raw) > maxProbeResponseBytes {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return doc, nil
}

func parsePolyStrataReasoningEffortMeta(doc map[string]any) PolyStrataReasoningEffortMeta {
	if len(doc) == 0 {
		return PolyStrataReasoningEffortMeta{}
	}
	var meta PolyStrataReasoningEffortMeta
	if block, ok := doc["reasoning_effort"].(map[string]any); ok {
		if pos, ok := block["effort_position"].(string); ok {
			meta.EffortPosition = normalizeEffortPosition(pos)
		}
		if def, ok := block["default_effort"].(string); ok {
			meta.DefaultEffort = CanonicalReasoningEffort(def)
		}
		if rawList, ok := block["supported_efforts"].([]any); ok {
			efforts := make([]string, 0, len(rawList))
			for _, item := range rawList {
				if value, ok := item.(string); ok {
					efforts = append(efforts, value)
				}
			}
			meta.SupportedEfforts = normalizedLocalEfforts(efforts)
		}
	}
	if meta.EffortPosition == "" {
		if pos, ok := doc["effort_position"].(string); ok {
			meta.EffortPosition = normalizeEffortPosition(pos)
		}
	}
	return meta
}

func normalizeEffortPosition(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "start":
		return "start"
	case "end":
		return "end"
	default:
		return ""
	}
}

// CanonicalReasoningEffort normalizes a reasoning effort name to lowercase and
// maps the legacy "off" alias to "none".
func CanonicalReasoningEffort(raw string) string {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	if normalized == "off" {
		return "none"
	}
	return normalized
}

// PrefixWarmupTarget identifies a loaded local model eligible for post-load
// static system-prompt prefix warm-up and KV pinning.
type PrefixWarmupTarget struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	WarmupMode      string
	Pool            string
	PoolTotalBytes  uint64
	ContextTokens   uint64
	EndpointBaseURL string
	EndpointAPIKey  string
	Efforts         []string
	DefaultEffort   string
	// BeginIdleStep waits (until waitCtx expires) until the model has no active
	// user leases and atomically registers a preemption handle derived from
	// stepParentCtx that is cancelled immediately if AcquireUse takes a lease
	// while the low-priority step is running.
	BeginIdleStep func(stepParentCtx, waitCtx context.Context) (stepCtx context.Context, preempted func() bool, release func(), err error)
}

type idleWarmupHandle struct {
	preempted atomic.Bool
	cancel    context.CancelFunc
}

type prefixWarmupAuthSource struct {
	toolStateDir   string
	specBaseURL    string
	specAPIKeyFile string
}

type prefixWarmupFingerprint struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	WarmupMode      string
	Pool            string
	ContextTokens   uint64
	EndpointBaseURL string
	EffortsKey      string
	DefaultEffort   string
	ToolVersion     string
}

type activePrefixWarmup struct {
	fp     prefixWarmupFingerprint
	cancel context.CancelFunc
	done   chan struct{}
}

type prefixWarmupRetryState struct {
	fp           prefixWarmupFingerprint
	attempts     int
	nextRetryAt  time.Time
	timer        *time.Timer
	stopGen      uint64
	awaitingIdle bool
}

func isPolyStrataEngine(engine string) bool {
	return engine == "polystrata" || engine == "strata"
}

// PrefixWarmupModeForEngine maps an inference engine identifier to its
// supported post-load prefix warm-up protocol, or PrefixWarmupModeNone.
func PrefixWarmupModeForEngine(engine string) string {
	switch {
	case isPolyStrataEngine(engine):
		return PrefixWarmupModeStrataPin
	case engine == EngineOMLX || engine == EngineMLX:
		return PrefixWarmupModeOMLXPrefill
	default:
		return PrefixWarmupModeNone
	}
}

func prefixWarmupFingerprintFor(toolVersion string, target PrefixWarmupTarget) prefixWarmupFingerprint {
	return prefixWarmupFingerprint{
		ModelID:         target.ModelID,
		PiModel:         target.PiModel,
		Engine:          target.Engine,
		EngineLabel:     target.EngineLabel,
		WarmupMode:      target.WarmupMode,
		Pool:            target.Pool,
		ContextTokens:   target.ContextTokens,
		EndpointBaseURL: target.EndpointBaseURL,
		EffortsKey:      strings.Join(normalizedLocalEfforts(target.Efforts), ","),
		DefaultEffort:   CanonicalReasoningEffort(target.DefaultEffort),
		ToolVersion:     toolVersion,
	}
}

func sameEndpointRoot(a, b string) bool {
	ra := strings.TrimSuffix(normalizeEndpointURL(a), "/v1")
	rb := strings.TrimSuffix(normalizeEndpointURL(b), "/v1")
	return ra != "" && ra == rb
}

func (l *Library) broadcastLeaseIdleLocked() {
	if l.leaseChanged != nil {
		close(l.leaseChanged)
	}
	l.leaseChanged = make(chan struct{})
}

func (l *Library) takeIdlePreemptLocked(modelID string) []context.CancelFunc {
	handles := l.idlePreempt[modelID]
	if len(handles) == 0 {
		return nil
	}
	delete(l.idlePreempt, modelID)
	cancels := make([]context.CancelFunc, 0, len(handles))
	for _, h := range handles {
		h.preempted.Store(true)
		cancels = append(cancels, h.cancel)
	}
	return cancels
}

func (l *Library) beginIdleWarmupStep(stepParentCtx, waitCtx context.Context, modelID string) (context.Context, func() bool, func(), error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, nil, nil, context.Canceled
		}
		if err := stepParentCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		if err := waitCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		act := l.activity[modelID]
		if act == nil || act.activeLeases == 0 {
			stepCtx, stepCancel := context.WithCancel(stepParentCtx)
			handle := &idleWarmupHandle{cancel: stepCancel}
			if l.idlePreempt == nil {
				l.idlePreempt = make(map[string][]*idleWarmupHandle)
			}
			l.idlePreempt[modelID] = append(l.idlePreempt[modelID], handle)
			l.mu.Unlock()

			var once sync.Once
			release := func() {
				once.Do(func() {
					l.mu.Lock()
					list := l.idlePreempt[modelID]
					for i, item := range list {
						if item == handle {
							list = append(list[:i], list[i+1:]...)
							break
						}
					}
					if len(list) == 0 {
						delete(l.idlePreempt, modelID)
					} else {
						l.idlePreempt[modelID] = list
					}
					l.mu.Unlock()
					stepCancel()
				})
			}
			return stepCtx, handle.preempted.Load, release, nil
		}
		ch := l.leaseChanged
		if ch == nil {
			ch = make(chan struct{})
			l.leaseChanged = ch
		}
		l.mu.Unlock()
		select {
		case <-stepParentCtx.Done():
			return nil, nil, nil, stepParentCtx.Err()
		case <-waitCtx.Done():
			return nil, nil, nil, waitCtx.Err()
		case <-ch:
		}
	}
}

func resolveWarmupEndpointAPIKey(toolStateDir, modelID, baseURL, specBaseURL, specAPIKeyFile string) string {
	if strings.TrimSpace(baseURL) == "" {
		return ""
	}
	if strings.TrimSpace(specAPIKeyFile) != "" && sameEndpointRoot(specBaseURL, baseURL) {
		if key := readTelemetryAPIKey(specAPIKeyFile); key != "" {
			return key
		}
	}
	if toolStateDir == "" {
		return ""
	}
	if key, _ := lookupRuntimeIndexAuthWithPath(toolStateDir, modelID, baseURL); key != "" {
		return key
	}
	_, key, _ := lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL)
	return key
}

// reconcilePrefixWarmups schedules one-shot background prefix warm-ups for
// loaded PolyStrata and oMLX models without delaying availability or changing
// model.State.
func (l *Library) reconcilePrefixWarmups(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64) {
	l.reconcilePrefixWarmupsWithOpts(snapshot, expectedStopGen, false, nil, nil, nil)
}

func (l *Library) reconcilePrefixWarmupsForRefresh(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64, fence unloadFenceSnapshot) {
	l.reconcilePrefixWarmupsWithOpts(snapshot, expectedStopGen, false, nil, nil, &fence)
}

// reconcilePostTransitionPrefixWarmup reconciles prefix warm-up strictly for
// modelID against the live committed snapshot and current unload fence after a
// swap or reload transition releases its barrier. Already-unloaded models and
// unrelated peer models are never warmed or invalidated.
func (l *Library) reconcilePostTransitionPrefixWarmup(modelID string) {
	id := strings.TrimSpace(modelID)
	if id == "" || (l.warmupPrefix == nil && l.warmupOMLXPrefix == nil && l.onPrefixWarmupInvalidated == nil) {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	row := l.rowByIDLocked(id)
	if row == nil || row.State != "loaded" {
		l.mu.Unlock()
		return
	}
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) || l.jobs[id] != nil || l.hasPendingOrActiveEngineUpgradeLocked(id) {
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	stopGen := l.stopGen
	fence := l.unloadFenceAtReadStartLocked()
	l.mu.Unlock()
	l.reconcilePrefixWarmupsWithOpts(&snap, stopGen, true, nil, map[string]struct{}{id: {}}, &fence)
}

func (l *Library) canLaunchPrefixWarmupLocked(id string, fp prefixWarmupFingerprint, verifyLive bool) bool {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 {
		return false
	}
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
		return false
	}
	if _, runningJob := l.jobs[id]; runningJob {
		return false
	}
	if _, pendingUpgrade := l.pendingEngineUpgrades[id]; pendingUpgrade {
		return false
	}
	if verifyLive {
		if l.current == nil || !l.current.Available {
			return false
		}
		if l.current.ToolVersion != fp.ToolVersion {
			return false
		}
		row := l.rowByIDLocked(id)
		if row == nil || row.State != "loaded" {
			return false
		}
		endpointURL := ""
		if row.Endpoint != nil {
			endpointURL = row.Endpoint.BaseURL
		}
		if row.PiModel != fp.PiModel ||
			row.Engine != fp.Engine ||
			row.EngineLabel != fp.EngineLabel ||
			row.Pool != fp.Pool ||
			effectiveContextTokens(*row) != fp.ContextTokens ||
			endpointURL != fp.EndpointBaseURL {
			return false
		}
	}
	return true
}

func (l *Library) reconcilePrefixWarmupsWithOpts(
	snapshot *wire.LocalModelsSnapshot,
	expectedStopGen uint64,
	verifyLive bool,
	retryTargets map[string]prefixWarmupFingerprint,
	onlyModels map[string]struct{},
	unloadFence *unloadFenceSnapshot,
) {
	if (l.warmupPrefix == nil && l.warmupOMLXPrefix == nil && l.onPrefixWarmupInvalidated == nil) || snapshot == nil || !snapshot.Available {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	specs := slices.Clone(l.specs)
	l.mu.Unlock()
	toolStateDir := ""
	if tool := l.currentTool(); tool != nil {
		toolStateDir = tool.StateDirectory
	}

	type pendingWarmup struct {
		target PrefixWarmupTarget
		auth   prefixWarmupAuthSource
		fp     prefixWarmupFingerprint
		runner func(ctx context.Context, target PrefixWarmupTarget) (bool, error)
	}
	desired := make(map[string]pendingWarmup)
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if model.State != "loaded" || model.PiModel == "" {
			continue
		}
		if onlyModels != nil {
			if _, wanted := onlyModels[model.ID]; !wanted {
				continue
			}
		}
		if retryTargets != nil {
			if _, wanted := retryTargets[model.ID]; !wanted {
				continue
			}
		}
		mode := PrefixWarmupModeForEngine(model.Engine)
		var runner func(ctx context.Context, target PrefixWarmupTarget) (bool, error)
		switch mode {
		case PrefixWarmupModeStrataPin:
			runner = l.warmupPrefix
		case PrefixWarmupModeOMLXPrefill:
			runner = l.warmupOMLXPrefix
		}
		if runner == nil {
			continue
		}
		endpointURL := ""
		if model.Endpoint != nil {
			endpointURL = model.Endpoint.BaseURL
		}
		poolTotalBytes := uint64(0)
		for _, pool := range snapshot.Pools {
			if pool.ID == model.Pool && pool.TotalBytes > 0 {
				poolTotalBytes = pool.TotalBytes
				break
			}
		}
		if poolTotalBytes == 0 && model.Pool == "unified" {
			poolTotalBytes = l.hostTotalMemoryBytes
		}
		var matchedSpec *DirectPiModelSpec
		for j := range specs {
			if sameLocalPiModel(specs[j].PiModel, model.PiModel) {
				matchedSpec = &specs[j]
				break
			}
		}
		var efforts []string
		defaultEffort := ""
		auth := prefixWarmupAuthSource{toolStateDir: toolStateDir}
		if matchedSpec != nil {
			efforts = normalizedLocalEfforts(matchedSpec.Efforts)
			defaultEffort = ResolveLocalDefaultEffort(matchedSpec.Efforts, matchedSpec.DefaultEffort)
			auth.specBaseURL = matchedSpec.BaseURL
			auth.specAPIKeyFile = matchedSpec.APIKeyFile
		}
		modelID := model.ID
		target := PrefixWarmupTarget{
			ModelID:         modelID,
			PiModel:         model.PiModel,
			Engine:          model.Engine,
			EngineLabel:     model.EngineLabel,
			WarmupMode:      mode,
			Pool:            model.Pool,
			PoolTotalBytes:  poolTotalBytes,
			ContextTokens:   effectiveContextTokens(*model),
			EndpointBaseURL: endpointURL,
			Efforts:         efforts,
			DefaultEffort:   defaultEffort,
			BeginIdleStep: func(stepParentCtx, waitCtx context.Context) (context.Context, func() bool, func(), error) {
				return l.beginIdleWarmupStep(stepParentCtx, waitCtx, modelID)
			},
		}
		desired[modelID] = pendingWarmup{
			target: target,
			auth:   auth,
			fp:     prefixWarmupFingerprintFor(snapshot.ToolVersion, target),
			runner: runner,
		}
	}

	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	if verifyLive && (l.current == nil || !l.current.Available) {
		l.mu.Unlock()
		return
	}
	if unloadFence != nil {
		for id := range desired {
			if l.isUnloadConfirmedSinceLocked(id, *unloadFence) {
				delete(desired, id)
			}
		}
	}
	var invalidated []string
	recordInvalidated := func(piModel string) {
		if piModel != "" && !slices.Contains(invalidated, piModel) {
			invalidated = append(invalidated, piModel)
		}
	}
	var staleCancels []context.CancelFunc
	if retryTargets == nil {
		inScope := func(id string) bool {
			if onlyModels == nil {
				return true
			}
			_, ok := onlyModels[id]
			return ok
		}
		for id, fp := range l.prefixWarmed {
			if !inScope(id) {
				continue
			}
			if want, ok := desired[id]; !ok || want.fp != fp {
				delete(l.prefixWarmed, id)
				recordInvalidated(fp.PiModel)
			}
		}
		for id, retry := range l.prefixWarmupRetries {
			if !inScope(id) {
				continue
			}
			if want, ok := desired[id]; !ok || retry.fp != want.fp {
				l.clearPrefixWarmupRetryLocked(id)
			}
		}
		for id, active := range l.prefixWarmups {
			if !inScope(id) {
				continue
			}
			if want, ok := desired[id]; !ok || active.fp != want.fp {
				if active.cancel != nil {
					staleCancels = append(staleCancels, active.cancel)
				}
				delete(l.prefixWarmups, id)
				recordInvalidated(active.fp.PiModel)
			}
		}
		// Evict any disk-persisted pins left behind by offline unloads, engine
		// switches, or machine reboots when a catalog row is not an active desired
		// PolyStrata warm-up target.
		for i := range snapshot.Models {
			model := &snapshot.Models[i]
			if !inScope(model.ID) {
				continue
			}
			if _, wanted := desired[model.ID]; !wanted && strings.TrimSpace(model.PiModel) != "" {
				recordInvalidated(model.PiModel)
			}
		}
	}
	type warmupLaunch struct {
		runner  func(context.Context, PrefixWarmupTarget) (bool, error)
		ctx     context.Context
		active  *activePrefixWarmup
		waitFor []<-chan struct{}
		target  PrefixWarmupTarget
		auth    prefixWarmupAuthSource
		fp      prefixWarmupFingerprint
	}
	var toLaunch []warmupLaunch
	now := l.now()
	maxRetries := l.prefixWarmupRetryLimit()
	if l.warmupPrefix != nil || l.warmupOMLXPrefix != nil {
		for _, pending := range desired {
			id := pending.target.ModelID
			if retryTargets != nil {
				wantFP, ok := retryTargets[id]
				if !ok || wantFP != pending.fp {
					continue
				}
				retry, ok := l.prefixWarmupRetries[id]
				if !ok || retry.fp != wantFP || retry.stopGen != expectedStopGen || retry.attempts > maxRetries {
					continue
				}
			}
			if unloadFence != nil && l.isUnloadStartedOrActiveSinceLocked(id, *unloadFence) {
				continue
			}
			if !l.canLaunchPrefixWarmupLocked(id, pending.fp, verifyLive) {
				if retryTargets != nil {
					if retry, hasRetry := l.prefixWarmupRetries[id]; hasRetry && retry.fp == pending.fp && l.shouldPreserveAwaitingIdleLocked(id, retry) {
						retry.awaitingIdle = true
						l.prefixWarmupRetries[id] = retry
					}
				}
				continue
			}
			if warmedFP, ok := l.prefixWarmed[id]; ok && warmedFP == pending.fp {
				continue
			}
			if _, running := l.prefixWarmups[id]; running {
				continue
			}
			// Never launch a competing oMLX background prefill while an active user
			// Run or model_invoke holds a lease on this model. Record or update an
			// awaitingIdle retry entry so releasing the final lease triggers warmup
			// cleanly without leaving a dead timer-less entry or losing attempt #1.
			if pending.target.WarmupMode == PrefixWarmupModeOMLXPrefill {
				if act := l.activity[id]; act != nil && act.activeLeases > 0 {
					l.deferOMLXPrefixWarmupUntilIdleLocked(id, pending.fp, expectedStopGen, now, true)
					continue
				}
			}
			if retry, ok := l.prefixWarmupRetries[id]; ok && retry.fp == pending.fp {
				if retry.attempts > maxRetries || now.Before(retry.nextRetryAt) {
					continue
				}
				if retry.timer != nil || retry.awaitingIdle {
					if retry.timer != nil {
						retry.timer.Stop()
						retry.timer = nil
					}
					retry.awaitingIdle = false
					l.prefixWarmupRetries[id] = retry
				}
			}
			l.wg.Add(1)
			parentCtx := l.launchCtx
			if parentCtx == nil {
				parentCtx = l.ctx
			}
			warmupCtx, warmupCancel := context.WithCancel(parentCtx)
			done := make(chan struct{})
			active := &activePrefixWarmup{fp: pending.fp, cancel: warmupCancel, done: done}
			l.prefixWarmups[id] = active
			if l.prefixWarmupInFlight == nil {
				l.prefixWarmupInFlight = make(map[string][]<-chan struct{})
			}
			live := l.prefixWarmupInFlight[id][:0]
			for _, ch := range l.prefixWarmupInFlight[id] {
				select {
				case <-ch:
				default:
					live = append(live, ch)
				}
			}
			waitFor := append([]<-chan struct{}(nil), live...)
			l.prefixWarmupInFlight[id] = append(live, done)
			toLaunch = append(toLaunch, warmupLaunch{
				runner:  pending.runner,
				ctx:     warmupCtx,
				active:  active,
				waitFor: waitFor,
				target:  pending.target,
				auth:    pending.auth,
				fp:      pending.fp,
			})
		}

	}
	l.mu.Unlock()
	launched := make([]bool, len(toLaunch))
	defer func() {
		var aborted []warmupLaunch
		for i, item := range toLaunch {
			if !launched[i] {
				aborted = append(aborted, item)
			}
		}
		if len(aborted) == 0 {
			return
		}
		l.mu.Lock()
		for _, item := range aborted {
			if cur, ok := l.prefixWarmups[item.target.ModelID]; ok && cur == item.active {
				delete(l.prefixWarmups, item.target.ModelID)
			}
			if item.active != nil {
				l.unlinkPrefixWarmupInFlightLocked(item.target.ModelID, item.active.done)
			}
		}
		l.mu.Unlock()
		for _, item := range aborted {
			if item.active != nil && item.active.cancel != nil {
				invokeHookSafely("local_models.prefix_warmup_abort_cancel_panic", item.target.ModelID, item.active.cancel)
			}
			if item.active != nil && item.active.done != nil {
				close(item.active.done)
			}
			l.wg.Done()
		}
	}()
	// Run stale warm-up cancellations and invalidate superseded pins before
	// launching replacement warm-ups so a fast replacement cannot
	// Reserve/Commit before stale cancellation and invalidation complete.
	invokeCancelFuncs(staleCancels)
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
	for i, item := range toLaunch {
		launched[i] = true
		go l.runPrefixWarmup(item.ctx, item.active, item.waitFor, item.target, item.auth, item.fp, item.runner, expectedStopGen, verifyLive)
	}
}

func (l *Library) unlinkPrefixWarmupInFlightLocked(modelID string, done <-chan struct{}) {
	if done == nil || l.prefixWarmupInFlight == nil {
		return
	}
	list := l.prefixWarmupInFlight[modelID]
	for i, ch := range list {
		if ch == done {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	if len(list) == 0 {
		delete(l.prefixWarmupInFlight, modelID)
	} else {
		l.prefixWarmupInFlight[modelID] = list
	}
}

func (l *Library) canExecutePrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	expectedStopGen uint64,
	verifyLive bool,
) bool {
	if ctx.Err() != nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		return false
	}
	if l.prefixWarmups[target.ModelID] != active {
		return false
	}
	if !l.canLaunchPrefixWarmupLocked(target.ModelID, fp, verifyLive) {
		return false
	}
	if target.WarmupMode == PrefixWarmupModeOMLXPrefill {
		if act := l.activity[target.ModelID]; act != nil && act.activeLeases > 0 {
			return false
		}
	}
	return true
}

func (l *Library) runPrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	waitFor []<-chan struct{},
	target PrefixWarmupTarget,
	auth prefixWarmupAuthSource,
	fp prefixWarmupFingerprint,
	runner func(ctx context.Context, target PrefixWarmupTarget) (bool, error),
	expectedStopGen uint64,
	verifyLive bool,
) {
	defer l.wg.Done()
	defer active.cancel()
	defer close(active.done)
	defer func() {
		l.mu.Lock()
		if l.prefixWarmups[target.ModelID] == active {
			delete(l.prefixWarmups, target.ModelID)
		}
		l.unlinkPrefixWarmupInFlightLocked(target.ModelID, active.done)
		l.mu.Unlock()
	}()

	for _, prevDone := range waitFor {
		select {
		case <-prevDone:
		case <-ctx.Done():
			return
		}
	}
	if !l.canExecutePrefixWarmup(ctx, active, target, fp, expectedStopGen, verifyLive) {
		return
	}
	if target.EndpointAPIKey == "" {
		target.EndpointAPIKey = resolveWarmupEndpointAPIKey(
			auth.toolStateDir,
			target.ModelID,
			target.EndpointBaseURL,
			auth.specBaseURL,
			auth.specAPIKeyFile,
		)
	}
	if !l.canExecutePrefixWarmup(ctx, active, target, fp, expectedStopGen, verifyLive) {
		return
	}
	done, err := runner(ctx, target)

	var retryAttempt int
	var retryDelay time.Duration
	recordedWarmed := false
	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen {
			switch {
			case done && err == nil:
				if l.canRecordPrefixWarmedLocked(target.ModelID, fp, verifyLive) {
					l.clearPrefixWarmupRetryLocked(target.ModelID)
					l.prefixWarmed[target.ModelID] = fp
					recordedWarmed = true
				}
			case err != nil:
				retryAttempt, retryDelay = l.recordPrefixWarmupFailureLocked(target.ModelID, fp, expectedStopGen)
			}
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
		return
	}
	if err != nil {
		slog.Warn("local_models.prefix_warmup_failed",
			"model", target.ModelID,
			"pi_model", target.PiModel,
			"attempt", retryAttempt,
			"next_retry_in", retryDelay,
			"error", err,
		)
		return
	}
	if recordedWarmed {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
}

func (l *Library) canRecordPrefixWarmedLocked(id string, fp prefixWarmupFingerprint, verifyLive bool) bool {
	if verifyLive {
		return l.canLaunchPrefixWarmupLocked(id, fp, true)
	}
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
		return false
	}
	if l.current != nil {
		if !l.current.Available {
			return false
		}
		row := l.rowByIDLocked(id)
		if row == nil || row.State != "loaded" {
			return false
		}
	}
	return true
}

func (l *Library) prefixWarmupRetryLimit() int {
	if l.prefixWarmupMaxRetries > 0 {
		return l.prefixWarmupMaxRetries
	}
	return defaultPrefixWarmupMaxRetries
}

func (l *Library) prefixWarmupRetryDelay(failureCount int) time.Duration {
	base := l.prefixWarmupRetryBaseDelay
	if base <= 0 {
		base = defaultPrefixWarmupRetryBaseDelay
	}
	shift := max(failureCount-1, 0)
	if shift > 10 {
		shift = 10
	}
	return base << shift
}

func (l *Library) clearPrefixWarmupRetryLocked(modelID string) {
	if retry, ok := l.prefixWarmupRetries[modelID]; ok {
		if retry.timer != nil {
			retry.timer.Stop()
		}
		delete(l.prefixWarmupRetries, modelID)
	}
}

func (l *Library) recordPrefixWarmupFailureLocked(modelID string, fp prefixWarmupFingerprint, expectedStopGen uint64) (int, time.Duration) {
	if l.prefixWarmupRetries == nil {
		l.prefixWarmupRetries = make(map[string]prefixWarmupRetryState)
	}
	prev := l.prefixWarmupRetries[modelID]
	if prev.timer != nil {
		prev.timer.Stop()
		prev.timer = nil
	}
	attempts := 1
	if prev.fp == fp {
		attempts = prev.attempts + 1
	}
	state := prefixWarmupRetryState{
		fp:       fp,
		attempts: attempts,
		stopGen:  expectedStopGen,
	}
	var delay time.Duration
	if attempts <= l.prefixWarmupRetryLimit() {
		delay = l.prefixWarmupRetryDelay(attempts)
		state.nextRetryAt = l.now().Add(delay)
		state.timer = time.AfterFunc(delay, func() {
			l.triggerPrefixWarmupRetry(modelID, fp, expectedStopGen)
		})
	}
	l.prefixWarmupRetries[modelID] = state
	return attempts, delay
}

func (l *Library) triggerPrefixWarmupRetry(modelID string, fp prefixWarmupFingerprint, expectedStopGen uint64) {
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	retry, ok := l.prefixWarmupRetries[modelID]
	if !ok || retry.fp != fp || retry.attempts > l.prefixWarmupRetryLimit() || l.now().Before(retry.nextRetryAt) {
		l.mu.Unlock()
		return
	}
	if !l.canLaunchPrefixWarmupLocked(modelID, fp, true) {
		retry.timer = nil
		if l.shouldPreserveAwaitingIdleLocked(modelID, retry) {
			retry.awaitingIdle = true
			l.prefixWarmupRetries[modelID] = retry
		}
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	l.wg.Add(1)
	l.mu.Unlock()
	defer l.wg.Done()
	l.reconcilePrefixWarmupsWithOpts(&snap, expectedStopGen, true, map[string]prefixWarmupFingerprint{modelID: fp}, nil, nil)
}

// shouldPreserveAwaitingIdleLocked reports whether a deferred idle warmup retry
// whose live snapshot check failed (for example because l.current still holds
// a pre-commit endpoint while a Refresh commit is in flight) should preserve
// awaitingIdle=true so the subsequent snapshot commit resumes it cleanly.
// Caller holds l.mu.
func (l *Library) shouldPreserveAwaitingIdleLocked(modelID string, retry prefixWarmupRetryState) bool {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || retry.stopGen != l.stopGen {
		return false
	}
	if retry.timer != nil || retry.attempts > l.prefixWarmupRetryLimit() {
		return false
	}
	if l.isUnloadingLocked(modelID) || l.isEngineRestartingLocked(modelID) || l.jobs[modelID] != nil {
		return false
	}
	if _, pendingUpgrade := l.pendingEngineUpgrades[modelID]; pendingUpgrade {
		return false
	}
	if l.current != nil && !l.current.Available {
		return false
	}
	return true
}

func (l *Library) collectReadyIdlePrefixWarmupRetriesLocked() (map[string]prefixWarmupFingerprint, uint64, bool) {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.current == nil || !l.current.Available || len(l.prefixWarmupRetries) == 0 {
		return nil, 0, false
	}
	now := l.now()
	var targets map[string]prefixWarmupFingerprint
	for id, retry := range l.prefixWarmupRetries {
		if !retry.awaitingIdle {
			continue
		}
		if _, running := l.prefixWarmups[id]; running {
			continue
		}
		if warmedFP, ok := l.prefixWarmed[id]; ok && warmedFP == retry.fp {
			continue
		}
		if act := l.activity[id]; act != nil && act.activeLeases > 0 {
			continue
		}
		fp, ok := l.takeIdleDeferredPrefixWarmupRetryLocked(id, now)
		if !ok {
			continue
		}
		if targets == nil {
			targets = make(map[string]prefixWarmupFingerprint)
		}
		targets[id] = fp
	}
	if len(targets) == 0 {
		return nil, 0, false
	}
	l.wg.Add(1)
	return targets, l.stopGen, true
}

func (l *Library) reconcileIdleDeferredPrefixWarmupRetries(
	targets map[string]prefixWarmupFingerprint,
	expectedStopGen uint64,
) {
	if len(targets) == 0 {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	if l.current == nil || !l.current.Available {
		for id, wantFP := range targets {
			if retry, ok := l.prefixWarmupRetries[id]; ok && retry.fp == wantFP && l.shouldPreserveAwaitingIdleLocked(id, retry) {
				retry.awaitingIdle = true
				l.prefixWarmupRetries[id] = retry
			}
		}
		l.mu.Unlock()
		return
	}
	liveTargets := make(map[string]prefixWarmupFingerprint, len(targets))
	maxRetries := l.prefixWarmupRetryLimit()
	for id, wantFP := range targets {
		retry, ok := l.prefixWarmupRetries[id]
		if !ok || retry.fp != wantFP || retry.stopGen != expectedStopGen || retry.attempts > maxRetries {
			continue
		}
		if !l.canLaunchPrefixWarmupLocked(id, wantFP, true) {
			if l.shouldPreserveAwaitingIdleLocked(id, retry) {
				retry.awaitingIdle = true
				l.prefixWarmupRetries[id] = retry
			}
			continue
		}
		liveTargets[id] = wantFP
	}
	if len(liveTargets) == 0 {
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	l.mu.Unlock()
	l.reconcilePrefixWarmupsWithOpts(&snap, expectedStopGen, true, liveTargets, nil, nil)
}

// deferOMLXPrefixWarmupUntilIdleLocked records or updates a pending retry
// entry with awaitingIdle=true so an oMLX Layer-1 warmup preempted or deferred
// by an active use lease resumes automatically once activeLeases drains to 0.
// Caller holds l.mu.
func (l *Library) deferOMLXPrefixWarmupUntilIdleLocked(modelID string, fp prefixWarmupFingerprint, stopGen uint64, now time.Time, requireDue bool) {
	if l.prefixWarmupRetries == nil {
		l.prefixWarmupRetries = make(map[string]prefixWarmupRetryState)
	}
	maxRetries := l.prefixWarmupRetryLimit()
	if retry, hasRetry := l.prefixWarmupRetries[modelID]; hasRetry && retry.fp == fp {
		if retry.attempts > maxRetries {
			return
		}
		if requireDue && now.Before(retry.nextRetryAt) {
			return
		}
		if retry.timer != nil {
			retry.timer.Stop()
			retry.timer = nil
		}
		if !requireDue {
			retry.nextRetryAt = time.Time{}
		}
		retry.awaitingIdle = true
		retry.stopGen = stopGen
		l.prefixWarmupRetries[modelID] = retry
		return
	}
	if prev, hasPrev := l.prefixWarmupRetries[modelID]; hasPrev && prev.timer != nil {
		prev.timer.Stop()
	}
	l.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
		fp:           fp,
		attempts:     0,
		awaitingIdle: true,
		stopGen:      stopGen,
	}
}

func (l *Library) takeIdleDeferredPrefixWarmupRetryLocked(modelID string, now time.Time) (prefixWarmupFingerprint, bool) {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.current == nil || !l.current.Available {
		return prefixWarmupFingerprint{}, false
	}
	if l.isUnloadingLocked(modelID) || l.isEngineRestartingLocked(modelID) || l.jobs[modelID] != nil {
		return prefixWarmupFingerprint{}, false
	}
	retry, ok := l.prefixWarmupRetries[modelID]
	if !ok || !retry.awaitingIdle || retry.stopGen != l.stopGen || retry.attempts > l.prefixWarmupRetryLimit() {
		return prefixWarmupFingerprint{}, false
	}
	if now.Before(retry.nextRetryAt) {
		return prefixWarmupFingerprint{}, false
	}
	if !l.canLaunchPrefixWarmupLocked(modelID, retry.fp, true) {
		return prefixWarmupFingerprint{}, false
	}
	retry.awaitingIdle = false
	l.prefixWarmupRetries[modelID] = retry
	return retry.fp, true
}

func (l *Library) notifyPrefixWarmupInvalidated(piModel string) {
	if l != nil && l.onPrefixWarmupInvalidated != nil {
		l.onPrefixWarmupInvalidated(piModel)
	}
}

func (l *Library) notifyPrefixWarmupInvalidatedModels(piModels []string) {
	if l == nil || l.onPrefixWarmupInvalidated == nil || len(piModels) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(piModels))
	for _, piModel := range piModels {
		if _, dup := seen[piModel]; dup {
			continue
		}
		seen[piModel] = struct{}{}
		l.onPrefixWarmupInvalidated(piModel)
	}
}

// invokeHookSafely runs a lifecycle, cancellation, or snapshot callback while
// containing any panic so a throwing callback inside a running supervisor
// cannot skip child event draining, child reaping, or post-transition refresh.
func invokeHookSafely(event, modelID string, fn func()) (panicked bool) {
	if fn == nil {
		return false
	}
	defer func() {
		if r := recover(); r != nil {
			panicked = true
			slog.Error(event, "model", modelID, "panic", redact.Text(fmt.Sprint(r)))
		}
	}()
	fn()
	return false
}

// invokeCancelFuncs invokes every non-nil cancellation function outside l.mu.
// If an earlier cancellation callback panics, remaining cancellations still
// run safely before the original panic propagates to the caller.
func invokeCancelFuncs(cancels []context.CancelFunc) {
	for i, cancel := range cancels {
		if cancel == nil {
			continue
		}
		if i+1 < len(cancels) {
			rest := cancels[i+1:]
			completed := false
			func() {
				defer func() {
					if !completed {
						for _, next := range rest {
							invokeHookSafely("local_models.prefix_warmup_cancel_followup_panic", "", next)
						}
					}
				}()
				cancel()
				completed = true
			}()
		} else {
			cancel()
		}
	}
}

func (l *Library) cancelPrefixWarmup(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	invalidated, cancels := l.cancelPrefixWarmupLocked(modelID)
	l.mu.Unlock()
	invokeCancelFuncs(cancels)
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
}

// cancelPrefixWarmupLocked detaches in-flight warm-ups and clears warmed state
// for modelID under l.mu, returning both the invalidated PiModel selectors and
// the cancellation callbacks for the caller to invoke AFTER releasing l.mu.
func (l *Library) cancelPrefixWarmupLocked(modelID string) ([]string, []context.CancelFunc) {
	if modelID == "" {
		return nil, nil
	}
	var piModels []string
	var cancels []context.CancelFunc
	if fp, ok := l.prefixWarmed[modelID]; ok {
		if fp.PiModel != "" {
			piModels = append(piModels, fp.PiModel)
		}
		delete(l.prefixWarmed, modelID)
	}
	l.clearPrefixWarmupRetryLocked(modelID)
	if active, ok := l.prefixWarmups[modelID]; ok {
		if active.fp.PiModel != "" && !slices.Contains(piModels, active.fp.PiModel) {
			piModels = append(piModels, active.fp.PiModel)
		}
		delete(l.prefixWarmups, modelID)
		if active.cancel != nil {
			cancels = append(cancels, active.cancel)
		}
	}
	cancels = append(cancels, l.takeIdlePreemptLocked(modelID)...)
	if len(piModels) == 0 {
		if l.current != nil {
			for i := range l.current.Models {
				if l.current.Models[i].ID == modelID && l.current.Models[i].PiModel != "" {
					piModels = append(piModels, l.current.Models[i].PiModel)
					break
				}
			}
		} else {
			// Before the first Refresh populates l.current, modelID cannot be
			// mapped to its PiModel key, so cold-startup load/unload/remove
			// fails closed rather than leaving stale on-disk pins behind.
			piModels = append(piModels, "")
		}
	}
	return piModels, cancels
}

func (l *Library) cancelAllPrefixWarmups() {
	l.mu.Lock()
	cancels := l.stopAllPrefixWarmupsLocked()
	l.mu.Unlock()
	invokeCancelFuncs(cancels)
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidated("")
}

// stopAllPrefixWarmupsLocked detaches in-flight warm-up goroutines and clears
// in-memory warm-up state without triggering semantic disk-pin invalidation
// (used directly by Library.Close where model servers keep running across
// Daemon restarts), returning cancellation callbacks to invoke AFTER releasing
// l.mu.
func (l *Library) stopAllPrefixWarmupsLocked() []context.CancelFunc {
	var cancels []context.CancelFunc
	for id, active := range l.prefixWarmups {
		delete(l.prefixWarmups, id)
		if active.cancel != nil {
			cancels = append(cancels, active.cancel)
		}
	}
	for id := range l.idlePreempt {
		cancels = append(cancels, l.takeIdlePreemptLocked(id)...)
	}
	for id := range l.prefixWarmupRetries {
		l.clearPrefixWarmupRetryLocked(id)
	}
	clear(l.prefixWarmed)
	return cancels
}

// PolyStrataWarmupEndpoint returns the loopback endpoint and API key for a loaded PolyStrata model.
func (l *Library) PolyStrataWarmupEndpoint(model string) (baseURL, apiKey string, ok bool) {
	if l == nil || strings.TrimSpace(model) == "" {
		return "", "", false
	}
	l.mu.Lock()
	var modelID, endpointURL, specBaseURL, specAPIKeyFile string
	if l.current != nil && l.current.Available {
		for i := range l.current.Models {
			m := &l.current.Models[i]
			if m.State != "loaded" || !isPolyStrataEngine(m.Engine) {
				continue
			}
			if !sameLocalPiModel(m.PiModel, model) && !strings.EqualFold(strings.TrimSpace(m.ID), strings.TrimSpace(model)) {
				continue
			}
			if m.Endpoint == nil || strings.TrimSpace(m.Endpoint.BaseURL) == "" {
				continue
			}
			modelID, endpointURL = m.ID, m.Endpoint.BaseURL
			for j := range l.specs {
				if sameLocalPiModel(l.specs[j].PiModel, m.PiModel) {
					specBaseURL, specAPIKeyFile = l.specs[j].BaseURL, l.specs[j].APIKeyFile
					break
				}
			}
			break
		}
	}
	l.mu.Unlock()
	if endpointURL == "" {
		return "", "", false
	}
	toolStateDir := ""
	if tool := l.currentTool(); tool != nil {
		toolStateDir = tool.StateDirectory
	}
	apiKey = resolveWarmupEndpointAPIKey(toolStateDir, modelID, endpointURL, specBaseURL, specAPIKeyFile)
	return endpointURL, apiKey, true
}

// HostRAMBytes returns the latest reported host total RAM in bytes.
func (l *Library) HostRAMBytes() uint64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || l.current.Host == nil {
		return 0
	}
	return l.current.Host.RamTotalBytes
}

func (l *Library) notifyBeforeModelTeardown() {
	if l != nil && l.beforeModelTeardown != nil {
		l.beforeModelTeardown()
	}
}
