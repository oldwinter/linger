package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// LocalAiHybridEscalationPolicy controls Mode A local-first smart hybrid cloud
// escalation behavior (default silent Level 1 masking, Level 2 confirmation).
type LocalAiHybridEscalationPolicy struct {
	Enabled             bool   `json:"enabled"`
	CloudPartnerRuntime string `json:"cloud_partner_runtime,omitempty"`
	CloudPartnerModel   string `json:"cloud_partner_model,omitempty"`
	AutoEscalateComplex bool   `json:"auto_escalate_complex"`
	SilentLevel1        bool   `json:"silent_level1"`
}

// LocalAiPolicyState represents the Daemon's active Privacy Airlock policy.
type LocalAiPolicyState struct {
	Mode                   string                         `json:"mode"`
	BlockCategories        []string                       `json:"block_categories"`
	MaxHighRiskBeforeBlock int                            `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool                           `json:"local_classifier_enabled"`
	ClassifierEngine       string                         `json:"classifier_engine,omitempty"`
	NEREndpoint            string                         `json:"ner_endpoint,omitempty"`
	HybridEscalation       *LocalAiHybridEscalationPolicy `json:"hybrid_escalation,omitempty"`
}

// LocalAiClassifierStatus reports the live availability of Engine A (Hot Local LLM)
// and Engine B (Dedicated Lightweight ONNX NER sidecar) without ever cold-loading models.
type LocalAiClassifierStatus struct {
	ActiveEngine    string  `json:"active_engine"`
	HotLLMAvailable bool    `json:"hot_llm_available"`
	HotLLMModel     string  `json:"hot_llm_model,omitempty"`
	NERAvailable    bool    `json:"ner_available"`
	NERModel        string  `json:"ner_model,omitempty"`
	NERBackend      string  `json:"ner_backend,omitempty"`
	NERRSSMB        float64 `json:"ner_rss_mb,omitempty"`
	NEREndpoint     string  `json:"ner_endpoint,omitempty"`
	NERDetail       string  `json:"ner_detail,omitempty"`
}

// LocalAiGlossaryEntry defines one user-protected term masked before cloud escalation.
type LocalAiGlossaryEntry struct {
	Term          string `json:"term"`
	Category      string `json:"category"`
	CaseSensitive bool   `json:"case_sensitive,omitempty"`
	WholeWord     bool   `json:"whole_word,omitempty"`
}

// LocalAiPendingDecision describes a paused outbound cloud request awaiting operator approval.
type LocalAiPendingDecision struct {
	DecisionID   string         `json:"decision_id"`
	SessionID    string         `json:"session_id"`
	Endpoint     string         `json:"endpoint"`
	Reason       string         `json:"reason"`
	EntityCounts map[string]int `json:"entity_counts"`
	Choices      []string       `json:"choices"`
	InFlight     bool           `json:"in_flight,omitempty"`
	CreatedAt    string         `json:"created_at"`
}

// LocalAiAuditEvent records one secret-free Privacy Airlock enforcement event
// so the UI can surface real backend masking and rehydration receipts (including
// secrets read by agent tools) without ever retaining raw sensitive text.
type LocalAiAuditEvent struct {
	ID              string         `json:"id"`
	Timestamp       string         `json:"timestamp"`
	Action          string         `json:"action"`
	Endpoint        string         `json:"endpoint,omitempty"`
	TotalMasked     int            `json:"total_masked"`
	RehydratedCount int            `json:"rehydrated_count"`
	EntityCounts    map[string]int `json:"entity_counts,omitempty"`
	BlockedReason   string         `json:"blocked_reason,omitempty"`
	DecisionChoice  string         `json:"decision_choice,omitempty"`
	RouteFrom       string         `json:"route_from,omitempty"`
	RouteTo         string         `json:"route_to,omitempty"`
	EngineUsed      string         `json:"engine_used,omitempty"`
}

// LocalAiSessionAudit reports aggregate Privacy Airlock statistics without raw sensitive text.
type LocalAiSessionAudit struct {
	SessionID          string         `json:"session_id"`
	TotalRequests      int            `json:"total_requests"`
	PseudonymizedCount int            `json:"pseudonymized_count"`
	BlockedCount       int            `json:"blocked_count"`
	AllowedCount       int            `json:"allowed_count"`
	TotalMasked        int            `json:"total_masked"`
	TotalRehydrated    int            `json:"total_rehydrated"`
	EntityCounts       map[string]int `json:"entity_counts"`
	LastActivity       string         `json:"last_activity"`
}

const (
	maxLocalAiDecisionsLog            = 1024
	maxLocalAiPendingDecisions        = 64
	maxLocalAiOverrides               = 64
	maxLocalAiRecentEvents            = 32
	localAiOverrideTTL                = 5 * time.Minute
	defaultLocalAiDecisionWaitTimeout = 30 * time.Second
	hotOMLXClassifierTimeout          = 1500 * time.Millisecond
	defaultDedicatedNEREndpoint       = "http://127.0.0.1:18421"
	nerEndpointFileName               = "privacy-ner.url"
	nerHealthProbeTimeout             = 250 * time.Millisecond
	nerHealthCacheTTL                 = 3 * time.Second
	maxPrivacyCompareBytes            = 16 * 1024
	maxEscalationBriefBytes           = 64 * 1024
	maxEscalationSnippets             = 16
	maxPendingEscalations             = 32
	pendingEscalationTTL              = 10 * time.Minute
	airlockConfigFileName             = "privacy-airlock.json"
	airlockConfigSchema               = "linger.privacy-airlock/v1"
	maxAirlockConfigBytes             = 256 * 1024
	defaultComputeMeshLoopInterval    = 5 * time.Second
	computeMeshTickTimeout            = 2 * time.Second
)

type storedAirlockConfig struct {
	Schema   string                 `json:"schema"`
	Policy   LocalAiPolicyState     `json:"policy"`
	Glossary []LocalAiGlossaryEntry `json:"glossary"`
}

type approvedDecisionOverride struct {
	decisionID   string
	sessionID    string
	reason       string
	entityCounts map[string]int
	choice       privacy.DecisionChoice
	expiresAt    time.Time
}

type parkedEscalationBrief struct {
	escalationID         string
	sessionID            string
	brief                string
	contextSnippets      []string
	segments             []privacy.BriefScrubSegmentFindings
	targetRuntime        string
	targetModel          string
	reason               string
	channelKind          privacy.EscalationChannelKind
	workspaceRiskWarning bool
	engineUsed           privacy.ClassifierEngine
	expiresAt            time.Time
}

// LocalAiController owns live volatile Privacy Airlock state and Compute Mesh
// runtime controls inside the Local Computer Daemon.
type LocalAiController struct {
	mu                    sync.RWMutex
	computerID            string
	stateDir              string
	meshRouter            *computemesh.MeshRouter
	gameMode              *computemesh.GameModeYieldController
	vault                 *privacy.Vault
	policyEngine          *privacy.PolicyEngine
	detector              *privacy.HybridDetector
	l2Classifier          *hotOMLXClassifier
	nerClassifier         *dedicatedNERSidecarClassifier
	dualClassifier        *privacy.DualClassifier
	sessionID             string
	policy                LocalAiPolicyState
	glossary              []LocalAiGlossaryEntry
	audit                 LocalAiSessionAudit
	recentEvents          []LocalAiAuditEvent
	eventSeq              uint64
	pending               map[string]LocalAiPendingDecision
	pendingOrder          []string
	pendingWaiters        map[string]chan privacy.DecisionChoice
	pendingEscalations    map[string]parkedEscalationBrief
	pendingEscalationOrd  []string
	decisionsLog          map[string]string
	decisionsOrder        []string
	overrides             []approvedDecisionOverride
	decisionSeq           uint64
	decisionWaitTimeout   time.Duration
	hasActiveOperation    func() bool
	localMedia            *LocalMediaService
	externalGateway       *ExternalGatewayService
	localModelsSnapshot   func() *wire.LocalModelsSnapshot
	localModelAuthLookup  func(model wire.LocalModel, baseURL string) (servedModel, apiKey string, ok bool)
	omlxDescriptorPath    string
	onAirlockPolicyChange func()
	displayName           string
	systemTelemetry       SystemTelemetryProvider
	foregroundProbe       func(ctx context.Context) computemesh.ForegroundContext
	onYieldAction         func(computemesh.YieldAction)
	meshLoopInterval      time.Duration
	classifierTimeout     time.Duration
	now                   func() time.Time
}

// NewLocalAiController initializes a LocalAiController with volatile in-memory
// Privacy Airlock storage and Compute Mesh routing/game-mode controllers.
func NewLocalAiController(computerID string) *LocalAiController {
	nowFn := time.Now
	defaultPolicy := LocalAiPolicyState{
		Mode:                   string(privacy.PolicyModeStandard),
		BlockCategories:        []string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"},
		MaxHighRiskBeforeBlock: 0,
		// 24 GB Mac anti-OOM default: L1 deterministic regex + high-entropy +
		// glossary only (<20 MiB RAM, <5 ms, zero GPU). L2 requires explicit
		// opt-in and only runs against an already-loaded ("hot") local model
		// or the lightweight dedicated ONNX NER sidecar.
		LocalClassifierEnabled: false,
		ClassifierEngine:       string(privacy.ClassifierEngineL1Only),
	}
	sessionID := generateOpaqueAirlockSessionID()
	ctrl := &LocalAiController{
		computerID: computerID,
		meshRouter: computemesh.NewMeshRouter(computemesh.RouterConfig{
			Now: nowFn,
		}),
		gameMode: computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
			Enabled: true,
			Now:     nowFn,
		}),
		vault: privacy.NewVault(privacy.VaultConfig{
			Clock: nowFn,
		}),
		policyEngine: privacy.NewPolicyEngine(toPrivacyPolicyConfig(defaultPolicy)),
		detector: privacy.NewHybridDetector(privacy.DetectorConfig{
			EnableHighEntropy: true,
		}),
		sessionID: sessionID,
		policy:    defaultPolicy,
		glossary:  []LocalAiGlossaryEntry{},
		audit: LocalAiSessionAudit{
			SessionID:    sessionID,
			EntityCounts: map[string]int{},
			LastActivity: nowFn().UTC().Format(time.RFC3339),
		},
		pending:            map[string]LocalAiPendingDecision{},
		pendingWaiters:     map[string]chan privacy.DecisionChoice{},
		pendingEscalations: map[string]parkedEscalationBrief{},
		decisionsLog:       map[string]string{},
		classifierTimeout:  hotOMLXClassifierTimeout,
		now:                nowFn,
	}
	ctrl.l2Classifier = &hotOMLXClassifier{controller: ctrl}
	ctrl.nerClassifier = &dedicatedNERSidecarClassifier{controller: ctrl}
	ctrl.dualClassifier = privacy.NewDualClassifier(privacy.ClassifierEngineL1Only, ctrl.l2Classifier, ctrl.nerClassifier)
	return ctrl
}

func generateOpaqueAirlockSessionID() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("airlock-%d", time.Now().UnixNano())
	}
	return "airlock-" + hex.EncodeToString(buf[:])
}

// AirlockConfig returns the live Privacy Airlock configuration backed by this
// controller's PolicyEngine, HybridDetector, Vault, AuditSink, and authenticated
// DecisionResolver.
func (c *LocalAiController) AirlockConfig() *privacy.AirlockConfig {
	if c == nil {
		return nil
	}
	return &privacy.AirlockConfig{
		Detector:         c.detector,
		Policy:           c.policyEngine,
		Vault:            c.vault,
		AuditSink:        c,
		DecisionResolver: c.resolveBlockedDecision,
		SessionIDFunc:    func(*http.Request) string { return c.activeSessionID() },
		Clock:            c.now,
	}
}

// AirlockActive reports whether Privacy Airlock enforcement is currently enabled
// (policy mode is not "off").
func (c *LocalAiController) AirlockActive() bool {
	if c == nil {
		return false
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.policy.Mode != string(privacy.PolicyModeOff)
}

// SetOnAirlockPolicyChange registers an asynchronous callback invoked after
// updatePolicy commits so ModelSource can reconcile its BYOK proxy state without
// ever holding c.mu.
func (c *LocalAiController) SetOnAirlockPolicyChange(fn func()) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.onAirlockPolicyChange = fn
	c.mu.Unlock()
}

// SetLocalModelsSnapshotter attaches a read-only LocalModelsSnapshot reader for
// the 24 GB hot-oMLX-only L2 privacy classifier guard.
func (c *LocalAiController) SetLocalModelsSnapshotter(fn func() *wire.LocalModelsSnapshot) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.localModelsSnapshot = fn
	c.mu.Unlock()
}

// SetLocalModelAuthResolver attaches an optional loopback model auth resolver
// (e.g. localmodels.BackendAuthProvider.LookupProbeAuth) for L2 classifier requests.
func (c *LocalAiController) SetLocalModelAuthResolver(fn func(model wire.LocalModel, baseURL string) (servedModel, apiKey string, ok bool)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.localModelAuthLookup = fn
	c.mu.Unlock()
}

// SetOMLXDescriptorPath overrides the omlx-runtime.json descriptor path used by
// the hot oMLX L2 privacy classifier when resolving Bearer credentials.
func (c *LocalAiController) SetOMLXDescriptorPath(descriptorPath string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.omlxDescriptorPath = strings.TrimSpace(descriptorPath)
	c.mu.Unlock()
}

// SetDecisionWaitTimeout configures how long a blocked outbound request waits
// in-flight for an authenticated owner decision before returning HTTP 403.
// A zero or negative duration disables in-flight waiting.
func (c *LocalAiController) SetDecisionWaitTimeout(timeout time.Duration) {
	if c == nil {
		return
	}
	if timeout < 0 {
		timeout = 0
	}
	c.mu.Lock()
	c.decisionWaitTimeout = timeout
	c.mu.Unlock()
}

// SetHasActiveOperation attaches a read-only predicate reporting whether the
// Daemon currently has at least one active Agent Operation. When set, in-flight
// decision holds only engage during active Operations.
func (c *LocalAiController) SetHasActiveOperation(fn func() bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.hasActiveOperation = fn
	c.mu.Unlock()
}

// SetStateDir binds a private state directory for persisting non-secret Privacy
// Airlock policy and glossary configuration across Daemon restarts. Raw vault
// mappings remain strictly volatile in RAM and are never written to disk.
func (c *LocalAiController) SetStateDir(stateDir string) {
	if c == nil {
		return
	}
	trimmed := strings.TrimSpace(stateDir)
	c.mu.Lock()
	c.stateDir = trimmed
	c.mu.Unlock()
	if trimmed == "" {
		return
	}
	c.loadPersistedAirlockConfig(trimmed)
}

func (c *LocalAiController) loadPersistedAirlockConfig(stateDir string) {
	path := filepath.Join(stateDir, airlockConfigFileName)
	raw, err := privatefs.ReadFile(path, maxAirlockConfigBytes)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Warn("privacy_airlock.config_load_failed", "error", err)
		}
		return
	}
	var stored storedAirlockConfig
	if err := json.Unmarshal(raw, &stored); err != nil {
		slog.Warn("privacy_airlock.config_parse_failed", "error", err)
		return
	}
	c.mu.Lock()
	if validPrivacyPolicyMode(strings.TrimSpace(stored.Policy.Mode)) {
		c.policy.Mode = strings.TrimSpace(stored.Policy.Mode)
		if stored.Policy.BlockCategories != nil {
			c.policy.BlockCategories = append([]string(nil), stored.Policy.BlockCategories...)
		}
		if stored.Policy.MaxHighRiskBeforeBlock >= 0 {
			c.policy.MaxHighRiskBeforeBlock = stored.Policy.MaxHighRiskBeforeBlock
		}
		engine := privacy.NormalizeClassifierEngine(stored.Policy.ClassifierEngine, stored.Policy.LocalClassifierEnabled)
		c.policy.ClassifierEngine = string(engine)
		c.policy.LocalClassifierEnabled = engine != privacy.ClassifierEngineL1Only
		if trimmedNER := strings.TrimSpace(stored.Policy.NEREndpoint); trimmedNER != "" && isLoopbackEndpointURL(trimmedNER) {
			c.policy.NEREndpoint = trimmedNER
		}
		if stored.Policy.HybridEscalation != nil {
			copied := *stored.Policy.HybridEscalation
			c.policy.HybridEscalation = &copied
		}
		c.policyEngine.UpdateConfig(toPrivacyPolicyConfig(c.policy))
		c.syncClassifierLocked()
	}
	if stored.Glossary != nil {
		c.glossary = append([]LocalAiGlossaryEntry(nil), stored.Glossary...)
		c.detector.SetGlossary(toPrivacyGlossaryEntries(c.glossary))
	}
	c.mu.Unlock()
}

func (c *LocalAiController) persistAirlockConfigSnapshot(stateDir string, policy LocalAiPolicyState, glossary []LocalAiGlossaryEntry) {
	if strings.TrimSpace(stateDir) == "" {
		return
	}
	payload := storedAirlockConfig{
		Schema:   airlockConfigSchema,
		Policy:   policy,
		Glossary: glossary,
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		slog.Warn("privacy_airlock.config_marshal_failed", "error", err)
		return
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(filepath.Join(stateDir, airlockConfigFileName), encoded, false); err != nil {
		slog.Warn("privacy_airlock.config_persist_failed", "error", err)
	}
}

func toPrivacyGlossaryEntries(entries []LocalAiGlossaryEntry) []privacy.GlossaryEntry {
	privacyEntries := make([]privacy.GlossaryEntry, 0, len(entries))
	for _, entry := range entries {
		term := strings.TrimSpace(entry.Term)
		if term == "" {
			continue
		}
		cat := privacy.EntityCategory(strings.ToUpper(strings.TrimSpace(entry.Category)))
		if cat == "" {
			cat = privacy.CategoryCustomTerm
		}
		privacyEntries = append(privacyEntries, privacy.GlossaryEntry{
			Term:          term,
			Category:      cat,
			CaseSensitive: entry.CaseSensitive,
			WholeWord:     entry.WholeWord,
		})
	}
	return privacyEntries
}

func (c *LocalAiController) activeSessionID() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.sessionID
}

// Record implements privacy.AuditSink, updating aggregate metadata and entity
// category counts atomically without ever storing raw sensitive values.
func (c *LocalAiController) Record(record privacy.AuditRecord) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.audit.TotalRequests++
	switch record.Action {
	case privacy.ActionPseudonymize:
		c.audit.PseudonymizedCount++
	case privacy.ActionBlock:
		c.audit.BlockedCount++
	case privacy.ActionAllow:
		c.audit.AllowedCount++
	}
	c.audit.TotalMasked += record.TotalEntities
	c.audit.TotalRehydrated += record.RehydratedCount
	if c.audit.EntityCounts == nil {
		c.audit.EntityCounts = map[string]int{}
	}
	for cat, count := range record.EntityCounts {
		if count > 0 {
			c.audit.EntityCounts[string(cat)] += count
		}
	}
	ts := record.Timestamp
	if ts.IsZero() {
		ts = c.now()
	}
	tsUTC := ts.UTC().Format(time.RFC3339)
	c.audit.LastActivity = tsUTC

	if record.TotalEntities > 0 || record.RehydratedCount > 0 || record.Action == privacy.ActionBlock {
		evID := strings.TrimSpace(record.ID)
		if evID == "" {
			c.eventSeq++
			evID = fmt.Sprintf("airlock-ev-%d-%d", ts.UnixMilli(), c.eventSeq)
		}
		var counts map[string]int
		if len(record.EntityCounts) > 0 {
			counts = make(map[string]int, len(record.EntityCounts))
			for cat, count := range record.EntityCounts {
				if count > 0 {
					counts[string(cat)] = count
				}
			}
		}
		ev := LocalAiAuditEvent{
			ID:              evID,
			Timestamp:       tsUTC,
			Action:          string(record.Action),
			Endpoint:        strings.TrimSpace(record.Endpoint),
			TotalMasked:     record.TotalEntities,
			RehydratedCount: record.RehydratedCount,
			EntityCounts:    counts,
			BlockedReason:   strings.TrimSpace(record.BlockedReason),
			DecisionChoice:  string(record.DecisionChoice),
		}
		if len(c.recentEvents) >= maxLocalAiRecentEvents {
			copy(c.recentEvents, c.recentEvents[1:])
			c.recentEvents[len(c.recentEvents)-1] = ev
		} else {
			c.recentEvents = append(c.recentEvents, ev)
		}
	}
}

func (c *LocalAiController) resolveBlockedDecision(ctx context.Context, sessionID string, decision privacy.PolicyDecision) privacy.DecisionChoice {
	c.mu.Lock()
	waitTimeout := c.decisionWaitTimeout
	hasActiveOp := c.hasActiveOperation
	c.mu.Unlock()

	activeOp := true
	if waitTimeout > 0 && hasActiveOp != nil {
		activeOp = hasActiveOp()
	}

	c.mu.Lock()

	now := c.now()
	c.pruneExpiredOverridesLocked(now)

	// Consume a matching single-use authenticated owner override if one was
	// explicitly approved via submit_decision for this session and block reason.
	for i, ov := range c.overrides {
		if ov.sessionID != sessionID {
			continue
		}
		if !overrideCoversDecision(ov, decision) {
			continue
		}
		c.overrides = append(c.overrides[:i], c.overrides[i+1:]...)
		c.mu.Unlock()
		return ov.choice
	}

	c.decisionSeq++
	decisionID := fmt.Sprintf("dec-%d-%d", now.UnixMilli(), c.decisionSeq)
	endpoint, _ := privacy.AuditEndpointFromContext(ctx)
	counts := make(map[string]int, len(decision.CategoryCounts))
	for cat, count := range decision.CategoryCounts {
		counts[string(cat)] = count
	}
	choices := make([]string, 0, len(decision.AllowedChoices))
	for _, ch := range decision.AllowedChoices {
		choices = append(choices, string(ch))
	}

	for len(c.pending) >= maxLocalAiPendingDecisions && len(c.pendingOrder) > 0 {
		oldest := c.pendingOrder[0]
		c.pendingOrder[0] = ""
		c.pendingOrder = c.pendingOrder[1:]
		delete(c.pending, oldest)
		if ch, ok := c.pendingWaiters[oldest]; ok {
			delete(c.pendingWaiters, oldest)
			close(ch)
		}
	}

	waitTimeout = c.decisionWaitTimeout
	shouldWait := waitTimeout > 0 && activeOp

	var waitCh chan privacy.DecisionChoice
	if shouldWait {
		waitCh = make(chan privacy.DecisionChoice, 1)
		if c.pendingWaiters == nil {
			c.pendingWaiters = map[string]chan privacy.DecisionChoice{}
		}
		c.pendingWaiters[decisionID] = waitCh
	}

	c.pending[decisionID] = LocalAiPendingDecision{
		DecisionID:   decisionID,
		SessionID:    sessionID,
		Endpoint:     endpoint,
		Reason:       decision.Reason,
		EntityCounts: counts,
		Choices:      choices,
		InFlight:     shouldWait,
		CreatedAt:    now.UTC().Format(time.RFC3339),
	}
	c.pendingOrder = append(c.pendingOrder, decisionID)
	c.audit.LastActivity = now.UTC().Format(time.RFC3339)
	c.mu.Unlock()

	if !shouldWait {
		return ""
	}

	timer := time.NewTimer(waitTimeout)
	defer timer.Stop()
	select {
	case choice, ok := <-waitCh:
		if !ok {
			return ""
		}
		return choice
	case <-ctx.Done():
		return c.cancelPendingWaiter(decisionID, waitCh)
	case <-timer.C:
		return c.cancelPendingWaiter(decisionID, waitCh)
	}
}

func (c *LocalAiController) cancelPendingWaiter(decisionID string, waitCh chan privacy.DecisionChoice) privacy.DecisionChoice {
	c.mu.Lock()
	defer c.mu.Unlock()
	if cur, ok := c.pendingWaiters[decisionID]; ok && cur == waitCh {
		delete(c.pendingWaiters, decisionID)
	}
	select {
	case choice, ok := <-waitCh:
		if ok && choice != "" {
			return choice
		}
	default:
	}
	if pending, exists := c.pending[decisionID]; exists {
		pending.InFlight = false
		c.pending[decisionID] = pending
	}
	return ""
}

func (c *LocalAiController) pruneExpiredOverridesLocked(now time.Time) {
	if len(c.overrides) == 0 {
		return
	}
	kept := c.overrides[:0]
	for _, ov := range c.overrides {
		if !now.After(ov.expiresAt) {
			kept = append(kept, ov)
		}
	}
	for i := len(kept); i < len(c.overrides); i++ {
		c.overrides[i] = approvedDecisionOverride{}
	}
	c.overrides = kept
}

func overrideCoversDecision(ov approvedDecisionOverride, decision privacy.PolicyDecision) bool {
	if ov.reason != decision.Reason {
		return false
	}
	for _, f := range decision.BlockedFindings {
		if ov.entityCounts[string(f.Category)] <= 0 {
			return false
		}
	}
	return true
}

func toPrivacyPolicyConfig(state LocalAiPolicyState) privacy.PolicyConfig {
	blockCats := make([]privacy.EntityCategory, 0, len(state.BlockCategories))
	for _, raw := range state.BlockCategories {
		cat := privacy.EntityCategory(strings.ToUpper(strings.TrimSpace(raw)))
		if cat != "" {
			blockCats = append(blockCats, cat)
		}
	}
	return privacy.PolicyConfig{
		Mode:                        privacy.PolicyMode(state.Mode),
		BlockCategories:             blockCats,
		MaxHighRiskBeforeBlock:      state.MaxHighRiskBeforeBlock,
		PseudonymizeUnknownCategory: true,
	}
}

func validPrivacyPolicyMode(mode string) bool {
	switch privacy.PolicyMode(mode) {
	case privacy.PolicyModeOff, privacy.PolicyModeStandard, privacy.PolicyModeStrict, privacy.PolicyModePermissive:
		return true
	default:
		return false
	}
}

func validPrivacyDecisionChoice(choice string) bool {
	switch privacy.DecisionChoice(choice) {
	case privacy.DecisionPseudonymizeAndSend, privacy.DecisionFallbackLocal, privacy.DecisionAbort:
		return true
	default:
		return false
	}
}

// hotOMLXClassifier invokes the loopback L2 local privacy classifier ONLY when
// an already-loaded ("hot") loopback model is resident in RAM (preferring engine
// "omlx"). It NEVER triggers a cold model load.
type hotOMLXClassifier struct {
	controller *LocalAiController

	mu         sync.Mutex
	cachedURL  string
	cachedMod  string
	cachedKey  string
	cachedWait time.Duration
	client     *privacy.LocalClassifierClient
}

func (h *hotOMLXClassifier) status() (baseURL, modelName string, available bool) {
	if h == nil || h.controller == nil {
		return "", "", false
	}
	h.controller.mu.RLock()
	snapFn := h.controller.localModelsSnapshot
	h.controller.mu.RUnlock()
	if snapFn == nil {
		return "", "", false
	}
	_, baseURL, modelName, available = selectHotLoopbackClassifierModel(snapFn())
	return baseURL, modelName, available
}

func (h *hotOMLXClassifier) Classify(ctx context.Context, text string) ([]privacy.Finding, error) {
	if h == nil || h.controller == nil || strings.TrimSpace(text) == "" {
		return nil, nil
	}
	h.controller.mu.RLock()
	snapFn := h.controller.localModelsSnapshot
	authFn := h.controller.localModelAuthLookup
	explicitDescPath := h.controller.omlxDescriptorPath
	extGateway := h.controller.externalGateway
	stateDir := h.controller.stateDir
	timeout := h.controller.classifierTimeout
	h.controller.mu.RUnlock()

	if snapFn == nil {
		return nil, privacy.ErrClassifierUnavailable
	}
	row, baseURL, modelName, ok := selectHotLoopbackClassifierModel(snapFn())
	if !ok {
		// 24 GB Mac anti-OOM guard: never cold-load a model just to classify a cloud prompt.
		return nil, privacy.ErrClassifierUnavailable
	}
	modelName, apiKey := resolveHotClassifierAuth(row, baseURL, modelName, authFn, explicitDescPath, extGateway, stateDir)
	if timeout <= 0 {
		timeout = hotOMLXClassifierTimeout
	}
	client, err := h.clientFor(baseURL, modelName, apiKey, timeout)
	if err != nil {
		return nil, err
	}
	return client.Classify(ctx, text)
}

func (h *hotOMLXClassifier) clientFor(baseURL, modelName, apiKey string, timeout time.Duration) (*privacy.LocalClassifierClient, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.client != nil && h.cachedURL == baseURL && h.cachedMod == modelName && h.cachedKey == apiKey && h.cachedWait == timeout {
		return h.client, nil
	}
	client, err := privacy.NewLocalClassifierClient(privacy.LocalClassifierConfig{
		BaseURL: baseURL,
		Model:   modelName,
		APIKey:  apiKey,
		Timeout: timeout,
	})
	if err != nil {
		return nil, err
	}
	h.cachedURL = baseURL
	h.cachedMod = modelName
	h.cachedKey = apiKey
	h.cachedWait = timeout
	h.client = client
	return client, nil
}

// dedicatedNERSidecarClassifier connects to the lightweight loopback Python/ONNX
// PII/NER sidecar (GLiNER Multi-PII or Piiranha ONNX) discovered via
// policy.NEREndpoint, <stateDir>/privacy-ner.url, or http://127.0.0.1:18421.
type dedicatedNERSidecarClassifier struct {
	controller *LocalAiController

	mu            sync.Mutex
	cachedURL     string
	client        *privacy.DedicatedNERClient
	healthURL     string
	healthChecked time.Time
	healthInfo    privacy.NERHealthInfo
}

func (d *dedicatedNERSidecarClassifier) resolveEndpoint() string {
	if d == nil || d.controller == nil {
		return defaultDedicatedNEREndpoint
	}
	d.controller.mu.RLock()
	configured := strings.TrimSpace(d.controller.policy.NEREndpoint)
	stateDir := d.controller.stateDir
	d.controller.mu.RUnlock()

	if configured != "" && isLoopbackEndpointURL(configured) {
		return configured
	}
	if stateDir != "" {
		if raw, err := privatefs.ReadFile(filepath.Join(stateDir, nerEndpointFileName), 4096); err == nil {
			if candidate := strings.TrimSpace(string(raw)); candidate != "" && isLoopbackEndpointURL(candidate) {
				return candidate
			}
		}
	}
	return defaultDedicatedNEREndpoint
}

func (d *dedicatedNERSidecarClassifier) invalidateHealthCache() {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.healthChecked = time.Time{}
	d.mu.Unlock()
}

func (d *dedicatedNERSidecarClassifier) clientFor(endpoint string) (*privacy.DedicatedNERClient, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.client != nil && d.cachedURL == endpoint {
		return d.client, nil
	}
	client, err := privacy.NewDedicatedNERClient(privacy.DedicatedNERConfig{
		BaseURL: endpoint,
	})
	if err != nil {
		return nil, err
	}
	d.cachedURL = endpoint
	d.client = client
	return client, nil
}

func (d *dedicatedNERSidecarClassifier) health(ctx context.Context, forceRefresh bool) privacy.NERHealthInfo {
	endpoint := d.resolveEndpoint()
	now := time.Now()
	if d.controller != nil && d.controller.now != nil {
		now = d.controller.now()
	}

	if !forceRefresh {
		d.mu.Lock()
		if d.healthURL == endpoint && !d.healthChecked.IsZero() && now.Sub(d.healthChecked) < nerHealthCacheTTL {
			info := d.healthInfo
			d.mu.Unlock()
			return info
		}
		d.mu.Unlock()
	}

	client, err := d.clientFor(endpoint)
	if err != nil {
		info := privacy.NERHealthInfo{
			Ready:      false,
			Endpoint:   endpoint,
			Detail:     err.Error(),
			Configured: false,
		}
		d.mu.Lock()
		d.healthURL = endpoint
		d.healthChecked = now
		d.healthInfo = info
		d.mu.Unlock()
		return info
	}

	probeCtx, cancel := context.WithTimeout(ctx, nerHealthProbeTimeout)
	defer cancel()
	info, err := client.Health(probeCtx)
	info.Endpoint = endpoint
	if err != nil {
		info.Ready = false
		if info.Detail == "" {
			info.Detail = "sidecar unreachable"
		}
	}
	d.mu.Lock()
	d.healthURL = endpoint
	d.healthChecked = now
	d.healthInfo = info
	d.mu.Unlock()
	return info
}

func (d *dedicatedNERSidecarClassifier) Classify(ctx context.Context, text string) ([]privacy.Finding, error) {
	if d == nil || strings.TrimSpace(text) == "" {
		return nil, nil
	}
	endpoint := d.resolveEndpoint()
	client, err := d.clientFor(endpoint)
	if err != nil {
		return nil, privacy.ErrClassifierUnavailable
	}
	findings, err := client.Classify(ctx, text)
	if err != nil {
		var netErr *net.OpError
		if errors.As(err, &netErr) {
			return nil, privacy.ErrClassifierUnavailable
		}
		return nil, err
	}
	return findings, nil
}

func (c *LocalAiController) syncClassifierLocked() {
	engine := privacy.NormalizeClassifierEngine(c.policy.ClassifierEngine, c.policy.LocalClassifierEnabled)
	c.policy.ClassifierEngine = string(engine)
	c.policy.LocalClassifierEnabled = engine != privacy.ClassifierEngineL1Only
	if c.dualClassifier != nil {
		c.dualClassifier.SetEngine(engine)
	}
	if engine == privacy.ClassifierEngineL1Only {
		c.detector.SetLocalClassifier(nil)
	} else {
		c.detector.SetLocalClassifier(c.dualClassifier)
	}
}

func selectHotLoopbackClassifierModel(snap *wire.LocalModelsSnapshot) (selected *wire.LocalModel, baseURL, modelName string, ok bool) {
	if snap == nil || !snap.Available || len(snap.Models) == 0 {
		return nil, "", "", false
	}
	var fallbackRow *wire.LocalModel
	var fallbackURL, fallbackModel string
	for i := range snap.Models {
		row := &snap.Models[i]
		if row.State != "loaded" || row.Endpoint == nil {
			continue
		}
		rawURL := strings.TrimSpace(row.Endpoint.BaseURL)
		if !isLoopbackEndpointURL(rawURL) {
			continue
		}
		served := servedModelNameForRow(row)
		if strings.EqualFold(strings.TrimSpace(row.Engine), localmodels.EngineOMLX) {
			return row, rawURL, served, true
		}
		if fallbackURL == "" {
			fallbackRow = row
			fallbackURL = rawURL
			fallbackModel = served
		}
	}
	if fallbackURL != "" {
		return fallbackRow, fallbackURL, fallbackModel, true
	}
	return nil, "", "", false
}

func servedModelNameForRow(row *wire.LocalModel) string {
	if row == nil {
		return "privacy-classifier"
	}
	if normalized := localmodels.NormalizeLocalPiModel(row.PiModel); normalized != "" {
		if _, served, ok := strings.Cut(normalized, "/"); ok && strings.TrimSpace(served) != "" {
			return strings.TrimSpace(served)
		}
	}
	// Managed oMLX rows encode "/" as "--" in row.ID (wireID), while row.Name
	// carries the served model ID expected by /v1/chat/completions.
	if strings.EqualFold(strings.TrimSpace(row.Engine), localmodels.EngineOMLX) {
		if name := strings.TrimSpace(row.Name); name != "" {
			return name
		}
	}
	if id := strings.TrimSpace(row.ID); id != "" {
		return id
	}
	if name := strings.TrimSpace(row.Name); name != "" {
		return name
	}
	return "privacy-classifier"
}

const (
	maxHotClassifierDescriptorBytes = 64 << 10
	maxHotClassifierAPIKeyFileBytes = 4 << 10
)

func resolveHotClassifierAuth(
	row *wire.LocalModel,
	baseURL, modelName string,
	authFn func(model wire.LocalModel, baseURL string) (servedModel, apiKey string, ok bool),
	explicitDescPath string,
	extGateway *ExternalGatewayService,
	stateDir string,
) (string, string) {
	served := modelName
	if authFn != nil && row != nil {
		if reqModel, key, found := authFn(*row, baseURL); found {
			if trimmed := strings.TrimSpace(reqModel); trimmed != "" {
				served = trimmed
			}
			if trimmedKey := strings.TrimSpace(key); trimmedKey != "" {
				return served, trimmedKey
			}
		}
	}

	envLookup := func(key string) string {
		if extGateway != nil && len(extGateway.env) > 0 {
			if v := strings.TrimSpace(extGateway.env[key]); v != "" {
				return v
			}
		}
		return strings.TrimSpace(os.Getenv(key))
	}

	descPath := strings.TrimSpace(explicitDescPath)
	if descPath == "" && extGateway != nil && strings.TrimSpace(extGateway.stateDir) != "" {
		descPath = filepath.Join(filepath.Clean(extGateway.stateDir), "local-models", "omlx-runtime.json")
	}
	if descPath == "" && strings.TrimSpace(stateDir) != "" {
		descPath = filepath.Join(filepath.Clean(stateDir), "local-models", "omlx-runtime.json")
	}
	if descPath == "" {
		for _, envKey := range []string{"LINGER_OMLX_DESCRIPTOR_FILE", "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE", "OMLX_RUNTIME_DESCRIPTOR_FILE"} {
			if candidate := envLookup(envKey); candidate != "" {
				descPath = candidate
				break
			}
		}
	}

	if descPath != "" {
		if desc, ok := readHotOMLXRuntimeDescriptor(descPath); ok && sameLoopbackOrigin(baseURL, desc.BaseURL) {
			if served == "" || (row != nil && served == strings.TrimSpace(row.ID) && desc.ChatModel != "" && strings.Contains(served, "--")) {
				served = desc.ChatModel
			}
			if desc.APIKey != "" {
				return served, desc.APIKey
			}
		}
	}

	if row != nil && strings.EqualFold(strings.TrimSpace(row.Engine), localmodels.EngineOMLX) {
		for _, envKey := range []string{localmodels.OMLXAPIKeyEnvKey, "OMLX_API_KEY"} {
			if key := envLookup(envKey); key != "" && !strings.ContainsAny(key, "\r\n\x00") {
				return served, key
			}
		}
		for _, fileEnvKey := range []string{localmodels.OMLXAPIKeyFileEnvKey, "OMLX_API_KEY_FILE"} {
			if p := envLookup(fileEnvKey); p != "" {
				if key := readPrivateClassifierKeyFile(p); key != "" {
					return served, key
				}
			}
		}
	}
	return served, ""
}

func readHotOMLXRuntimeDescriptor(descPath string) (localmodels.OMLXRuntimeDescriptor, bool) {
	info, err := os.Lstat(descPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxHotClassifierDescriptorBytes {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	raw, err := os.ReadFile(descPath)
	if err != nil || len(raw) == 0 || len(raw) > maxHotClassifierDescriptorBytes {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	var desc localmodels.OMLXRuntimeDescriptor
	if err := json.Unmarshal(raw, &desc); err != nil || desc.Version != 1 {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	desc.BaseURL = strings.TrimSpace(desc.BaseURL)
	if !isLoopbackEndpointURL(desc.BaseURL) {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	desc.APIKey = strings.TrimSpace(desc.APIKey)
	if strings.ContainsAny(desc.APIKey, "\r\n\x00") {
		desc.APIKey = ""
	}
	if desc.APIKey == "" && strings.TrimSpace(desc.APIKeyFile) != "" {
		desc.APIKey = readPrivateClassifierKeyFile(strings.TrimSpace(desc.APIKeyFile))
	}
	desc.ChatModel = strings.TrimSpace(desc.ChatModel)
	desc.DecisionModel = strings.TrimSpace(desc.DecisionModel)
	return desc, true
}

func readPrivateClassifierKeyFile(filePath string) string {
	if strings.ContainsAny(filePath, "\r\n\x00") {
		return ""
	}
	info, err := os.Lstat(filePath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxHotClassifierAPIKeyFileBytes {
		return ""
	}
	raw, err := os.ReadFile(filePath)
	if err != nil || len(raw) == 0 || len(raw) > maxHotClassifierAPIKeyFileBytes {
		return ""
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return ""
	}
	return trimmed
}

func sameLoopbackOrigin(leftRaw, rightRaw string) bool {
	left, errL := url.Parse(strings.TrimSpace(leftRaw))
	right, errR := url.Parse(strings.TrimSpace(rightRaw))
	if errL != nil || errR != nil || left.Host == "" || right.Host == "" {
		return false
	}
	if !strings.EqualFold(left.Scheme, right.Scheme) {
		return false
	}
	effectivePort := func(u *url.URL) string {
		if p := u.Port(); p != "" {
			return p
		}
		if strings.EqualFold(u.Scheme, "https") {
			return "443"
		}
		return "80"
	}
	if effectivePort(left) != effectivePort(right) {
		return false
	}
	normHost := func(h string) string {
		h = strings.TrimRight(strings.ToLower(strings.TrimSpace(h)), ".")
		return strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	}
	lh := normHost(left.Hostname())
	rh := normHost(right.Hostname())
	if lh == rh {
		return true
	}
	isV4Local := func(h string) bool { return h == "127.0.0.1" || h == "localhost" }
	return isV4Local(lh) && isV4Local(rh)
}

func isLoopbackEndpointURL(rawURL string) bool {
	if rawURL == "" {
		return false
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return false
	}
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(parsed.Hostname())), ".")
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// Vault exposes the volatile in-memory pseudonymization vault for BYOK proxy wiring.
func (c *LocalAiController) Vault() *privacy.Vault {
	return c.vault
}

// MeshRouter exposes the multi-host Compute Mesh router.
func (c *LocalAiController) MeshRouter() *computemesh.MeshRouter {
	return c.meshRouter
}

// GameModeController exposes the GPU Game-Mode Auto-Yield controller.
func (c *LocalAiController) GameModeController() *computemesh.GameModeYieldController {
	return c.gameMode
}

// SetLocalMedia attaches the Daemon's LocalMediaService so lightweight status
// and preset queries can be answered over local_ai_control without carrying
// large image bytes inside the 4 MiB WebSocket frame.
func (c *LocalAiController) SetLocalMedia(svc *LocalMediaService) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.localMedia = svc
}

// SetExternalGateway attaches the Daemon's orthogonal local gateway service so
// local_gateway_* commands execute over local_ai_control.
func (c *LocalAiController) SetExternalGateway(svc *ExternalGatewayService) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.externalGateway = svc
}

// SetDisplayName configures the human-readable display name advertised when
// this Local Computer registers itself in the Compute Mesh routing table.
func (c *LocalAiController) SetDisplayName(name string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.displayName = strings.TrimSpace(name)
	c.mu.Unlock()
}

// SetSystemTelemetry attaches the host SystemTelemetryProvider sampled by the
// periodic Compute Mesh peer heartbeat and Game-Mode Auto-Yield loop.
func (c *LocalAiController) SetSystemTelemetry(provider SystemTelemetryProvider) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.systemTelemetry = provider
	c.mu.Unlock()
}

// SetForegroundProbe overrides the OS foreground workload probe used by the
// Game-Mode Auto-Yield loop (primarily for deterministic testing).
func (c *LocalAiController) SetForegroundProbe(fn func(ctx context.Context) computemesh.ForegroundContext) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.foregroundProbe = fn
	c.mu.Unlock()
}

// SetOnYieldAction registers an optional callback invoked off-lock whenever
// GameModeYieldController emits a non-noop transition action.
func (c *LocalAiController) SetOnYieldAction(fn func(computemesh.YieldAction)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.onYieldAction = fn
	c.mu.Unlock()
}

// SetComputeMeshLoopInterval overrides the polling cadence of RunComputeMeshLoop.
func (c *LocalAiController) SetComputeMeshLoopInterval(interval time.Duration) {
	if c == nil || interval <= 0 {
		return
	}
	c.mu.Lock()
	c.meshLoopInterval = interval
	c.mu.Unlock()
}

// RunComputeMeshLoop periodically refreshes this host's local Compute Mesh peer
// registration (telemetry + loaded oMLX/local models) and evaluates Game-Mode
// Auto-Yield pressure until ctx is cancelled.
func (c *LocalAiController) RunComputeMeshLoop(ctx context.Context) {
	if c == nil || ctx == nil || ctx.Err() != nil {
		return
	}
	c.mu.RLock()
	interval := c.meshLoopInterval
	c.mu.RUnlock()
	if interval <= 0 {
		interval = defaultComputeMeshLoopInterval
	}

	c.RefreshComputeMeshOnce(ctx)
	if ctx.Err() != nil {
		return
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if ctx.Err() != nil {
				return
			}
			c.RefreshComputeMeshOnce(ctx)
		}
	}
}

// RefreshComputeMeshOnce performs one bounded, off-lock refresh of the local
// Compute Mesh peer entry and one GameModeYieldController evaluation pass.
func (c *LocalAiController) RefreshComputeMeshOnce(ctx context.Context) (computemesh.PeerNode, computemesh.YieldAction) {
	if c == nil {
		return computemesh.PeerNode{}, computemesh.YieldAction{Kind: computemesh.YieldActionNone}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return computemesh.PeerNode{}, computemesh.YieldAction{Kind: computemesh.YieldActionNone}
	}

	c.mu.RLock()
	computerID := strings.TrimSpace(c.computerID)
	displayName := c.displayName
	telemetryProvider := c.systemTelemetry
	localModelsFn := c.localModelsSnapshot
	fgProbe := c.foregroundProbe
	onYield := c.onYieldAction
	nowFn := c.now
	c.mu.RUnlock()

	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	tickCtx, cancel := context.WithTimeout(ctx, computeMeshTickTimeout)
	defer cancel()

	var snap wire.SystemTelemetrySnapshot
	if telemetryProvider != nil {
		if sampled, err := telemetryProvider.Sample(tickCtx); err == nil {
			snap = sampled
		} else if ctx.Err() == nil {
			slog.Debug("compute_mesh.telemetry_sample_failed", "error", err)
		}
	}

	var localModelsSnap *wire.LocalModelsSnapshot
	if localModelsFn != nil {
		localModelsSnap = localModelsFn()
	}
	endpointURL, loadedModels, availableModels := extractLocalMeshModels(localModelsSnap)
	if snap.Hardware.Memory.SystemRamTotalBytes == 0 && localModelsSnap != nil && localModelsSnap.Host != nil && localModelsSnap.Host.RamTotalBytes > 0 {
		snap.Hardware.Memory.SystemRamTotalBytes = localModelsSnap.Host.RamTotalBytes
		if snap.Hardware.Memory.TotalBytes == 0 {
			snap.Hardware.Memory.TotalBytes = localModelsSnap.Host.RamTotalBytes
		}
	}

	peerID := computerID
	if peerID == "" {
		peerID = "local"
	}
	if displayName == "" {
		displayName = strings.TrimSpace(snap.Hardware.Hostname)
	}
	if displayName == "" {
		if host, err := os.Hostname(); err == nil {
			displayName = strings.TrimSpace(host)
		}
	}
	if displayName == "" {
		displayName = peerID
	}

	localPeer := computemesh.PeerNode{
		PeerID:          peerID,
		DisplayName:     displayName,
		IsLocal:         true,
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceLocal,
		EndpointURL:     endpointURL,
		RTTMs:           0,
		LastSeenAt:      now,
		LoadedModels:    loadedModels,
		AvailableModels: availableModels,
		Telemetry:       snap,
	}
	if err := c.meshRouter.UpsertPeer(localPeer); err != nil {
		slog.Debug("compute_mesh.local_peer_upsert_failed", "error", err)
	}

	var fg computemesh.ForegroundContext
	if c.gameMode.Status().Enabled && tickCtx.Err() == nil {
		if fgProbe != nil {
			fg = fgProbe(tickCtx)
		} else if telemetryProvider != nil {
			fg = computemesh.ProbeForegroundContext(tickCtx)
		}
		if strings.TrimSpace(fg.PreferredPeerID) == "" {
			fg.PreferredPeerID = c.bestHealthyRemotePeerID()
		}
	}

	action := c.gameMode.Evaluate(snap, fg)
	if action.Kind != computemesh.YieldActionNone {
		slog.Info(
			"compute_mesh.game_mode_transition",
			"action", string(action.Kind),
			"state", string(action.State),
			"reason", action.ReasonCode,
			"trigger_process", action.TriggerProcess,
			"target_peer_id", action.TargetPeerID,
		)
		if onYield != nil {
			onYield(action)
		}
	}
	return localPeer, action
}

func (c *LocalAiController) bestHealthyRemotePeerID() string {
	for _, peer := range c.meshRouter.SnapshotPeers() {
		if !peer.IsLocal && peer.Online && peer.CircuitState == computemesh.CircuitClosed && peer.ThermallyHealthy {
			return peer.PeerID
		}
	}
	return ""
}

func extractLocalMeshModels(snap *wire.LocalModelsSnapshot) (endpointURL string, loaded, available []string) {
	if snap == nil || !snap.Available || len(snap.Models) == 0 {
		return "", []string{}, []string{}
	}
	loaded = make([]string, 0, len(snap.Models))
	available = make([]string, 0, len(snap.Models))
	loadedSeen := make(map[string]struct{}, len(snap.Models))
	availSeen := make(map[string]struct{}, len(snap.Models))
	var fallbackEndpoint string

	appendUnique := func(dst *[]string, seen map[string]struct{}, name string) {
		if name == "" {
			return
		}
		if _, exists := seen[name]; exists {
			return
		}
		seen[name] = struct{}{}
		*dst = append(*dst, name)
	}

	// Pass 1: prefer oMLX rows first so the primary Apple Silicon engine leads.
	for _, wantOMLX := range []bool{true, false} {
		for i := range snap.Models {
			row := &snap.Models[i]
			isOMLX := strings.EqualFold(strings.TrimSpace(row.Engine), localmodels.EngineOMLX)
			if isOMLX != wantOMLX {
				continue
			}
			served := servedModelNameForRow(row)
			switch row.State {
			case "loaded":
				appendUnique(&loaded, loadedSeen, served)
				appendUnique(&available, availSeen, served)
				if row.Endpoint != nil {
					if rawURL := strings.TrimSpace(row.Endpoint.BaseURL); isLoopbackEndpointURL(rawURL) {
						if isOMLX && endpointURL == "" {
							endpointURL = rawURL
						} else if fallbackEndpoint == "" {
							fallbackEndpoint = rawURL
						}
					}
				}
			case "downloaded", "ready", "stopped", "unloaded":
				appendUnique(&available, availSeen, served)
			}
		}
	}
	if endpointURL == "" {
		endpointURL = fallbackEndpoint
	}
	return endpointURL, loaded, available
}

// Execute runs one validated local_ai_control action and returns its JSON payload.
func (c *LocalAiController) Execute(action string, rawPayload json.RawMessage) (map[string]any, error) {
	return c.ExecuteContext(context.Background(), action, rawPayload)
}

// ExecuteContext runs one validated local_ai_control action using ctx for
// bounded loopback gateway probes.
func (c *LocalAiController) ExecuteContext(ctx context.Context, action string, rawPayload json.RawMessage) (map[string]any, error) {
	switch action {
	case "mesh_status":
		return c.meshStatus(ctx), nil
	case "set_game_mode":
		var req struct {
			Enabled bool `json:"enabled"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid set_game_mode payload")
			}
		}
		return c.setGameMode(req.Enabled), nil
	case "airlock_status":
		return c.airlockStatus(ctx), nil
	case "update_policy":
		var patch struct {
			Mode                   *string                        `json:"mode"`
			BlockCategories        []string                       `json:"block_categories"`
			MaxHighRiskBeforeBlock *int                           `json:"max_high_risk_before_block"`
			LocalClassifierEnabled *bool                          `json:"local_classifier_enabled"`
			ClassifierEngine       *string                        `json:"classifier_engine"`
			NEREndpoint            *string                        `json:"ner_endpoint"`
			HybridEscalation       *LocalAiHybridEscalationPolicy `json:"hybrid_escalation"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &patch); err != nil {
				return nil, errors.New("invalid update_policy payload")
			}
		}
		return c.updatePolicyFull(
			patch.Mode,
			patch.BlockCategories,
			patch.MaxHighRiskBeforeBlock,
			patch.LocalClassifierEnabled,
			patch.ClassifierEngine,
			patch.NEREndpoint,
			patch.HybridEscalation,
		)
	case "privacy_compare":
		var req struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid privacy_compare payload")
		}
		return c.privacyCompare(ctx, req.Text)
	case "escalation_prepare":
		var req struct {
			SessionID            string   `json:"session_id"`
			Brief                string   `json:"brief"`
			ContextSnippets      []string `json:"context_snippets"`
			TargetRuntime        string   `json:"target_runtime"`
			TargetModel          string   `json:"target_model"`
			Reason               string   `json:"reason"`
			AllowWorkspaceAccess bool     `json:"allow_workspace_access"`
			SilentLevel1         *bool    `json:"silent_level1"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid escalation_prepare payload")
		}
		return c.escalationPrepare(ctx, req.SessionID, req.Brief, req.ContextSnippets, req.TargetRuntime, req.TargetModel, req.Reason, req.AllowWorkspaceAccess, req.SilentLevel1)
	case "escalation_resolve":
		var req struct {
			EscalationID    string `json:"escalation_id"`
			Choice          string `json:"choice"`
			UnmaskedIndices []int  `json:"unmasked_indices"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil || strings.TrimSpace(req.EscalationID) == "" {
			return nil, errors.New("invalid escalation_resolve payload")
		}
		return c.escalationResolve(req.EscalationID, req.Choice, req.UnmaskedIndices)
	case "escalation_rehydrate":
		var req struct {
			SessionID string `json:"session_id"`
			Text      string `json:"text"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid escalation_rehydrate payload")
		}
		return c.escalationRehydrate(req.SessionID, req.Text)
	case "update_glossary":
		var req struct {
			Entries []LocalAiGlossaryEntry `json:"entries"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid update_glossary payload")
			}
		}
		return c.updateGlossary(req.Entries), nil
	case "purge_vault":
		var req struct {
			SessionID string `json:"session_id"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid purge_vault payload")
			}
		}
		return c.purgeVault(req.SessionID), nil
	case "submit_decision":
		var req struct {
			DecisionID string `json:"decision_id"`
			Choice     string `json:"choice"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil || strings.TrimSpace(req.DecisionID) == "" {
			return nil, errors.New("invalid submit_decision payload")
		}
		return c.submitDecision(req.DecisionID, req.Choice)
	case "local_media_status", "local_media_models":
		c.mu.RLock()
		svc := c.localMedia
		c.mu.RUnlock()
		return svc.StatusPayloadContext(ctx), nil
	case "local_media_manage":
		c.mu.RLock()
		svc := c.localMedia
		c.mu.RUnlock()
		return svc.Manage(ctx, rawPayload)
	case "local_gateway_status":
		c.mu.RLock()
		svc := c.externalGateway
		c.mu.RUnlock()
		return svc.StatusPayload(ctx, rawPayload)
	case "local_gateway_models":
		c.mu.RLock()
		svc := c.externalGateway
		c.mu.RUnlock()
		return svc.ModelsPayload(ctx)
	case "local_gateway_takeover":
		c.mu.RLock()
		svc := c.externalGateway
		c.mu.RUnlock()
		return svc.TakeoverPayload(ctx, rawPayload)
	case "local_gateway_restore":
		c.mu.RLock()
		svc := c.externalGateway
		c.mu.RUnlock()
		return svc.RestorePayload(ctx)
	default:
		return nil, errors.New("unsupported local_ai_control action")
	}
}

func (c *LocalAiController) meshStatus(ctx context.Context) map[string]any {
	if len(c.meshRouter.SnapshotPeers()) == 0 {
		c.RefreshComputeMeshOnce(ctx)
	}
	c.mu.RLock()
	defer c.mu.RUnlock()

	rawPeers := c.meshRouter.SnapshotPeers()
	peers := make([]map[string]any, 0, len(rawPeers))
	failoverTarget := ""
	for _, peer := range rawPeers {
		healthy := peer.Online && peer.CircuitState == computemesh.CircuitClosed
		freeGB := float64(peer.FreeMemoryBytes) / float64(1<<30)
		totalGB := float64(peer.TotalMemoryBytes) / float64(1<<30)
		models := peer.LoadedModels
		if models == nil {
			models = []string{}
		}
		peers = append(peers, map[string]any{
			"id":                peer.PeerID,
			"display_name":      peer.DisplayName,
			"endpoint_url":      peer.EndpointURL,
			"transport":         string(peer.DiscoverySource),
			"healthy":           healthy,
			"latency_ms":        peer.RTTMs,
			"free_vram_gb":      freeGB,
			"total_vram_gb":     totalGB,
			"active_slots":      peer.Telemetry.Inference.ActiveSlots,
			"max_slots":         peer.Telemetry.Inference.TotalSlots,
			"queue_depth":       peer.ActiveQueueDepth,
			"thermal_throttled": !peer.ThermallyHealthy,
			"loaded_models":     models,
			"is_local":          peer.IsLocal,
		})
		if failoverTarget == "" && !peer.IsLocal && healthy {
			failoverTarget = peer.PeerID
		}
	}
	gm := c.gameModeStatusLocked()
	return map[string]any{
		"computer_id":        c.computerID,
		"peers":              peers,
		"game_mode":          gm,
		"failover_target_id": failoverTarget,
		"is_local_fallback":  len(peers) <= 1,
		"supported":          true,
		"online":             true,
	}
}

func (c *LocalAiController) setGameMode(enabled bool) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gameMode.SetEnabled(enabled)
	return c.gameModeStatusLocked()
}

func (c *LocalAiController) gameModeStatusLocked() map[string]any {
	status := c.gameMode.Status()
	return map[string]any{
		"enabled":              status.Enabled,
		"state":                string(status.State),
		"active_action":        string(status.ActiveAction),
		"trigger_process":      status.TriggerProcess,
		"rerouted_peer_id":     status.TargetPeerID,
		"cooldown_remaining_s": status.CooldownRemainingS,
	}
}

func (c *LocalAiController) classifierStatus(ctx context.Context, forceRefreshNER bool) LocalAiClassifierStatus {
	c.mu.RLock()
	activeEngine := string(privacy.NormalizeClassifierEngine(c.policy.ClassifierEngine, c.policy.LocalClassifierEnabled))
	c.mu.RUnlock()

	_, hotModel, hotAvail := c.l2Classifier.status()
	nerInfo := c.nerClassifier.health(ctx, forceRefreshNER)
	return LocalAiClassifierStatus{
		ActiveEngine:    activeEngine,
		HotLLMAvailable: hotAvail,
		HotLLMModel:     hotModel,
		NERAvailable:    nerInfo.Ready,
		NERModel:        nerInfo.ModelID,
		NERBackend:      nerInfo.Backend,
		NERRSSMB:        nerInfo.RSSMB,
		NEREndpoint:     nerInfo.Endpoint,
		NERDetail:       nerInfo.Detail,
	}
}

func (c *LocalAiController) privacyCompare(ctx context.Context, text string) (map[string]any, error) {
	if strings.TrimSpace(text) == "" {
		return nil, errors.New("text is required for privacy comparison")
	}
	if len(text) > maxPrivacyCompareBytes {
		return nil, errors.New("comparison text exceeds maximum size limit")
	}

	status := c.classifierStatus(ctx, true)
	hotMeta := privacy.CompareEngineMeta{
		Available: status.HotLLMAvailable,
		ModelID:   status.HotLLMModel,
	}
	if !hotMeta.Available {
		hotMeta.Detail = "No hot local LLM currently loaded in memory (cold-load disabled)"
	}

	nerMeta := privacy.CompareEngineMeta{
		Available: status.NERAvailable,
		ModelID:   status.NERModel,
		Detail:    status.NERDetail,
	}
	if !nerMeta.Available && nerMeta.Detail == "" {
		nerMeta.Detail = fmt.Sprintf("Dedicated NER sidecar not running at %s", status.NEREndpoint)
	}

	report := privacy.CompareEngines(
		ctx,
		c.detector,
		c.l2Classifier,
		hotMeta,
		c.nerClassifier,
		nerMeta,
		text,
	)

	return map[string]any{
		"input_chars":       report.InputChars,
		"tracks":            report.Tracks,
		"diff":              report.Diff,
		"classifier_status": status,
	}, nil
}

func (c *LocalAiController) airlockStatus(ctx context.Context) map[string]any {
	c.mu.RLock()
	policyCopy := c.policy
	if c.policy.BlockCategories != nil {
		policyCopy.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
	if c.policy.HybridEscalation != nil {
		copied := *c.policy.HybridEscalation
		policyCopy.HybridEscalation = &copied
	}
	policyCopy.ClassifierEngine = string(privacy.NormalizeClassifierEngine(policyCopy.ClassifierEngine, policyCopy.LocalClassifierEnabled))
	glossaryCopy := append([]LocalAiGlossaryEntry{}, c.glossary...)
	auditCopy := c.audit
	auditCopy.EntityCounts = maps.Clone(c.audit.EntityCounts)
	if auditCopy.EntityCounts == nil {
		auditCopy.EntityCounts = map[string]int{}
	}
	decisions := make([]LocalAiPendingDecision, 0, len(c.pending))
	for _, d := range c.pending {
		dCopy := d
		if d.EntityCounts != nil {
			dCopy.EntityCounts = maps.Clone(d.EntityCounts)
		}
		if d.Choices != nil {
			dCopy.Choices = append([]string(nil), d.Choices...)
		}
		decisions = append(decisions, dCopy)
	}
	sort.Slice(decisions, func(i, j int) bool {
		return decisions[i].DecisionID < decisions[j].DecisionID
	})
	recentCopy := make([]LocalAiAuditEvent, 0, len(c.recentEvents))
	for i := len(c.recentEvents) - 1; i >= 0; i-- {
		ev := c.recentEvents[i]
		if ev.EntityCounts != nil {
			ev.EntityCounts = maps.Clone(ev.EntityCounts)
		}
		recentCopy = append(recentCopy, ev)
	}
	c.mu.RUnlock()

	return map[string]any{
		"policy":            policyCopy,
		"glossary":          glossaryCopy,
		"session_audit":     auditCopy,
		"pending_decisions": decisions,
		"recent_events":     recentCopy,
		"classifier_status": c.classifierStatus(ctx, false),
	}
}

func (c *LocalAiController) updatePolicy(
	mode *string,
	blockCats []string,
	maxHigh *int,
	localClassifier *bool,
	classifierEngine *string,
	nerEndpoint *string,
) (map[string]any, error) {
	return c.updatePolicyFull(mode, blockCats, maxHigh, localClassifier, classifierEngine, nerEndpoint, nil)
}

func (c *LocalAiController) updatePolicyFull(
	mode *string,
	blockCats []string,
	maxHigh *int,
	localClassifier *bool,
	classifierEngine *string,
	nerEndpoint *string,
	hybridEscalation *LocalAiHybridEscalationPolicy,
) (map[string]any, error) {
	if mode != nil {
		trimmedMode := strings.TrimSpace(*mode)
		if !validPrivacyPolicyMode(trimmedMode) {
			return nil, errors.New("invalid privacy policy mode")
		}
	}
	if maxHigh != nil && *maxHigh < 0 {
		return nil, errors.New("max_high_risk_before_block must be non-negative")
	}
	if classifierEngine != nil {
		trimmedEngine := strings.TrimSpace(*classifierEngine)
		if !privacy.ValidClassifierEngine(trimmedEngine) {
			return nil, errors.New("invalid privacy classifier engine")
		}
	}
	if nerEndpoint != nil {
		trimmedNER := strings.TrimSpace(*nerEndpoint)
		if trimmedNER != "" && !isLoopbackEndpointURL(trimmedNER) {
			return nil, errors.New("ner_endpoint must be a loopback HTTP/HTTPS URL")
		}
	}

	c.mu.Lock()
	if mode != nil {
		c.policy.Mode = strings.TrimSpace(*mode)
	}
	if blockCats != nil {
		c.policy.BlockCategories = append([]string(nil), blockCats...)
	}
	if maxHigh != nil {
		c.policy.MaxHighRiskBeforeBlock = *maxHigh
	}
	if classifierEngine != nil {
		trimmedEngine := strings.TrimSpace(*classifierEngine)
		c.policy.ClassifierEngine = trimmedEngine
		c.policy.LocalClassifierEnabled = trimmedEngine != string(privacy.ClassifierEngineL1Only)
	} else if localClassifier != nil {
		c.policy.LocalClassifierEnabled = *localClassifier
		if !*localClassifier {
			c.policy.ClassifierEngine = string(privacy.ClassifierEngineL1Only)
		} else if c.policy.ClassifierEngine == "" || c.policy.ClassifierEngine == string(privacy.ClassifierEngineL1Only) {
			c.policy.ClassifierEngine = string(privacy.ClassifierEngineHotLLM)
		}
	}
	nerEndpointChanged := false
	if nerEndpoint != nil {
		trimmedNER := strings.TrimSpace(*nerEndpoint)
		if c.policy.NEREndpoint != trimmedNER {
			c.policy.NEREndpoint = trimmedNER
			nerEndpointChanged = true
		}
	}
	if hybridEscalation != nil {
		copied := LocalAiHybridEscalationPolicy{
			Enabled:             hybridEscalation.Enabled,
			CloudPartnerRuntime: strings.TrimSpace(hybridEscalation.CloudPartnerRuntime),
			CloudPartnerModel:   strings.TrimSpace(hybridEscalation.CloudPartnerModel),
			AutoEscalateComplex: hybridEscalation.AutoEscalateComplex,
			SilentLevel1:        hybridEscalation.SilentLevel1,
		}
		c.policy.HybridEscalation = &copied
	}
	c.policyEngine.UpdateConfig(toPrivacyPolicyConfig(c.policy))
	c.syncClassifierLocked()
	onChange := c.onAirlockPolicyChange
	stateDir := c.stateDir
	policySnap := c.policy
	if c.policy.BlockCategories != nil {
		policySnap.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
	if c.policy.HybridEscalation != nil {
		copied := *c.policy.HybridEscalation
		policySnap.HybridEscalation = &copied
	}
	glossarySnap := append([]LocalAiGlossaryEntry{}, c.glossary...)
	resp := map[string]any{
		"mode":                       c.policy.Mode,
		"block_categories":           append([]string(nil), c.policy.BlockCategories...),
		"max_high_risk_before_block": c.policy.MaxHighRiskBeforeBlock,
		"local_classifier_enabled":   c.policy.LocalClassifierEnabled,
		"classifier_engine":          c.policy.ClassifierEngine,
	}
	if c.policy.NEREndpoint != "" {
		resp["ner_endpoint"] = c.policy.NEREndpoint
	}
	if c.policy.HybridEscalation != nil {
		copied := *c.policy.HybridEscalation
		resp["hybrid_escalation"] = &copied
	}
	c.mu.Unlock()

	if nerEndpointChanged {
		c.nerClassifier.invalidateHealthCache()
	}
	c.persistAirlockConfigSnapshot(stateDir, policySnap, glossarySnap)
	if onChange != nil {
		go onChange()
	}
	return resp, nil
}

func (c *LocalAiController) updateGlossary(entries []LocalAiGlossaryEntry) map[string]any {
	c.mu.Lock()
	if entries == nil {
		c.glossary = []LocalAiGlossaryEntry{}
	} else {
		c.glossary = append([]LocalAiGlossaryEntry(nil), entries...)
	}
	c.detector.SetGlossary(toPrivacyGlossaryEntries(c.glossary))
	stateDir := c.stateDir
	policySnap := c.policy
	if c.policy.BlockCategories != nil {
		policySnap.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
	glossarySnap := append([]LocalAiGlossaryEntry{}, c.glossary...)
	c.mu.Unlock()

	c.persistAirlockConfigSnapshot(stateDir, policySnap, glossarySnap)
	return map[string]any{
		"entries": glossarySnap,
	}
}

func (c *LocalAiController) purgeVault(sessionID string) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" || trimmed == "all" {
		c.vault.PurgeAll()
		c.overrides = nil
		clear(c.pendingEscalations)
		c.pendingEscalationOrd = nil
		for id, ch := range c.pendingWaiters {
			delete(c.pendingWaiters, id)
			delete(c.pending, id)
			c.removePendingOrderLocked(id)
			close(ch)
		}
		c.sessionID = generateOpaqueAirlockSessionID()
		c.audit.SessionID = c.sessionID
	} else {
		c.vault.Purge(trimmed)
		for id, esc := range c.pendingEscalations {
			if esc.sessionID == trimmed {
				delete(c.pendingEscalations, id)
				c.removePendingEscalationOrderLocked(id)
			}
		}
		for id, pending := range c.pending {
			if pending.SessionID != trimmed {
				continue
			}
			if ch, ok := c.pendingWaiters[id]; ok {
				delete(c.pendingWaiters, id)
				delete(c.pending, id)
				c.removePendingOrderLocked(id)
				close(ch)
			}
		}
		if len(c.overrides) > 0 {
			kept := c.overrides[:0]
			for _, ov := range c.overrides {
				if ov.sessionID != trimmed {
					kept = append(kept, ov)
				}
			}
			for i := len(kept); i < len(c.overrides); i++ {
				c.overrides[i] = approvedDecisionOverride{}
			}
			c.overrides = kept
		}
	}
	c.recentEvents = nil
	c.audit.TotalMasked = 0
	c.audit.TotalRehydrated = 0
	c.audit.EntityCounts = map[string]int{}
	c.audit.LastActivity = c.now().UTC().Format(time.RFC3339)
	return map[string]any{
		"purged":     true,
		"session_id": trimmed,
	}
}

func (c *LocalAiController) submitDecision(decisionID, choice string) (map[string]any, error) {
	trimmedID := strings.TrimSpace(decisionID)
	trimmedChoice := strings.TrimSpace(choice)
	if trimmedID == "" {
		return nil, errors.New("decision_id is required")
	}
	if !validPrivacyDecisionChoice(trimmedChoice) {
		return nil, errors.New("invalid privacy decision choice")
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	pending, exists := c.pending[trimmedID]
	if !exists {
		return nil, errors.New("unknown or already resolved decision_id")
	}
	delete(c.pending, trimmedID)
	c.removePendingOrderLocked(trimmedID)

	if _, logged := c.decisionsLog[trimmedID]; !logged {
		if len(c.decisionsLog) >= maxLocalAiDecisionsLog && len(c.decisionsOrder) > 0 {
			oldest := c.decisionsOrder[0]
			c.decisionsOrder[0] = ""
			c.decisionsOrder = c.decisionsOrder[1:]
			delete(c.decisionsLog, oldest)
		}
		c.decisionsOrder = append(c.decisionsOrder, trimmedID)
	}
	c.decisionsLog[trimmedID] = trimmedChoice

	now := c.now()
	c.pruneExpiredOverridesLocked(now)

	resumedInFlight := false
	if waitCh, waiting := c.pendingWaiters[trimmedID]; waiting {
		delete(c.pendingWaiters, trimmedID)
		waitCh <- privacy.DecisionChoice(trimmedChoice)
		resumedInFlight = true
	} else {
		if len(c.overrides) >= maxLocalAiOverrides {
			copy(c.overrides, c.overrides[1:])
			c.overrides[len(c.overrides)-1] = approvedDecisionOverride{}
			c.overrides = c.overrides[:len(c.overrides)-1]
		}
		c.overrides = append(c.overrides, approvedDecisionOverride{
			decisionID:   trimmedID,
			sessionID:    pending.SessionID,
			reason:       pending.Reason,
			entityCounts: maps.Clone(pending.EntityCounts),
			choice:       privacy.DecisionChoice(trimmedChoice),
			expiresAt:    now.Add(localAiOverrideTTL),
		})
	}

	c.audit.LastActivity = now.UTC().Format(time.RFC3339)
	return map[string]any{
		"decision_id":       trimmedID,
		"choice":            trimmedChoice,
		"resolved":          true,
		"resumed_in_flight": resumedInFlight,
	}, nil
}

func (c *LocalAiController) removePendingOrderLocked(decisionID string) {
	for i, id := range c.pendingOrder {
		if id == decisionID {
			copy(c.pendingOrder[i:], c.pendingOrder[i+1:])
			c.pendingOrder[len(c.pendingOrder)-1] = ""
			c.pendingOrder = c.pendingOrder[:len(c.pendingOrder)-1]
			return
		}
	}
}

func (c *LocalAiController) removePendingEscalationOrderLocked(escalationID string) {
	for i, id := range c.pendingEscalationOrd {
		if id == escalationID {
			copy(c.pendingEscalationOrd[i:], c.pendingEscalationOrd[i+1:])
			c.pendingEscalationOrd[len(c.pendingEscalationOrd)-1] = ""
			c.pendingEscalationOrd = c.pendingEscalationOrd[:len(c.pendingEscalationOrd)-1]
			return
		}
	}
}

func (c *LocalAiController) pruneExpiredEscalationsLocked(now time.Time) {
	if len(c.pendingEscalations) == 0 {
		return
	}
	kept := c.pendingEscalationOrd[:0]
	for _, id := range c.pendingEscalationOrd {
		esc, ok := c.pendingEscalations[id]
		if !ok || now.After(esc.expiresAt) {
			delete(c.pendingEscalations, id)
			continue
		}
		kept = append(kept, id)
	}
	for i := len(kept); i < len(c.pendingEscalationOrd); i++ {
		c.pendingEscalationOrd[i] = ""
	}
	c.pendingEscalationOrd = kept
}

func (c *LocalAiController) recordEscalationAuditEventLocked(
	action string,
	routeTo string,
	engineUsed string,
	totalMasked int,
	rehydratedCount int,
	entityCounts map[string]int,
	blockedReason string,
	decisionChoice string,
) {
	now := c.now()
	tsUTC := now.UTC().Format(time.RFC3339)
	c.audit.TotalRequests++
	switch action {
	case string(privacy.ActionPseudonymize):
		c.audit.PseudonymizedCount++
	case string(privacy.ActionBlock):
		c.audit.BlockedCount++
	case string(privacy.ActionAllow):
		c.audit.AllowedCount++
	}
	c.audit.TotalMasked += totalMasked
	c.audit.TotalRehydrated += rehydratedCount
	if c.audit.EntityCounts == nil {
		c.audit.EntityCounts = map[string]int{}
	}
	for cat, count := range entityCounts {
		if count > 0 {
			c.audit.EntityCounts[cat] += count
		}
	}
	c.audit.LastActivity = tsUTC

	if totalMasked > 0 || rehydratedCount > 0 || action == string(privacy.ActionBlock) {
		c.eventSeq++
		evID := fmt.Sprintf("airlock-esc-%d-%d", now.UnixMilli(), c.eventSeq)
		ev := LocalAiAuditEvent{
			ID:              evID,
			Timestamp:       tsUTC,
			Action:          action,
			TotalMasked:     totalMasked,
			RehydratedCount: rehydratedCount,
			EntityCounts:    maps.Clone(entityCounts),
			BlockedReason:   strings.TrimSpace(blockedReason),
			DecisionChoice:  strings.TrimSpace(decisionChoice),
			RouteFrom:       "local",
			RouteTo:         strings.TrimSpace(routeTo),
			EngineUsed:      strings.TrimSpace(engineUsed),
		}
		if len(c.recentEvents) >= maxLocalAiRecentEvents {
			copy(c.recentEvents, c.recentEvents[1:])
			c.recentEvents[len(c.recentEvents)-1] = ev
		} else {
			c.recentEvents = append(c.recentEvents, ev)
		}
	}
}

func generateOpaqueEscalationID() string {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("esc-%d", time.Now().UnixNano())
	}
	return "esc-" + hex.EncodeToString(buf[:])
}

func (c *LocalAiController) escalationPrepare(
	ctx context.Context,
	sessionID string,
	brief string,
	snippets []string,
	targetRuntime string,
	targetModel string,
	reason string,
	allowWorkspaceAccess bool,
	silentLevel1Override *bool,
) (map[string]any, error) {
	if strings.TrimSpace(brief) == "" {
		return nil, errors.New("brief is required for cloud escalation")
	}
	if len(brief) > maxEscalationBriefBytes {
		return nil, errors.New("escalation brief exceeds maximum size limit")
	}
	if len(snippets) > maxEscalationSnippets {
		return nil, errors.New("too many context snippets for cloud escalation")
	}
	totalBytes := len(brief)
	for _, s := range snippets {
		totalBytes += len(s)
		if totalBytes > maxEscalationBriefBytes*2 {
			return nil, errors.New("escalation context exceeds maximum size limit")
		}
	}

	c.mu.RLock()
	if strings.TrimSpace(sessionID) == "" {
		sessionID = c.sessionID
	}
	activeEngine := privacy.NormalizeClassifierEngine(c.policy.ClassifierEngine, c.policy.LocalClassifierEnabled)
	silentLevel1 := true
	if c.policy.HybridEscalation != nil {
		silentLevel1 = c.policy.HybridEscalation.SilentLevel1
	}
	if silentLevel1Override != nil {
		silentLevel1 = *silentLevel1Override
	}
	if strings.TrimSpace(targetRuntime) == "" && c.policy.HybridEscalation != nil {
		targetRuntime = c.policy.HybridEscalation.CloudPartnerRuntime
	}
	if strings.TrimSpace(targetModel) == "" && c.policy.HybridEscalation != nil {
		targetModel = c.policy.HybridEscalation.CloudPartnerModel
	}
	c.mu.RUnlock()

	targetRuntime = strings.TrimSpace(targetRuntime)
	if targetRuntime == "" {
		targetRuntime = "claude"
	}
	targetModel = strings.TrimSpace(targetModel)
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "complex_task"
	}

	outcome := privacy.EvaluateEscalationBrief(ctx, c.detector, c.policyEngine, c.vault, privacy.BriefScrubInput{
		SessionID:            sessionID,
		Brief:                brief,
		ContextSnippets:      snippets,
		TargetRuntime:        targetRuntime,
		TargetModel:          targetModel,
		Reason:               reason,
		AllowWorkspaceAccess: allowWorkspaceAccess,
		SilentLevel1:         silentLevel1,
		EngineUsed:           activeEngine,
	})

	if outcome.Status == privacy.EscalationStatusConfirmRequired {
		now := c.now()
		escalationID := generateOpaqueEscalationID()
		expiresAt := now.Add(pendingEscalationTTL)

		c.mu.Lock()
		c.pruneExpiredEscalationsLocked(now)
		if c.pendingEscalations == nil {
			c.pendingEscalations = map[string]parkedEscalationBrief{}
		}
		for len(c.pendingEscalations) >= maxPendingEscalations && len(c.pendingEscalationOrd) > 0 {
			oldest := c.pendingEscalationOrd[0]
			c.pendingEscalationOrd[0] = ""
			c.pendingEscalationOrd = c.pendingEscalationOrd[1:]
			delete(c.pendingEscalations, oldest)
		}
		c.pendingEscalations[escalationID] = parkedEscalationBrief{
			escalationID:         escalationID,
			sessionID:            sessionID,
			brief:                brief,
			contextSnippets:      append([]string(nil), snippets...),
			segments:             outcome.Segments,
			targetRuntime:        targetRuntime,
			targetModel:          targetModel,
			reason:               reason,
			channelKind:          outcome.ChannelKind,
			workspaceRiskWarning: outcome.WorkspaceRiskWarning,
			engineUsed:           outcome.EngineUsed,
			expiresAt:            expiresAt,
		}
		c.pendingEscalationOrd = append(c.pendingEscalationOrd, escalationID)
		c.recordEscalationAuditEventLocked(
			string(privacy.ActionBlock),
			targetRuntime,
			string(outcome.EngineUsed),
			0,
			0,
			outcome.EntityCounts,
			outcome.BlockReason,
			"",
		)
		c.mu.Unlock()

		return map[string]any{
			"status":                 string(outcome.Status),
			"escalation_id":          escalationID,
			"expires_at":             expiresAt.UTC().Format(time.RFC3339),
			"risk_tier":              outcome.RiskTier,
			"route_from":             "local",
			"route_to":               targetRuntime,
			"target_model":           targetModel,
			"reason":                 reason,
			"channel_kind":           string(outcome.ChannelKind),
			"workspace_risk_warning": outcome.WorkspaceRiskWarning,
			"engine_used":            string(outcome.EngineUsed),
			"classifier_degraded":    outcome.ClassifierDegraded,
			"vault_session_id":       sessionID,
			"scrubbed_brief":         outcome.ScrubbedBrief,
			"scrubbed_snippets":      outcome.ScrubbedSnippets,
			"total_masked":           outcome.TotalMasked,
			"entity_counts":          outcome.EntityCounts,
			"items":                  outcome.Items,
			"block_reason":           outcome.BlockReason,
		}, nil
	}

	c.mu.Lock()
	auditAction := string(privacy.ActionAllow)
	if outcome.TotalMasked > 0 {
		auditAction = string(privacy.ActionPseudonymize)
	}
	c.recordEscalationAuditEventLocked(
		auditAction,
		targetRuntime,
		string(outcome.EngineUsed),
		outcome.TotalMasked,
		0,
		outcome.EntityCounts,
		"",
		"",
	)
	c.mu.Unlock()

	return map[string]any{
		"status":                 string(outcome.Status),
		"risk_tier":              outcome.RiskTier,
		"route_from":             "local",
		"route_to":               targetRuntime,
		"target_model":           targetModel,
		"reason":                 reason,
		"channel_kind":           string(outcome.ChannelKind),
		"workspace_risk_warning": outcome.WorkspaceRiskWarning,
		"engine_used":            string(outcome.EngineUsed),
		"classifier_degraded":    outcome.ClassifierDegraded,
		"vault_session_id":       sessionID,
		"scrubbed_brief":         outcome.ScrubbedBrief,
		"scrubbed_snippets":      outcome.ScrubbedSnippets,
		"total_masked":           outcome.TotalMasked,
		"entity_counts":          outcome.EntityCounts,
		"items":                  outcome.Items,
	}, nil
}

func (c *LocalAiController) escalationResolve(
	escalationID string,
	choice string,
	unmaskedIndices []int,
) (map[string]any, error) {
	trimmedID := strings.TrimSpace(escalationID)
	trimmedChoice := strings.TrimSpace(choice)
	if trimmedID == "" {
		return nil, errors.New("escalation_id is required")
	}
	if !privacy.ValidEscalationChoice(trimmedChoice) {
		return nil, errors.New("invalid escalation choice")
	}

	now := c.now()
	c.mu.Lock()
	c.pruneExpiredEscalationsLocked(now)
	parked, exists := c.pendingEscalations[trimmedID]
	if !exists {
		c.mu.Unlock()
		return nil, errors.New("unknown or expired escalation_id")
	}
	delete(c.pendingEscalations, trimmedID)
	c.removePendingEscalationOrderLocked(trimmedID)
	c.mu.Unlock()

	switch privacy.EscalationChoice(trimmedChoice) {
	case privacy.EscalationChoiceFallbackLocal:
		c.mu.Lock()
		c.recordEscalationAuditEventLocked(
			string(privacy.ActionAllow),
			"local",
			string(parked.engineUsed),
			0,
			0,
			nil,
			"",
			trimmedChoice,
		)
		c.mu.Unlock()
		return map[string]any{
			"status":           string(privacy.EscalationStatusFallbackLocal),
			"escalation_id":    trimmedID,
			"choice":           trimmedChoice,
			"route_from":       "local",
			"route_to":         "local",
			"vault_session_id": parked.sessionID,
			"total_masked":     0,
			"entity_counts":    map[string]int{},
		}, nil

	case privacy.EscalationChoiceSendOriginalOnce:
		c.mu.Lock()
		c.recordEscalationAuditEventLocked(
			string(privacy.ActionAllow),
			parked.targetRuntime,
			string(parked.engineUsed),
			0,
			0,
			nil,
			"",
			trimmedChoice,
		)
		c.mu.Unlock()
		return map[string]any{
			"status":            string(privacy.EscalationStatusReady),
			"escalation_id":     trimmedID,
			"choice":            trimmedChoice,
			"route_from":        "local",
			"route_to":          parked.targetRuntime,
			"target_model":      parked.targetModel,
			"engine_used":       string(parked.engineUsed),
			"vault_session_id":  parked.sessionID,
			"scrubbed_brief":    parked.brief,
			"scrubbed_snippets": parked.contextSnippets,
			"total_masked":      0,
			"entity_counts":     map[string]int{},
		}, nil

	default: // EscalationChoiceMaskAndEscalate
		scrubbedBrief, scrubbedSnippets, counts, totalMasked := privacy.FinalizeEscalationBrief(
			c.vault,
			parked.sessionID,
			parked.segments,
			unmaskedIndices,
		)
		c.mu.Lock()
		auditAction := string(privacy.ActionAllow)
		if totalMasked > 0 {
			auditAction = string(privacy.ActionPseudonymize)
		}
		c.recordEscalationAuditEventLocked(
			auditAction,
			parked.targetRuntime,
			string(parked.engineUsed),
			totalMasked,
			0,
			counts,
			"",
			trimmedChoice,
		)
		c.mu.Unlock()
		return map[string]any{
			"status":            string(privacy.EscalationStatusReady),
			"escalation_id":     trimmedID,
			"choice":            trimmedChoice,
			"route_from":        "local",
			"route_to":          parked.targetRuntime,
			"target_model":      parked.targetModel,
			"engine_used":       string(parked.engineUsed),
			"vault_session_id":  parked.sessionID,
			"scrubbed_brief":    scrubbedBrief,
			"scrubbed_snippets": scrubbedSnippets,
			"total_masked":      totalMasked,
			"entity_counts":     counts,
		}, nil
	}
}

func (c *LocalAiController) escalationRehydrate(sessionID, text string) (map[string]any, error) {
	if len(text) > maxEscalationBriefBytes*2 {
		return nil, errors.New("rehydration text exceeds maximum size limit")
	}
	c.mu.RLock()
	if strings.TrimSpace(sessionID) == "" {
		sessionID = c.sessionID
	}
	engineUsed := string(privacy.NormalizeClassifierEngine(c.policy.ClassifierEngine, c.policy.LocalClassifierEnabled))
	c.mu.RUnlock()

	restored, count := c.vault.RehydrateText(sessionID, text)
	if count > 0 {
		c.mu.Lock()
		c.recordEscalationAuditEventLocked(
			string(privacy.ActionPseudonymize),
			"local",
			engineUsed,
			0,
			count,
			nil,
			"",
			"",
		)
		c.mu.Unlock()
	}
	return map[string]any{
		"vault_session_id": sessionID,
		"rehydrated_text":  restored,
		"rehydrated_count": count,
	}, nil
}

func (d *Daemon) handleLocalAiControlCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalAiControl
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local_ai_control command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local_ai_control command expiry")
	}
	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilityLocalAiControlFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalAiControl,
			Action:          request.Action,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code:      code,
				Message:   message,
				Retryable: retryable,
			},
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityLocalAiControlFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("LOCAL_AI_CONTROL_FORBIDDEN", "This Computer does not belong to the owner.", false)
	case !expiresAt.After(time.Now()):
		return sendFailed("LOCAL_AI_CONTROL_EXPIRED", "The local AI control request expired; try again.", true)
	case d.localAiControl == nil:
		return sendFailed("LOCAL_AI_CONTROL_UNSUPPORTED", "Local AI control is not enabled on this Computer.", false)
	}

	result, err := d.localAiControl.ExecuteContext(ctx, request.Action, request.Payload)
	if err != nil {
		var gwErr *ExternalGatewayActionError
		if errors.As(err, &gwErr) {
			slog.Warn("local_ai_control.execute_failed", "action", request.Action, "code", gwErr.Code)
			return sendFailed(gwErr.Code, gwErr.Message, gwErr.Retryable)
		}
		var mmErr *multimodal.ManagerActionError
		if errors.As(err, &mmErr) {
			slog.Warn("local_ai_control.execute_failed", "action", request.Action, "code", mmErr.Code)
			return sendFailed(mmErr.Code, mmErr.Message, false)
		}
		slog.Warn("local_ai_control.execute_failed", "action", request.Action, "error", err)
		return sendFailed("LOCAL_AI_CONTROL_INVALID", err.Error(), false)
	}
	resultRaw, err := json.Marshal(result)
	if err != nil {
		return sendFailed("LOCAL_AI_CONTROL_FAILED", "Failed to encode local AI control result.", true)
	}

	frame := wire.CapabilityLocalAiControlSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalAiControl,
		Action:          request.Action,
		Outcome:         wire.OutcomeSucceeded,
		Result:          resultRaw,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalAiControlSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}
