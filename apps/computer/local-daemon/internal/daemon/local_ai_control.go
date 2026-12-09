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
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// LocalAiPolicyState represents the Daemon's active Privacy Airlock policy.
type LocalAiPolicyState struct {
	Mode                   string   `json:"mode"`
	BlockCategories        []string `json:"block_categories"`
	MaxHighRiskBeforeBlock int      `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool     `json:"local_classifier_enabled"`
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
	CreatedAt    string         `json:"created_at"`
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
	maxLocalAiDecisionsLog     = 1024
	maxLocalAiPendingDecisions = 64
	maxLocalAiOverrides        = 64
	localAiOverrideTTL         = 5 * time.Minute
	hotOMLXClassifierTimeout   = 1500 * time.Millisecond
)

type approvedDecisionOverride struct {
	decisionID   string
	sessionID    string
	reason       string
	entityCounts map[string]int
	choice       privacy.DecisionChoice
	expiresAt    time.Time
}

// LocalAiController owns live volatile Privacy Airlock state and Compute Mesh
// runtime controls inside the Local Computer Daemon.
type LocalAiController struct {
	mu                    sync.RWMutex
	computerID            string
	meshRouter            *computemesh.MeshRouter
	gameMode              *computemesh.GameModeYieldController
	vault                 *privacy.Vault
	policyEngine          *privacy.PolicyEngine
	detector              *privacy.HybridDetector
	l2Classifier          *hotOMLXClassifier
	sessionID             string
	policy                LocalAiPolicyState
	glossary              []LocalAiGlossaryEntry
	audit                 LocalAiSessionAudit
	pending               map[string]LocalAiPendingDecision
	pendingOrder          []string
	decisionsLog          map[string]string
	decisionsOrder        []string
	overrides             []approvedDecisionOverride
	decisionSeq           uint64
	localMedia            *LocalMediaService
	externalGateway       *ExternalGatewayService
	localModelsSnapshot   func() *wire.LocalModelsSnapshot
	localModelAuthLookup  func(model wire.LocalModel, baseURL string) (servedModel, apiKey string, ok bool)
	omlxDescriptorPath    string
	onAirlockPolicyChange func()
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
		// opt-in and only runs against an already-loaded ("hot") local model.
		LocalClassifierEnabled: false,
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
		pending:           map[string]LocalAiPendingDecision{},
		decisionsLog:      map[string]string{},
		classifierTimeout: hotOMLXClassifierTimeout,
		now:               nowFn,
	}
	ctrl.l2Classifier = &hotOMLXClassifier{controller: ctrl}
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
	c.audit.LastActivity = ts.UTC().Format(time.RFC3339)
}

func (c *LocalAiController) resolveBlockedDecision(ctx context.Context, sessionID string, decision privacy.PolicyDecision) privacy.DecisionChoice {
	c.mu.Lock()
	defer c.mu.Unlock()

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
	}
	c.pending[decisionID] = LocalAiPendingDecision{
		DecisionID:   decisionID,
		SessionID:    sessionID,
		Endpoint:     endpoint,
		Reason:       decision.Reason,
		EntityCounts: counts,
		Choices:      choices,
		CreatedAt:    now.UTC().Format(time.RFC3339),
	}
	c.pendingOrder = append(c.pendingOrder, decisionID)
	c.audit.LastActivity = now.UTC().Format(time.RFC3339)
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
// LocalClassifierEnabled is true AND an already-loaded ("hot") loopback model is
// resident in RAM (preferring engine "omlx"). It NEVER triggers a cold model load.
type hotOMLXClassifier struct {
	controller *LocalAiController

	mu         sync.Mutex
	cachedURL  string
	cachedMod  string
	cachedKey  string
	cachedWait time.Duration
	client     *privacy.LocalClassifierClient
}

func (h *hotOMLXClassifier) Classify(ctx context.Context, text string) ([]privacy.Finding, error) {
	if h == nil || h.controller == nil || strings.TrimSpace(text) == "" {
		return nil, nil
	}
	h.controller.mu.RLock()
	enabled := h.controller.policy.LocalClassifierEnabled
	snapFn := h.controller.localModelsSnapshot
	authFn := h.controller.localModelAuthLookup
	explicitDescPath := h.controller.omlxDescriptorPath
	extGateway := h.controller.externalGateway
	timeout := h.controller.classifierTimeout
	h.controller.mu.RUnlock()

	if !enabled || snapFn == nil {
		return nil, nil
	}
	snap := snapFn()
	row, baseURL, modelName, ok := selectHotLoopbackClassifierModel(snap)
	if !ok {
		// 24 GB Mac anti-OOM guard: never cold-load a model just to classify a cloud prompt.
		return nil, nil
	}
	modelName, apiKey := resolveHotClassifierAuth(row, baseURL, modelName, authFn, explicitDescPath, extGateway)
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

// Execute runs one validated local_ai_control action and returns its JSON payload.
func (c *LocalAiController) Execute(action string, rawPayload json.RawMessage) (map[string]any, error) {
	return c.ExecuteContext(context.Background(), action, rawPayload)
}

// ExecuteContext runs one validated local_ai_control action using ctx for
// bounded loopback gateway probes.
func (c *LocalAiController) ExecuteContext(ctx context.Context, action string, rawPayload json.RawMessage) (map[string]any, error) {
	switch action {
	case "mesh_status":
		return c.meshStatus(), nil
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
		return c.airlockStatus(), nil
	case "update_policy":
		var patch struct {
			Mode                   *string  `json:"mode"`
			BlockCategories        []string `json:"block_categories"`
			MaxHighRiskBeforeBlock *int     `json:"max_high_risk_before_block"`
			LocalClassifierEnabled *bool    `json:"local_classifier_enabled"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &patch); err != nil {
				return nil, errors.New("invalid update_policy payload")
			}
		}
		return c.updatePolicy(patch.Mode, patch.BlockCategories, patch.MaxHighRiskBeforeBlock, patch.LocalClassifierEnabled)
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
		return svc.StatusPayload(), nil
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

func (c *LocalAiController) meshStatus() map[string]any {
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

func (c *LocalAiController) airlockStatus() map[string]any {
	c.mu.RLock()
	defer c.mu.RUnlock()
	policyCopy := c.policy
	if c.policy.BlockCategories != nil {
		policyCopy.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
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
	return map[string]any{
		"policy":            policyCopy,
		"glossary":          glossaryCopy,
		"session_audit":     auditCopy,
		"pending_decisions": decisions,
	}
}

func (c *LocalAiController) updatePolicy(mode *string, blockCats []string, maxHigh *int, localClassifier *bool) (map[string]any, error) {
	if mode != nil {
		trimmedMode := strings.TrimSpace(*mode)
		if !validPrivacyPolicyMode(trimmedMode) {
			return nil, errors.New("invalid privacy policy mode")
		}
	}
	if maxHigh != nil && *maxHigh < 0 {
		return nil, errors.New("max_high_risk_before_block must be non-negative")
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
	if localClassifier != nil {
		c.policy.LocalClassifierEnabled = *localClassifier
	}
	c.policyEngine.UpdateConfig(toPrivacyPolicyConfig(c.policy))
	if c.policy.LocalClassifierEnabled {
		c.detector.SetLocalClassifier(c.l2Classifier)
	} else {
		c.detector.SetLocalClassifier(nil)
	}
	onChange := c.onAirlockPolicyChange
	resp := map[string]any{
		"mode":                       c.policy.Mode,
		"block_categories":           append([]string(nil), c.policy.BlockCategories...),
		"max_high_risk_before_block": c.policy.MaxHighRiskBeforeBlock,
		"local_classifier_enabled":   c.policy.LocalClassifierEnabled,
	}
	c.mu.Unlock()

	if onChange != nil {
		go onChange()
	}
	return resp, nil
}

func (c *LocalAiController) updateGlossary(entries []LocalAiGlossaryEntry) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	if entries == nil {
		c.glossary = []LocalAiGlossaryEntry{}
	} else {
		c.glossary = append([]LocalAiGlossaryEntry(nil), entries...)
	}
	privacyEntries := make([]privacy.GlossaryEntry, 0, len(c.glossary))
	for _, entry := range c.glossary {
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
	c.detector.SetGlossary(privacyEntries)
	return map[string]any{
		"entries": append([]LocalAiGlossaryEntry{}, c.glossary...),
	}
}

func (c *LocalAiController) purgeVault(sessionID string) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" || trimmed == "all" {
		c.vault.PurgeAll()
		c.overrides = nil
		c.sessionID = generateOpaqueAirlockSessionID()
		c.audit.SessionID = c.sessionID
	} else {
		c.vault.Purge(trimmed)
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

	c.audit.LastActivity = now.UTC().Format(time.RFC3339)
	return map[string]any{
		"decision_id": trimmedID,
		"choice":      trimmedChoice,
		"resolved":    true,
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
